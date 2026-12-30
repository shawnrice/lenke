// Many tabs in a real browser, on one SharedWorker, while the server keeps changing the data: tabs open, close, crash and
// switch queries, calls succeed and fail, and connections drop. When the server pauses, each tab must show exactly what the
// server has. Then the browser is started again over the same files. It also says how long a small query waited meanwhile.
// Run: cd packages/sync && bun run test:stress   (first `bun run build:wasm` in packages/native)
// Chromium tabs crash here for real. Where that writes core dumps, `prlimit --core=1:1 bun run test:stress` prevents them.
// BROWSER=firefox, TABS=30, NODES=20000, RATE=100 (changes a second), PHASES=5, SECONDS=6 (of each), SEED=1
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type BrowserContext, chromium, firefox, type Page, webkit } from '@playwright/test';

import type { FeedChange, FeedMessage } from '../../feed/messages.js';
import { asSet, type Model, QUERIES, type Run, type Spec, type Task } from './stress-queries.js';
import type { StressTab } from './stress-tab.js';

const { env } = process;
const setting = (name: string, usual: number): number => Number(env[name] ?? usual);
const TABS = setting('TABS', 30);
const NODES = setting('NODES', 20_000);
const RATE = setting('RATE', 100);
const PHASES = setting('PHASES', 5);
const SECONDS = setting('SECONDS', 6);
const PROJECTS = 40;
const PEOPLE = 30;
const STATUS = ['todo', 'doing', 'review', 'done', 'done'];
const RUN_STATUS = ['queued', 'running', 'failed', 'passed', 'passed', 'passed'];

let state = Math.imul(setting('SEED', 1) + 1, 2654435761) >>> 0 || 1;

const below = (n: number): number => {
  // xorshift32
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  state >>>= 0;

  return Math.floor((state / 2 ** 32) * n);
};

const pick = <T>(from: readonly T[]): T => from[below(from.length)];

// ------------------------------------------------------------------- the server ---

const model: Model = { tasks: new Map(), runs: new Map() };
let position = 1;
let made = 0;
const log: { position: number; changes: FeedChange[] }[] = [];
const feeds = new Set<ReadableStreamDefaultController<Uint8Array>>();
const encoder = new TextEncoder();
const line = (value: unknown): Uint8Array => encoder.encode(`${JSON.stringify(value)}\n`);

const node = (id: string, label: string, properties: object) =>
  ({ type: 'node', id, labels: [label], properties: { id, ...properties } }) as const;
const edge = (id: string, type: string, from: string, to: string) =>
  ({ type: 'edge', id, from, to, labels: [type], properties: {} }) as const;
const taskElements = ({ id, title, status, project, person }: Task) => [
  node(id, 'Task', { title, status }),
  edge(`${id}-in`, 'IN_PROJ', id, project),
  edge(`${id}-by`, 'ASSIGNED', id, person),
];
const runElements = ({ id, task, status, progress }: Run) => [
  node(id, 'Run', { status, progress }),
  edge(`${id}-of`, 'OF', id, task),
];

const newTask = (): Task => {
  made += 1;

  return {
    id: `t${made}`,
    title: `task ${made}`,
    status: pick(STATUS),
    project: `p${below(PROJECTS)}`,
    person: `u${below(PEOPLE)}`,
  };
};

const newRun = (task: string): Run => {
  made += 1;
  const id = `r${String(made).padStart(8, '0')}`;

  return { id, task, status: pick(RUN_STATUS), progress: below(100) };
};

for (let i = 0; i < NODES * 0.6; i += 1) {
  const task = newTask();
  model.tasks.set(task.id, task);
}

const ids = [...model.tasks.keys()];

for (let i = 0; i < NODES * 0.4; i += 1) {
  const run = newRun(pick(ids));
  model.runs.set(run.id, run);
}

/** The few that everyone looks at, so that most changes are seen by someone. */
const HOT = Array.from({ length: 40 }, () => pick(ids));
const someTask = (): Task | undefined =>
  model.tasks.get(below(2) ? pick(HOT) : `t${below(made) + 1}`);
