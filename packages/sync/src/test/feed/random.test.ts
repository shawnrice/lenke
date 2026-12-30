// Runs the feed engine against a simulated server under random calls, failures, timeouts, other people's edits, lost
// connections, trimmed logs and restarts. After every step the base must be exactly what the server showed this user at
// the engine's position, and no edit may flash away between its call succeeding and the feed bringing it. Half of the
// starts are with only the T nodes, and what is complete then must be what the whole saved copy says.
// Run: bun test packages/sync/src/test/feed/random.test.ts
// LENKE_FEED_SEEDS is how many to run and LENKE_FEED_FROM the first, so FROM=7 SEEDS=1 replays seed 7.
import { describe, expect, test } from 'bun:test';

import type { StackedStore, StackedTx } from '@lenke/native';

import { createSyncClient, type SyncClient } from '../../client.js';
import { createSyncEngine, type SyncEngine } from '../../feed/engine.js';
import { addChanged, type Changed, noChanges } from '../../feed/messages.js';
import type { CallOutcome } from '../../protocol.js';
import { Clock, drain, hasLib, newStore, Server, shown, shownGraph, storeOf } from './support.js';

type Args = {
  kind: string;
  id: string;
  from?: string;
  to?: string;
  value: number;
  marker: string;
  /**
   * Whether the guess and the server both also create a node named by the marker. Such a guess hides itself once the feed
   * has brought its own effect. One without shows that effect twice, until its call returns.
   */
  marked: boolean;
};

type Request = {
  args: Args;
  signal: AbortSignal;
  answer: { position: number } | { error: Error } | undefined;
  resolve: (answer: { position: number }) => void;
  reject: (error: Error) => void;
  over: boolean;
};

/** A call, and what the test itself says it wrote. */
type Made = {
  args: Args;
  marker: string;
  id: string;
  touches: string | undefined;
  creates: string | undefined;
  attaches: string[];
  after: string[];
  outcome: CallOutcome | undefined;
};

const LIVE = 'MATCH (t:T) RETURN t.id AS id, t.n AS n, t.s AS s ORDER BY t.id';

const GUESS: Record<string, string> = {
  set: 'MATCH (t:T {id: $id}) SET t.s = $value',
  add: 'MATCH (t:T {id: $id}) SET t.n = t.n + 1',
  create: 'INSERT (:T {id: $id, n: $value})',
  link: 'MATCH (a:T {id: $from}), (b:T {id: $to}) INSERT (a)-[:R {id: $id}]->(b)',
  remove: 'MATCH (t:T {id: $id}) DETACH DELETE t',
};

const guess = (tx: StackedTx, args: Args): void => {
  const text = GUESS[args.kind];
  const used = Object.entries(args).filter(([key]) => text.includes(`$${key}`));

  if (args.marked) {
    tx.query('INSERT (:M {id: $marker})', { marker: args.marker });
  }

  tx.query(text, Object.fromEntries(used));
};

class Simulation {
  private state: number;
  readonly server = new Server((n) => this.below(n) === 0);
  readonly clock = new Clock(() => {
    this.count('a break in long work');

    return this.below(3) > 0;
  });
  readonly counts = new Map<string, number>();
  store!: StackedStore;
  engine!: SyncEngine;
  client!: SyncClient;
  requests: Request[] = [];
  made: Made[] = [];
  /** What is on disk. */
  saved: { ndjson: Uint8Array; halves: Uint8Array[][] | undefined; position: number } | undefined;
  /** What the engine said has changed since what is on disk. Undefined if it could be anything. */
  changed: ReturnType<typeof noChanges> | undefined;
  /** What the engine started with, when that was not all. */
  begun: string | undefined;
  /** A save that has read the data and is not on disk yet. */
  writing: { finish: () => void; fail: () => void } | undefined;
  /** What was found wrong where throwing would only have failed a call. */
  wrong: string[] = [];
  private names = 0;
  /** Since when the live query has had other rows than the graph. */
  private behind: number | undefined;
  live!: ReturnType<SyncClient['liveQuery']>;

  constructor(seed: number) {
    this.state = Math.imul(seed + 1, 2654435761) >>> 0 || 1;
    this.server.commit(({ nodes }) => {
      for (let i = 0; i < 4; i += 1) {
        nodes.set(`t${i}`, { labels: ['T'], properties: { id: `t${i}`, n: 0, s: 0 } });
      }
    });
    this.start();
  }

