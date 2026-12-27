/** A simulated server and a clock the test controls, for the feed engine's tests. */
import { existsSync } from 'node:fs';

import {
  type Backend,
  createStackedGraph,
  createStore,
  type RustGraph,
  type StackedStore,
} from '@lenke/native';
import { createFfiEngineBackend } from '@lenke/native/ffi-engine';

import type { FeedChange, FeedMessage, FullCopyMessage } from '../../feed/messages.js';
import type { Timers } from '../../feed/stream.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB_EXT = LIB_EXTENSIONS[process.platform] ?? 'so';
const LIB = new URL(
  `../../../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXT}`,
  import.meta.url,
).pathname;

export const hasLib = existsSync(LIB);

if (!hasLib) {
  console.warn(`[feed tests] skipping: ${LIB} not found — run \`bun run build:rust\` first.`);
}

export const newBackend = (): Backend => createFfiEngineBackend(LIB);

export const newStore = (ndjson: string | Uint8Array = ''): StackedStore =>
  createStore(createStackedGraph(newBackend(), ndjson));

/** A store that holds these blocks. */
export const storeOf = (blocks: Iterable<Uint8Array>): StackedStore => {
  const store = newStore();
  const next = store.graph.nextBase({ keep: true });

  for (const block of blocks) {
    next.add(block);
  }

  next.swap();
  next.free();

  return store;
};

/** Let everything that is already due run: promises, however long the chain. */
export const drain = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Time that moves only when told to. */
export class Clock implements Timers {
  now = 0;
  private due = new Map<number, { at: number; fn: () => void }>();
  private next = 1;

  /** `rests` is whether long work pauses at this step. Usually nothing in a test takes long. */
  constructor(private rests: () => boolean = () => false) {}

  breathe = (): Promise<void> | undefined =>
    this.rests()
      ? new Promise((resolve) => {
          this.set(resolve, 0);
        })
      : undefined;

  set = (fn: () => void, ms: number): number => {
    this.due.set(this.next, { at: this.now + ms, fn });
    this.next += 1;

    return this.next - 1;
  };

  clear = (timer: unknown): void => {
    this.due.delete(timer as number);
  };

  /** Move on by `ms`, running each timer at its time and letting what it started finish. */
  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    await drain();

    for (;;) {
      const [first] = [...this.due]
        .filter(([, timer]) => timer.at <= end)
        .sort(([a, x], [b, y]) => x.at - y.at || a - b);

      if (!first) {
        break;
      }

      this.due.delete(first[0]);
      this.now = Math.max(this.now, first[1].at);
      first[1].fn();
      await drain();
    }

    this.now = end;
  }

  get size(): number {
    return this.due.size;
  }
}

type Item<T> = { value: T } | { end: true } | { error: unknown };

/** An async iterable that is fed from outside. */
export class Channel<T> implements AsyncIterable<T> {
  private queue: Item<T>[] = [];
  private wake: (() => void) | undefined;

  private add(item: Item<T>): void {
    this.queue.push(item);
    this.wake?.();
  }

  push(value: T): void {
    this.add({ value });
  }

  end(): void {
    this.add({ end: true });
  }

  fail(error: unknown): void {
    this.add({ error });
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (;;) {
      const item = this.queue.shift();

      if (!item) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      } else if ('error' in item) {
        throw item.error;
      } else if ('end' in item) {
        return;
      } else {
        yield item.value;
      }
    }
  }
}

type NodeState = { labels: string[]; properties: Record<string, unknown> };
type EdgeState = NodeState & { from: string; to: string };
export type View = { nodes: Map<string, NodeState>; edges: Map<string, EdgeState> };

const sorted = (value: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));

const line = (type: 'node' | 'edge', id: string, state: NodeState | EdgeState): string =>
  JSON.stringify({
    type,
    id,
    labels: [...state.labels].sort(),
    properties: sorted({ ...state.properties, id }),
    ...('from' in state ? { from: state.from, to: state.to } : {}),
  });

/** What a view holds, in a form two graphs can be compared by. */
export const shown = (view: View): string =>
  [
    ...[...view.nodes].map(([id, state]) => line('node', id, state)),
    ...[...view.edges].map(([id, state]) => line('edge', id, state)),
  ]
    .sort()
    .join('\n');

export const shownGraph = (graph: RustGraph): string => {
  const view: View = { nodes: new Map(), edges: new Map() };

  for (const text of new TextDecoder().decode(graph.toNdjson()).split('\n').filter(Boolean)) {
    const { type, id, ...state } = JSON.parse(text) as { type: string; id: string } & EdgeState;
    (type === 'node' ? view.nodes : view.edges).set(id, {
      ...state,
      properties: state.properties ?? {},
    });
  }

  return shown(view);
};

