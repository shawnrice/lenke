# Filter count row is not a screen

_scale/sweep's filter_us moves ~8-10% for ANY native edit — proven by a null control that only lengthened an error string. The filtered-count cluster is layout-sensitive crate-wide, not just to exec::pull. Build a null control before investigating a row your change cannot reach._

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

**`bench_all`'s `scale/sweep` → `filter_us` cannot screen a native change for regressions.** It
moves ~8-10% for any edit that alters codegen, including a longer error string in a function the
query never calls.

Item 250's measurement. A PARSER-ONLY change (item 248) showed `filter_us` up 8-10% at all three
sizes, disjoint:

| `filter_us` | HEAD        | the change  | a NULL control  |
| ----------- | ----------- | ----------- | --------------- |
| 50k         | 82.7-85.9   | 89.4-93.1   | **92.0-95.1**   |
| 500k        | 840.8-846.4 | 920.4-939.1 | **925.2-934.4** |

The null control only **lengthened one error string** in the edited function — zero behavioural
effect for a filtered count — and **reproduced the shift in full**. `time_query` parses once
_outside_ the timed region, so the change could not execute there at all.

`1hop_us` and `labelcnt_us` in the same table did NOT move across four separate measurements, so the
table is not uniformly unusable; the sensitivity is specific to the filtered count.

## This widens `pull-alignment-is-load-bearing`

That entry records the filtered-count cluster paying 1.08-1.24x for any edit to `exec::pull`, never
gaining — "the toll, not a regression". The 1.08-1.10x here is inside that band for the same
cluster but reached from a **parser** edit. **So the toll is not a property of editing `pull`; it is
this cluster being sensitive to code layout anywhere in the crate.**

## The rules

1. **Before investigating a regression on a row the change cannot reach, build a null control — and
   check it is not byte-identical to HEAD.** My first control was a never-called private method,
   which the optimizer deletes, so the binary matched HEAD and its flat result proved nothing.
   `md5sum` the two binaries.
2. **Compare like with like.** A standalone `scale_bench` run against a `bench_all` figure is two
   different processes with different allocator and cache state. My first "min-of-three regression"
   was partly that mismatch.
3. **For a native row, the instrument is two BINARIES kept side by side and alternated**, order
   swapped each round — the Rust analogue of [in-process-ab-of-two-builds](in-process-ab-of-two-builds.md). Discard the cold first
   run of each.

See also [bench-sampling-traps](bench-sampling-traps.md), [bench-screen-needs-the-ab](bench-screen-needs-the-ab.md), [empty-predicate-bench-trap](empty-predicate-bench-trap.md).
