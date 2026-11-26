import { browser } from 'wxt/browser';
import { getDomain } from 'tldts';
import { compilePattern, resolveSession } from '../../core/rules';
import { kv } from '../../core/store';
import type { AppState, PortableCookie } from '../../core/types';
import { isWebUrl, type IsolationEngine, type StateSource } from '../engine';
import { compileMappingRules, compileSessionRules, diffRules } from './dnr';
import { SessionJar, type CookieChange } from './jar';

const dnr = () => browser.declarativeNetRequest;

/** Tab → session assignments; tab ids only live as long as the browser session. */
const tabsStore = kv<Record<string, string>>('session', 'tabs', {});
/**
 * Tabs outside any session that may still hold a cached session decision in their
 * sessionStorage: ever in a session, opened or duplicated from such a tab (sessionStorage is
 * copied), or already open when the browser started or the extension was installed.
 */
const suspectStore = kv<number[]>('session', 'suspectTabs', []);
/** Installed DNR rules per session: rule content key → rule id, so recompiles send only the diff. */
const ruleKeysStore = kv<Record<string, Record<string, number>>>('session', 'ruleKeys', {});
/** Pre-0.5.1 store of installed ids (array per session); read once to remove those rules. */
const legacyRuleIdsStore = kv<Record<string, number[]> | null>('session', 'ruleIds', null);
const nextRuleIdStore = kv<number>('session', 'nextRuleId', 1);
/** Bumped on clearSession so the page shim starts a fresh web-storage namespace. */
const epochsStore = kv<Record<string, number>>('local', 'epochs', {});
/** URL + position of partitioned tabs, used to re-attach sessions after a browser restart. */
const restoreHintsStore = kv<{ url: string; index: number; sessionId: string }[]>('local', 'restoreHints', []);

/** ruleIds entry for the auto-mapping redirects (not a session id). */
const MAPPING_KEY = '__mapping';

const jarStore = (sessionId: string) => kv<unknown>('local', `jar:${sessionId}`, null);

interface PendingNav {
  tabId: number;
  url: string;
  /** Cookie header the navigation actually went out with. */
  sent: string;
}

export class ChromeEngine implements IsolationEngine {
  private tabs = new Map<number, string>();
  private jars = new Map<string, SessionJar>();
  private epochs: Record<string, number> = {};
  private ready: Promise<void>;
  /** `tabs` holds the saved assignments (until then every request has to wait for `ready`). */
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();
  private dirty = new Set<string>();
  private mappingDirty = true;
  /** Sessions whose jar may be ahead of the installed rules, with a change counter. */
  private stale = new Map<string, number>();
  private compileScheduled: Promise<void> | null = null;
  /** Main-frame navigations that went out while a rule recompile was pending. */
  private raced = new Map<string, PendingNav[]>();
  private saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the expiry recompile fires (epoch ms), if scheduled. */
  private expiryAt = Infinity;
  /** Sessions whose script-visible cookies changed since their tabs were last told. */
  private notifyPending = new Set<string>();
  private notifyTimer: ReturnType<typeof setTimeout> | undefined;
  /** Each session's clock as last compiled into its rules (`zone|offset`). */
  private clocks = new Map<string, string>();
  /** See suspectStore. Their frames get the bridge too, so a stale decision is caught. */
  private suspect = new Set<number>();

  constructor(private state: StateSource) {
    this.ready = this.rehydrate();
  }

  private async rehydrate() {
    const [tabs, epochs, open, suspect] = await Promise.all([tabsStore.get(), epochsStore.get(), browser.tabs.query({}), suspectStore.get()]);
    this.epochs = epochs;
    const openIds = new Set(open.map((t) => t.id));
    for (const [id, sid] of Object.entries(tabs)) if (openIds.has(+id)) this.tabs.set(+id, sid);
    for (const id of suspect) if (openIds.has(id)) this.suspect.add(id);
    this.loaded = true;
    this.listen(this.tabs.size > 0);
    this.listenNav();
    // Rules installed by an older version, tracked by id only: drop them and rebuild with keys.
    const legacy = await legacyRuleIdsStore.get();
    if (legacy) {
      const ids = Object.values(legacy).flat();
      if (ids.length) await dnr().updateSessionRules({ removeRuleIds: ids }).catch(() => {});
      await legacyRuleIdsStore.remove();
      for (const sid of this.tabs.values()) this.dirty.add(sid);
    }
  }