/** What one user sees of a server's data turning into something else, as the changes the feed would carry. */
const difference = (before: View, after: View, either: () => boolean): FeedChange[] => {
  const changes: FeedChange[] = [];

  for (const [id, { from, to }] of before.edges) {
    const cascades = !after.nodes.has(from) || !after.nodes.has(to);

    // An edge that goes with its node may or may not be mentioned.
    if (!after.edges.has(id) && (!cascades || either())) {
      changes.push({ op: 'delete', type: 'edge', id });
    }
  }

  for (const id of before.nodes.keys()) {
    if (!after.nodes.has(id)) {
      changes.push({ op: 'delete', type: 'node', id });
    }
  }

  for (const type of ['node', 'edge'] as const) {
    const [was, is] = type === 'node' ? [before.nodes, after.nodes] : [before.edges, after.edges];

    for (const [id, state] of is) {
      const old = was.get(id);

      if (old && line(type, id, old) === line(type, id, state)) {
        continue;
      }

      const whole = { op: 'put', type, id, ...state } as FeedChange;
      const sameShape =
        old &&
        JSON.stringify({ ...old, properties: 0 }) === JSON.stringify({ ...state, properties: 0 });
      const removed = old && Object.keys(old.properties).some((key) => !(key in state.properties));

      if (old && sameShape && !removed && either()) {
        const properties = Object.fromEntries(
          Object.entries(state.properties).filter(([key, value]) => old.properties[key] !== value),
        );
        changes.push({ op: 'merge', type, id, properties });
      } else {
        changes.push(whole);
      }
    }
  }

  return changes;
};

/** One user's view of an authoritative server, with a feed, full copies and a history to check against. */
export class Server {
  data: View = { nodes: new Map(), edges: new Map() };
  /** Nodes this user may not see. */
  secret = new Set<string>();
  position = 1;
  /** What the user could see at each position. */
  history = new Map<number, string>();
  private log: { position: number; changes: FeedChange[] }[] = [];
  private trimmed = 0;
  feeds: { channel: Channel<FeedMessage>; cursor: number; dead: boolean }[] = [];
  copies: { channel: Channel<FullCopyMessage>; rest: FullCopyMessage[] }[] = [];

  /** `chance(n)` is true once in `n` times. */
  constructor(private chance: (n: number) => boolean) {
    this.history.set(1, shown(this.view()));
  }

  view(): View {
    const { nodes, edges } = this.data;
    const visible = new Map([...nodes].filter(([id]) => !this.secret.has(id)));

    return {
      nodes: visible,
      edges: new Map([...edges].filter(([, e]) => visible.has(e.from) && visible.has(e.to))),
    };
  }

  /** One transaction. It throws, and changes nothing, if `write` does. */
  commit(write: (data: View) => void): number {
    const before = structuredClone(this.view());
    const undo = structuredClone(this.data);

    try {
      write(this.data);
    } catch (error) {
      this.data = undo;

      throw error;
    }

    const at = this.position + (this.chance(3) ? 3 : 1);
    // Copied, because later transactions write to the same objects.
    const changes = structuredClone(difference(before, this.view(), () => this.chance(2)));

    // Positions at which this user has nothing.
    for (let p = this.position + 1; p < at; p += 1) {
      this.history.set(p, shown(before));
    }

    this.position = at;
    this.history.set(at, shown(this.view()));

    if (changes.length > 0) {
      this.log.push({ position: at, changes });
    }

    return at;
  }

  /** Delete everything the feed has carried so far. */
  trim(): void {
    this.trimmed = this.position;
    this.log = [];
  }

  feed = (after: number): Channel<FeedMessage> => {
    const channel = new Channel<FeedMessage>();
    this.feeds.push({ channel, cursor: after, dead: false });

    return channel;
  };

  fullCopy = (): Channel<FullCopyMessage> => {
    const channel = new Channel<FullCopyMessage>();
    const { nodes, edges } = structuredClone(this.view());
    const elements = [
      ...[...edges].map(([id, state]) => ({ type: 'edge' as const, id, ...state })),
      ...[...nodes].map(([id, state]) => ({ type: 'node' as const, id, ...state })),
    ];
    const half = elements.length >> 1;
    this.copies.push({
      channel,
      rest: [
        { elements: elements.slice(0, half) },
        { elements: elements.slice(half) },
        { position: this.position },
      ],
    });

    return channel;
  };

  /** Send the next thing on the newest feed: the next transaction, or a heartbeat if there is none. */
  sendFeed(): void {
    const feed = this.feeds.at(-1);

    if (!feed || feed.dead) {
      return;
    }

    if (feed.cursor < this.trimmed) {
      feed.channel.push({ tooFarBehind: true });

      return;
    }

    const next = this.log.find((entry) => entry.position > feed.cursor);
    const message = next ?? { position: this.position, changes: [] };
    feed.cursor = message.position;
    feed.channel.push(structuredClone(message));
  }

  /** Send the next part of the newest full copy. */
  sendCopy(): void {
    const copy = this.copies.at(-1);
    const message = copy?.rest.shift();

    if (copy && message) {
      copy.channel.push(message);
    }
  }
}
