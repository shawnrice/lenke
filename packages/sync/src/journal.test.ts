// The write journal: the pending-write queue is truth on the client until upstream
// acks it, so it must survive everything the snapshot does not (a version bump, a
// corrupt or cleared snapshot), and a reload must neither lose a write nor apply
// one twice. Run: bun test packages/sync/src/journal.test.ts
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { createStore, graphFromNdjson, type Store } from '@lenke/native';
import { createFfiEngineBackend } from '@lenke/native/ffi-engine';

import { createSyncEngine, type SyncWrite } from './engine.js';
import { decodeJournal, encodeJournal, openWriteJournal } from './journal.js';
import {
  createSnapshotStore,
  graphFromSnapshot,
  importSnapshotKey,
  memorySnapshotStorage,
  opfsStorage,
  type SnapshotStorage,
} from './snapshot.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB_EXT = LIB_EXTENSIONS[process.platform] ?? 'so';
const LIB = new URL(
  `../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXT}`,
  import.meta.url,
).pathname;
const hasLib = existsSync(LIB);

if (!hasLib) {
  console.warn(`[journal.test] skipping: ${LIB} not found — run \`bun run build:rust\` first.`);
}

const suite = hasLib ? describe : describe.skip;
const backend = hasLib ? createFfiEngineBackend(LIB) : undefined;

const SEED = [
  '{"type":"node","id":"a","labels":["Person"],"properties":{"name":"marko"}}',
  '{"type":"node","id":"b","labels":["Person"],"properties":{"name":"vadas"}}',
].join('\n');

const created: Store[] = [];
const track = (store: Store): Store => {
  created.push(store);

  return store;
};

afterEach(() => {
  for (const store of created.splice(0)) {
    store.free();
  }
});

const newStore = (seed: string = SEED): Store =>
  track(createStore(graphFromNdjson(backend!, new TextEncoder().encode(seed))));

const EXPECT = { schemaVersion: 'v1', userId: 'shawn' };
const KEY_BYTES = new Uint8Array(32).map((_, i) => i * 7 + 1);
const PLAIN = { unencrypted: true } as const;
const insert = (n: string): SyncWrite => ({ text: 'INSERT (:Person {name: $n})', params: { n } });

const tick = (): Promise<void> =>
  new Promise((r) => {
    setTimeout(r, 5);
  });

const names = (store: Store): string[] =>
  store.graph
    .query('MATCH (p:Person) RETURN p.name AS n')
    .map((r) => String(r.n))
    .toSorted();

// An upstream that holds every push until the test releases it.
const heldUpstream = () => {
  const pushed: SyncWrite[] = [];
  const waiting: (() => void)[] = [];

  return {
    pushed,
    upstream: {
      push: (w: SyncWrite) =>
        new Promise<void>((resolve) => {
          pushed.push(w);
          waiting.push(resolve);
        }),
    },
    ackAll: async () => {
      while (waiting.length > 0) {
        waiting.shift()!();
        await tick();
      }
    },
  };
};

// Durable sinks that outlive a "session", and an ordered log of every write.
const disk = () => {
  const order: string[] = [];
  const spy = (name: string, inner: SnapshotStorage = memorySnapshotStorage()) => ({
    ...inner,
    write: async (b: Uint8Array) => {
      order.push(name);
      await inner.write(b);
    },
  });

  return { order, snapshot: spy('snapshot'), journal: spy('journal') };
};

// One app session: boot from whatever is on `d`, run an engine with a held upstream.
const boot = async (d: ReturnType<typeof disk>, key: CryptoKey, schemaVersion = 'v1') => {
  const snapshots = createSnapshotStore({ filename: 's.lnks', key, durable: d.snapshot });
  const snap = await snapshots.load({ ...EXPECT, schemaVersion });
  const restored = await openWriteJournal({
    filename: 's.wal',
    userId: EXPECT.userId,
    key,
    snapshot: snap,
    durable: d.journal,
  });
  const store = snap ? track(createStore(graphFromSnapshot(backend!, snap))) : newStore('\n');
  const up = heldUpstream();
  const engine = createSyncEngine({
    store,
    journal: restored.journal,
    initialWrites: restored.initialWrites,
    replayWrites: restored.replayWrites,
    upstream: up.upstream,
  });
  const save = () => snapshots.save(store, { ...EXPECT, schemaVersion, journal: restored.journal });

  return { snap, restored, store, engine, up, save };
};