  private sessionKey(sessionId: string) {
    return `${sessionId}.${this.epochs[sessionId] ?? 0}`;
  }

  // ---------------------------------------------------------------- listeners

  private onHeadersReceived = (d: Browser.webRequest.OnHeadersReceivedDetails) => {
    const sid = this.tabs.get(d.tabId);
    if (!sid && this.loaded) return undefined;
    if (!d.responseHeaders?.some((h) => h.name.toLowerCase() === 'set-cookie')) return undefined;
    // Mark synchronously: a redirect's next request fires before the async handler runs.
    if (sid) this.markStale(sid);
    void this.onHeaders(d.tabId, d.url, d.responseHeaders);
    return undefined;
  };

  private onSendHeaders = (d: Browser.webRequest.OnSendHeadersDetails) => {
    if (d.method !== 'GET') return;
    const sid = this.tabs.get(d.tabId);
    if (!sid || !this.stale.has(sid)) return;
    // extraHeaders shows the Cookie header as sent, after DNR rewrote it.
    const sent = d.requestHeaders?.find((h) => h.name.toLowerCase() === 'cookie')?.value ?? '';
    const list = this.raced.get(sid) ?? [];
    list.push({ tabId: d.tabId, url: d.url, sent });
    this.raced.set(sid, list);
  };

  private listening = false;

  /**
   * webRequest listeners with extraHeaders route every request of every tab through an extra
   * hop and wake the service worker for each one. They are only needed while a session tab is
   * open, so they come and go with the first and last one. attach() registers them
   * synchronously at startup (an event that woke the worker must find them), and once the saved
   * tabs are known they're dropped if there are none.
   */
  private listen(on: boolean) {
    if (on === this.listening) return;
    this.listening = on;
    const { onHeadersReceived, onSendHeaders } = browser.webRequest;
    if (on) {
      // extraHeaders is what makes Set-Cookie visible here.
      onHeadersReceived.addListener(this.onHeadersReceived, { urls: ['<all_urls>'] }, ['responseHeaders', 'extraHeaders']);
      onSendHeaders.addListener(this.onSendHeaders, { urls: ['<all_urls>'], types: ['main_frame'] }, ['requestHeaders', 'extraHeaders']);
    } else {
      onHeadersReceived.removeListener(this.onHeadersReceived);
      onSendHeaders.removeListener(this.onSendHeaders);
    }
  }

  /** True if frames of this tab need the bridge. */
  private needsBridge(tabId: number) {
    return this.tabs.has(tabId) || this.suspect.has(tabId);
  }

  private markSuspect(tabIds: Iterable<number>) {
    let added = false;
    for (const id of tabIds) {
      if (id < 0 || this.suspect.has(id)) continue;
      this.suspect.add(id);
      added = true;
    }
    if (!added) return;
    this.listenNav();
    void suspectStore.set([...this.suspect]);
  }

  private onCommitted = (d: Browser.webNavigation.WebNavigationFramedCallbackDetails) => {
    if (!isWebUrl(d.url)) return;
    if (this.loaded) {
      if (this.needsBridge(d.tabId)) this.injectBridge(d);
    } else void this.ready.then(() => this.needsBridge(d.tabId) && this.injectBridge(d));
  };

  private injectBridge(d: { tabId: number; frameId: number; documentId?: string }) {
    const target = d.documentId ? { tabId: d.tabId, documentIds: [d.documentId] } : { tabId: d.tabId, frameIds: [d.frameId] };
    browser.scripting
      .executeScript({ target, files: ['/content-scripts/bridge.js'], injectImmediately: true })
      .catch(() => {}); // frame gone, error page, or a page Chrome doesn't let extensions script
  }

  private navListening = false;

