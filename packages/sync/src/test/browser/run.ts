// The feed engine in a real browser: a SharedWorker with the wasm engine, a feed over HTTP, and the data in OPFS. Closing
// the browser and opening it again over the same profile is a restart. Not part of `bun test`, because it needs a browser.
// Run: cd packages/sync && bun run test:browser   (first `bun run build:wasm` in packages/native)
// In another browser: BROWSER=firefox or BROWSER=webkit, after `bunx playwright install` with that name.
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type BrowserContext, chromium, firefox, type Page, webkit } from '@playwright/test';

import type { FeedMessage } from '../../feed/messages.js';
import { userDirectory } from '../../feed/saved.js';
import type { Seen, Tab } from './tab.js';

const WASM = fileURLToPath(import.meta.resolve('@lenke/native/lenke_engine.wasm'));

// ------------------------------------------------------------------- the server ---

/** One user's data on the server. */
class Account {
  titles = new Map([1, 2, 3].map((i) => [`t${i}`, `task ${i}`]));
  position = 1;
  log: FeedMessage[] = [];
  copies = 0;
  feeds = new Set<(message: FeedMessage) => void>();
  /** Accept no feed, as when the server cannot be reached. */
  down = false;
  /** Keep feeds open and send nothing on them. */
  silent = false;
  /** Calls wait for this before they are answered. */
  gate: Promise<void> = Promise.resolve();

  element(id: string) {
    return {
      type: 'node' as const,
      id,
      labels: ['Task'],
      properties: { id, title: this.titles.get(id) },
    };
  }

  send(message: FeedMessage): void {
    if (!this.silent) {
      this.feeds.forEach((feed) => feed(message));
    }
  }

  rename(id: string, title: string): number {
    this.titles.set(id, title);
    this.position += 1;
    const message = {
      position: this.position,
      changes: [{ op: 'put' as const, ...this.element(id) }],
    };
    this.log.push(message);
    this.send(message);

    return this.position;
  }
}

const accounts = new Map<string, Account>();
const account = (user: string): Account => {
  const found = accounts.get(user) ?? new Account();
  accounts.set(user, found);

  return found;
};

const bundle = async (file: string): Promise<string> => {
  const { outputs } = await Bun.build({
    entrypoints: [new URL(file, import.meta.url).pathname],
    target: 'browser',
  });

  return outputs[0].text();
};
const [workerCode, tabCode] = await Promise.all(['./worker.ts', './tab.ts'].map(bundle));
const js = (code: string): Response =>
  new Response(code, { headers: { 'content-type': 'text/javascript' } });
const encoder = new TextEncoder();

const feed = (mine: Account, after: number): Response => {
  let push: ((message: FeedMessage) => void) | undefined;
  const stop = (): void => {
    if (push) {
      mine.feeds.delete(push);
    }
  };

  return new Response(
    new ReadableStream({
      start: (controller) => {
        push = (message) => controller.enqueue(encoder.encode(`${JSON.stringify(message)}\n`));

        if (!mine.silent) {
          mine.log.filter((m) => 'position' in m && m.position > after).forEach(push);
          push({ position: mine.position, changes: [] });
        }

        mine.feeds.add(push);
      },
      cancel: stop,
    }),
  );
};

const server = Bun.serve({
  port: 0,
  idleTimeout: 0,
  fetch: async (request) => {
    const url = new URL(request.url);
    const mine = account(url.searchParams.get('user') ?? '');

    switch (url.pathname) {
      case '/worker.js':
        return js(workerCode);
      case '/tab.js':
        return js(tabCode);
      case '/wasm':
        return new Response(Bun.file(WASM), { headers: { 'content-type': 'application/wasm' } });
      case '/copy': {
        mine.copies += 1;
        const labels = ['Note'];
        const elements = [
          ...[...mine.titles.keys()].map((id) => mine.element(id)),
          { type: 'node', id: 'n1', labels, properties: { id: 'n1', text: 'hello' } },
          // More than is written to a file at a time.
          { type: 'node', id: 'n2', labels, properties: { id: 'n2', text: 'long '.repeat(1e6) } },
          { type: 'edge', id: 'e1', from: 't1', to: 'n1', labels: ['HAS'], properties: {} },
        ];

        return new Response(
          `${JSON.stringify({ elements })}\n${JSON.stringify({ position: mine.position })}\n`,
        );
      }
      case '/feed':
        return mine.down
          ? new Response('down', { status: 503 })
          : feed(mine, Number(url.searchParams.get('after')));
      case '/rename': {
        const { id, title } = (await request.json()) as { id: string; title: string };
        const position = mine.rename(id, title);
        await mine.gate;

        return Response.json({ position });
      }
      default:
        return new Response('<script type="module" src="/tab.js"></script>', {
          headers: { 'content-type': 'text/html' },
        });
    }
  },
});
const heartbeat = setInterval(() => {
  accounts.forEach((mine) => mine.send({ position: mine.position, changes: [] }));
}, 400);

