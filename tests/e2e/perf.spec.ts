import { chromium, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * Measures what SessionStack costs a page: the same workloads with no extension, in a normal
 * tab, in a session tab, and in a session tab with a time zone and shift. Prints a table; only
 * the background-work counters are asserted, since timings vary between machines.
 */

type Result = Record<string, number>;

const draft = (id: string, extra: object = {}) => ({ id, name: id, tag: id.slice(0, 3).toUpperCase(), color: 'blue', createdAt: 0, ...extra });

/** Count DNR rebuilds and page bootstrap calls in the service worker. */
async function instrument(sw: Worker) {
  await sw.evaluate(() => {
    const g = globalThis as unknown as { __perf?: { dnr: number; boot: number }; chrome: any; browser?: any };
    if (g.__perf) return;
    g.__perf = { dnr: 0, boot: 0 };
    for (const ns of new Set([g.chrome, g.browser].filter(Boolean))) {
      const d = ns.declarativeNetRequest;
      const orig = d.updateSessionRules.bind(d);
      d.updateSessionRules = (...a: unknown[]) => (g.__perf!.dnr++, orig(...a));
    }
    g.chrome.runtime.onMessage.addListener((m: { type?: string }) => {
      if (m?.type === 'pageBootstrap') g.__perf!.boot++;
    });
  });
}
const counters = (sw: Worker) => sw.evaluate(() => ({ ...(globalThis as any).__perf }) as { dnr: number; boot: number });

async function measure(page: Page, url: string, sw?: Worker): Promise<Result> {
  // Best of three loads for the load time, then the workloads on the last one.
  let load = Infinity;
  for (let i = 0; i < 3; i++) {
    await page.goto(url);
    await page.waitForLoadState('load');
    load = Math.min(load, await page.evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).loadEventStart));
  }
  await page.waitForTimeout(300);
  const before = sw ? await counters(sw) : null;
  const res = (await page.evaluate(() => (window as any).runBench())) as Result;
  await page.waitForTimeout(500);
  const after = sw ? await counters(sw) : null;
  return {
    load: +load.toFixed(1),
    ...res,
    ...(before && after ? { 'dnr updates': after.dnr - before.dnr, bootstraps: after.boot - before.boot } : {}),
  };
}

test('perf: SessionStack overhead against no extension', async ({ context, sw, api, nextTab, port }) => {
  test.setTimeout(180_000);
  const url = `http://localhost:${port}/bench`;
  const results: Record<string, Result> = {};

  const plain: BrowserContext = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true });
  results['no extension'] = await measure(await plain.newPage(), url);
  await plain.close();

  await instrument(sw);
  results['normal tab'] = await measure(await context.newPage(), url, sw);

  await api('saveSession', { session: draft('plain') });
  const s = await nextTab(() => api('openInSession', { sessionId: 'plain' }));
  results['session tab'] = await measure(s, url, sw);

  await api('saveSession', { session: draft('zoned', { timeZone: 'America/New_York', timeOffset: 3_600_000 }) });
  const z = await nextTab(() => api('openInSession', { sessionId: 'zoned' }));
  results['session + time zone'] = await measure(z, url, sw);

  console.table(results);
  // Background work stays bounded however many cookies the page writes or re-receives: 100
  // identical Set-Cookie responses rebuild nothing, and 100 document.cookie writes coalesce
  // into a handful of rule updates and one cookie refresh per frame per burst.
  // (Before 0.5.1: 18 rule updates and 4,200 bootstrap round trips for this page.)
  for (const tab of ['session tab', 'session + time zone']) {
    expect(results[tab]!['dnr updates']).toBeLessThanOrEqual(10);
    expect(results[tab]!.bootstraps).toBeLessThanOrEqual(40);
  }
  expect(results['normal tab']!['dnr updates']).toBe(0);
  expect(results['normal tab']!.bootstraps).toBe(0);
});

/**
 * Share of main-thread CPU samples spent in SessionStack's own scripts while the page animates,
 * and the page's own time per frame. V8 books native work to the JS function that called it, so
 * with a session clock the page's own toLocaleTimeString() (formatted through the patch) counts
 * as extension time even though it is cheaper than native; µs per frame is the number that matters.
 */
async function extensionShare(page: Page): Promise<{ extension: number; total: number; usPerFrame: number }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
  await cdp.send('Profiler.start');
  const { usPerFrame } = (await page.evaluate(() => (window as any).animate(2000))) as { usPerFrame: number };
  const { profile } = await cdp.send('Profiler.stop');
  let extension = 0;
  let total = 0;
  for (const node of profile.nodes) {
    const hits = node.hitCount ?? 0;
    const name = node.callFrame.functionName;
    if (name === '(idle)' || name === '(program)') continue;
    total += hits;
    if (node.callFrame.url.startsWith('chrome-extension://')) extension += hits;
  }
  await cdp.detach();
  if (process.env.PERF_PROFILE) {
    const byFn = new Map<string, number>();
    for (const node of profile.nodes) {
      const k = `${node.callFrame.functionName || '(anon)'} ${node.callFrame.url.split('/').pop()}:${node.callFrame.lineNumber}:${node.callFrame.columnNumber}`;
      byFn.set(k, (byFn.get(k) ?? 0) + (node.hitCount ?? 0));
    }
    console.log([...byFn].sort((a, b) => b[1] - a[1]).slice(0, 12));
  }
  return { extension, total, usPerFrame };
}

test('perf: no SessionStack code runs while a normal tab animates', async ({ context, api, nextTab, port }) => {
  const url = `http://localhost:${port}/bench`;
  const plain = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true });
  const bare = await plain.newPage();
  await bare.goto(url);
  const none = await extensionShare(bare);
  await plain.close();
  const rows: Record<string, { 'µs per frame': number; 'extension samples': number; 'page samples': number; share: string }> = {};
  const row = ({ extension, total, usPerFrame }: { extension: number; total: number; usPerFrame: number }) => ({
    'µs per frame': usPerFrame,
    'extension samples': extension,
    'page samples': total,
    share: `${((extension / Math.max(total, 1)) * 100).toFixed(2)}%`,
  });

  rows['no extension'] = row(none);
  const normal = await context.newPage();
  await normal.goto(url);
  const n = await extensionShare(normal);
  rows['normal tab'] = row(n);

  await api('saveSession', { session: draft('anim') });
  const s = await nextTab(() => api('openInSession', { sessionId: 'anim' }));
  await s.goto(url);
  rows['session tab'] = row(await extensionShare(s));

  await api('saveSession', { session: draft('animz', { timeZone: 'Asia/Tokyo', timeOffset: 0 }) });
  const z = await nextTab(() => api('openInSession', { sessionId: 'animz' }));
  await z.goto(url);
  rows['session + time zone'] = row(await extensionShare(z));

  console.table(rows);
  expect(n.total).toBeGreaterThan(0);
  expect(n.extension).toBe(0);
});
