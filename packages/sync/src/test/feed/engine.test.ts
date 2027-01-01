// What random.test.ts does not reach: a server that breaks its promises, and the details of each outcome.
// Run: bun test packages/sync/src/test/feed/engine.test.ts
import { describe, expect, test } from 'bun:test';

import type { ElementData } from '@lenke/native';

import { createSyncClient } from '../../client.js';
import { createSyncEngine, type SyncEngineOptions } from '../../feed/engine.js';
import type { Changed, FeedMessage, FullCopyMessage } from '../../feed/messages.js';
import { createSyncHost } from '../../host.js';
import type { HostMessage } from '../../protocol.js';
import { Channel, Clock, drain, hasLib, newStore } from './support.js';

const node = (id: string, properties: Record<string, unknown> = {}): ElementData => ({
  type: 'node',
  id,
  labels: ['T'],
  properties,
});

const COPY: FullCopyMessage[] = [{ elements: [node('a', { n: 1 }), node('b')] }, { position: 10 }];

/** An engine over scripted copies and hand-fed feeds. Unless told otherwise it is connected, at position 10. */
const start = async (
  opts: Partial<SyncEngineOptions> & { copies?: FullCopyMessage[][]; ndjson?: string } = {},
) => {
  const { copies = [COPY], ndjson, ...rest } = opts;
  const clock = new Clock();
  const store = newStore(ndjson);
  const feeds: { after: number; signal: AbortSignal; channel: Channel<FeedMessage> }[] = [];
  const errors: string[] = [];
  let taken = 0;
  const engine = createSyncEngine({
    store,
    feed: (after, { signal }) => {
      const channel = new Channel<FeedMessage>();
      feeds.push({ after, signal, channel });

      return channel;
    },
    fullCopy: () => {
      const channel = new Channel<FullCopyMessage>();
      const messages = copies[Math.min(taken, copies.length - 1)];
      taken += 1;
      messages.forEach((message) => channel.push(message));
      channel.end();

      return channel;
    },
    onError: (error) => errors.push((error as Error).message),
    retry: { baseMs: 100, maxMs: 400 },
    idleTimeout: 1000,
    timers: clock,
    ...rest,
  });
  const send = async (message: unknown): Promise<void> => {
    feeds.at(-1)?.channel.push(message as FeedMessage);
    await clock.advance(1);
  };
  await clock.advance(0);
  await send({ position: 10, changes: [] });

  return {
    engine,
    store,
    clock,
    feeds,
    errors,
    send,
    copies: () => taken,
    rows: (text = 'MATCH (t:T) RETURN t.id AS id, t.n AS n ORDER BY t.id') =>
      store.graph.query(text),
    [Symbol.dispose]: () => {
      engine.close();
      store.free();
    },
  };
};

/** A call whose answer the test gives. */
const manual = () => {
  const sent: {
    args: unknown;
    signal: AbortSignal;
    resolve: (v: { position: number }) => void;
    reject: (e: unknown) => void;
  }[] = [];

  return {
    sent,
    send: (args: unknown, { signal }: { signal: AbortSignal }) =>
      new Promise<{ position: number }>((resolve, reject) => {
        sent.push({ args, signal, resolve, reject });
      }),
  };
};

/** A disk whose writes end when the test says so. */
const manualDisk = () => {
  const saves: {
    position: number;
    /** The nodes it was told have changed, or that anything may have. */
    changed: string[] | 'anything';
    resolve: () => void;
    reject: (e: unknown) => void;
  }[] = [];

  return {
    saves,
    save: (_store: unknown, position: number, changes?: Changed) =>
      new Promise<void>((resolve, reject) => {
        const changed = changes ? [...changes.nodes] : 'anything';
        saves.push({ position, changed, resolve, reject });
      }),
  };
};

const setN = (
  tx: { query: (text: string, params: Record<string, unknown>) => unknown },
  n: number,
) => tx.query("MATCH (t:T {id: 'a'}) SET t.n = $n", { n });