const runIds = [...model.runs.keys()];
const someRun = (): Run | undefined => model.runs.get(pick(runIds));

const send = (changes: FeedChange[]): number => {
  position += 1;
  const message = { position, changes };
  log.push(message);
  feeds.forEach((feed) => feed.enqueue(line(message)));

  return position;
};

const merge = (id: string, properties: object): FeedChange => ({
  op: 'merge',
  type: 'node',
  id,
  properties: properties as Record<string, unknown>,
});
const put = (elements: readonly object[]): FeedChange[] =>
  elements.map((element) => ({ op: 'put', ...element }) as FeedChange);

/** One change to the data, and what the feed says of it. */
const change = (): FeedChange[] => {
  const what = below(100);
  const task = someTask();
  const run = someRun();

  if (what < 4) {
    const added = newTask();
    model.tasks.set(added.id, added);

    return put(taskElements(added));
  }

  if (what < 14 && task) {
    const added = newRun(task.id);
    model.runs.set(added.id, added);
    runIds.push(added.id);

    return put(runElements(added));
  }

  if (what < 40 && run) {
    run.progress = below(100);
    run.status = below(4) ? run.status : pick(RUN_STATUS);

    return [merge(run.id, { progress: run.progress, status: run.status })];
  }

  if (what < 44 && run) {
    model.runs.delete(run.id);

    return [{ op: 'delete', type: 'node', id: run.id }];
  }

  if (!task) {
    return [];
  }

  if (what < 50) {
    task.project = `p${below(PROJECTS)}`;

    return put([taskElements(task)[1]]);
  }

  if (what < 54) {
    task.person = `u${below(PEOPLE)}`;

    return put([taskElements(task)[2]]);
  }

  if (what < 56) {
    model.tasks.delete(task.id);

    for (const other of model.runs.values()) {
      if (other.task === task.id) {
        other.task = '';
      }
    }

    return [{ op: 'delete', type: 'node', id: task.id }];
  }

  task.status = pick(STATUS);

  return [merge(task.id, { status: task.status })];
};

const bundle = async (file: string): Promise<string> => {
  const { outputs } = await Bun.build({
    entrypoints: [new URL(file, import.meta.url).pathname],
    target: 'browser',
  });

  return outputs[0].text();
};
const [workerCode, tabCode] = await Promise.all(
  ['./stress-worker.ts', './stress-tab.ts'].map(bundle),
);
const js = (code: string): Response =>
  new Response(code, { headers: { 'content-type': 'text/javascript' } });
const WASM = fileURLToPath(import.meta.resolve('@lenke/native/lenke_engine.wasm'));
let copies = 0;
let serving = 0;
let workers = 0;

const server = Bun.serve({
  port: 0,
  idleTimeout: 0,
  fetch: async (request) => {
    const url = new URL(request.url);

    switch (url.pathname) {
      case '/worker.js':
        workers += 1;

        return js(workerCode);
      case '/tab.js':
        return js(tabCode);
      case '/wasm':
        return new Response(Bun.file(WASM), { headers: { 'content-type': 'application/wasm' } });
      case '/serving':
        serving = Number(url.searchParams.get('tabs'));

        return new Response();
      case '/copy': {
        copies += 1;
        const elements = [
          ...Array.from({ length: PROJECTS }, (_, i) => node(`p${i}`, 'Proj', {})),
          ...Array.from({ length: PEOPLE }, (_, i) => node(`u${i}`, 'Person', {})),
          ...[...model.tasks.values()].flatMap(taskElements),
          ...[...model.runs.values()].flatMap((run) => runElements(run).slice(0, run.task ? 2 : 1)),
        ];
        const messages: FeedMessage[] | object[] = [{ elements }, { position }];

        return new Response(messages.map((m) => `${JSON.stringify(m)}\n`).join(''));
      }
      case '/feed': {
        const after = Number(url.searchParams.get('after'));
        let mine: ReadableStreamDefaultController<Uint8Array>;

        return new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              mine = controller;
              log.filter((m) => m.position > after).forEach((m) => mine.enqueue(line(m)));
              mine.enqueue(line({ position, changes: [] }));
              feeds.add(mine);
            },
            cancel: () => {
              feeds.delete(mine);
            },
          }),
        );
      }
      case '/rename': {
        const { id, title } = (await request.json()) as { id: string; title: string };
        await Bun.sleep(below(200));
        const task = model.tasks.get(id);

        if (!task || below(5) === 0) {
          return new Response('refused', { status: 500 });
        }

        task.title = title;
        const at = send([merge(id, { title })]);
        await Bun.sleep(below(200)); // the feed may bring it before the answer does, or after

        return Response.json({ position: at });
      }
      default:
        return new Response('<script type="module" src="/tab.js"></script>', {
          headers: { 'content-type': 'text/html' },
        });
    }
  },
});
const heartbeat = setInterval(() => {
  feeds.forEach((feed) => feed.enqueue(line({ position, changes: [] })));
}, 400);

