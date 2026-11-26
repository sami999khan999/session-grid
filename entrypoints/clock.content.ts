import { TIMING_NAME, parseTiming } from '../src/engines/chromium/dnr';
import { EV_TIME, TIME_KEY, installClock, type TimeConfig } from '../src/page/time';

/**
 * Page-world clock for session tabs: applies the session's time zone and time shift to Date and
 * Intl. The config comes synchronously from the response's Server-Timing stamp (else the parent
 * frame, else this tab's last one); the bridge pushes live changes. Without a clock nothing is
 * patched.
 */
export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_start',
  world: 'MAIN',
  allFrames: true,
  matchAboutBlank: true,
  exclude: ['firefox'],
  main() {
    const store = (() => {
      try {
        return window.sessionStorage;
      } catch {
        return null;
      }
    })();
    const active = (c: TimeConfig) => !!c.timeZone || !!c.offset;
    let config: TimeConfig = { offset: 0 };
    let decided = false;
    // 1. This response's Server-Timing stamp: present on every load in a session tab.
    try {
      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      const timing = nav?.serverTiming?.find((e) => e.name === TIMING_NAME);
      const parsed = timing && parseTiming(timing.description);
      if (parsed) {
        config = parsed.time ?? { offset: 0 };
        decided = true;
      }
    } catch {}
    // 2. Frames without one (about:blank, srcdoc) inherit the parent's clock when they can see it.
    if (!decided && window !== window.parent) {
      try {
        const parent = (window.parent as unknown as Record<symbol, () => TimeConfig>)[Symbol.for('sessionstack.clock')];
        if (parent) {
          config = parent();
          decided = true;
        }
      } catch {}
    }
    // 3. No stamp (cached response, plain reload): what this tab last saw.
    if (!decided) {
      try {
        const cached = store?.getItem(TIME_KEY);
        if (cached) config = JSON.parse(cached) as TimeConfig;
      } catch {}
    }
    Object.defineProperty(window, Symbol.for('sessionstack.clock'), { value: () => config });

    // Date and Intl stay native unless this tab's session has a clock: zero cost everywhere else.
    let installed = false;
    const install = () => {
      if (installed || !active(config)) return;
      installed = true;
      installClock(() => config);
    };

    document.addEventListener(EV_TIME, (e) => {
      try {
        config = JSON.parse(String((e as CustomEvent).detail)) as TimeConfig;
        if (active(config)) store?.setItem(TIME_KEY, JSON.stringify(config));
        else store?.removeItem(TIME_KEY);
        install();
      } catch {}
    });

    install();
  },
});