// ------------------------------------------------------------------ the browser ---

const profile = await mkdtemp(join(tmpdir(), 'lenke-browser-'));
let browser: BrowserContext;
const kind = { chromium, firefox, webkit }[process.env.BROWSER ?? 'chromium'];
assert.ok(kind, 'BROWSER is chromium, firefox or webkit');

const launch = async (): Promise<void> => {
  browser = await kind.launchPersistentContext(profile);
};

const open = async (user: string, key = 1): Promise<Page> => {
  const page = await browser.newPage();
  page.on('pageerror', (error) => console.error('page:', error.message));
  await page.goto(`${server.url.href}?user=${user}&key=${key}`);
  await page.waitForFunction(() => 'tab' in globalThis);

  return page;
};

const seen = (page: Page): Promise<Seen> =>
  page.evaluate(() => (globalThis as unknown as { tab: Tab }).tab.seen());

const rename = (page: Page, id: string, title: string) =>
  page.evaluate(([i, t]) => (globalThis as unknown as { tab: Tab }).tab.rename(i, t), [id, title]);

const notes = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { tab: Tab }).tab.notes());

/** Wait until `get` gives what is expected. */
const until = async <T>(what: string, get: () => T | Promise<T>, expected: T): Promise<void> => {
  const end = Date.now() + 10_000;
  let last: T | undefined;

  while (Date.now() < end) {
    last = await get();

    if (Bun.deepEquals(last, expected)) {
      return;
    }

    await Bun.sleep(20);
  }

  assert.deepEqual(last, expected, what);
};

/** Fails if the worker replaces a file at that moment. */
const readFiles = (page: Page): Promise<Record<string, string>> =>
  page.evaluate(async () => {
    type Entries = { entries: () => AsyncIterable<[string, FileSystemHandle]> };
    const found: Record<string, string> = {};
    const walk = async (path: string, dir: FileSystemDirectoryHandle): Promise<void> => {
      for await (const [name, handle] of (dir as unknown as Entries).entries()) {
        if (handle.kind === 'directory') {
          await walk(`${path}${name}/`, handle as FileSystemDirectoryHandle);
        } else {
          const file = await (handle as FileSystemFileHandle).getFile();
          found[path + name] = new TextDecoder('latin1').decode(await file.arrayBuffer());
        }
      }
    };
    await walk('', await navigator.storage.getDirectory());

    return found;
  });

/** The files of all users, with their contents as text. */
const files = async (page: Page): Promise<Record<string, string>> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await readFiles(page);
    } catch (error) {
      if (attempt === 10) {
        throw error;
      }

      await Bun.sleep(20);
    }
  }
};

/** Wait for a save that began after now. */
const nextSave = async (page: Page, act: () => unknown): Promise<void> => {
  const before = JSON.stringify(await files(page));
  await act();
  // Reading a file while it is replaced can fail, which `createSavedCopy` allows for and this does not.
  const now = (): Promise<string> => files(page).then(JSON.stringify, () => before);
  await until('saved', async () => (await now()) !== before, true);
};

const online = (...titles: string[]): Seen => ({ titles, complete: true, connected: true });
const offline = (...titles: string[]): Seen => ({ titles, complete: true, connected: false });

