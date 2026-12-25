import { chromium, expect, type Page, test } from '@playwright/test';

// The durable path, in a real browser: with a key, the snapshot and the write
// journal are sealed and written to OPFS from inside the SharedWorker, so a
// write made offline survives every tab closing (the worker exits) and reaches
// the server on the next visit. The demo is keyless by default, where none of
// this happens; the page's `demoKey` / `demoServer` params are its test hook.
//
// Each session is a separate launch over one profile directory: closing the
// context ends the browser, which is the surest way to know the worker is gone,
// and the profile keeps OPFS between launches.

const BASE = 'http://localhost:5199/';
const KEY = '5c'.repeat(32); // a throwaway AES-256 key, hex
const DEAD_SERVER = 'ws://localhost:9'; // nothing listens: the worker is offline
const STATUSES = ['healthy', 'degraded', 'down'];

const keyed = (server?: string): string =>
  `${BASE}?demoKey=${KEY}${server ? `&demoServer=${encodeURIComponent(server)}` : ''}`;

// OPFS file name → lastModified, read from the page (same origin as the worker).
const opfsFiles = (page: Page): Promise<Record<string, number>> =>
  page.evaluate(async () => {
    const out: Record<string, number> = {};
    const root = (await navigator.storage.getDirectory()) as unknown as AsyncIterable<
      [string, FileSystemFileHandle]
    > & { entries: () => AsyncIterable<[string, FileSystemFileHandle]> };

    for await (const [name, handle] of root.entries()) {
      out[name] = (await handle.getFile()).lastModified;
    }

    return out;
  });

const rowFor = (page: Page, sid: string) =>
  page
    .locator('table tbody tr')
    .filter({ has: page.getByRole('cell', { name: sid, exact: true }) })
    .locator('select');

test('with a key, an offline write survives the worker exiting and reaches the server', async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const profile = testInfo.outputPath('profile');
  const launch = () => chromium.launchPersistentContext(profile);

  // Session 1, online: the first cluster loads, and a snapshot taken after that
  // load lands in OPFS (sealed; the worker refuses to write plaintext there).
  let ctx = await launch();
  let page = await ctx.newPage();
  await page.goto(keyed());
  await expect(page.locator('table tbody tr').first()).toBeVisible();
  const loadedAt = Date.now();
  await expect
    .poll(async () => (await opfsFiles(page))['service-map.lnks'] ?? 0, { timeout: 15_000 })
    .toBeGreaterThan(loadedAt);
  await ctx.close();

  // Session 2, offline: the map comes back from the snapshot alone, and a status
  // change is queued for a server that is not there. Wait for its journal entry.
  ctx = await launch();
  page = await ctx.newPage();
  await page.goto(keyed(DEAD_SERVER));
  const last = page.locator('table tbody tr').last();
  await expect(last.locator('select')).toBeVisible();
  const sid = (await last.locator('td').first().textContent())!.trim();
  const before = await last.locator('select').inputValue();
  const next = STATUSES.find((s) => s !== before)!;
  await last.locator('select').selectOption(next);
  await expect
    .poll(async () =>
      Object.keys(await opfsFiles(page)).some((n) => n.startsWith('service-map.journal-')),
    )
    .toBe(true);
  await ctx.close(); // every tab gone: the worker and its memory with it

  // Session 3, online: the write is still in the graph, and it drains upstream.
  ctx = await launch();
  page = await ctx.newPage();
  await page.goto(keyed());
  await expect(rowFor(page, sid)).toHaveValue(next);
  await expect(page.getByText('connected · 0 unsynced change(s)')).toBeVisible({
    timeout: 15_000,
  });
  await ctx.close();

  // The server has it: a fresh keyless context boots cold and loads from it.
  const fresh = await browser.newContext();
  const check = await fresh.newPage();
  await check.goto(BASE);
  await expect(rowFor(check, sid)).toHaveValue(next, { timeout: 15_000 });
  await fresh.close();
});