  below(n: number): number {
    // xorshift32
    this.state ^= this.state << 13;
    this.state ^= this.state >>> 17;
    this.state ^= this.state << 5;
    this.state >>>= 0;

    return Math.floor((this.state / 2 ** 32) * n);
  }

  count(what: string): void {
    this.counts.set(what, (this.counts.get(what) ?? 0) + 1);
  }

  start(): void {
    const { saved } = this;
    this.changed = saved && noChanges();
    this.store = saved?.halves ? storeOf(saved.halves[0]) : newStore(saved?.ndjson);
    this.begun = saved?.halves && shownGraph(this.store.graph);

    if (saved?.halves) {
      using whole = newStore(saved.ndjson);
      expect(this.store.graph.query(LIVE)).toEqual(whole.graph.query(LIVE));
    }

    this.engine = createSyncEngine({
      store: this.store,
      position: saved?.halves ? undefined : saved?.position,
      rest: saved?.halves && {
        labels: ['T'],
        position: saved.position,
        read: () => this.readRest(saved.halves?.[1] ?? []),
      },
      feed: (after) => this.server.feed(after),
      fullCopy: () => {
        this.count('full copy');

        return this.server.fullCopy();
      },
      calls: {
        edit: {
          apply: guess,
          send: (args: Args, { signal }) => this.request(args, signal),
        },
      },
      callTimeout: 1000,
      idleTimeout: 3000,
      retry: { baseMs: 100, maxMs: 1000 },
      timers: this.clock,
      saveInterval: 500,
      onError: () => {},
      saved: { save: (store, position, changed) => this.write(store, position, changed) },
    });
    const host = this.engine.createHost({ send: (m) => this.client.receive(structuredClone(m)) });
    this.client = createSyncClient({ send: (m) => host.receive(structuredClone(m)) });
    this.live = this.client.liveQuery(LIVE, { deps: ['T', 'id', 'n', 's'], key: 'id' });
    this.live.subscribe(() => {});
    this.behind = undefined;
    this.made = [];
  }

  async *readRest(blocks: Uint8Array[]): AsyncGenerator<Uint8Array> {
    const bad = this.below(5) < 2 ? this.below(blocks.length + 1) : -1;

    for (let i = 0; i <= blocks.length; i += 1) {
      if (i === bad) {
        this.count('a damaged rest');

        throw new Error('damaged');
      }

      yield blocks[i] ?? new Uint8Array();
    }

    this.count('a rest added');
  }

  /** A request leaves the browser. The server may get it later, in any order, so the order they leave in is checked. */
  request(args: Args, signal: AbortSignal): Promise<{ position: number }> {
    if (this.requests.some((r) => !r.over && !r.signal.aborted)) {
      this.count('sent together');
    }

    const mine = this.made.find((m) => m.marker === args.marker) as Made;

    for (const other of this.requests.filter((r) => !r.over && !r.signal.aborted)) {
      const theirs = this.made.find((m) => m.marker === other.args.marker) as Made;
      const together =
        (mine.touches !== undefined && mine.touches === theirs.touches) ||
        (theirs.creates !== undefined && mine.attaches.includes(theirs.creates));

      if (together) {
        this.wrong.push(`sent together: ${JSON.stringify([other.args, args])}`);
      }
    }

    for (const id of mine.after) {
      const earlier = this.made.find((m) => m.id === id);
      const request = this.requests.find((r) => r.args.marker === earlier?.marker);

      // The worker knows an outcome slightly before the tab hears of it, so the request is what to look at.
      if (request ? !request.over && !request.signal.aborted : !earlier?.outcome) {
        this.wrong.push(`sent before a call it was to come after: ${JSON.stringify(args)}`);
      }
    }

    return new Promise((resolve, reject) => {
      this.requests.push({ args, signal, answer: undefined, resolve, reject, over: false });
    });
  }