// ------------------------------------------------------------------ the browser ---

const profile = await mkdtemp(join(tmpdir(), 'lenke-stress-'));
const kind = { chromium, firefox, webkit }[env.BROWSER ?? 'chromium'];
assert.ok(kind, 'BROWSER is chromium, firefox or webkit');
let browser: BrowserContext;
let pages: Page[] = [];
const errors: string[] = [];
const counts = new Map<string, number>();
const count = (what: string): void => void counts.set(what, (counts.get(what) ?? 0) + 1);

const spec = (): Spec => {
  const name = pick(Object.keys(QUERIES) as (keyof typeof QUERIES)[]);
  const ofTask = name === 'task' || name === 'runs';

  return { name, id: ofTask ? pick(HOT) : `${name === 'mine' ? 'u' : 'p'}${below(8)}` };
};

const launch = async (): Promise<void> => {
  browser = await kind.launchPersistentContext(profile);
  pages = [];
};

type Global = typeof globalThis & { tab: StressTab };

const open = async (): Promise<Page> => {
  const page = await browser.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${server.url.href}?user=ann`);
  await page.waitForFunction(() => 'tab' in globalThis);
  const specs = Array.from({ length: 5 }, spec);
  await page.evaluate((all) => all.forEach((s) => (globalThis as Global).tab.watch(s)), specs);
  pages.push(page);

  return page;
};

/** The browser runs the worker in the process of the tab that started it, so this is how a worker dies. */
const crash = async (page: Page): Promise<void> => {
  count('crashed');
  pages = pages.filter((p) => p !== page);
  await page.goto('chrome://crash').catch(() => {});
  await page.close();
};

/** Nobody says which tab that is, so this crashes the oldest ones until a new worker starts. */
const killWorker = async (): Promise<void> => {
  const before = workers;

  for (let tries = 0; tries < 6 && workers === before && pages.length > 2; tries += 1) {
    await crash(pages[0]);
    const from = performance.now();

    while (workers === before && performance.now() - from < 1500) {
      await Bun.sleep(20);
    }
  }
};

const act = async (): Promise<void> => {
  const what = below(20);
  const page = pick(pages);
  // The oldest tab is likely to run the worker, whose process would outlive a closed one.
  const other = pick(pages.slice(1));

  if (what < 5 && pages.length < TABS) {
    count('opened');
    await open();
  } else if (what === 5 && pages.length > 2) {
    count('closed');
    pages = pages.filter((p) => p !== other);
    await other.close();
  } else if (what === 6 && pages.length > 2 && kind === chromium) {
    await crash(other);
  } else if (what === 7) {
    count('reloaded');
    pages = pages.filter((p) => p !== other);
    await other.close();
    await open();
  } else if (what === 8 && below(4) === 0) {
    count('disconnected');
    [...feeds].forEach((feed) => {
      feeds.delete(feed);
      feed.close();
    });
  } else if (what < 13) {
    count('switched a query');
    await page.evaluate(
      ([s, at]) => {
        const { tab } = globalThis as Global;
        tab.unwatch(at);
        tab.watch(s);
      },
      [spec(), below(5)] as const,
    );
  } else {
    count('called');
    const title = `renamed ${below(1e6)}`;
    await page.evaluate(([id, t]) => (globalThis as Global).tab.rename(id, t), [
      pick(HOT),
      title,
    ] as const);
  }
};

/** Everything that some tab shows and the server does not have, or the reverse. */
const wrong = async (): Promise<object[]> => {
  const shown = await Promise.all(
    pages.map((page) => page.evaluate(() => (globalThis as Global).tab.shown())),
  );

  return shown.flatMap(({ pending, queries }, i) => [
    ...(pending ? [{ tab: i, pending }] : []),
    ...queries
      .map(({ spec: s, rows }) => ({
        tab: i,
        spec: s,
        rows,
        right: asSet(QUERIES[s.name].expect(model, s.id)),
      }))
      .filter(({ rows, right }) => !Bun.deepEquals(rows, right))
      .map(({ rows, right, ...rest }) => ({
        ...rest,
        extra: rows.filter((r) => !right.includes(r)).slice(0, 3),
        missing: right.filter((r) => !rows.includes(r)).slice(0, 3),
      })),
  ]);
};

const settle = async (what: string): Promise<void> => {
  const from = performance.now();
  let left = await wrong();

  while (left.length > 0 && performance.now() - from < 10_000) {
    await Bun.sleep(20);
    left = await wrong();
  }

  assert.deepEqual(left, [], what);
  const took = performance.now() - from;
  const queries = pages.length * 5;
  console.log(
    `(pass) ${what}: ${queries} queries in ${pages.length} tabs are right after ${took.toFixed(0)} ms`,
  );
};

const measure = async (what: string): Promise<void> => {
  const all = await Promise.all(
    pages.map((page) => page.evaluate(() => (globalThis as Global).tab.measured())),
  );
  const waits = all.flatMap((m) => m.waits).sort((a, b) => a - b);
  const at = (share: number): string => (waits[Math.floor(waits.length * share)] ?? NaN).toFixed(1);
  const updates = all.reduce((sum, m) => sum + m.updates, 0);
  console.log(
    `       ${what}: a small query waited ${at(0.5)} ms (median), ${at(0.95)} (95%), ${at(0.99)} (99%), ${at(0.99999)} (longest) of ${waits.length}; ${updates} updates shown`,
  );
};

let failed = false;

try {
  await launch();
  await open();
  await open();
  await settle('the full copy');

  for (let phase = 1; phase <= PHASES; phase += 1) {
    const from = performance.now();
    let sent = 0;
    const stream = setInterval(() => {
      while (sent < ((performance.now() - from) / 1000) * RATE) {
        const changes = change();
        sent += 1;

        if (changes.length > 0) {
          send(changes);
        }
      }
    }, 10);

    const crashAt = (0.3 + below(6) / 10) * SECONDS * 1000;
    let crashed: Promise<void> | undefined;

    while (performance.now() - from < SECONDS * 1000) {
      if (kind === chromium && !crashed && performance.now() - from > crashAt && pages.length > 2) {
        // Not awaited: tabs must also open and call while the process is dying.
        crashed = killWorker();
      }

      await act();
      await Bun.sleep(30);
    }

    await crashed;

    clearInterval(stream);
    await measure(`phase ${phase}, ${sent} changes`);
    await settle(`phase ${phase}`);
    const settled = performance.now();

    // A crashed process takes a moment to die.
    while (serving !== pages.length && performance.now() - settled < 10_000) {
      await Bun.sleep(50);
    }

    assert.equal(serving, pages.length, 'the worker serves the tabs there are, and no more');
  }

  assert.equal(copies, 1, 'one full copy');
  await Bun.sleep(1000); // for a save
  await browser!.close();
  await launch();
  await Promise.all([open(), open(), open()]);
  await settle('after a restart');
  assert.equal(copies, 1, 'the restart needed no full copy');
  assert.deepEqual(errors, []);
  console.log(`       ${JSON.stringify(Object.fromEntries(counts))}, ${workers} workers`);
} catch (error) {
  failed = true;
  console.error('(fail)', error, errors);
} finally {
  await browser!.close();
  clearInterval(heartbeat);
  await server.stop(true);
  await rm(profile, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
