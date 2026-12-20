/**
 * Item 2994: `V()[.hasLabel(L)].repeat(<one hop>).times(k).emit().count()` — the post-form `emit()` emits every body
 * application's output once (TinkerPop: AFTER each iteration; the final iteration's traversers are emitted, not
 * doubled), so the count is Σ over lengths 1..k of the number of walks of that length from the starts. One forward
 * recurrence over the cached chain tables gives each length's total, with no traverser: `hasLabel(Q)` x2 over 50,000
 * vertices was 73.5 ms (333,340 = 66,668 + 266,672 emitted).
 *
 * `repeat` applies no uniqueness (item 2946), so a length-l emission is one per WALK. Declined: a pre-form
 * `emitBefore` (it also emits the starts), an `emit(<filter>)`, an `until`, a body other than one bare hop, `times`
 * outside 1..16, and a hop naming other than ONE type when any edge carries two (item 2987's rule).
 */
import type { Graph } from '@lenke/core';

import type { Plan } from '../../ast.js';
import { bare, headOf } from '../aggregate/walk-count-reduce.js';
import { chainCsrFor } from '../routes/count-shortcut.js';

export const repeatEmitCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);

  if (head === undefined || steps.length !== head.next + 2) {
    return undefined;
  }

  const repeat = steps[head.next];
  const tail = steps[head.next + 1];

  if (
    repeat.kind !== 'repeat' ||
    tail.kind !== 'count' ||
    tail.scope === 'local' ||
    repeat.until !== undefined ||
    repeat.emitBefore === true ||
    repeat.emit?.steps.length !== 0 ||
    repeat.times === undefined ||
    repeat.times < 1 ||
    repeat.times > 16 ||
    repeat.body.steps.length !== 1
  ) {
    return undefined;
  }

  const [hop] = repeat.body.steps;

  if (
    (hop.kind !== 'out' && hop.kind !== 'in' && hop.kind !== 'both') ||
    !bare(hop, ['labels']) ||
    (hop.labels.length !== 1 && graph.multiTypeEdgeCount !== 0)
  ) {
    return undefined;
  }

  const { vtx } = chainCsrFor(graph, true, hop.labels);
  const n = vtx.length;
  const tables = (hop.kind === 'both' ? [true, false] : [hop.kind === 'out']).map(
    (forward) => chainCsrFor(graph, forward, hop.labels).memo,
  );
  let c = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    c[v] = head.label === undefined || vtx[v].labelSet.has(head.label) ? 1 : 0;
  }

  let total = 0;

  for (let level = 0; level < repeat.times; level += 1) {
    const next = new Float64Array(n);

    for (const { flat, off, len } of tables) {
      for (let v = 0; v < n; v += 1) {
        const w = c[v];

        if (w !== 0) {
          for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
            next[flat[j]] += w;
          }
        }
      }
    }

    for (let v = 0; v < n; v += 1) {
      total += next[v];
    }

    c = next;
  }

  return [total];
};
