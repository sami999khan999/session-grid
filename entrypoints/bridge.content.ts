import { call } from '../src/core/messages';
import { EV_TIME } from '../src/page/time';
import { EV_BRIDGE, EV_SET_COOKIE, EV_SHIM_HELLO, EV_SNAPSHOT, META_KEY, MODE_ATTR, RELOAD_KEY } from '../src/page/protocol';

/**
 * Keep `[tag] ` in front of the page title. Called again on every snapshot push, so the
 * observers are set up once and later calls only swap the tag. Watching is kept narrow — the
 * <title> element's text, plus <head>'s children so a replaced <title> is picked up — because a
 * subtree observer on the whole document costs pages that animate their DOM on every frame.
 */
let titlePrefix = '';
let titleWatch: { title: MutationObserver; watched: Element | null } | null = null;

function applyTitle() {
  if (titlePrefix && document.title && !document.title.startsWith(titlePrefix)) document.title = titlePrefix + document.title;
}

function prefixTitle(tag: string) {
  titlePrefix = `[${tag}] `;
  applyTitle();
  if (titleWatch) return;

  const watch = (titleWatch = { title: new MutationObserver(applyTitle), watched: null as Element | null });
  const rewatch = () => {
    const el = document.querySelector('title');
    if (el !== watch.watched) {
      watch.title.disconnect();
      watch.watched = el;
      if (el) watch.title.observe(el, { childList: true, characterData: true, subtree: true });
    }
    applyTitle();
  };
  rewatch();

  const parent = new MutationObserver(rewatch);
  const narrow = () => {
    parent.disconnect();
    parent.observe(document.head ?? document.documentElement, { childList: true });
  };
  if (document.readyState === 'loading') {
    // <head> and <title> are still being parsed: watch the whole tree only until they're in.
    parent.observe(document, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', () => (narrow(), rewatch()), { once: true });
  } else narrow();
}

/**
 * Show the session-badged favicon: the page's own icon links are parked, ours goes last. If the
 * page's CSP refuses the data: icon, switch to `fallback`, an extension file CSP doesn't cover.
 */
function setFavicon(href: string, fallback: string) {
  const head = document.head ?? document.documentElement;
  for (const link of head.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]:not([data-sessionstack])')) {
    link.dataset.sessionstackRel = link.rel;
    link.rel = 'sessionstack-parked-icon';
  }
  let ours = head.querySelector<HTMLLinkElement>('link[data-sessionstack]');
  if (!ours) {
    ours = Object.assign(document.createElement('link'), { rel: 'icon', type: 'image/png' });
    ours.dataset.sessionstack = '';
  }
  const link = ours;
  const onBlocked = (e: SecurityPolicyViolationEvent) => {
    if (e.blockedURI === 'data' || e.blockedURI.startsWith('data:')) link.href = fallback;
  };
  document.addEventListener('securitypolicyviolation', onBlocked);
  setTimeout(() => document.removeEventListener('securitypolicyviolation', onBlocked), 3000);
  link.href = href;
  head.append(link);
}

/**
 * Isolated-world bridge between the page shim and the background: forwards cookie writes,
 * pushes fresh snapshots, and repairs the shim's decision when it was made from stale data.
 *
 * Not in the manifest: an isolated world costs every frame of every page time to set up, and
 * only some tabs need one. The background injects this into each http(s) frame that commits in
 * a session tab, or in a tab that was ever in one (only those can hold a stale cached session).
 * It lands just after the page starts; the shim queues cookie writes until it announces itself.
 */
export default defineContentScript({
  matches: ['<all_urls>'],
  registration: 'runtime',
  exclude: ['firefox'],
  noScriptStartedPostMessage: true,
  async main() {
    // Injected once per document; a second injection (bfcache, retries) does nothing.
    const g = globalThis as unknown as { __ssxBridge?: boolean };
    if (g.__ssxBridge) return;
    g.__ssxBridge = true;

    const shimKey = () => document.documentElement.getAttribute(MODE_ATTR) ?? '';

    // Writes forwarded so far. A snapshot requested after the n-th write includes the first n
    // (the background handles a frame's messages in order); the shim re-applies the rest.
    let forwarded = 0;
    document.addEventListener(EV_SET_COOKIE, (e) => {
      forwarded++;
      void call('pageSetCookie', { cookie: String((e as CustomEvent).detail ?? '') });
    });
    // Tell the shim it can stop queueing writes (and again if it starts after us).
    const announce = () => document.dispatchEvent(new CustomEvent(EV_BRIDGE));
    document.addEventListener(EV_SHIM_HELLO, announce);
    announce();

    const sendTime = (time?: { timeZone?: string; offset: number }) =>
      document.dispatchEvent(new CustomEvent(EV_TIME, { detail: JSON.stringify(time ?? { offset: 0 }) }));

    const push = async () => {
      const seen = forwarded;
      const { sessionId, cookies, title, time } = await call('pageBootstrap', {});
      sendTime(time);
      if (sessionId) document.dispatchEvent(new CustomEvent(EV_SNAPSHOT, { detail: JSON.stringify({ cookies, seen }) }));
      if (title && window === window.top) prefixTitle(title);
      return sessionId ?? '';
    };

    // A burst of cookie changes becomes at most one fetch in flight plus one queued behind it.
    let pushing: Promise<unknown> | null = null;
    let again = false;
    const refresh = () => {
      if (pushing) {
        again = true;
        return;
      }
      pushing = push()
        .catch(() => {})
        .finally(() => {
          pushing = null;
          if (again) {
            again = false;
            refresh();
          }
        });
    };

    browser.runtime.onMessage.addListener((msg: { type?: string; href?: string; fallback?: string }) => {
      if (msg?.type === 'cookiesChanged' && shimKey()) refresh();
      if (msg?.type === 'timeChanged') void call('pageBootstrap', {}).then(({ time }) => sendTime(time));
      if (msg?.type === 'favicon' && msg.href && msg.fallback && window === window.top) setFavicon(msg.href, msg.fallback);
    });

    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    const actual = await push().catch(() => shimKey());
    if (actual === shimKey()) return;

    // The shim ran in the wrong session (no Server-Timing on this load, stale cache). Fix the
    // cached meta so the next load decides correctly, then reload once.
    try {
      if (actual) sessionStorage.setItem(META_KEY, JSON.stringify({ sessionKey: actual, cookies: '' }));
      else sessionStorage.removeItem(META_KEY);
      const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
      if (Date.now() - last < 10_000 || window !== window.top) return;
      sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
    } catch {
      return;
    }
    location.reload();
  },
});