const scenarios: [string, () => Promise<void>][] = [
  [
    'a first start takes a full copy, and two tabs share it',
    async () => {
      const [one, two] = [await open('ann'), await open('ann')];
      await until('one', () => seen(one), online('task 1', 'task 2', 'task 3'));
      await until('two', () => seen(two), online('task 1', 'task 2', 'task 3'));
      assert.equal(account('ann').copies, 1);
      await nextSave(one, async () => assert.deepEqual(await rename(one, 't1', 'x'), { ok: true }));
      await until('two sees it', () => seen(two), online('x', 'task 2', 'task 3'));
    },
  ],
  [
    'the file is in the directory of its user, and is not readable',
    async () => {
      const [, page] = browser.pages();
      const found = Object.entries(await files(page));
      const dir = `lenke/${await userDirectory('ann')}`;
      // The rename changed one element, so the save after it did not write everything again.
      assert.deepEqual(found.map(([path]) => path).sort(), [
        `${dir}/changes.lnkc`,
        `${dir}/data.lnkc`,
      ]);

      for (const [, text] of found) {
        assert.equal(text.slice(0, 4), 'LNKC');
        assert.ok(!text.includes('task') && !text.includes('position'));
      }
    },
  ],
  [
    'after a restart the data is there before the server is, and only what was missed is fetched',
    async () => {
      await browser.close();
      account('ann').down = true;
      account('ann').rename('t2', 'while closed');
      await launch();
      const page = await open('ann');
      await until('from disk', () => seen(page), offline('x', 'task 2', 'task 3'));
      assert.deepEqual(await notes(page), [{ task: 't1', text: 'hello' }]);
      const refused = await rename(page, 't1', 'y');
      assert.equal(refused.ok ? '' : refused.error.code, 'E_OFFLINE');
      await nextSave(page, async () => {
        account('ann').down = false;
        await until('caught up', () => seen(page), online('x', 'while closed', 'task 3'));
      });
      assert.equal(account('ann').copies, 1);
    },
  ],
  [
    'a restart during a call: the guess is gone, and the feed brings the change',
    async () => {
      const mine = account('ann');
      const [, page] = browser.pages();
      const { promise, resolve: release } = Promise.withResolvers<void>();
      mine.gate = promise;
      mine.silent = true; // the server does it, but nobody hears
      void rename(page, 't3', 'guess').catch(() => {});
      await until('shown', async () => (await seen(page)).titles[2], 'guess');
      await until('done by the server', () => mine.titles.get('t3'), 'guess');
      await browser.close();
      mine.silent = false;
      mine.down = true;
      release();
      await launch();
      const again = await open('ann');
      await until('no guess on disk', () => seen(again), offline('x', 'while closed', 'task 3'));
      mine.down = false;
      await until('real now', () => seen(again), online('x', 'while closed', 'guess'));
      assert.equal(mine.copies, 1);
    },
  ],
  [
    'a connection that dies silently is noticed and replaced',
    async () => {
      const mine = account('ann');
      const [, page] = browser.pages();
      mine.silent = true;
      mine.rename('t1', 'unheard');
      await until('noticed', async () => (await seen(page)).connected, false);
      mine.silent = false;
      await until('replaced', () => seen(page), online('unheard', 'while closed', 'guess'));
    },
  ],
  [
    'two users in two tabs see their own data and have their own files',
    async () => {
      const [, ann] = browser.pages();
      account('bob').rename('t1', "bob's");
      let bob!: Page;
      await nextSave(ann, async () => {
        bob = await open('bob', 2);
      });
      await until('bob', () => seen(bob), online("bob's", 'task 2', 'task 3'));
      assert.deepEqual(await rename(bob, 't2', "bob's too"), { ok: true });
      await until('bob', () => seen(bob), online("bob's", "bob's too", 'task 3'));
      assert.deepEqual(await seen(ann), online('unheard', 'while closed', 'guess'));
      const both = await Promise.all(['ann', 'bob'].map(userDirectory));
      await until(
        'the files',
        async () => Object.keys(await files(ann).catch(() => ({}))).sort(),
        both.flatMap((dir) => [`lenke/${dir}/changes.lnkc`, `lenke/${dir}/data.lnkc`]).sort(),
      );
    },
  ],
  [
    'when the tab that runs the worker crashes, the others continue with a new worker',
    async () => {
      if (kind !== chromium) {
        return; // the others have no page that crashes on request
      }

      await browser.close();
      await launch();
      const first = await open('ann');
      await until('first', () => seen(first), online('unheard', 'while closed', 'guess'));
      const second = await open('ann');
      await until('second', () => seen(second), online('unheard', 'while closed', 'guess'));
      await first.goto('chrome://crash').catch(() => {});
      account('ann').rename('t3', 'after the crash');
      await until(
        'new worker',
        () => seen(second),
        online('unheard', 'while closed', 'after the crash'),
      );
      assert.deepEqual(await rename(second, 't3', 'guess'), { ok: true });
      assert.equal(account('ann').copies, 1);
    },
  ],
  [
    'with another key the file is no use: a full copy, and then it is replaced',
    async () => {
      await browser.close();
      await launch();
      const page = await open('ann', 9);
      await until('loaded', () => seen(page), online('unheard', 'while closed', 'guess'));
      assert.equal(account('ann').copies, 2);
    },
  ],
];

let failed = false;

try {
  await launch();

  for (const [name, run] of scenarios) {
    const from = performance.now();
    await run();
    console.log(`(pass) ${name} [${(performance.now() - from).toFixed(0)}ms]`);
  }
} catch (error) {
  failed = true;
  console.error('(fail)', error);
} finally {
  await browser!.close();
  clearInterval(heartbeat);
  await server.stop(true);
  await rm(profile, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