  call(): void {
    const online = this.engine.status().connected;

    if (!online && this.below(8) > 0) {
      return; // refused, which needs little testing
    }

    const kinds = ['set', 'set', 'add', 'add', 'create', 'link', 'link', 'remove'];
    const kind = kinds[this.below(kinds.length)];
    const rows = this.store.graph
      .query<{ id: string }>('MATCH (t:T) RETURN t.id AS id ORDER BY t.id')
      .map((row) => row.id);
    const pick = (): string => rows[this.below(rows.length)] ?? 't0';
    this.names += 1;
    const args: Args = {
      kind,
      id: pick(),
      value: this.below(3),
      marked: this.below(2) === 0,
      marker: `m${this.names}`,
    };

    if (kind === 'create') {
      args.id = this.below(4) === 0 ? args.id : `t${10 + this.names}`; // sometimes taken
    } else if (kind === 'link') {
      Object.assign(args, { id: `r${this.names}`, from: pick(), to: pick() });
    }

    const waiting = this.made.filter((m) => !m.outcome);
    const after =
      waiting.length > 0 && this.below(3) === 0 ? [waiting[this.below(waiting.length)].id] : [];
    const matches = kind === 'create' || rows.length > 0;
    const record: Made = {
      args,
      marker: args.marker,
      id: '',
      touches: matches ? args.id : undefined,
      creates: kind === 'create' ? args.id : undefined,
      attaches: kind === 'link' && matches ? [args.from as string, args.to as string] : [],
      after,
      outcome: undefined,
    };
    this.made.push(record);
    const { id, outcome } = this.client.run('edit', args, { after });
    record.id = id;
    void outcome.then((o) => {
      record.outcome = o;
      this.count(o.ok ? 'ok' : o.reason);

      if (!online && (o.ok || o.reason !== 'not-sent' || o.error.code !== 'E_OFFLINE')) {
        this.wrong.push(`offline, and yet: ${JSON.stringify(o)}`);
      }
    });
  }

  /** The server does the work of one request, or refuses it. It may be long after the browser gave up. */
  process(): void {
    const todo = this.requests.filter((r) => !r.answer);
    const request = todo[this.below(todo.length)];

    if (!request) {
      return;
    }

    if (request.signal.aborted) {
      this.count('done after its timeout');
    }

    const { kind, id, from = '', to = '', value, marker, marked } = request.args;

    try {
      const position = this.server.commit(({ nodes, edges }) => {
        const node = nodes.get(id);

        if (this.below(5) === 0) {
          throw new Error('refused');
        }

        if (kind === 'link' ? !nodes.has(from) || !nodes.has(to) : !node !== (kind === 'create')) {
          throw new Error('missing or taken');
        }

        if (kind === 'create') {
          nodes.set(id, { labels: ['T'], properties: { id, n: value } });
        } else if (kind === 'link') {
          edges.set(id, { from, to, labels: ['R'], properties: { id } });
        } else if (kind === 'remove') {
          nodes.delete(id);

          for (const [e, edge] of edges) {
            if (edge.from === id || edge.to === id) {
              edges.delete(e);
            }
          }
        } else if (kind === 'set' && node) {
          node.properties.s = value;
        } else if (node) {
          node.properties.n = Number(node.properties.n) + 1;
        }

        if (marked) {
          nodes.set(marker, { labels: ['M'], properties: { id: marker } });
        }
      });
      request.answer = { position };
    } catch (error) {
      request.answer = { error: error as Error };
    }
  }

  /** The answer reaches the browser. */
  answer(): void {
    const ready = this.requests.filter((r) => r.answer && !r.over);
    const request = ready[this.below(ready.length)];

    if (!request?.answer) {
      return;
    }

    request.over = true;

    if ('error' in request.answer) {
      request.reject(request.answer.error);
    } else {
      request.resolve(request.answer);
    }
  }

  /** Someone else, or a script, changes the data or who may see it. */
  others(): void {
    const [hidden] = this.server.secret;
    const id = hidden && this.below(3) === 0 ? hidden : `t${this.below(5)}`;
    const other = `t${this.below(4)}`;
    this.server.commit(({ nodes, edges }) => {
      const node = nodes.get(id);
      const properties = { id: 'r0' };

      switch (this.below(6)) {
        case 0:
          if (this.server.secret.delete(id)) {
            this.count('access gained');
          } else {
            this.server.secret.add(id);
            this.count('access lost');
          }

          break;
        case 1:
          delete node?.properties.s;
          edges.delete('r0');
          break;
        case 2:
          if (node && nodes.has(other)) {
            // One edge, moved or retyped each time.
            edges.set('r0', {
              from: id,
              to: other,
              labels: [this.below(2) ? 'R' : 'Q'],
              properties,
            });
          }

          break;
        case 3:
          nodes.set(id, { labels: this.below(2) ? ['T'] : ['T', 'U'], properties: { id, n: 0 } });
          break;
        default:
          if (node) {
            node.properties.s = -this.below(100);
          }
      }
    });
  }