  /** Like listen(): the commit listener is only kept while some tab needs the bridge. */
  private listenNav(force?: boolean) {
    const on = force ?? (this.tabs.size > 0 || this.suspect.size > 0);
    if (on === this.navListening) return;
    this.navListening = on;
    if (on) browser.webNavigation.onCommitted.addListener(this.onCommitted);
    else browser.webNavigation.onCommitted.removeListener(this.onCommitted);
  }

  attach(): void {
    this.listen(true);
    this.listenNav(true);

    // Duplicated tabs and tabs opened with an opener start with a copy of its sessionStorage.
    browser.tabs.onCreated.addListener((tab) => {
      if (tab.id === undefined || tab.openerTabId === undefined) return;
      const opener = tab.openerTabId;
      void this.ready.then(() => this.needsBridge(opener) && this.markSuspect([tab.id!]));
    });
    // Restored tabs come back with their sessionStorage but without our records.
    browser.runtime.onStartup.addListener(() => void this.suspectAllOpen());
    browser.runtime.onInstalled.addListener(() => void this.suspectAllOpen(true));

    browser.webNavigation.onCreatedNavigationTarget.addListener((d) => {
      void this.ready.then(() => this.needsBridge(d.sourceTabId) && this.markSuspect([d.tabId]));
      void this.onOpenedFrom(d.sourceTabId, d.tabId, d.url);
    });

    browser.tabs.onRemoved.addListener((tabId) => {
      void this.ready.then(() => {
        if (this.suspect.delete(tabId)) {
          void suspectStore.set([...this.suspect]);
          this.listenNav();
        }
        if (this.tabs.has(tabId)) void this.setTab(tabId, null);
      });
    });

    browser.runtime.onStartup.addListener(() => void this.restoreAfterRestart());
  }

  private async onHeaders(tabId: number, url: string, headers: { name: string; value?: string }[]) {
    if (tabId < 0) return;
    await this.ready;
    const sid = this.tabs.get(tabId);
    if (!sid) return;
    const setCookies = headers.filter((h) => h.name.toLowerCase() === 'set-cookie' && h.value);
    if (!setCookies.length) return;
    const jar = await this.jar(sid);
    const change: CookieChange = { rules: false, visible: false, persist: false };
    // extraHeaders may join multiple Set-Cookie headers with newlines.
    for (const h of setCookies) for (const line of h.value!.split('\n')) mergeChange(change, jar.apply(line, url));
    this.applyChange(sid, change);
    if (!change.rules && !this.dirty.has(sid)) {
      // Nothing was stored, so nothing is pending for this session.
      this.stale.delete(sid);
      this.raced.delete(sid);
    }
  }

  private async onOpenedFrom(sourceTabId: number, tabId: number, url: string) {
    await this.ready;
    const sid = this.tabs.get(sourceTabId);
    if (!sid || this.tabs.has(tabId) || !(await this.state.get()).prefs.inheritOpener) return;
    if (resolveSession((await this.state.get()).rules, url)) return; // the mapping redirect decides
    await this.setTab(tabId, sid);
    if (isWebUrl(url)) await browser.tabs.update(tabId, { url });
  }

