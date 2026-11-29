# Ts edge insert is adjacency

_The real per-stage cost of a TS edge insert, by ablation — adjacency is 34% (not the recorded 71%) and per-write reactive bookkeeping is 17.6%_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

**The 71% figure is WITHDRAWN (audit item 201). It is 34.1%.** Measured by ABLATION on the real
path (`new Graph()`, real `addVertex`/`addEdge`, 200k vertices + 1M edges, min of 5): a real edge
insert is **2786ns/edge**; a bare two-level spine write is 128ns.

| stage                                              | ns/edge |     share |
| -------------------------------------------------- | ------: | --------: |
| `indexEdgeLabel` (all three spines)                |     959 | **34.1%** |
| **`markMutated` — per-write reactive bookkeeping** |     490 | **17.6%** |
| the `EmitterEvent` + emit at the `EdgeAdded` site  |     396 |     14.4% |
| two `getVertexById` endpoint re-resolves           |     145 |      5.2% |
| `validateElementNames`                             |      81 |      2.9% |
| `recordUndo` closure                               |      69 |      2.5% |
| cardinality gate                                   |      69 |      2.5% |
| edge property index                                |      64 |      2.3% |
| constraint gate block                              |      62 |      2.2% |
| `Edge` construction spread                         |      34 |      1.2% |

**⚠️ The table above is uniformly ~7% HIGH (item 203): the fixture supplied no edge id**, so every
figure includes `rando()` = `crypto.randomUUID()`. A real decode reads ids from the file —
`bench-corpus` says "give edges ids" for exactly this reason. With ids an edge is **2392ns
against native's 641ns, 3.7x**, and that is the number to quote.

**THE INSERT PATH IS CLOSED (item 203). Don't open a fourth item on it.** Nothing above 100ns is
unexamined; the 3.7x is spread across a dozen stages of 2-34%, each load-bearing or refuted. That
is a constant-factor gap, which `ts-ingest-is-constant-factor` reached by another route — not a
missing path.

**Attribute an insert by ablation on the real path, never by timing an equivalent loop.** An
isolated micro of the adjacency write priced it at 384ns against 959ns real — understating 2.5x.
Third instance on this one row: `crypto.randomUUID()` costs **32ns** standalone but omitting the
id costs **179ns in situ** — the generator is not the cost, the 36-char STRING is, because it makes
every later id-keyed map operation dearer. So replacing it with a non-crypto id buys 7ns;
`rando`'s doc comment claiming "not-cyrptographically-secure" is a DOC bug, not an opportunity.
That is [harness-must-resemble-caller](harness-must-resemble-caller.md) three times here.

**`markMutated` (490ns, 17.6%) has NO extractable win — three fixes measured and refuted
(item 202). Do not re-open it.** A 17.6% share is not a 17.6% opportunity.

| piece                                        | ns/edge | verdict                                                            |
| -------------------------------------------- | ------: | ------------------------------------------------------------------ |
| `tokensOf(event)`                            |      97 | load-bearing — tokens must be read synchronously                   |
| `queueMicrotask` + the whole deferred body   |      93 | **coalescing to one microtask per batch = 0.4% of total. REFUTED** |
| the `TX_TOKENS` symbol lookup (a shape miss) |  ~12-37 | **REFUTED — noise**                                                |
| listener dispatch + the `EmitterEvent` alloc |    ~270 | inseparable from having an event bus                               |

**The deferred drain is only 30ns/edge.** Timed properly (sync loop, then a microtask queued behind
every microtask the writes queued): before 15ms, after 10ms, on 500k edges; sync loop unmoved
(2329 vs 2331ns). So [deferred-work-escapes-the-bench](deferred-work-escapes-the-bench.md) was right to force the measurement and
there was nothing behind it here. Instrument kept at
`crates/lenke-engine/target/mutation-backup/drain.probe.ts` — it reads `mutationVersion` after the
drain, so a coalesce that dropped counts cannot pass.

**WITHDRAWN (item 202): "an edge insert emits more than one event".** I inferred that from
`markMutated` (490ns) costing more than removing the whole `EdgeAdded` emit (396ns). The
observable refutes it — `mutationVersion` is EXACTLY 600,000 for 100k vertices + 500k edges, one
event per element. The gap was two ablations bounding the same quantity across runs with baselines
2748 and 2792. **An inference from two ablation deltas is worth less than one reading of the
observable they both claim to explain.**

**Refuted fixes — CHECK THIS LIST BEFORE MEASURING.** The `new Set(...)` snapshot in
`Emitter.emit`: **−5ns, nothing**. The `@graph/mutate` re-emit: 53ns (1.9%). The endpoint
re-resolve beyond the 145ns above. The empty-property-index guard (57ns, 2.4%) — **I re-derived
this one in item 203 having written it here in item 201**; the list is there to be checked in
seconds, and a candidate occurring to me independently is not a reason to skip it. The id
generator: 7ns. The microtask coalesce: 0.4%. The `TX_TOKENS` symbol lookup: noise.

`Graph.ts` is **UTF-8 and `grep -rn` SKIPS it** — use `grep -a`. See `rename-refactor-gotchas`.
Harness note: a bare `env=` dict in `subprocess.run` strips `DBUS_SESSION_BUS_ADDRESS` /
`XDG_RUNTIME_DIR`, so `systemd-run --user` fails identically on every run; pass `{**os.environ}`.
Ablation scripts + the probe live in `crates/lenke-engine/target/mutation-backup/`
(`ablate-edge.py`, `ablate-emit.py`, `ablate-mark.py`, `ingest.probe.ts`) — gitignored, import
core from `../core/src/index.ts` so no rebuild is needed per ablation.