  breakConnection(): void {
    const feed = this.server.feeds.at(-1);

    switch (this.below(4)) {
      case 0:
        feed?.channel.end();
        break;
      case 1:
        feed?.channel.fail(new Error('reset'));
        break;
      case 2:
        if (feed) {
          feed.dead = true; // it still looks open
        }

        break;
      default:
        this.server.copies.at(-1)?.channel.end(); // cut off, if it was still going
    }
  }

  restart(): void {
    this.count('restart');

    if (this.begun !== undefined && this.engine.position === undefined) {
      this.count('restart with only a part');
    }

    this.engine.close();
    this.store.free();

    if (this.writing) {
      this.count('restart during a save');

      if (this.below(2) === 0) {
        this.writing.finish();
      }

      this.writing = undefined;
    }

    this.start();
  }

  /** The engine saves. The data is read now, and is on disk when the test says so. */
  write(store: StackedStore, position: number, changed?: Changed): Promise<void> {
    using base = store.graph.copyBase();
    const ndjson = base.toNdjson();
    const labels = ['T'];
    const halves =
      this.below(2) === 0
        ? [false, true].map((rest) => [...base.blocks(40, { labels, rest })])
        : undefined;
    this.count(this.made.some((m) => !m.outcome) ? 'saved with guesses open' : 'saved');

    if (this.writing) {
      this.wrong.push('two saves at once');
    }

    if (shownGraph(base) !== this.server.history.get(position)) {
      this.wrong.push(`saved something else than the data at ${position}`);
    }

    if (changed && this.changed) {
      addChanged(this.changed, changed);
    } else {
      this.changed = undefined;
    }

    // What is on disk, with only what is said to have changed brought up to date, must be the data.
    if (this.changed && this.saved) {
      const { nodes, edges, gone } = this.changed;
      const newer = store.base((graph) => graph.read({ nodes: [...nodes], edges: [...edges] }));
      using updated = newStore(this.saved.ndjson);
      updated.base((graph) => {
        graph.delete([...edges].map((id) => ({ type: 'edge', id })));
        graph.delete([...gone].map((id) => ({ type: 'node', id })));
        graph.put(newer);
      });
      this.count('saved the changes');

      if (shownGraph(updated.graph) !== shownGraph(base)) {
        this.wrong.push(`something else changed than what the save at ${position} was told`);
      }
    }

    return new Promise((resolve, reject) => {
      const over = (act: () => void) => () => {
        this.writing = undefined;
        act();
      };
      this.writing = {
        finish: over(() => {
          this.saved = { ndjson, halves, position };
          this.changed = noChanges();
          resolve();
        }),
        fail: over(() => {
          this.count('save failed');
          reject(new Error('disk full'));
        }),
      };
    });
  }

  disk(): void {
    if (this.below(4) === 0) {
      this.writing?.fail();
    } else {
      this.writing?.finish();
    }
  }

  async step(): Promise<string> {
    const actions: [number, string, () => void | Promise<void>][] = [
      [6, 'call', () => this.call()],
      [5, 'process', () => this.process()],
      [4, 'answer', () => this.answer()],
      [3, 'others', () => this.others()],
      [10, 'feed', () => this.server.sendFeed()],
      [6, 'copy', () => this.server.sendCopy()],
      [4, 'a little time', () => this.clock.advance(1 + this.below(120))],
      [1, 'much time', () => this.clock.advance(1100)],
      [1, 'break', () => this.breakConnection()],
      [2, 'disk', () => this.disk()],
      [1, 'save', () => void this.engine.save().catch(() => {})],
    ];

    const partial = this.begun !== undefined && this.engine.position === undefined;

    if (this.below(partial ? 2 : 12) === 0) {
      actions.push([4, 'trim', () => this.server.trim()], [6, 'restart', () => this.restart()]);
    }

    let at = this.below(actions.reduce((sum, [weight]) => sum + weight, 0));
    const [, name, act] = actions.find(([weight]) => (at -= weight) < 0) ?? actions[0];
    await act();
    await drain();

    return name;
  }

