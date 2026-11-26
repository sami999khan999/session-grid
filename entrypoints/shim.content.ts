import { CookieView } from '../src/page/cookies';
import { KEY_PREFIX, eventKey, invalidateStorageKeys, namespacedStorage } from '../src/page/storage';
import { EV_BRIDGE, EV_SET_COOKIE, EV_SHIM_HELLO, EV_SNAPSHOT, META_KEY, MODE_ATTR, storageNamespace, type Meta } from '../src/page/protocol';
import { TIMING_NAME, parseTiming } from '../src/engines/chromium/dnr';

/**
 * Page-world shim for partitioned Chrome tabs. Runs before any page script, decides
 * synchronously which session this document belongs to, and redirects document.cookie,
 * cookieStore and web storage to that session's namespace.
 */
export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_start',
  world: 'MAIN',
  allFrames: true,
  matchAboutBlank: true,
  exclude: ['firefox'],
  main() {
    const SYM = Symbol.for('sessionstack');
    const proxies = new Map<Storage, Storage>();
    let storageAreaPatched = false;
    const nativeSession = safe(() => window.sessionStorage);
    const nativeLocal = safe(() => window.localStorage);
    const meta = resolveMeta();
    document.documentElement.setAttribute(MODE_ATTR, meta ? meta.sessionKey : '');

    if (!meta) {
      hideOwnKeys();
      return;
    }
    Object.defineProperty(window, SYM, { value: meta });

    const namespace = storageNamespace(meta.sessionKey);
    gcStaleNamespaces(namespace);
    const COOKIES = Symbol.for('sessionstack.cookies');
    type Jar = { view: CookieView; send: (cookie: string) => void };
    // about:blank and srcdoc frames get no bridge of their own: they share the parent's jar,
    // which the parent's bridge keeps current and forwards writes from.
    const parentJar = !/^https?:$/.test(location.protocol) && window !== window.parent
      ? safe(() => (window.parent as unknown as Record<symbol, Jar | undefined>)[COOKIES])
      : undefined;
    let jar: Jar;
    if (parentJar) jar = parentJar;
    else {
      const ownView = new CookieView(meta.cookies);
      // The bridge is injected after the page starts; writes made before it arrives wait here.
      let queue: string[] | null = [];
      const dispatch = (cookie: string) => document.dispatchEvent(new CustomEvent(EV_SET_COOKIE, { detail: cookie }));
      document.addEventListener(EV_BRIDGE, () => {
        const waiting = queue;
        queue = null;
        waiting?.forEach(dispatch);
      });
      // Writes not yet confirmed by a snapshot, numbered in the order the bridge forwards them.
      let written = 0;
      let unconfirmed: { n: number; cookie: string }[] = [];
      jar = {
        view: ownView,
        send: (cookie) => {
          unconfirmed.push({ n: ++written, cookie });
          if (queue) queue.push(cookie);
          else dispatch(cookie);
        },
      };
      document.addEventListener(EV_SNAPSHOT, (e) => {
        let snap: { cookies?: unknown; seen?: unknown };
        try {
          snap = JSON.parse(String((e as CustomEvent).detail ?? '')) as typeof snap;
        } catch {
          return;
        }
        const cookies = String(snap.cookies ?? '');
        const seen = Number(snap.seen) || 0;
        // A snapshot can be older than this document's latest writes: keep those on top.
        unconfirmed = unconfirmed.filter((w) => w.n > seen);
        ownView.reset(cookies);
        for (const w of unconfirmed) ownView.apply(w.cookie);
        writeMeta({ sessionKey: meta.sessionKey, cookies });
      });
      document.dispatchEvent(new CustomEvent(EV_SHIM_HELLO));
    }
    Object.defineProperty(window, COOKIES, { value: jar });
    const { view, send } = jar;

    Object.defineProperty(Document.prototype, 'cookie', {
      configurable: true,
      enumerable: true,
      get: () => view.toString(),
      set: (value: unknown) => {
        const str = String(value);
        view.apply(str);
        send(str);
      },
    });

    patchCookieStore(view, send);
    if (nativeLocal) installStorage('localStorage', nativeLocal, namespace);
    if (nativeSession) installStorage('sessionStorage', nativeSession, namespace);
    filterStorageEvents(namespace);

    // ---------------------------------------------------------------- helpers

    function resolveMeta(): Meta | null {
      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      const timing = nav?.serverTiming?.find((e) => e.name === TIMING_NAME);
      if (timing) {
        const parsed = parseTiming(timing.description);
        if (parsed) {
          writeMeta(parsed);
          return parsed;
        }
      }
      // about:blank / srcdoc frames inherit from a same-origin parent.
      if (window !== window.parent) {
        const inherited = safe(() => (window.parent as unknown as Record<symbol, Meta | undefined>)[SYM]);
        if (inherited) return inherited;
      }
      // No header (plain http, cached response): fall back to what this tab last saw. The bridge
      // checks it against the background and reloads if it is stale.
      const cached = safe(() => nativeSession?.getItem(META_KEY));
      return cached ? (JSON.parse(cached) as Meta) : null;
    }

    function writeMeta(m: Meta) {
      safe(() => nativeSession?.setItem(META_KEY, JSON.stringify(m)));
    }

    function hideOwnKeys() {
      for (const [name, area] of [['localStorage', nativeLocal], ['sessionStorage', nativeSession]] as const) {
        if (!area) continue;
        let found = false;
        for (let i = 0; i < area.length && !found; i++) found = !!area.key(i)?.startsWith(KEY_PREFIX);
        if (found) installStorage(name, area, null);
      }
      if (nativeLocal || nativeSession) filterStorageEvents(null);
    }

    function gcStaleNamespaces(current: string) {
      const sid = current.slice(0, current.lastIndexOf('.'));
      for (const area of [nativeLocal, nativeSession]) {
        if (!area) continue;
        const stale: string[] = [];
        for (let i = 0; i < area.length; i++) {
          const k = area.key(i);
          if (k?.startsWith(sid + '.') && !k.startsWith(current)) stale.push(k);
        }
        stale.forEach((k) => area.removeItem(k));
      }
    }

    function installStorage(name: 'localStorage' | 'sessionStorage', area: Storage, ns: string | null) {
      const proxy = namespacedStorage(area, ns);
      Object.defineProperty(window, name, { configurable: true, enumerable: true, get: () => proxy });
      proxies.set(area, proxy);
      patchStorageArea();
    }

    /** `StorageEvent.storageArea` would hand out the real area; give the view instead. */
    function patchStorageArea() {
      if (storageAreaPatched) return;
      storageAreaPatched = true;
      const desc = Object.getOwnPropertyDescriptor(StorageEvent.prototype, 'storageArea');
      if (!desc?.get) return;
      const get = desc.get;
      Object.defineProperty(StorageEvent.prototype, 'storageArea', {
        ...desc,
        get(this: StorageEvent) {
          const area = get.call(this) as Storage | null;
          return (area && proxies.get(area)) ?? area;
        },
      });
    }

    function filterStorageEvents(ns: string | null) {
      const redispatched = new WeakSet<Event>();
      window.addEventListener(
        'storage',
        (e) => {
          if (redispatched.has(e)) return;
          // Another document changed the area: cached key lists may be stale.
          invalidateStorageKeys();
          // Normal tabs: events for the page's own keys (and clear()) pass through untouched;
          // their storageArea already reads as the filtered view. Only SessionStack keys are
          // stopped. Session tabs always need the key translated, so they get a copy.
          if (ns === null && (e.key === null || !e.key.startsWith(KEY_PREFIX))) return;
          e.stopImmediatePropagation();
          const key = eventKey(e.key, ns);
          if (key === undefined) return;
          const copy = new StorageEvent('storage', { key, oldValue: e.oldValue, newValue: e.newValue, url: e.url });
          redispatched.add(copy);
          window.dispatchEvent(copy);
        },
        true,
      );
    }

    function patchCookieStore(v: CookieView, write: (cookie: string) => void) {
      const CS = (window as unknown as { CookieStore?: { prototype: object } }).CookieStore;
      if (!CS) return;
      type Opts = string | { name?: string; value?: string; expires?: number | null; path?: string; domain?: string | null };
      const nameOf = (o?: Opts) => (typeof o === 'string' ? o : o?.name);
      const toItem = (e: { name: string; value: string }) => ({ name: e.name, value: e.value });
      Object.assign(CS.prototype, {
        async get(o?: Opts) {
          const name = nameOf(o);
          const found = v.list().find((e) => name === undefined || e.name === name);
          return found ? toItem(found) : null;
        },
        async getAll(o?: Opts) {
          const name = nameOf(o);
          return v.list().filter((e) => name === undefined || e.name === name).map(toItem);
        },
        async set(a: Opts, b?: string) {
          const o = typeof a === 'string' ? { name: a, value: b ?? '' } : a;
          const attrs = [`${o.name}=${o.value ?? ''}`, `Path=${o.path ?? '/'}`];
          if (o.domain) attrs.push(`Domain=${o.domain}`);
          if (o.expires != null) attrs.push(`Expires=${new Date(o.expires).toUTCString()}`);
          const str = attrs.join('; ');
          v.apply(str);
          write(str);
        },
        async delete(o: Opts) {
          const name = nameOf(o) ?? '';
          const str = `${name}=; Path=${typeof o === 'object' && o.path ? o.path : '/'}; Max-Age=0`;
          v.apply(str);
          write(str);
        },
      });
    }
  },
});

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}
