import { expect, test } from './fixtures';

const draft = (id: string, extra: object = {}) => ({ id, name: id, tag: id.slice(0, 3).toUpperCase(), color: 'blue', createdAt: 0, ...extra });
const isNative = () => Date.prototype.getHours.toString().includes('[native code]') && Date.name === 'Date' && Date.toString().includes('[native code]');
const zone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;

test('the clock patch is only installed where the session has a clock, from the first load on', async ({ context, api, nextTab, port }) => {
  const base = `http://localhost:${port}/`;

  const normal = await context.newPage();
  await normal.goto(base);
  expect(await normal.evaluate(isNative)).toBe(true);

  await api('saveSession', { session: draft('plain') });
  const plain = await nextTab(() => api('openInSession', { sessionId: 'plain' }));
  await plain.goto(base);
  expect(await plain.evaluate(isNative)).toBe(true);

  await api('saveSession', { session: draft('zoned', { timeZone: 'Asia/Tokyo', timeOffset: 0 }) });
  const zoned = await nextTab(() => api('openInSession', { sessionId: 'zoned' }));
  await zoned.goto(base);
  // Decided from the response's Server-Timing stamp, before any page script ran.
  expect(await zoned.evaluate(isNative)).toBe(false);
  expect(await zoned.evaluate(zone)).toBe('Asia/Tokyo');

  // A changed clock reaches the open page live, and the next load from the rules.
  await api('saveSession', { session: draft('zoned', { timeZone: 'Europe/Paris', timeOffset: 0 }) });
  await expect.poll(() => zoned.evaluate(zone)).toBe('Europe/Paris');
  await zoned.reload();
  expect(await zoned.evaluate(zone)).toBe('Europe/Paris');

  // Turning a clock on for an open session installs it live.
  await api('saveSession', { session: draft('plain', { timeOffset: 86_400_000 }) });
  await expect.poll(() => plain.evaluate(() => Math.round((Date.now() - performance.timeOrigin - performance.now()) / 3_600_000))).toBe(24);
});

test('the [tag] title prefix survives pages that replace or rewrite their title', async ({ api, nextTab, port }) => {
  await api('saveSession', { session: draft('alice') });
  const page = await nextTab(() => api('openInSession', { sessionId: 'alice' }));
  await page.goto(`http://localhost:${port}/`);
  await expect(page).toHaveTitle('[ALI] Test');

  // A single-page app swaps the <title> element (react-helmet and friends).
  await page.evaluate(() => {
    document.querySelector('title')!.remove();
    const t = document.createElement('title');
    t.textContent = 'Inbox';
    document.head.append(t);
  });
  await expect(page).toHaveTitle('[ALI] Inbox');

  await page.evaluate(() => (document.title = 'Settings'));
  await expect(page).toHaveTitle('[ALI] Settings');

  await page.evaluate(() => (document.querySelector('title')!.firstChild!.nodeValue = 'Profile'));
  await expect(page).toHaveTitle('[ALI] Profile');

  // A page whose head loses its title and gets one later.
  await page.evaluate(() => document.querySelector('title')!.remove());
  await page.evaluate(() => (document.title = 'Back'));
  await expect(page).toHaveTitle('[ALI] Back');
});