  check(at: string): void {
    const { stopped, complete, connected } = this.engine.status();
    const { position } = this.engine;
    const { graph } = this.store;
    using base = graph.copyBase();
    const inBase = shownGraph(base);
    const server = position === undefined ? (this.begun ?? '') : this.server.history.get(position);
    expect([at, stopped, this.wrong]).toEqual([at, undefined, []]);
    expect(`${at}\n${inBase}`).toBe(`${at}\n${server}`);

    // What is shown must be the base plus, in order, each guess that is still needed: its call has no outcome yet, or it
    // succeeded at a position the base has not reached.
    using model = newStore(base.toNdjson());
    const needed = this.made.filter((m) => {
      const answer = this.requests.find((r) => r.args.marker === m.marker)?.answer;
      const at = answer && 'position' in answer ? answer.position : 0;

      return m.outcome ? m.outcome.ok && at > (position ?? 0) : true;
    });

    for (const { args } of needed) {
      try {
        model.begin((tx) => guess(tx, args));
      } catch {
        this.count('a guess hidden'); // what it creates is already there
      }
    }

    expect(`${at}\n${shownGraph(graph)}`).toBe(`${at}\n${shownGraph(model.graph)}`);

    const snapshot = this.live.getSnapshot();

    // They are told of the server's changes at most every 100 ms.
    if (Bun.deepEquals(snapshot.rows, graph.query(LIVE))) {
      this.behind = undefined;
    } else {
      this.count('rows not told yet');
      this.behind ??= this.clock.now;
      expect([at, this.clock.now - this.behind < 100]).toEqual([at, true]);
    }

    expect([at, snapshot.complete]).toEqual([at, complete || this.begun !== undefined]);
    expect([at, this.client.getStatus()?.connected]).toEqual([at, connected]);
  }

  /** The server finishes everything, and the feed catches up. */
  async settle(): Promise<void> {
    for (let round = 0; round < 1000; round += 1) {
      this.process();
      this.answer();
      this.server.sendCopy();
      this.server.sendFeed();
      this.writing?.finish();
      await this.clock.advance(20);
      const caughtUp = this.engine.position === this.server.position;

      if (caughtUp && this.requests.every((r) => r.over) && !this.engine.status().pendingCalls) {
        return;
      }
    }

    throw new Error('it did not settle');
  }
}

(hasLib ? describe : describe.skip)('the feed engine against a simulated server', () => {
  test('random calls, failures and connections', async () => {
    const { LENKE_FEED_FROM: from, LENKE_FEED_SEEDS: many } = process.env;
    const seeds = [...Array(Number(many ?? 100)).keys()].map((i) => i + Number(from ?? 0));
    const counts = new Map<string, number>();

    for (const seed of seeds) {
      const sim = new Simulation(seed);
      const trail: string[] = [];

      for (let i = 0; i < 200; i += 1) {
        trail.push(await sim.step());
        sim.check(`seed ${seed} step ${i}: ${trail.slice(-8).join(', ')}`);
      }

      const end = `seed ${seed}, settled`;
      await sim.settle();
      await sim.clock.advance(100);
      sim.check(end);
      expect([end, sim.live.getSnapshot().rows]).toEqual([end, sim.store.graph.query(LIVE)]);
      // No guess is left: what is shown is the base, and the base is the server's.
      expect([end, shownGraph(sim.store.graph)]).toEqual([end, shown(sim.server.view())]);
      // Nothing new is left unsaved once the interval has passed.

      for (let i = 0; i < 3; i += 1) {
        sim.writing?.finish(); // one may have to wait for another
        await sim.clock.advance(500);
      }

      sim.writing?.finish();
      using onDisk = newStore(sim.saved?.ndjson);
      expect([end, shownGraph(onDisk.graph)]).toEqual([end, shown(sim.server.view())]);
      sim.engine.close();
      sim.store.free();
      await drain();
      expect([end, sim.clock.size]).toEqual([end, 0]);

      for (const [what, n] of sim.counts) {
        counts.set(what, (counts.get(what) ?? 0) + n);
      }
    }

    if (many) {
      console.log(Object.fromEntries(counts));
    }

    // A simulation in which something never happens says nothing about it.
    if (seeds.length >= 100) {
      for (const what of [
        'ok',
        'failed',
        'unconfirmed',
        'not-sent',
        'done after its timeout',
        'full copy',
        'a break in long work',
        'restart',
        'a guess hidden',
        'rows not told yet',
        'sent together',
        'saved with guesses open',
        'saved the changes',
        'save failed',
        'restart during a save',
        'a rest added',
        'a damaged rest',
        'restart with only a part',
        'access lost',
        'access gained',
      ]) {
        expect([what, (counts.get(what) ?? 0) >= seeds.length / 5]).toEqual([what, true]);
      }
    }
  }, 120_000);
});