  /**
   * Every open tab may hold cached session data we have no record of: after a browser restart
   * (restored tabs) or an install/update (pages from before). With `inject`, documents already
   * loaded in session tabs get the bridge now instead of on their next navigation.
   */
  private async suspectAllOpen(inject = false) {
    await this.ready;
    const open = await browser.tabs.query({});
    this.markSuspect(open.flatMap((t) => (t.id !== undefined && isWebUrl(t.url) ? [t.id] : [])));
    if (!inject) return;
    for (const tab of open) {
      if (tab.id === undefined || !isWebUrl(tab.url) || !this.needsBridge(tab.id)) continue;
      browser.scripting
        .executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['/content-scripts/bridge.js'], injectImmediately: true })
        .catch(() => {});
    }
  }

  private async restoreAfterRestart() {
    await this.ready;
    const hints = await restoreHintsStore.get();
    if (!hints.length) return;
    const sessions = new Set((await this.state.get()).sessions.map((s) => s.id));
    const tabs = await browser.tabs.query({});
    const used = new Set<number>();
    for (const hint of hints) {
      if (!sessions.has(hint.sessionId)) continue;
      const tab = tabs.find((t) => t.id !== undefined && !used.has(t.id) && (t.url ?? t.pendingUrl) === hint.url && t.index === hint.index)
        ?? tabs.find((t) => t.id !== undefined && !used.has(t.id) && (t.url ?? t.pendingUrl) === hint.url);
      if (!tab?.id) continue;
      used.add(tab.id);
      await this.setTab(tab.id, hint.sessionId);
      if (!tab.discarded) await browser.tabs.reload(tab.id);
    }
  }

  // ---------------------------------------------------------------- engine API

  async sync(state: AppState): Promise<void> {
    await this.ready;
    const live = new Set(state.sessions.map((s) => s.id));
    for (const [tabId, sid] of [...this.tabs]) {
      if (!live.has(sid)) {
        await this.setTab(tabId, null);
        await browser.tabs.reload(tabId).catch(() => {});
      }
    }
    const ruleKeys = await ruleKeysStore.get();
    for (const sid of Object.keys(ruleKeys)) if (sid !== MAPPING_KEY && !live.has(sid)) this.markDirty(sid);
    for (const sid of Object.keys(this.epochs)) {
      if (live.has(sid)) continue;
      delete this.epochs[sid];
      this.jars.delete(sid);
      await jarStore(sid).remove();
    }
    await epochsStore.set(this.epochs);
    // The clock rides in the rules' Server-Timing stamp, so a changed clock means new rules.
    for (const s of state.sessions) {
      const sig = `${s.timeZone ?? ''}|${s.timeOffset ?? 0}`;
      // Unknown after a service-worker restart: recompile once; the diff makes it free if unchanged.
      if (this.clocks.get(s.id) !== sig) this.markDirty(s.id);
      this.clocks.set(s.id, sig);
    }
    this.mappingDirty = true;
    await this.flush();
  }

  async getTabSession(tabId: number): Promise<string | null> {
    await this.ready;
    return this.tabs.get(tabId) ?? null;
  }

  async openInSession(sessionId: string, url?: string, active = true): Promise<void> {
    // With a URL to load, start from about:blank: navigating a background tab away from Chrome's
    // New Tab page swaps in a new tab (onReplaced), which would leave the session behind.
    const tab = await browser.tabs.create({ active, ...(url ? { url: 'about:blank' } : {}) });
    if (tab.id === undefined) return;
    await this.setTab(tab.id, sessionId);
    if (url) await browser.tabs.update(tab.id, { url });
  }

  /** Chrome swapped a tab's contents into a new tab id (New Tab page, prerender, Memory Saver). */
  async replaceTab(removedTabId: number, addedTabId: number): Promise<void> {
    await this.ready;
    if (this.suspect.has(removedTabId)) this.markSuspect([addedTabId]);
    const sid = this.tabs.get(removedTabId);
    if (!sid) return;
    this.tabs.delete(removedTabId);
    await this.setTab(addedTabId, sid);
  }

  async assignTab(tabId: number, sessionId: string | null): Promise<void> {
    await this.ready;
    if ((this.tabs.get(tabId) ?? null) === sessionId) return;
    await this.setTab(tabId, sessionId);
    const tab = await browser.tabs.get(tabId);
    if (isWebUrl(tab.url)) await browser.tabs.reload(tabId);
  }

  /** Switch page: put the sending tab in a session without reloading; the page navigates on. */
  async joinSession(tabId: number, sessionId: string): Promise<void> {
    await this.ready;
    if (!(await this.state.get()).sessions.some((s) => s.id === sessionId)) throw new Error('Unknown session');
    if (this.tabs.get(tabId) !== sessionId) await this.setTab(tabId, sessionId);
  }

  async clearSession(sessionId: string): Promise<void> {
    await this.ready;
    (await this.jar(sessionId)).clear();
    this.epochs[sessionId] = (this.epochs[sessionId] ?? 0) + 1;
    await epochsStore.set(this.epochs);
    this.jarChanged(sessionId);
    await this.flush();
    for (const [tabId, sid] of this.tabs) if (sid === sessionId) await browser.tabs.reload(tabId).catch(() => {});
  }

  async exportCookies(sessionId: string): Promise<PortableCookie[]> {
    return (await this.jar(sessionId)).exportPortable();
  }

  async importCookies(sessionId: string, cookies: PortableCookie[]): Promise<void> {
    (await this.jar(sessionId)).importPortable(cookies);
    this.jarChanged(sessionId);
    await this.flush();
  }

  // ---------------------------------------------------------------- page bridge

  /** Bootstrap data for a frame: its tab's session key and the JS-visible cookies for its URL. */
  async pageBootstrap(tabId: number | undefined, frameUrl: string | undefined, topUrl: string | undefined) {
    await this.ready;
    const sid = tabId === undefined ? undefined : this.tabs.get(tabId);
    if (!sid || !frameUrl || !isWebUrl(frameUrl)) return { sessionId: sid ? this.sessionKey(sid) : null, cookies: '' };
    const jar = await this.jar(sid);
    const context = sameSite(frameUrl, topUrl ?? frameUrl) ? 'strict' : 'none';
    return { sessionId: this.sessionKey(sid), cookies: jar.header(frameUrl, context, false) };
  }

  async pageSetCookie(tabId: number | undefined, frameUrl: string | undefined, cookie: string) {
    await this.ready;
    const sid = tabId === undefined ? undefined : this.tabs.get(tabId);
    if (!sid || !isWebUrl(frameUrl)) return;
    this.applyChange(sid, (await this.jar(sid)).apply(cookie, frameUrl, false));
  }

  // ---------------------------------------------------------------- internals

  private async setTab(tabId: number, sessionId: string | null) {
    const prev = this.tabs.get(tabId);
    if (sessionId) this.tabs.set(tabId, sessionId);
    else this.tabs.delete(tabId);
    // Before anything awaits: the tab may navigate as soon as this returns.
    this.listen(this.tabs.size > 0);
    // Once in a session, its sessionStorage may hold the session's cached decision for good.
    if (sessionId) this.markSuspect([tabId]);
    this.listenNav();
    await tabsStore.set(Object.fromEntries(this.tabs));
    if (prev) this.markDirty(prev);
    if (sessionId) this.markDirty(sessionId);
    await this.flush();
    await this.saveRestoreHints();
  }

  private async saveRestoreHints() {
    const tabs = await browser.tabs.query({});
    const hints = tabs.flatMap((t) => {
      const sid = t.id === undefined ? undefined : this.tabs.get(t.id);
      return sid && isWebUrl(t.url) ? [{ url: t.url, index: t.index, sessionId: sid }] : [];
    });
    await restoreHintsStore.set(hints);
  }

  private async jar(sessionId: string): Promise<SessionJar> {
    let jar = this.jars.get(sessionId);
    if (!jar) {
      jar = new SessionJar((await jarStore(sessionId).get()) ?? undefined);
      // Another caller may have loaded it while we awaited.
      jar = this.jars.get(sessionId) ?? jar;
      this.jars.set(sessionId, jar);
    }
    return jar;
  }

  /** Act on a cookie write: rebuild rules and tell pages only when something they see changed. */
  private applyChange(sessionId: string, change: CookieChange) {
    if (change.rules) this.jarChanged(sessionId, change.visible);
    else if (change.persist) this.scheduleSave(sessionId);
    if (change.expiry !== undefined && change.expiry < this.expiryAt) this.scheduleExpiryRecompile();
  }

  private jarChanged(sessionId: string, visible = true) {
    this.markStale(sessionId);
    this.markDirty(sessionId);
    if (visible) this.notifyPending.add(sessionId);
    void this.flush().then(() => this.scheduleNotify());
    this.scheduleSave(sessionId);
  }

  private scheduleSave(sessionId: string) {
    clearTimeout(this.saveTimers.get(sessionId));
    this.saveTimers.set(
      sessionId,
      setTimeout(() => {
        const jar = this.jars.get(sessionId);
        if (jar) void jarStore(sessionId).set(jar.serialize());
      }, 300),
    );
  }

  private markDirty(sessionId: string) {
    this.dirty.add(sessionId);
    // Tab membership feeds the mapping rules' excludedTabIds.
    this.mappingDirty = true;
  }

  private markStale(sessionId: string) {
    this.stale.set(sessionId, (this.stale.get(sessionId) ?? 0) + 1);
  }

  /** Recompile all dirty sessions in one atomic DNR update. Calls coalesce while one is in flight. */
  private flush(): Promise<void> {
    if (!this.compileScheduled) {
      this.compileScheduled = (this.queue = this.queue.then(async () => {
        this.compileScheduled = null;
        await this.compileDirty();
      })) as Promise<void>;
    }
    return this.compileScheduled;
  }

  private async compileDirty() {
    const sessions = [...this.dirty];
    this.dirty.clear();
    const mapping = this.mappingDirty;
    this.mappingDirty = false;
    if (!sessions.length && !mapping) return;
    const staleAtStart = new Map(sessions.map((sid) => [sid, this.stale.get(sid)]));

    const [ruleKeys, existing] = await Promise.all([ruleKeysStore.get(), dnr().getSessionRules()]);
    let nextId = Math.max(await nextRuleIdStore.get(), ...existing.map((r) => r.id + 1));
    const sessionsById = new Map((await this.state.get()).sessions.map((s) => [s.id, s]));
    const live = new Set(sessionsById.keys());
    const removeRuleIds: number[] = [];
    const addRules: Browser.declarativeNetRequest.Rule[] = [];
    /** Every rule each affected group should end up with, for the fallback below. */
    const wanted = new Map<string, { priority: number }[]>();

    const ours = new Set(sessions.flatMap((sid) => Object.values(ruleKeys[sid] ?? {})));
    const otherRegex = existing.filter((r) => r.condition.regexFilter && !ours.has(r.id)).length;
    const budget = Math.max(0, (dnr().MAX_NUMBER_OF_REGEX_RULES ?? 1000) - otherRegex - 10);

    // Only rules whose content changed are swapped; unchanged ones keep their ids.
    const update = (group: string, drafts: { priority: number }[]) => {
      wanted.set(group, drafts);
      const diff = diffRules(ruleKeys[group] ?? {}, drafts, nextId);
      nextId = diff.nextId;
      removeRuleIds.push(...diff.remove);
      addRules.push(...(diff.add as Browser.declarativeNetRequest.Rule[]));
      if (drafts.length) ruleKeys[group] = diff.keys;
      else delete ruleKeys[group];
    };

    for (const sid of sessions) {
      const tabIds = [...this.tabs].filter(([, s]) => s === sid).map(([t]) => t);
      if (!tabIds.length || !live.has(sid)) {
        update(sid, []);
        continue;
      }
      const session = sessionsById.get(sid)!;
      const time = { timeZone: session.timeZone, offset: session.timeOffset ?? 0 };
      const { rules, dropped } = compileSessionRules(this.sessionKey(sid), tabIds, await this.jar(sid), budget / sessions.length, time);
      if (dropped.length) console.warn(`[SessionStack] session ${sid}: rule budget exhausted, not sending cookies to`, dropped);
      update(sid, rules);
    }

    if (mapping) {
      const userRules = (await this.state.get()).rules
        .filter((r) => r.enabled && live.has(r.sessionId))
        .flatMap((r) => {
          const pattern = compilePattern(r.pattern);
          return pattern ? [{ pattern, sessionId: r.sessionId, priority: r.priority }] : [];
        });
      const bySession = new Map<string, number[]>();
      for (const [tabId, sid] of this.tabs) bySession.set(sid, [...(bySession.get(sid) ?? []), tabId]);
      const origin = browser.runtime.getURL('/').replace(/\/$/, '');
      update(MAPPING_KEY, compileMappingRules(userRules, bySession, origin));
    }

    if (removeRuleIds.length || addRules.length) {
      try {
        await dnr().updateSessionRules({ removeRuleIds, addRules });
      } catch (err) {
        console.error('[SessionStack] DNR update failed; leaving cookie-less base rules only', err);
        // Start the affected sessions over from their base rules alone.
        const fallbackRemove = existing.map((r) => r.id).filter((id) => ours.has(id) || removeRuleIds.includes(id));
        const fallbackAdd: Browser.declarativeNetRequest.Rule[] = [];
        for (const sid of sessions) {
          const base = (wanted.get(sid) ?? []).filter((r) => r.priority === 1);
          const diff = diffRules({}, base, nextId);
          nextId = diff.nextId;
          fallbackAdd.push(...(diff.add as Browser.declarativeNetRequest.Rule[]));
          if (base.length) ruleKeys[sid] = diff.keys;
          else delete ruleKeys[sid];
        }
        if (mapping) delete ruleKeys[MAPPING_KEY];
        await dnr().updateSessionRules({ removeRuleIds: fallbackRemove, addRules: fallbackAdd });
      }
    }
    await Promise.all([ruleKeysStore.set(ruleKeys), nextRuleIdStore.set(nextId)]);
    this.scheduleExpiryRecompile();

    for (const sid of sessions) {
      // Only once the rules include every change seen so far is a re-navigation worth it.
      if (this.stale.get(sid) !== staleAtStart.get(sid)) continue;
      this.stale.delete(sid);
      const raced = this.raced.get(sid);
      this.raced.delete(sid);
      const jar = await this.jar(sid);
      const latest = new Map((raced ?? []).map((nav) => [nav.tabId, nav]));
      for (const nav of latest.values()) {
        if (this.tabs.get(nav.tabId) !== sid) continue;
        const expected = new Set([jar.header(nav.url, 'strict'), jar.header(nav.url, 'lax')]);
        if (!expected.has(nav.sent)) void this.renavigate(nav);
      }
    }
  }

  /** Load a navigation again once it has committed, unless the user has moved on. */
  private async renavigate(nav: PendingNav) {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const tab = await browser.tabs.get(nav.tabId).catch(() => null);
      if (!tab) return;
      if (tab.url === nav.url) {
        await browser.tabs.update(nav.tabId, { url: nav.url }).catch(() => {});
        return;
      }
      // Still committing the raced navigation: wait. (pendingUrl isn't updated across redirects,
      // so it can't tell us where the load is heading.) Done loading elsewhere = user moved on.
      if (tab.status !== 'loading') return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Expired cookies must leave the compiled headers, so recompile at the next expiry. */
  private scheduleExpiryRecompile() {
    clearTimeout(this.expiryTimer);
    this.expiryAt = Infinity;
    let next: number | undefined;
    let sessions: string[] = [];
    for (const [sid, jar] of this.jars) {
      if (![...this.tabs.values()].includes(sid)) continue;
      const t = jar.nextExpiry();
      if (t === undefined) continue;
      if (next === undefined || t < next) [next, sessions] = [t, [sid]];
      else if (t === next) sessions.push(sid);
    }
    if (next === undefined) return;
    this.expiryAt = next;
    // Long timeouts don't survive service-worker shutdown; the next wake recompiles anyway.
    this.expiryTimer = setTimeout(() => {
      this.expiryAt = Infinity;
      sessions.forEach((s) => this.markDirty(s));
      void this.flush();
    }, Math.min(Math.max(next - Date.now(), 0) + 50, 2 ** 31 - 1));
  }

  /** Tell tabs about cookie changes, at most once per short window however many cookies changed. */
  private scheduleNotify() {
    if (this.notifyTimer !== undefined || !this.notifyPending.size) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = undefined;
      const sessions = new Set(this.notifyPending);
      this.notifyPending.clear();
      for (const [tabId, sid] of this.tabs) {
        if (sessions.has(sid)) browser.tabs.sendMessage(tabId, { type: 'cookiesChanged' }).catch(() => {});
      }
    }, 30);
  }
}

/** Same registrable domain ("site"), falling back to the host for localhost, IPs and special-use names. */
export function sameSite(a: string, b: string): boolean {
  try {
    const site = (u: string) => {
      const host = new URL(u).hostname;
      return getDomain(host, { allowPrivateDomains: true }) ?? host;
    };
    return site(a) === site(b);
  } catch {
    return false;
  }
}

function mergeChange(into: CookieChange, c: CookieChange) {
  into.rules ||= c.rules;
  into.visible ||= c.visible;
  into.persist ||= c.persist;
  if (c.expiry !== undefined) into.expiry = Math.min(into.expiry ?? Infinity, c.expiry);
}
