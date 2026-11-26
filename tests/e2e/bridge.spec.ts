import type { Worker } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * The isolated-world bridge is injected only where it's needed: session tabs, and tabs that
 * may hold a stale cached session (they were in one). Everything else runs without it.
 */

const draft = (id: string) => ({ id, name: id, tag: id.slice(0, 3).toUpperCase(), color: 'blue', createdAt: 0 });

async function countBootstraps(sw: Worker) {
  await sw.evaluate(() => {
    const g = globalThis as any;
    if (g.__boots !== undefined) return;
    g.__boots = 0;
    g.chrome.runtime.onMessage.addListener((m: { type?: string }) => {
      if (m?.type === 'pageBootstrap') g.__boots++;
    });
  });
  return () => sw.evaluate(() => (globalThis as any).__boots as number);
}

const tabIdOf = (sw: Worker, url: string) =>
  sw.evaluate(async (u) => (await (globalThis as any).chrome.tabs.query({})).find((t: { url: string }) => t.url === u)?.id as number, url);

test('normal tabs get no bridge; every frame of a session tab does', async ({ context, sw, api, nextTab, port }) => {
  const boots = await countBootstraps(sw);
  const url = `http://localhost:${port}/bench`;

  const normal = await context.newPage();
  await normal.goto(url);
  await normal.waitForTimeout(800);
  expect(await boots()).toBe(0);

  await api('saveSession', { session: draft('alice') });
  const s = await nextTab(() => api('openInSession', { sessionId: 'alice' }));
  await s.goto(url);
  // Top frame plus the bench page's five iframes.
  await expect.poll(boots).toBeGreaterThanOrEqual(6);
});

test('a tab that leaves a session still has its stale cached session repaired', async ({ context, sw, api, nextTab, port }) => {
  // Plain http: no Server-Timing, so the shim decides from the tab's cached session.
  const base = `http://app.stale.test:${port}`;
  await api('saveSession', { session: draft('alice') });
  const s = await nextTab(() => api('openInSession', { sessionId: 'alice' }));
  await s.goto(`${base}/login?u=alice`);
  await s.goto(`${base}/`);
  await expect(s.locator('#server')).toHaveText('sid=alice; ui=alice');
  await expect.poll(() => s.evaluate(() => document.cookie)).toBe('ui=alice');

  await api('assignTab', { tabId: await tabIdOf(sw, `${base}/`), sessionId: null });
  await expect(s.locator('#server')).toHaveText('');
  // Without the bridge the shim would keep showing alice's cookies from its cache.
  await expect.poll(() => s.evaluate(() => document.cookie)).toBe('');
  expect((await context.cookies()).filter((c) => c.domain.includes('stale.test'))).toEqual([]);
});

test('storage events reach normal tabs untouched, without exposing session keys', async ({ context, api, nextTab, port }) => {
  const url = `http://localhost:${port}/`;
  await api('saveSession', { session: draft('alice') });
  const s = await nextTab(() => api('openInSession', { sessionId: 'alice' }));
  await s.goto(url);
  await s.evaluate(() => localStorage.setItem('token', 'alice'));

  // Loads with alice's namespaced key in the area, so it gets the filtered view.
  const watcher = await context.newPage();
  await watcher.goto(url);
  await watcher.evaluate(() => {
    (window as any).events = [];
    addEventListener('storage', (e) => {
      (window as any).events.push({
        key: e.key,
        newValue: e.newValue,
        areaKeys: e.storageArea ? Object.keys(e.storageArea) : null,
        areaIsLocal: e.storageArea === localStorage,
      });
    });
  });

  await s.evaluate(() => localStorage.setItem('token', 'alice2'));
  const writer = await context.newPage();
  await writer.goto(url);
  await writer.evaluate(() => localStorage.setItem('plain', '1'));

  await expect.poll(() => watcher.evaluate(() => (window as any).events.length)).toBe(1);
  const [event] = await watcher.evaluate(() => (window as any).events);
  expect(event).toEqual({ key: 'plain', newValue: '1', areaKeys: ['plain'], areaIsLocal: true });
});
