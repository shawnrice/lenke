// A reported bug in the sync host. Run: bun test packages/sync/src/reported-bugs.test.ts
import { describe, expect, test } from 'bun:test';

import type { LiveQuery, Row, Store } from '@lenke/native';

import { createSyncHost } from './host.js';
import type { HostMessage } from './protocol.js';

// =====================================================================
// Bug 2: cellChanged() (via diffRows) runs OUTSIDE push()'s try/catch, so an
// unstringifiable object-valued cell (e.g. one holding a BigInt) throws out of
// the store-notify callback and breaks the push loop instead of being handled.
//
// Note: the real graph query() path decodes via JSON.parse and can only ever
// produce JSON-safe cells, so it cannot itself surface a BigInt. We drive the
// exact host code path with a minimal fake Store whose keyed subscription's
// object cell mutates into a BigInt-bearing object between pushes — proving the
// unguarded JSON.stringify escapes push().
// =====================================================================
describe('reported-bug #2 · unstringifiable cell escapes push()', () => {
  test('a BigInt-bearing object cell does not throw out of the push loop', () => {
    // A controllable single-key result. First push: a plain object cell. Second
    // push: same key, a NEW object cell containing a BigInt — cellChanged then
    // compares two objects and JSON.stringify()s them.
    let rows: Row[] = [{ id: 'k1', data: { v: 1 } }];
    let notify: () => void = () => {};

    const fakeLive: LiveQuery<Row> = {
      subscribe: (cb) => {
        notify = cb;

        return () => {
          notify = () => {};
        };
      },
      getSnapshot: () => rows,
    };

    const fakeStore = {
      graph: {} as never,
      version: 1,
      mutate: <T>(fn: (g: never) => T) => fn({} as never),
      liveQuery: () => fakeLive,
      liveGremlin: () => fakeLive as LiveQuery<unknown>,
    } as unknown as Store;

    const sent: HostMessage[] = [];
    const host = createSyncHost(fakeStore, { send: (m) => sent.push(m) });

    // Keyed subscription → the diff path (cellChanged) is exercised.
    host.receive({ type: 'subscribe', sub: 's1', query: 'ignored', key: 'id' });

    // Now the same key's object cell changes into a BigInt-bearing object and a
    // push fires. cellChanged → JSON.stringify({ v: 1n }) throws.
    rows = [{ id: 'k1', data: { v: 1n } }];

    // Correct behavior: push() should not throw; the subscription should survive
    // (the failure handled like a snapshot failure, not propagated to the caller
    // of the store-notify callback).
    expect(() => notify()).not.toThrow();
    expect(host.subscriptionCount()).toBe(1); // and the subscription should still stand
  });
});
