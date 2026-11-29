# Deferred work escapes the bench

_A cost queued in a microtask/timer lands outside the bench's timing window - measure the drain separately or the screen calls the change free both ways_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

**A hot path that queues a microtask or a timer has a cost the benchmark cannot see.** A tight synchronous loop never drains its own microtasks, so the work lands after the timer stops — and in a repped bench, inside the NEXT rep's window.

Found in item 171 (commit f9772e59): `Graph`'s mutation hook queued a microtask per write that called `scheduleNotify()` — a `clearTimeout` + `setTimeout` pair — whose `notify` then iterated an EMPTY listener set during bulk ingest. Over 1,000,000 edges the deferred drain was **258ms**, and the `decode ndjson` bench row was **identical before and after the fix** (2709.7 vs 2755.5). It survived 170 audit items because of that.

**How to apply:** when probing a write path, time the loop and the drain separately:

```ts
const t = performance.now();
/* the loop */
const loop = performance.now() - t;
const t2 = performance.now();
await new Promise<void>((r) => {
  queueMicrotask(() => r());
});
const drain = performance.now() - t2;
```

The guard that paid: `if (this.listeners.size === 0) return;` in `scheduleNotify`. 461ns→262ns per small write (**1.76x**), with the SUBSCRIBED case as the control at 453→456ns (flat) — that control is what makes it a removal of pointless work rather than a trade. Keep the reactive bookkeeping (`version`, `epoch` are public and pollable without subscribing); skip only the scheduling.

**Also from that item, two probe-design traps:** running several 1.2M-element-graph variants in ONE process gives an impossible ordering, because the previous graph is garbage and min-of-N does not fix cross-iteration GC — use one variant per process. And `addEdge` with **no** id is _slower_, because omitting it makes the engine generate one with `rando()`.

Retracted there: `indexEdgeLabel` (20% of the addEdge profile) is 5 `Map.get`s + 3 `Set.add`s + 400k Map/Set allocations — the three-index design, confirming `ts-ingest-is-constant-factor` rather than overturning it.

Related: [harness-must-resemble-caller](harness-must-resemble-caller.md), [empty-predicate-bench-trap](empty-predicate-bench-trap.md).
