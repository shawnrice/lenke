# Bench screen needs the ab

_The whole-bench screen flagged non-overlapping 7.5% and 20% moves on rows the diff cannot reach; the in-process A/B refuted both, one inverting to 1.27x FASTER. INVERSE (258): a row the diff CANNOT reach moving consistently means code SIZE — run the null control before blaming the layout toll, and settle a 1.1x in the ISOLATED harness_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

Three `bun run bench` runs a side, compared as ranges, is the regression screen — but it is NOT
strong enough to attribute a change on a small row. Twice in consecutive items it produced a
**non-overlapping** flag on a row the diff could not reach:

| item | row                          | screen said     | the A/B said                 |
| ---- | ---------------------------- | --------------- | ---------------------------- |
| 193  | `traverse 1-hop + filter`    | −7.5%, disjoint | 45.8 vs 45.7, **1.00x**      |
| 194  | `query: top distinct values` | −20%, disjoint  | 6.5 vs 5.1, **1.27x FASTER** |

**Why:** the two sides run minutes apart, so machine drift lands entirely on one of them. A 5-6ms
row whose own readings span 5.1-6.6 cannot resolve a 20% claim from three observations.

**How to apply:**

- Treat a screen flag on a row the change does not execute as a QUESTION, not a finding. The
  question is answered by [in-process-ab-of-two-builds](in-process-ab-of-two-builds.md), which shares one process, one fixture
  and one warm-up so drift cannot land on one side.
- Use the bench's **exact query and fixture** in the A/B. A similar-shaped query of your own is
  suggestive, not decisive — in item 193 my own hop+filter query gave the right answer for the
  wrong row, and the five-edge fixture also changed a separate claim (a hop dedup read 1.16x
  overlapping at one edge a node and 1.27x disjoint at five).
- Still RECORD the flag and the refutation. A screen flag that is silently dropped is
  indistinguishable from one that was never looked at.
- The genuine suspect worth ruling out first is `ts-closure-size-is-load-bearing` — code added
  to a returned closure HAS slowed an unrelated shape 1.17x. It was not the cause either time, but
  it is the reason the flag deserves a check rather than a shrug.

Related: [bench-sampling-traps](bench-sampling-traps.md), [in-process-ab-of-two-builds](in-process-ab-of-two-builds.md),
`ts-closure-size-is-load-bearing`, [empty-predicate-bench-trap](empty-predicate-bench-trap.md).

## A third time, and the control that makes the refutation mean something (item 230)

The whole-bench screen flagged three rows — `distinct + order by` (3.5-3.5 → 3.7-8.4 ms),
`top groups by count` (3.4-3.7 → 4.1-11.7) and `distinct over a reversed hop` (65.3-72.8 →
69.3-92.1). None of the three has a `WHERE` clause or an inline predicate, so the diff's own logic
cannot reach them. That is NOT sufficient on its own: a module that GREW has twice given unrelated
queries a new slow mode here (`ts-closure-size-is-load-bearing`, items 181 and 206), and the
change added ~60 lines. So the flag was priced in-process: **0.99x, 1.01x, 0.97x, all overlapping.**

The addition worth keeping is the **third kind of control**. Alongside two rows the change cannot
reach (1.00x, 1.01x — these show the harness is not inventing differences), include one row the
change DOES reach: it came out 1.40x. Without it, "everything overlapped" is equally consistent with
a harness that cannot resolve anything, and the refutation says nothing. With it, the refutation is
about the flagged rows rather than about the instrument.

Three runs a side still cannot resolve a 4 ms row. That is now three items in a row.

**A ROW THE DIFF CANNOT REACH, MOVING CONSISTENTLY, MEANS CODE SIZE — NOT noise and NOT the layout
toll (item 258, 2026-10-08).** The inverse of this note's usual lesson, and it cost two wrong
hypotheses.

`fold_operand` gained a short-circuit for `AND`. Both of `query_bench`'s `AND` rows went **1.17x**
slower, min-of-three over alternated md5-distinct binaries — including `project bool AND`
(`RETURN p.age > 50 AND p.age < 90`), whose operands are transparent compares, so the new path is
provably never executed and the gate is byte-identical. 1.17x is squarely in the 1.08-1.24x band
items 90/250 call the toll, so writing it off was tempting.

**The null control is what settled it:** the same HEAD with one error string lengthened measured
1.003x and 1.007x on those rows. They do NOT move for a semantically neutral edit, so the 1.17x was
the change — and because it hit a row the logic never runs, it was the FUNCTION GETTING BIGGER, not
the logic. Two extra gate conditions, two extra branches and a `Vec` were enough to change
`fold_operand`'s codegen for every caller. Extracting the new path into its own function
(`fold_raising_conjunct`) and restoring the original body plus one early `return` gave it back:
0.993x and 1.003x.

So the decision procedure, in order:

1. A row moved. Can the diff reach it? If NO and the move is consistent, suspect code size before
   suspecting noise — and check the sign on rows the diff CAN reach.
2. Run the null control (a lengthened error string, never a dead private method — those are
   optimizer-eliminated, item 250). If the control moves the row too, it is the toll. **If it does
   not, the move is yours even when it lands in the toll's band.**
3. Fix it by keeping the hot function's body the size it was, and say so in a doc comment — the
   obvious future tidy-up is to inline the extracted helper back.

**And use the ISOLATED harness to settle a 1.1x.** In `bench_all` the same HEAD binary measured
`pred AND exists` at **639.1 / 640.0 / 639.1** where standalone `query_bench` gave **545-551**, and
`bench_all`'s own per-round spreads reach 15-18% (`repeat-group control` 65,377 / 76,720 / 77,038
for one binary). min-of-three does not remove that, because all three rounds of a session share
whatever causes it. `bench_all` screens for LARGE regressions; the focused two-binary A/B settles
anything near the noise floor.

Related: [filter-count-row-is-not-a-screen](filter-count-row-is-not-a-screen.md), `pull-alignment-is-load-bearing`,
`ts-closure-size-is-load-bearing` (the same lesson on the TS side), [in-process-ab-of-two-builds](in-process-ab-of-two-builds.md).

**THE NULL CONTROL CUTS BOTH WAYS, and running it is cheaper than arguing either way (item 259,
2026-10-09).** Item 258 used it to prove a 1.17x WAS mine when the toll's band said otherwise.
Item 259 used the same instrument to prove the opposite, on the same bench:

| row                        | the change | null control |
| -------------------------- | ---------- | ------------ |
| `query/gql filter age>50`  | 1.039x     | **1.099x**   |
| `query/counts filtered`    | 1.083x     | **1.121x**   |
| `query/gremlin has age>50` | in band    | **1.126x**   |

A semantically neutral edit (HEAD plus one lengthened error string, md5-distinct binary, min of
three alternated rounds) moved those rows **further** than the change did. So they are the toll
[filter-count-row-is-not-a-screen](filter-count-row-is-not-a-screen.md) documents, and the change is clear — while every row it can
actually reach was flat (`pred AND exists` 1.003, `project bool AND` 0.995, `optional hop +
landing pred` 0.985).

So: do not reason about whether a mover is "in the toll's band". The band is not evidence in
either direction — the control is, and it takes one build and three rounds. Also note the 1.500x
pair in that run: 0.2us against 0.3us, pure quantisation, which is why a ratio needs its absolute
numbers printed beside it.
