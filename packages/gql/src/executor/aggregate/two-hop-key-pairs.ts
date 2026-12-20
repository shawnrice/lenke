import type { Graph, Vertex } from '@lenke/core';

import type { Level } from '../chain-shape.js';
import type { Row } from '../core.js';
import { csrFor } from '../csr-cache.js';

export type KeyIds = {
  readonly startKey: (v: Vertex) => number;
  readonly farKey: (v: Vertex) => number;
  readonly keyCount: () => number;
};

/**
 * Item 3022: (start key id, far key id) -> walk count over EXACTLY two hops, as Σ over middles `b` of the outer product
 * of `b`'s start-key tally and end-key tally. Pass 1 interns keys only for vertices some walk binds (a start of a `b`
 * with an end, an end of a `b` with a start); pass 2 tallies per middle and adds `ca · cz` into a DENSE `K × K` array
 * when the key space is small (`K² ≤ 2^22`), else a `Map`. Ids are packed `a · 2^26 + z`, item 3007's encoding.
 */
type Tables = {
  readonly back: ReturnType<typeof csrFor>;
  readonly ahead: ReturnType<typeof csrFor>;
  readonly order: readonly Vertex[];
  readonly startOk: (s: number) => boolean;
  readonly farOk: (z: number) => boolean;
  readonly midOk: (b: number) => boolean;
};

const anyOf = (
  off: ArrayLike<number>,
  nbr: ArrayLike<number>,
  v: number,
  ok: (x: number) => boolean,
): boolean => {
  for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
    if (ok(nbr[k])) {
      return true;
    }
  }

  return false;
};

/** Pass 1: which middles carry a walk, and the key id of every start / end such a middle binds. */
const internPass = (
  t: Tables,
  ids: KeyIds,
): { live: Uint8Array; sid: Int32Array; zid: Int32Array } => {
  const { back, ahead, order, startOk, farOk, midOk } = t;
  const n = order.length;
  const sid = new Int32Array(n).fill(-1);
  const zid = new Int32Array(n).fill(-1);
  const live = new Uint8Array(n);

  for (let b = 0; b < n; b += 1) {
    if (
      !midOk(b) ||
      !anyOf(back.off, back.nbr, b, startOk) ||
      !anyOf(ahead.off, ahead.nbr, b, farOk)
    ) {
      continue;
    }

    live[b] = 1;

    for (let k = back.off[b], end = back.off[b + 1]; k < end; k += 1) {
      const s = back.nbr[k];

      if (sid[s] === -1 && startOk(s)) {
        sid[s] = ids.startKey(order[s]);
      }
    }

    for (let k = ahead.off[b], end = ahead.off[b + 1]; k < end; k += 1) {
      const z = ahead.nbr[k];

      if (zid[z] === -1 && farOk(z)) {
        zid[z] = ids.farKey(order[z]);
      }
    }
  }

  return { live, sid, zid };
};

/** One middle's key tally over its (start or end) neighbours, into `cnt` with the touched ids in `keys`. */
const tally = (
  table: { readonly off: ArrayLike<number>; readonly nbr: ArrayLike<number> },
  b: number,
  idOf: Int32Array,
  ok: (x: number) => boolean,
  into: { readonly cnt: Float64Array; readonly keys: number[] },
): void => {
  const { off, nbr } = table;
  const { cnt, keys } = into;

  for (let k = off[b], end = off[b + 1]; k < end; k += 1) {
    const x = nbr[k];
    const id = idOf[x];

    if (id !== -1 && ok(x)) {
      if (cnt[id] === 0) {
        keys.push(id);
      }

      cnt[id] += 1;
    }
  }
};

/** `1` where `order[v]` carries `label`; `undefined` for no label (every vertex passes). */
export const labelMask = (
  order: readonly Vertex[],
  label: string | undefined,
): Uint8Array | undefined => {
  if (label === undefined) {
    return undefined;
  }

  const mask = new Uint8Array(order.length);

  for (let v = 0; v < order.length; v += 1) {
    mask[v] = order[v].labelSet.has(label) ? 1 : 0;
  }

  return mask;
};

