import { chromium, expect, type Page, test } from '@playwright/test';

// The durable path, in a real browser: with a key, the confirmed data is sealed
// and kept in OPFS from inside the SharedWorker, so the next visit starts from it
// even with no server, read-only until the server is back. The demo has no key by
// default; the page's `demoKey` / `demoServer` params are its test hook.
//
// Each session is a separate launch over one profile directory: closing the
// context ends the browser, which is the surest way to know the worker is gone,
// and the profile keeps OPFS between launches.

const BASE = 'http://localhost:5199/';
const KEY = '5c'.repeat(32); // a throwaway AES-256 key, hex
const DEAD_SERVER = 'http://localhost:9'; // nothing listens: the worker is offline

const keyed = (server?: string): string =>
  `${BASE}?demoKey=${KEY}${server ? `&demoServer=${encodeURIComponent(server)}` : ''}`;

const rows = (page: Page) => page.locator('table tbody tr');

/** Whether the user's directory in OPFS has a finished file. */
const isSaved = (page: Page): Promise<boolean> =>
  page.evaluate(async () => {
    type Entries = { values: () => AsyncIterable<FileSystemHandle> };
    const root = await navigator.storage.getDirectory();

    try {
      const all = (await root.getDirectoryHandle('lenke')) as unknown as Entries;

      for await (const user of all.values()) {
        const file = await (user as FileSystemDirectoryHandle).getFileHandle('data.lnkc');

        if ((await file.getFile()).size > 0) {
          return true;
        }
      }
    } catch {
      // not there yet
    }

    return false;
  });

test('with a key, the next visit starts from OPFS without a server, read-only', async ({
  browserName: _,
}, testInfo) => {
  test.setTimeout(120_000);
  const profile = testInfo.outputPath('profile');
  const launch = () => chromium.launchPersistentContext(profile);

  // Session 1, online: the full copy arrives and is saved.
  let ctx = await launch();
  let page = await ctx.newPage();
  await page.goto(keyed());
  await expect(rows(page).first()).toBeVisible();
  const count = await rows(page).count();
  await expect.poll(() => isSaved(page), { timeout: 15_000 }).toBe(true);
  await ctx.close();

  // Session 2, no server: the map is there, and nothing can be changed.
  ctx = await launch();
  page = await ctx.newPage();
  await page.goto(keyed(DEAD_SERVER));
  await expect(rows(page)).toHaveCount(count);
  await expect(page.getByText('not connected')).toBeVisible();
  await expect(rows(page).first().locator('select')).toBeDisabled();
  await ctx.close();

  // Session 3, online again: it starts from the same file, connects, and can write.
  ctx = await launch();
  page = await ctx.newPage();
  await page.goto(keyed());
  const select = rows(page).last().locator('select');
  await expect(select).toBeEnabled();
  const next = (await select.inputValue()) === 'down' ? 'healthy' : 'down';
  await select.selectOption(next);
  await expect(page.getByText('connected · 0 unconfirmed change(s)')).toBeVisible();
  await expect(select).toHaveValue(next);
  await ctx.close();
});

test('a change the server refuses is taken back, and the page says so', async ({ page }) => {
  await page.goto('/');
  const select = page.locator('table tbody tr').first().locator('select');
  await expect(select).toBeEnabled();
  const before = await select.inputValue();

  // An option the server does not know.
  await select.evaluate((node: HTMLSelectElement) => {
    node.add(new Option('on fire', 'on fire'));
  });
  await select.selectOption('on fire');
  await expect(page.getByText('was not saved')).toBeVisible();
  await expect(select).toHaveValue(before);
});