suite('@lenke/sync journal · codec', () => {
  test('round-trips plaintext and sealed; another user or key reads as absent', async () => {
    const key = await importSnapshotKey(KEY_BYTES);
    const writes = [insert('x'), { text: "g.addV('Person')", lang: 'gremlin' as const }];
    const header = { formatVersion: 1, userId: 'shawn', headSeq: 41 };

    for (const crypto of [PLAIN, { key }]) {
      const bytes = await encodeJournal(header, writes, crypto);
      expect(await decodeJournal(bytes, 'shawn', crypto)).toEqual({ headSeq: 41, writes });
      expect(await decodeJournal(bytes, 'someone-else', crypto)).toBeNull();
    }

    const sealed = await encodeJournal(header, writes, { key });
    const other = await importSnapshotKey(new Uint8Array(32).map((_, i) => i + 99));
    expect(await decodeJournal(sealed, 'shawn', { key: other })).toBeNull();
    expect(await decodeJournal(sealed, 'shawn', PLAIN)).toBeNull();
    expect(await decodeJournal(sealed.subarray(0, sealed.byteLength - 3), 'shawn', { key })).toBe(
      null,
    );
  });

  test('a text-less entry is dropped, not queued to fail forever', async () => {
    const bytes = await encodeJournal(
      { formatVersion: 1, userId: 'shawn', headSeq: 0 },
      [insert('ok'), { params: { n: 'no-text' } } as unknown as SyncWrite],
      PLAIN,
    );
    expect((await decodeJournal(bytes, 'shawn', PLAIN))!.writes).toEqual([insert('ok')]);
  });

  test('the OPFS sink refuses a plaintext journal like a plaintext snapshot', async () => {
    const plain = await encodeJournal({ formatVersion: 1, userId: 'u', headSeq: 0 }, [], PLAIN);
    expect(opfsStorage('j').write(plain)).rejects.toThrow(/refusing to write an unencrypted/);

    const key = await importSnapshotKey(KEY_BYTES);
    const sealed = await encodeJournal({ formatVersion: 1, userId: 'u', headSeq: 0 }, [], { key });
    // No OPFS in this runtime: the sealed one gets past the guard and fails on access.
    expect(opfsStorage('j').write(sealed)).rejects.not.toThrow(/refusing to write an unencrypted/);
  });
});