export const twoHopKeyPairCounts = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  ids: KeyIds,
): [number, number][] => {
  const [first, second] = levels;
  const back = csrFor(graph, first.forward, [first.type]);
  const ahead = csrFor(graph, !second.forward, [second.type]);
  const { order } = back;
  // Item 3023: each label resolved ONCE per vertex into a mask — a `Set.has` per NEIGHBOUR in both passes was most of
  // this rung's time at scale (`farOk` + `tally` ~60% of the profile, 200,000 nodes, fanout 8).
  const sMask = labelMask(order, startLabel);
  const zMask = labelMask(order, second.label);
  const bMask = labelMask(order, first.label);
  const t: Tables = {
    back,
    ahead,
    order,
    startOk: (s) => sMask === undefined || sMask[s] === 1,
    farOk: (z) => zMask === undefined || zMask[z] === 1,
    midOk: (b) => bMask === undefined || bMask[b] === 1,
  };
  const { live, sid, zid } = internPass(t, ids);
  const K = ids.keyCount();
  const SHIFT = 2 ** 26;
  const dense = K * K <= 2 ** 22 ? new Float64Array(K * K) : undefined;
  const sparse = new Map<number, number>();
  const inCnt = new Float64Array(K);
  const outCnt = new Float64Array(K);
  const inKeys: number[] = [];
  const outKeys: number[] = [];

  for (let b = 0; b < order.length; b += 1) {
    if (live[b] === 0) {
      continue;
    }

    tally(back, b, sid, t.startOk, { cnt: inCnt, keys: inKeys });
    tally(ahead, b, zid, t.farOk, { cnt: outCnt, keys: outKeys });

    for (const a of inKeys) {
      const ca = inCnt[a];

      for (const z of outKeys) {
        if (dense === undefined) {
          const id = a * SHIFT + z;

          sparse.set(id, (sparse.get(id) ?? 0) + ca * outCnt[z]);
        } else {
          dense[a * K + z] += ca * outCnt[z];
        }
      }

      inCnt[a] = 0;
    }

    for (const z of outKeys) {
      outCnt[z] = 0;
    }

    inKeys.length = 0;
    outKeys.length = 0;
  }

  if (dense === undefined) {
    return [...sparse];
  }

  const out: [number, number][] = [];

  for (let i = 0; i < dense.length; i += 1) {
    if (dense[i] !== 0) {
      out.push([Math.floor(i / K) * SHIFT + (i % K), dense[i]]);
    }
  }

  return out;
};

/**
 * Item 3118: item 3007's two-key count over ONE hop, off the CSR. It went through `pairWalks` with a `Map` get per
 * edge for each end's key id and a `Map` per group (185 ms at 200,000 nodes / fanout 8, mixed schema). A first pass
 * interns the keys of the vertices that are in at least one row (the start's key, then its far keys, so nothing
 * outside a row is evaluated); a second tallies `(start id, far id)` per edge into a dense `K x K` array (sparse past
 * 2^22). Same encoding as `twoHopKeyPairCounts`: `[a * 2^26 + z, count]`.
 */
export const oneHopKeyPairCounts = (
  graph: Graph,
  level: Level,
  startLabel: string | undefined,
  ids: KeyIds,
): [number, number][] => {
  const { order, off, nbr } = csrFor(graph, !level.forward, [level.type]);
  const sMask = labelMask(order, startLabel);
  const zMask = labelMask(order, level.label);
  const sid = new Int32Array(order.length).fill(-1);
  const zid = new Int32Array(order.length).fill(-1);

  for (let s = 0; s < order.length; s += 1) {
    if (sMask?.[s] === 0) {
      continue;
    }

    let any = false;

    for (let k = off[s]; k < off[s + 1] && !any; k += 1) {
      any = zMask === undefined || zMask[nbr[k]] === 1;
    }

    if (!any) {
      continue;
    }

    sid[s] = ids.startKey(order[s]);

    for (let k = off[s]; k < off[s + 1]; k += 1) {
      const z = nbr[k];

      if (zid[z] < 0 && (zMask === undefined || zMask[z] === 1)) {
        zid[z] = ids.farKey(order[z]);
      }
    }
  }

  const K = ids.keyCount();
  const SHIFT = 2 ** 26;
  const dense = K * K <= 2 ** 22 ? new Float64Array(K * K) : undefined;
  const sparse = new Map<number, number>();

  for (let s = 0; s < order.length; s += 1) {
    const a = sid[s];

    if (a < 0) {
      continue;
    }

    for (let k = off[s]; k < off[s + 1]; k += 1) {
      const z = zid[nbr[k]];

      if (z < 0) {
        continue;
      }

      if (dense === undefined) {
        const id = a * SHIFT + z;

        sparse.set(id, (sparse.get(id) ?? 0) + 1);
      } else {
        dense[a * K + z] += 1;
      }
    }
  }

  if (dense === undefined) {
    return [...sparse];
  }

  const out: [number, number][] = [];

  for (let i = 0; i < dense.length; i += 1) {
    if (dense[i] !== 0) {
      out.push([Math.floor(i / K) * SHIFT + (i % K), dense[i]]);
    }
  }

  return out;
};

/** One output row of item 3007's two-key count: `id` packs (start key id, far key id) as `a · 2^26 + z`. */
export const twoKeyRow = (
  id: number,
  n: number,
  names: readonly string[],
  roles: readonly (string | undefined)[],
  values: readonly unknown[],
): Row => {
  const a = Math.floor(id / 2 ** 26);
  const z = id - a * 2 ** 26;
  const row: Row = {};

  for (const [i, name] of names.entries()) {
    row[name] = roles[i] === 'count' ? n : values[roles[i] === 'start' ? a : z];
  }

  return row;
};