(hasLib ? describe : describe.skip)('the feed engine', () => {
  test('starts with a full copy, then follows the feed from its position', async () => {
    using t = await start();
    expect(t.feeds.map((f) => f.after)).toEqual([10]);
    expect(t.engine.status()).toEqual({ connected: true, complete: true, pendingCalls: 0 });
    expect(t.rows()).toEqual([
      { id: 'a', n: 1 },
      { id: 'b', n: null },
    ]);
    await t.send({
      position: 11,
      changes: [{ op: 'merge', type: 'node', id: 'b', properties: { n: 2 } }],
    });
    expect([t.engine.position, t.rows()[1]]).toEqual([11, { id: 'b', n: 2 }]);
  });

  test('a saved position needs no full copy', async () => {
    using t = await start({ position: 10 });
    expect([t.copies(), t.engine.status().complete]).toEqual([0, true]);
  });

  test('a copy that was cut off is not used', async () => {
    using t = await start({ copies: [[COPY[0]], COPY] });
    expect([t.engine.status(), t.rows()]).toEqual([
      { connected: false, complete: false, pendingCalls: 0 },
      [],
    ]);
    expect(t.errors).toEqual(['lenke: the full copy was cut off before its end']);
    await t.clock.advance(100);
    expect([t.copies(), t.engine.position, t.rows().length]).toEqual([2, 10, 2]);
  });

  test('something this build does not know stops the engine, with what came before it applied', async () => {
    for (const unknown of [
      { position: 12, changes: [{ op: 'archive', type: 'node', id: 'a' }] },
      { position: 12, changes: [{ op: 'put', type: 'hyperedge', id: 'a' }] },
      { hello: 1 },
    ]) {
      const call = manual();
      using t = await start({ calls: { go: { apply: (tx) => setN(tx, 5), send: call.send } } });
      const sent = t.engine.run('go', 0, { id: '1' });
      const waiting = t.engine.run('go', 0, { id: '2' });
      await drain();
      t.feeds[0].channel.push({ position: 11, changes: [{ op: 'delete', type: 'node', id: 'b' }] });
      await t.send(unknown);
      const { stopped, connected } = t.engine.status();
      expect([stopped?.code, connected, t.engine.position]).toEqual([
        'E_NOT_IMPLEMENTED',
        false,
        11,
      ]);
      expect(await waiting).toMatchObject({ ok: false, reason: 'not-sent' });
      expect(await t.engine.run('go', 0, { id: '3' })).toMatchObject({
        reason: 'not-sent',
        error: { code: 'E_NOT_IMPLEMENTED' },
      });
      // Queries still answer, and a call already sent still gets its outcome.
      expect(t.rows()).toEqual([{ id: 'a', n: 5 }]);
      call.sent[0].reject(new Error('no'));
      expect(await sent).toMatchObject({ reason: 'failed' });
      expect(t.rows()).toEqual([{ id: 'a', n: 1 }]);
      await t.clock.advance(60_000);
      expect([t.feeds.length, t.copies()]).toEqual([1, 1]);
    }
  });

  test('a change that does not fit is repaired by one full copy, and a second one stops the engine', async () => {
    const orphan = (position: number) => ({
      position,
      changes: [{ op: 'put', type: 'edge', id: 'e', from: 'a', to: 'zz', labels: ['R'] }],
    });
    const fixed: FullCopyMessage[] = [{ elements: [node('a')] }, { position: 11 }];
    using t = await start({ copies: [COPY, fixed] });
    await t.send(orphan(11));
    expect([t.engine.position, t.engine.status().connected]).toEqual([10, false]);
    await t.clock.advance(100);
    expect([t.copies(), t.engine.position, t.rows()]).toEqual([2, 11, [{ id: 'a', n: null }]]);
    // A change that applies shows that the repair worked, so the next failure gets its own.
    await t.send({ position: 12, changes: [{ op: 'put', ...node('a') }] });
    await t.send(orphan(13));
    await t.clock.advance(100);
    expect([t.copies(), t.engine.status().stopped]).toEqual([3, undefined]);
    await t.send(orphan(14));
    expect(t.engine.status().stopped?.code).toBe('E_MISSING_VERTEX');
  });

  /** What the engine began to prepare, and what it freed. */
  const countBases = (store: Awaited<ReturnType<typeof start>>['store']) => {
    const count = { begun: 0, freed: 0 };
    const { nextBase } = store.graph;
    Object.defineProperty(store.graph, 'nextBase', {
      value: () => {
        const next = nextBase();
        count.begun += 1;

        return {
          ...next,
          free: () => {
            count.freed += 1;
            next.free();
          },
        };
      },
    });

    return count;
  };

  test('a full copy is written out of sight, in steps between which the rest goes on', async () => {
    const count = 1000;
    const elements = Array.from({ length: count }, (_, i) => node(`x${i}`, { n: 5 }));
    const call = manual();
    using t = await start({
      copies: [COPY, [{ elements }, { position: 20 }]],
      calls: { go: { apply: (tx, n: number) => setN(tx, n), send: call.send } },
    });
    const live = t.store.liveQuery('MATCH (t:T) RETURN count(*) AS c', { deps: ['T'] });
    let fired = 0;
    live.subscribe(() => {
      fired += 1;
    });
    const answered = t.engine.run('go', 7, { id: '1' });
    await drain();
    // As `send` does, without waiting for what follows.
    t.feeds[0].channel.push({ tooFarBehind: true });
    await drain();
    await t.clock.advance(99);
    expect(t.copies()).toBe(1);
    const bases = countBases(t.store);
    const pauses: (() => void)[] = [];
    t.clock.breathe = () => new Promise((resolve) => void pauses.push(resolve));
    await t.clock.advance(1);
    let steps = 0;

    while (pauses.length > 0) {
      steps += 1;
      expect([t.engine.position, live.getSnapshot()[0]]).toEqual([10, { c: 2 }]);

      if (steps === 3) {
        // The guess goes, and only the guess.
        call.sent[0].reject(new Error('no'));
        expect(await answered).toMatchObject({ reason: 'failed' });
        expect(t.rows()[0]).toEqual({ id: 'a', n: 1 });
      }

      pauses.shift()?.();
      await drain();
    }

    expect(steps).toBeGreaterThanOrEqual(count / 250);
    expect(bases).toEqual({ begun: 1, freed: 0 });
    await t.clock.advance(0);
    expect(bases).toEqual({ begun: 1, freed: 1 });
    expect([t.engine.position, live.getSnapshot()[0], fired]).toEqual([20, { c: count }, 3]); // the guess, its rollback, the copy
  });

  test('closing in the middle of a full copy, and writing the base in it', async () => {
    using t = await start();
    const pauses: (() => void)[] = [];
    const bases = countBases(t.store);
    t.feeds[0].channel.push({ tooFarBehind: true });
    await drain();
    t.clock.breathe = () => new Promise((resolve) => void pauses.push(resolve));
    const resume = (): Promise<void> => {
      pauses.shift()?.();

      return drain();
    };
    await t.clock.advance(100);
    await resume(); // it was reading, and is writing now
    expect([t.copies(), pauses.length]).toEqual([2, 1]);
    // An index declared now would be lost with the old base. So this copy is given up, and taken again.
    t.store.base((base) => base.createIndex({ on: 'vertex', kind: 'range', keys: ['n'] }));
    await resume();
    expect([t.errors.at(-1), t.engine.status().stopped]).toEqual([
      expect.stringContaining('the base was written since'),
      undefined,
    ]);
    expect(bases).toEqual({ begun: 1, freed: 1 });
    await t.clock.advance(200);
    await resume();
    expect([t.copies(), pauses.length]).toEqual([3, 1]);
    t.engine.close();
    expect(bases).toEqual({ begun: 2, freed: 2 });
    await resume();
    expect([t.engine.position, t.rows().length, t.clock.size]).toEqual([10, 2, 0]);
  });

  test('closing right after a full copy is shown opens no feed', async () => {
    using t = await start();
    const { nextBase } = t.store.graph;
    Object.defineProperty(t.store.graph, 'nextBase', {
      value: () => {
        const next = nextBase();

        return {
          ...next,
          swap: (opts: Parameters<typeof next.swap>[0]) => {
            next.swap(opts);
            queueMicrotask(() => t.engine.close()); // in the pause before the old base is freed
          },
        };
      },
    });
    await t.send({ tooFarBehind: true });
    await t.clock.advance(150);
    expect([t.copies(), t.feeds.length, t.clock.size]).toEqual([2, 1, 0]);
  });

  test('a full copy that cannot be stored stops the engine and keeps the old data', async () => {
    const broken: FullCopyMessage[] = [
      { elements: [node('c'), { type: 'edge', id: 'e', from: 'c', to: 'zz', labels: ['R'] }] },
      { position: 20 },
    ];
    using t = await start({ copies: [COPY, broken] });
    await t.send({ tooFarBehind: true });
    await t.clock.advance(100);
    expect(t.engine.status().stopped?.code).toBe('E_MISSING_VERTEX');
    expect([t.engine.position, t.rows().length]).toEqual([10, 2]);
  });

  test('a feed that goes back is not followed, and calls the server forgot are dropped', async () => {
    const call = manual();
    const older: FullCopyMessage[] = [{ elements: [node('a', { n: 0 })] }, { position: 5 }];
    using t = await start({
      copies: [COPY, older],
      calls: { go: { apply: (tx) => setN(tx, 7), send: call.send } },
    });
    const done = t.engine.run('go', 0, { id: '1' });
    await drain();
    call.sent[0].resolve({ position: 12 });
    expect(await done).toEqual({ ok: true });
    await t.send({ position: 5, changes: [] }); // restored from a backup
    expect(t.errors.at(-1)).toContain('the feed went back');
    await t.clock.advance(100);
    expect([t.engine.position, t.rows()]).toEqual([5, [{ id: 'a', n: 0 }]]);
  });

  test('changes sent again at a position already applied are not applied', async () => {
    using t = await start();
    await t.send({ position: 10, changes: [{ op: 'delete', type: 'node', id: 'a' }] });
    expect(t.rows().length).toBe(2);
    expect(t.errors.length).toBe(1);
  });

  test('a silent connection is replaced, and each failure in a row waits longer', async () => {
    using t = await start();
    await t.clock.advance(500);
    await t.send({ position: 10, changes: [] });
    await t.clock.advance(998);
    expect(t.engine.status().connected).toBe(true);
    await t.clock.advance(1);
    expect(t.engine.status().connected).toBe(false);
    expect(t.feeds[0].signal.aborted).toBe(true);
    const opened: number[] = [];

    for (let ms = 0; ms < 6000; ms += 50) {
      const before = t.feeds.length;
      await t.clock.advance(50);

      if (t.feeds.length > before) {
        opened.push(ms + 50);
      }
    }

    // 100 after the first failure, then 1000 of silence and 200, 400, 400.
    expect(opened).toEqual([100, 1300, 2700, 4100, 5500]);
    expect(t.copies()).toBe(1); // the data is still good
  });

  test('a connection that ends right after a message still moved the position', async () => {
    using t = await start();
    t.feeds[0].channel.push({ position: 11, changes: [{ op: 'delete', type: 'node', id: 'a' }] });
    t.feeds[0].channel.end();
    await drain();
    expect([t.engine.position, t.rows().length]).toEqual([11, 1]);
    await t.clock.advance(100);
    expect(t.feeds.map((f) => f.after)).toEqual([10, 11]);
  });

  test('a heartbeat settles a call that changed nothing this user can see', async () => {
    const call = manual();
    using t = await start({ calls: { go: { apply: (tx) => setN(tx, 7), send: call.send } } });
    const done = t.engine.run('go', 0, { id: '1' });
    await drain();
    call.sent[0].resolve({ position: 14 });
    expect(await done).toEqual({ ok: true });
    await t.send({ position: 13, changes: [] });
    expect(t.rows()[0]).toEqual({ id: 'a', n: 7 });
    await t.send({ position: 14, changes: [] });
    expect(t.rows()[0]).toEqual({ id: 'a', n: 1 });
  });

  test('a heartbeat that settles nothing leaves open guesses alone', async () => {
    const call = manual();
    using t = await start({ calls: { go: { apply: (tx) => setN(tx, 7), send: call.send } } });
    void t.engine.run('go', 0, { id: '1' });
    const { version } = t.store;
    await t.send({ position: 13, changes: [] });
    expect([t.engine.position, t.store.version]).toEqual([13, version]);
  });

  test('a backlog is read with breaks, and closing in one ends it', async () => {
    using t = await start();
    const pauses: (() => void)[] = [];
    t.clock.breathe = () => new Promise((resolve) => void pauses.push(resolve));

    for (let n = 11; n < 21; n += 1) {
      t.feeds[0].channel.push({ position: n, changes: [{ op: 'put', ...node('a', { n }) }] });
    }

    await t.clock.advance(1);
    expect([t.engine.position, pauses.length]).toEqual([11, 1]);
    pauses.shift()?.();
    await t.clock.advance(1);
    expect([t.engine.position, pauses.length]).toEqual([12, 1]);
    t.engine.close();
    pauses.shift()?.();
    await drain();
    expect([t.engine.position, t.clock.size, t.errors]).toEqual([12, 0, []]);
  });

  test('changes that arrive together are one step for subscribers', async () => {
    using t = await start();
    let fired = 0;
    t.store.liveQuery('MATCH (t:T) RETURN t.n', { deps: null }).subscribe(() => {
      fired += 1;
    });

    for (let n = 11; n < 61; n += 1) {
      t.feeds[0].channel.push({ position: n, changes: [{ op: 'put', ...node('a', { n }) }] });
    }

    await t.clock.advance(1);
    expect([fired, t.engine.position]).toEqual([1, 60]);
  });

  test('subscribers hear of the first change at once, then at most every 100 ms', async () => {
    using t = await start({ position: 10 });
    const told: number[] = [];
    const n = t.store.liveQuery("MATCH (t:T {id: 'a'}) RETURN t.n AS n", { deps: null });
    n.subscribe(() => told.push(Number(n.getSnapshot()[0].n)));
    let position = 10;
    const change = async (): Promise<void> => {
      position += 1;
      await t.send({
        position,
        changes: [{ op: 'put', ...node('a', { n: position }) }],
      });
    };
    await change();
    expect(told).toEqual([11]);

    for (let i = 0; i < 9; i += 1) {
      await change();
    }

    expect([told, t.rows()]).toEqual([[11], [{ id: 'a', n: 20 }]]); // the data is there already
    await t.clock.advance(100);
    expect(told).toEqual([11, 20]);
    await change(); // the wait began again when the last ones were told
    expect(told).toEqual([11, 20]);
    await t.clock.advance(100);
    expect(told).toEqual([11, 20, 21]);
    await t.clock.advance(300);
    expect(told).toEqual([11, 20, 21]); // nothing to tell
    await change();
    expect(told).toEqual([11, 20, 21, 22]);

    // What was not told yet is told on closing.
    await change();
    t.engine.close();
    await drain();
    expect([told, t.clock.size]).toEqual([[11, 20, 21, 22, 23], 0]);
  });

  test('what was not told yet is told, also if the change after it does not fit', async () => {
    using t = await start({ position: 10, fullCopy: () => new Promise(() => {}) });
    const told: number[] = [];
    const n = t.store.liveQuery("MATCH (t:T {id: 'a'}) RETURN t.n AS n", { deps: null });
    n.subscribe(() => told.push(Number(n.getSnapshot()[0].n)));
    const change = (position: number) =>
      t.send({ position, changes: [{ op: 'put', ...node('a', { n: position }) }] });
    await change(11);
    await change(12);
    const from = 'missing';
    await t.send({
      position: 13,
      changes: [{ op: 'put', type: 'edge', id: 'e', from, to: 'a', labels: ['R'], properties: {} }],
    });
    expect([told, t.errors.length]).toEqual([[11], 1]);
    await t.clock.advance(100);
    expect(told).toEqual([11, 12]);
  });

  test("the user's own call does not wait for the others' changes to be told", async () => {
    const call = manual();
    using t = await start({
      position: 10,
      ndjson: JSON.stringify({ ...node('a', { n: 1 }), properties: { id: 'a', n: 1 } }),
      calls: { set: { apply: (tx, value: number) => setN(tx, value), send: call.send } },
    });
    const told: number[] = [];
    const n = t.store.liveQuery("MATCH (t:T {id: 'a'}) RETURN t.n AS n", { deps: null });
    n.subscribe(() => told.push(Number(n.getSnapshot()[0].n)));
    const change = (position: number, value: number) =>
      t.send({ position, changes: [{ op: 'put', ...node('a', { n: value }) }] });
    await change(11, 2);
    await change(12, 3);
    expect(told).toEqual([2]);
    const outcome = t.engine.run('set', 9, { id: 'c1' });
    expect(told).toEqual([2, 9]);
    await drain();
    call.sent[0].resolve({ position: 13 });
    await t.clock.advance(1);
    await change(13, 10); // the server made something else of it
    expect(told).toEqual([2, 9, 10]);
    expect(await outcome).toEqual({ ok: true });
  });

  test('each way a call can end', async () => {
    const call = manual();
    using t = await start({
      calls: {
        go: { apply: (tx) => setN(tx, 7), send: call.send },
        slow: { apply: (tx) => setN(tx, 8), send: call.send, timeout: 500 },
        bad: { apply: (tx) => tx.query('NOT GQL'), send: call.send },
        silent: { send: call.send },
      },
      callTimeout: 200,
    });
    expect(await t.engine.run('nope', 0, { id: 'a' })).toMatchObject({
      reason: 'not-sent',
      error: { code: 'E_NOT_IMPLEMENTED' },
    });
    expect(await t.engine.run('toString', 0, { id: 'a' })).toMatchObject({
      reason: 'not-sent',
      error: { code: 'E_NOT_IMPLEMENTED' },
    });
    expect(await t.engine.run('bad', 0, { id: 'a' })).toMatchObject({
      reason: 'not-sent',
      error: { code: 'E_SYNTAX' },
    });
    expect(call.sent.length).toBe(0);

    const refused = t.engine.run('go', { x: 1 }, { id: '1' });
    expect(await t.engine.run('go', 0, { id: '1' })).toMatchObject({ reason: 'not-sent' });
    await drain();
    expect(call.sent[0].args).toEqual({ x: 1 });
    call.sent[0].reject(Object.assign(new Error('Title is too long'), { code: 'TITLE_LENGTH' }));
    expect(await refused).toEqual({
      ok: false,
      reason: 'failed',
      error: { code: 'TITLE_LENGTH', message: 'Title is too long' },
    });

    const late = t.engine.run('go', 0, { id: '2' });
    await t.clock.advance(199);
    expect(call.sent[1].signal.aborted).toBe(false);
    await t.clock.advance(1);
    expect(await late).toMatchObject({ reason: 'unconfirmed', error: { code: 'E_TIMEOUT' } });
    expect([call.sent[1].signal.aborted, t.engine.status().connected]).toEqual([true, true]);
    call.sent[1].resolve({ position: 11 }); // too late to matter

    const patient = t.engine.run('slow', 0, { id: '3' });
    await t.clock.advance(499);
    expect(t.rows()[0]).toEqual({ id: 'a', n: 8 });
    call.sent[2].resolve({} as { position: number }); // no position: nothing says when to drop the guess
    expect(await patient).toMatchObject({ reason: 'failed', error: { code: 'E_INVALID_SHAPE' } });

    const plain = t.engine.run('silent', 0, { id: '4' });
    await drain();
    call.sent[3].resolve({ position: 12 });
    expect(await plain).toEqual({ ok: true });
    expect(t.rows()[0]).toEqual({ id: 'a', n: 1 });
    expect(t.engine.status().pendingCalls).toBe(0);
  });

  test('losing the connection drops calls that were not sent, and only those', async () => {
    const call = manual();
    using t = await start({
      calls: { go: { apply: (tx, n: number) => setN(tx, n), send: call.send } },
      callTimeout: 5000,
    });
    const first = t.engine.run('go', 7, { id: '1' });
    const second = t.engine.run('go', 8, { id: '2' }); // the same element, so it waits
    const third = t.engine.run('go', 9, { id: '3' });
    await drain();
    expect([call.sent.length, t.rows()[0]]).toEqual([1, { id: 'a', n: 9 }]);
    let fired = 0;
    t.store.liveQuery('MATCH (t:T) RETURN t.n', { deps: null }).subscribe(() => {
      fired += 1;
    });
    t.feeds[0].channel.end();
    await drain();
    expect(await second).toMatchObject({ reason: 'not-sent', error: { code: 'E_OFFLINE' } });
    expect(await third).toMatchObject({ reason: 'not-sent' });
    expect([fired, t.rows()[0]]).toEqual([1, { id: 'a', n: 7 }]);
    call.sent[0].resolve({ position: 11 });
    expect(await first).toEqual({ ok: true });
    expect(t.rows()[0]).toEqual({ id: 'a', n: 7 }); // until the feed brings it
  });

  test('closing gives every call an outcome and removes every guess', async () => {
    const call = manual();
    const t = await start({ calls: { go: { apply: (tx) => setN(tx, 7), send: call.send } } });
    const sent = t.engine.run('go', 0, { id: '1' });
    const waiting = t.engine.run('go', 0, { id: '2' });
    await drain();
    t.engine.close();
    expect(await sent).toMatchObject({ reason: 'unconfirmed' });
    expect(await waiting).toMatchObject({ reason: 'not-sent' });
    expect(await t.engine.run('go', 0, { id: '3' })).toMatchObject({ reason: 'not-sent' });
    expect([call.sent[0].signal.aborted, t.rows()[0]]).toEqual([true, { id: 'a', n: 1 }]);
    await t.clock.advance(60_000);
    expect([t.feeds.length, t.clock.size]).toEqual([1, 0]);
    t.store.free();
  });

  test('saving: at once after a full copy, then once per interval, and only when something changed', async () => {
    const disk = manualDisk();
    using t = await start({ saved: disk, saveInterval: 5000, idleTimeout: 100_000 });
    expect(disk.saves.map((s) => s.position)).toEqual([10]);
    disk.saves[0].resolve();
    await t.send({ position: 11, changes: [] });
    await t.clock.advance(20_000);
    expect(disk.saves.length).toBe(1); // a heartbeat alone is not worth it

    await t.send({ position: 12, changes: [{ op: 'put', ...node('a', { n: 2 }) }] });
    await t.clock.advance(4000);
    await t.send({ position: 13, changes: [{ op: 'put', ...node('b', { n: 3 }) }] });
    expect(disk.saves.length).toBe(1);
    await t.clock.advance(1000);
    expect(disk.saves.map((s) => s.position)).toEqual([10, 13]);

    // It is slow. A change that comes meanwhile gets the next save, which waits for this one.
    await t.send({ position: 14, changes: [{ op: 'put', ...node('a', { n: 4 }) }] });
    await t.clock.advance(20_000);
    expect(disk.saves.length).toBe(2);
    disk.saves[1].resolve();
    await drain();
    expect(disk.saves.map((s) => s.position)).toEqual([10, 13, 14]);

    // It fails. That is reported, and tried again.
    disk.saves[2].reject(new Error('disk full'));
    await drain();
    expect(t.errors).toEqual(['disk full']);
    await t.clock.advance(5000);
    expect(disk.saves.map((s) => s.position)).toEqual([10, 13, 14, 14]);
    disk.saves[3].resolve();
    await t.clock.advance(20_000);
    await t.engine.save();
    expect(disk.saves.length).toBe(4); // nothing new
    // Each is told what changed since the one before, whether that worked or not.
    expect(disk.saves.map((s) => s.changed)).toEqual(['anything', ['a', 'b'], ['a'], []]);
  });

  test('saving: on request', async () => {
    const disk = manualDisk();
    using t = await start({ position: 10, saved: disk });
    await t.send({ position: 11, changes: [] });
    const first = t.engine.save();
    expect(disk.saves.map((s) => s.position)).toEqual([11]); // even if only the position moved
    disk.saves[0].resolve();
    await first;

    await t.send({ position: 12, changes: [{ op: 'delete', type: 'node', id: 'a' }] });
    let done = false;
    const asked = t.engine.save().then(() => {
      done = true;
    });
    await drain();
    expect([disk.saves.length, done]).toEqual([2, false]);
    disk.saves[1].resolve();
    await asked;
    await t.send({ position: 13, changes: [{ op: 'put', ...node('a') }] });
    const failing = t.engine.save();
    disk.saves[2].reject(new Error('disk full'));
    expect(await failing.catch((error: Error) => error.message)).toBe('disk full');
    await t.clock.advance(60_000);
    expect(disk.saves.length).toBe(4); // tried again without being asked
    disk.saves[3].resolve();
    await t.send({ position: 14, changes: [{ op: 'put', ...node('b') }] });
    t.engine.close();
    await t.engine.save();
    expect(disk.saves.length).toBe(4);
  });

  test('saving: not while the data may be wrong, and always after it is repaired', async () => {
    const disk = manualDisk();
    // The repair is at the very position that is already on disk, where the wrong data is.
    const fixed: FullCopyMessage[] = [{ elements: [node('a')] }, { position: 12 }];
    using t = await start({ copies: [fixed], position: 10, saved: disk });
    await t.send({ position: 12, changes: [{ op: 'put', ...node('b') }] });
    void t.engine.save();
    expect(disk.saves.length).toBe(1);
    const bad = { op: 'put', type: 'edge', id: 'e', from: 'a', to: 'zz', labels: ['R'] };
    await t.send({ position: 13, changes: [] });
    await t.send({ position: 14, changes: [bad] });
    disk.saves[0].resolve(); // this one was begun before
    await t.engine.save();
    expect(disk.saves.length).toBe(1);
    await t.clock.advance(100);
    expect([t.copies(), disk.saves.map((s) => s.position)]).toEqual([1, [12, 12]]);
  });

  test('saving: a full copy does not wait for the interval, and closing leaves no timer', async () => {
    const disk = manualDisk();
    using t = await start({ copies: [[COPY[0], { position: 20 }]], position: 10, saved: disk });
    await t.send({ position: 11, changes: [{ op: 'put', ...node('b') }] });
    await t.send({ tooFarBehind: true });
    await t.clock.advance(100);
    expect(disk.saves.map((s) => s.position)).toEqual([20]);
    disk.saves[0].resolve();
    await t.send({ position: 21, changes: [{ op: 'put', ...node('b') }] });
    await t.send({ position: 22, changes: [{ op: 'put', ...node('b') }] });
    t.engine.close();
    await drain();
    expect(t.clock.size).toBe(0);
  });

  /** An engine that has the T nodes, and gets the rest from the test. */
  const startWithRest = async (opts: Parameters<typeof start>[0] = {}) => {
    const reads: Channel<Uint8Array>[] = [];
    const t = await start({
      ndjson: JSON.stringify(node('a', { id: 'a', n: 7 })),
      rest: {
        labels: ['T'],
        position: 10,
        read: () => {
          reads.push(new Channel());

          return reads.at(-1) as Channel<Uint8Array>;
        },
      },
      ...opts,
    });
    const add = async (...elements: object[]): Promise<void> => {
      for (const element of elements) {
        using part = newStore(JSON.stringify(element));
        using base = part.graph.copyBase();
        [...base.blocks()].forEach((block) => reads.at(-1)?.push(block));
      }

      await t.clock.advance(1);
    };
    const host = t.engine.createHost({ send: (m) => client.receive(structuredClone(m)) });
    const client = createSyncClient({ send: (m) => host.receive(structuredClone(m)) });

    return { ...t, reads, add, client, [Symbol.dispose]: () => t[Symbol.dispose]() };
  };
  const LOG = { type: 'node', id: 'l', labels: ['Log'], properties: { id: 'l' } };

  test('the rest of a saved copy: what is complete before it is in, and that nothing starts until then', async () => {
    const disk = manualDisk();
    using t = await startWithRest({ saved: disk });
    const live = (text: string) => {
      // The same names in both, so they say nothing about what is read.
      const query = t.client.liveQuery(text, { deps: ['T', 'id'] });
      query.subscribe(() => {});

      return () => [query.getSnapshot().complete, query.getSnapshot().rows.map((r) => r.id)];
    };
    const mine = live('MATCH (t:T) RETURN t.id AS id');
    const any = live('MATCH (n) WHERE NOT n:T RETURN n.id AS id');
    await drain();
    expect([mine(), any()]).toEqual([
      [true, ['a']],
      [false, []],
    ]);
    const asked: unknown[] = [];
    const ask = (text: string) => void t.client.query(text).then((rows) => asked.push(rows));
    ask('MATCH (n) RETURN count(*) AS `all`');
    ask('MATCH (t:T) RETURN count(*) AS mine');
    await t.add(LOG);
    expect(asked).toEqual([[{ mine: 1 }]]);
    expect([t.engine.position, t.engine.status().complete, t.feeds.length, any()[0]]).toEqual([
      undefined,
      false,
      0,
      false,
    ]);
    await t.engine.save(); // there is no whole base to save
    expect(disk.saves.length).toBe(0);
    expect((await t.engine.run('go', 1, { id: '1' })).ok).toBe(false);

    t.reads[0].end();
    await t.clock.advance(1);
    expect(asked).toEqual([[{ mine: 1 }], [{ all: 2 }]]);
    expect([mine(), any()]).toEqual([
      [true, ['a']],
      [true, ['l']],
    ]);
    expect([t.engine.position, t.feeds[0].after, t.copies(), t.errors]).toEqual([10, 10, 0, []]);
    expect(t.engine.status().complete).toBe(true);
  });

  test('a saved copy with nothing but the first labels: no row changes, but now that is the truth', async () => {
    using t = await startWithRest();
    const any = t.client.liveQuery('MATCH (n) WHERE NOT n:T RETURN n.id AS id', { deps: null });
    any.subscribe(() => {});
    await drain();
    expect(any.getSnapshot().complete).toBe(false);
    t.reads[0].end();
    await t.clock.advance(1);
    expect([any.getSnapshot().complete, any.getSnapshot().rows]).toEqual([true, []]);
  });

  test('the rest of a saved copy that turns out unusable is replaced by a full copy', async () => {
    using t = await startWithRest();
    const asked = t.client.query('MATCH (n) RETURN count(*) AS `all`');
    await t.add(LOG);
    t.reads[0].fail(new Error('damaged'));
    await t.clock.advance(1);
    await asked; // not left waiting
    expect([t.errors, t.copies(), t.engine.position]).toEqual([['damaged'], 1, 10]);
    expect(t.rows('MATCH (n) RETURN n.id AS id, n.n AS n ORDER BY id')).toEqual([
      { id: 'a', n: 1 },
      { id: 'b', n: null },
    ]);
  });

  test('an index created while the rest is read makes it start again, and closing ends it', async () => {
    using t = await startWithRest();
    await t.add(LOG);
    t.store.base((base) => base.createIndex({ on: 'vertex', kind: 'hash', keys: ['id'] }));
    await t.add(LOG);
    await t.clock.advance(100);
    expect([t.reads.length, t.copies(), t.engine.position]).toEqual([2, 0, undefined]);
    await t.add(LOG);
    t.reads[1].end();
    await t.clock.advance(1);
    expect([t.engine.position, t.copies()]).toEqual([10, 0]);

    using closed = await startWithRest();
    await closed.add(LOG);
    closed.engine.close();
    await closed.add(LOG);
    await closed.clock.advance(1000);
    expect([closed.reads.length, closed.feeds.length, closed.copies(), closed.errors]).toEqual([
      1,
      0,
      0,
      [],
    ]);
    expect(closed.clock.size).toBe(0);
  });

  test('tabs: calls by name, `after` across tabs, and what each tab is told', async () => {
    const call = manual();
    using t = await start({
      copies: [[COPY[0]], [{ elements: [] }, { position: 10 }]],
      calls: {
        go: { apply: (tx, n: number) => setN(tx, n), send: call.send },
        notify: { send: call.send },
      },
    });
    const tab = () => {
      const host = t.engine.createHost({ send: (m) => client.receive(structuredClone(m)) });
      const client = createSyncClient({ send: (m) => host.receive(structuredClone(m)) });

      return client;
    };
    const [one, two] = [tab(), tab()];
    const live = one.liveQuery('MATCH (t:T) RETURN t.n AS n', { deps: ['T', 'n'] });
    live.subscribe(() => {});
    await drain();
    expect([live.getSnapshot().complete, one.getStatus()]).toEqual([
      false,
      { pendingWrites: 0, connected: false },
    ]);
    await t.clock.advance(100);
    // The copy was empty: no row changed, and "no rows" is now the truth.
    expect([live.getSnapshot().complete, live.getSnapshot().rows]).toEqual([true, []]);
    await t.send({ position: 10, changes: [] });
    expect(two.getStatus()).toEqual({ pendingWrites: 0, connected: true });

    const first = one.run('notify', 1);
    const second = two.run('notify', 2, { after: [first.id] });
    await drain();
    expect(call.sent.map((s) => s.args)).toEqual([1]);
    expect(two.getStatus()?.pendingWrites).toBe(2);
    call.sent[0].reject(new Error('no'));
    expect(await first.outcome).toMatchObject({ ok: false, reason: 'failed' });
    await drain();
    expect(call.sent.map((s) => s.args)).toEqual([1, 2]); // sent all the same: the server decides
    one.close(); // closing a tab abandons none of its calls
    call.sent[1].resolve({ position: 11 });
    expect(await second.outcome).toEqual({ ok: true });

    // A direct write would be neither the server's nor a guess.
    let code: unknown;
    await two.mutate('INSERT (:T)').catch((error: { code: string }) => {
      ({ code } = error);
    });
    expect(code).toBe('E_INVALID_GRAPH_OP');

    await t.send({ hello: 1 });
    expect(two.getStatus()).toMatchObject({
      connected: false,
      stopped: { code: 'E_NOT_IMPLEMENTED' },
    });
  });

  test('a call whose host is gone is unconfirmed, and never sent twice', async () => {
    const sent: { type: string }[] = [];
    const client = createSyncClient({ send: (m) => sent.push(m) });
    const call = client.run('go', 1);
    client.replay();
    expect(await call.outcome).toMatchObject({ ok: false, reason: 'unconfirmed' });
    const other = client.run('go', 2);
    client.close();
    expect(await other.outcome).toMatchObject({ reason: 'unconfirmed' });
    expect(sent.filter((m) => m.type === 'call').length).toBe(2);
  });

  test('a host without calls says so', async () => {
    using store = newStore();
    const told: HostMessage[] = [];
    const host = createSyncHost(store, { send: (m) => told.push(m) });
    host.receive({ type: 'call', req: '1', name: 'go', args: 0 });
    await drain();
    expect(told.filter((m) => m.type === 'called')).toMatchObject([
      {
        req: '1',
        outcome: { ok: false, reason: 'not-sent', error: { code: 'E_NOT_IMPLEMENTED' } },
      },
    ]);
  });
});