suite('@lenke/sync journal · warm boot', () => {
  test('writes before the snapshot re-queue; writes after it replay once; none is lost', async () => {
    const key = await importSnapshotKey(KEY_BYTES);
    const d = disk();

    // Session 1: one write, a snapshot, another write, then the tab dies.
    const s1 = await boot(d, key);
    s1.engine.mutate(insert('before').text, insert('before').params);
    await s1.save();
    s1.engine.mutate(insert('after').text, insert('after').params);
    await s1.restored.journal.flush();
    expect(s1.up.pushed).toHaveLength(1); // the second waits behind the first

    // Session 2: the snapshot holds 'before' but not 'after'.
    const s2 = await boot(d, key);
    expect(s2.snap!.header.journalSeq).toBe(1);
    expect(s2.restored.initialWrites).toEqual([insert('before')]);
    expect(s2.restored.replayWrites).toEqual([insert('after')]);
    // Each write is in the graph exactly once.
    expect(names(s2.store)).toEqual(['after', 'before']); // session 1 booted cold

    // Both go upstream, oldest first, and leave the journal as upstream acks them.
    await tick();
    await s2.up.ackAll();
    expect(s2.up.pushed).toEqual([insert('before'), insert('after')]);
    expect(s2.engine.pendingWrites()).toBe(0);
    await s2.restored.journal.flush();

    const s3 = await boot(d, key);
    expect(s3.restored.initialWrites).toEqual([]);
    expect(s3.restored.replayWrites).toEqual([]);
    expect(s3.restored.journal.nextSeq).toBe(2); // numbering never restarts
  });

  test('a schema version bump drops the snapshot but not the pending writes', async () => {
    const key = await importSnapshotKey(KEY_BYTES);
    const d = disk();

    const s1 = await boot(d, key);
    s1.engine.mutate(insert('offline').text, insert('offline').params);
    await s1.save();

    const s2 = await boot(d, key, 'v2'); // the app shipped a new schema
    expect(s2.snap).toBeNull(); // cold boot
    // The write is still owed upstream; it is queued, not applied to the empty graph.
    expect(s2.restored.initialWrites).toEqual([insert('offline')]);
    expect(s2.restored.replayWrites).toEqual([]);
    expect(names(s2.store)).toEqual([]);
    await tick();
    expect(s2.up.pushed).toEqual([insert('offline')]);
  });

  test('the journal lands before the snapshot that depends on it', async () => {
    const key = await importSnapshotKey(KEY_BYTES);
    const d = disk();
    const s1 = await boot(d, key);

    s1.engine.mutate(insert('x').text, insert('x').params);
    await s1.save(); // in the same tick as the write: the journal save is still in flight
    expect(d.order.indexOf('journal')).toBeGreaterThanOrEqual(0);
    expect(d.order.indexOf('journal')).toBeLessThan(d.order.indexOf('snapshot'));
  });

  test('a failed journal save fails the snapshot save, so no snapshot outruns it', async () => {
    const key = await importSnapshotKey(KEY_BYTES);
    const d = disk();
    const errors: unknown[] = [];
    let full = true;
    const flaky: SnapshotStorage = {
      ...memorySnapshotStorage(),
      write: () => (full ? Promise.reject(new Error('quota')) : Promise.resolve()),
    };
    const snapshots = createSnapshotStore({ filename: 's', key, durable: d.snapshot });
    const { journal } = await openWriteJournal({
      filename: 's.wal',
      userId: 'shawn',
      key,
      snapshot: null,
      durable: flaky,
      onError: (e) => errors.push(e),
    });
    const store = newStore();
    const engine = createSyncEngine({ store, journal, upstream: heldUpstream().upstream });

    engine.mutate(insert('x').text, insert('x').params);
    expect(snapshots.save(store, { ...EXPECT, journal })).rejects.toThrow('quota');
    await tick();
    expect(d.order).not.toContain('snapshot');
    expect(errors.length).toBeGreaterThan(0);

    full = false; // space freed: the next flush retries and the save goes through
    await snapshots.save(store, { ...EXPECT, journal });
    expect(d.order).toContain('snapshot');
  });

  test('an unreadable journal is reported, and numbering resumes at the snapshot mark', async () => {
    const key = await importSnapshotKey(KEY_BYTES);
    const d = disk();
    const s1 = await boot(d, key);
    s1.engine.mutate(insert('x').text, insert('x').params);
    await s1.save();

    await d.journal.write(new Uint8Array([1, 2, 3])); // corrupted
    const errors: unknown[] = [];
    const snap = await createSnapshotStore({ filename: 's', key, durable: d.snapshot }).load(
      EXPECT,
    );
    const restored = await openWriteJournal({
      filename: 's.wal',
      userId: 'shawn',
      key,
      snapshot: snap,
      durable: d.journal,
      onError: (e) => errors.push(e),
    });

    expect(errors).toHaveLength(1);
    expect(restored.initialWrites).toEqual([]);
    // A write made now must not be taken for one the snapshot already holds.
    expect(restored.journal.nextSeq).toBe(snap!.header.journalSeq);
  });

  test('a readable journal older than the snapshot is renumbered to end at its mark', async () => {
    const key = await importSnapshotKey(KEY_BYTES);
    const d = disk();
    const s1 = await boot(d, key);
    s1.engine.mutate(insert('x').text, insert('x').params);
    s1.engine.mutate(insert('y').text, insert('y').params);
    await s1.save(); // journalSeq 2

    // An older journal (one pending write, numbered from 0) replaces the real one.
    await d.journal.write(
      await encodeJournal({ formatVersion: 1, userId: 'shawn', headSeq: 0 }, [insert('x')], {
        key,
      }),
    );
    const s2 = await boot(d, key);

    // Its entry predates the snapshot: queued, not applied again.
    expect(s2.restored.initialWrites).toEqual([insert('x')]);
    expect(s2.restored.replayWrites).toEqual([]);
    expect(s2.restored.journal.nextSeq).toBe(2);
  });

  test('without a key the journal stays in memory and never reaches the durable sink', async () => {
    const d = disk();
    const { journal } = await openWriteJournal({
      filename: 's.wal',
      userId: 'shawn',
      snapshot: null,
      durable: d.journal,
    });
    journal.append(insert('x'));
    await journal.flush();
    expect(d.order).toEqual([]);
  });
});
