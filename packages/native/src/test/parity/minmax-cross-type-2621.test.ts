import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { Graph } from '@lenke/core';
import { gt, has, max, min, out, pipe, repeat, run, traversal, V, values } from '@lenke/gremlin';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';

/*
 * Item 2621: Gremlin `min()`/`max()` over a column holding BOTH a number and a non-number. The two
 * engines disagree, TinkerPop agrees with the native one, and the TS behaviour is DELIBERATE and
 * DOCUMENTED — so this is a decision to be taken, not a bug to be quietly fixed.
 *
 * **HOW IT WAS FOUND.** Items 2619 and 2620 each fixed a fused fastpath that ignored a flag on the
 * `Agg` node it was answering. `ir.rs` carries two such flags, and the second — `numeric_only`,
 * "`Min`/`Max` are NUMERIC reductions … the Gremlin contract: min()/max() only compare numbers" —
 * was the half item 2620 left untested. The fixture precondition is a MIXED column, which item
 * 2620's fixture did not have.
 *
 * **AND THE FASTPATH SWEEP CAME BACK CLEAN, which corrects item 2620's census.** That item recorded
 * `try_scan_str_agg` as a reader of `numeric_only`; it is not one. The only two mentions of the flag
 * in all of `exec/fastpath.rs` are a docstring and a field copy, so **NO fastpath checks it** — and
 * none needs to, for the reason `try_scan_temporal_agg`'s docstring gives: "the general path's
 * cross-type fault needs a group holding both a number and a non-number, and a packed temporal
 * column's scanned values are all `Value::Temporal`". A mixed column is `Column::Gen`, which every
 * packed arm declines. **MEASURED, not read: the two fastpath routes that can answer this shape with
 * the mixed value filtered out agree in both engines (the rows at the end of this file).**
 *
 * **THE DIVERGENCE.** With `k` holding 10, "zzz", 30, 20:
 *
 * ```text
 *   g.V().values('k').max()            ts ["zzz"]   native FAULTS   TinkerPop ClassCastException
 *   g.V().values('k').min()            ts [10]      native FAULTS   TinkerPop ClassCastException
 *   g.V().out('R').values('k').max()   ts ["zzz"]   native FAULTS   TinkerPop ClassCastException
 *   g.V().group().by('g')
 *        .by(__.values('k').max())     —            native FAULTS   TinkerPop ClassCastException
 * ```
 *
 * TinkerPop 3.7.3 on a `TinkerGraph` with those four vertices throws `ClassCastException` for each.
 * **It does NOT throw for a HOMOGENEOUS non-numeric column** — `g.V().values('g').max()` answers
 * `[b]` — so the contract is "mutually comparable", not "numeric", and that is why item 2620's
 * `values('name').max()` agreed in both engines. The flag's name is narrower than its meaning.
 *
 * **WHY THIS IS A DECISION.** The TS behaviour is stated twice as a design choice:
 * `fusedValuesAggregate`'s contract list says "`aggregateComparable`: the engine's TOTAL order via
 * `compareTotal`, so strings, booleans and MIXED STREAMS work", and `foldProjectedMinMax` repeats it
 * ("the comparison is `compareTotal` (not `<`, so mixed types have a total order)"). Three TS sites
 * implement it and are verified against each other AND against a plain JavaScript reduce. Changing
 * it is a semantic change across all three.
 *
 * It is also INTERNALLY INCONSISTENT in the TS engine, which is the strongest argument for changing
 * it: the sibling `aggregateNumber`'s own docstring says "`asNumber` THROWS on a non-number
 * (TinkerPop raises rather than coercing)". So TS follows TinkerPop's raise for `sum`/`mean` and
 * deliberately does not for `min`/`max`.
 *
 * The three divergent rows are `test.failing`: a divergence in a VALUE — or here, in whether there
 * is a value at all rather than a fault — may never be excused by a registry entry.
 */
const LIB_EXT = process.platform === 'darwin' ? 'dylib' : 'so';
const LIB = new URL(
  `../../../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXT}`,
  import.meta.url,
).pathname;

/** `k` holds numbers AND a string — what a cross-type min/max fault needs. */
const MIXED = [
  '{"type":"node","id":"1","labels":["P"],"properties":{"k":10,"g":"a"}}',
  '{"type":"node","id":"2","labels":["P"],"properties":{"k":"zzz","g":"a"}}',
  '{"type":"node","id":"3","labels":["P"],"properties":{"k":30,"g":"b"}}',
  '{"type":"node","id":"4","labels":["P"],"properties":{"k":20,"g":"b"}}',
  '{"type":"edge","id":"e1","from":"1","to":"2","labels":["R"],"properties":{}}',
  '{"type":"edge","id":"e2","from":"1","to":"3","labels":["R"],"properties":{}}',
  '{"type":"edge","id":"e3","from":"3","to":"4","labels":["R"],"properties":{}}',
].join('\n');

const suite = existsSync(LIB) ? describe : describe.skip;

suite('item 2621: min()/max() over a MIXED column', () => {
  const backend = existsSync(LIB) ? createFfiEngineBackend(LIB) : null;
  const bytes = new TextEncoder().encode(MIXED);
  const decoder = new TextDecoder();

  /** `FAULT` when the engine raises, so a value-vs-error difference is comparable. */
  const native = (text: string): unknown => {
    const h = backend!.graphFromNdjson(bytes);

    try {
      return JSON.parse(decoder.decode(backend!.gremlinJson(h, text))) as unknown;
    } catch {
      return 'FAULT';
    } finally {
      backend!.graphFree(h);
    }
  };
  const ts = (plan: never): unknown => {
    try {
      const g = tsDeserialize(MIXED, 'ndjson', new Graph());
      const raw = run(plan, g);

      return Array.isArray(raw) ? raw : Array.from(raw);
    } catch {
      return 'FAULT';
    }
  };

  test('NATIVE faults on every mixed shape, matching TinkerPop', () => {
    expect(native("g.V().values('k').max()")).toBe('FAULT');
    expect(native("g.V().values('k').min()")).toBe('FAULT');
    expect(native("g.V().out('R').values('k').max()")).toBe('FAULT');
    expect(native("g.V().group().by('g').by(__.values('k').max())")).toBe('FAULT');
  });

  test('a HOMOGENEOUS non-numeric column is fine everywhere — the flag is misnamed', () => {
    // TinkerPop answers `[b]` here, so the contract is "mutually comparable", not "numeric".
    expect(native("g.V().values('g').max()")).toEqual(['b']);
    expect(ts(traversal(V(), values('g'), max()) as never)).toEqual(['b']);
  });

  test('THE FASTPATH SWEEP IS CLEAN: routes that filter the mixed value out agree', () => {
    // `has('k', gt(0))` drops the string, so the fused hop path sees a numeric group and both
    // engines fold it. This is the measured half of `try_scan_temporal_agg`'s argument that a
    // packed column cannot carry the fault.
    expect(native("g.V().out('R').has('k', gt(0)).values('k').max()")).toEqual([30]);
    expect(ts(traversal(V(), out('R'), has('k', gt(0)), values('k'), max()) as never)).toEqual([
      30,
    ]);

    // Two hops of `R` reach only vertex 4, so the var-length path also sees one number.
    expect(native("g.V().repeat(__.out('R')).times(2).values('k').max()")).toEqual([20]);
    expect(
      ts(traversal(V(), repeat(pipe(out('R'))).times(2), values('k'), max()) as never),
    ).toEqual([20]);
  });

  test('max() over a mixed column: both engines raise (owner ruling 2026-12-13, Q2)', () => {
    expect(ts(traversal(V(), values('k'), max()) as never)).toEqual(
      native("g.V().values('k').max()"),
    );
  });

  test('min() over a mixed column: both engines raise (owner ruling 2026-12-13, Q2)', () => {
    expect(ts(traversal(V(), values('k'), min()) as never)).toEqual(
      native("g.V().values('k').min()"),
    );
  });

  test('max() over a mixed column AFTER A HOP: both engines raise (owner ruling 2026-12-13, Q2)', () => {
    expect(ts(traversal(V(), out('R'), values('k'), max()) as never)).toEqual(
      native("g.V().out('R').values('k').max()"),
    );
  });

  test('DECIDED (owner ruling 2026-12-13, Q2): TS raises too, where it used to total-order', () => {
    // The before-picture was ['zzz'], [10], ['zzz']: TS put the string above 30. TinkerPop and native raise.
    expect(ts(traversal(V(), values('k'), max()) as never)).toBe('FAULT');
    expect(ts(traversal(V(), values('k'), min()) as never)).toBe('FAULT');
    expect(ts(traversal(V(), out('R'), values('k'), max()) as never)).toBe('FAULT');
  });

  // TinkerPop 3.7.3's rule is MUTUAL COMPARABILITY, not "numeric": a string beside a boolean throws too, and so does
  // a mixed LIST under local scope; a homogeneous list of strings folds. Verified in gremlin-console; native used to
  // miss the string/boolean case and answered `[null]` for `max(local)` over strings.
  test('the fault reads the SAME in both engines, its type names in a fixed order', () => {
    const want = 'min()/max() cannot compare across types (got a number and a string)';
    const nativeMessage = (text: string): string => {
      const h = backend!.graphFromNdjson(bytes);

      try {
        backend!.gremlinJson(h, text);

        return '(no error)';
      } catch (error) {
        return (error as Error).message;
      } finally {
        backend!.graphFree(h);
      }
    };
    const tsMessage = (plan: never): string => {
      try {
        run(plan, tsDeserialize(MIXED, 'ndjson', new Graph()));

        return '(no error)';
      } catch (error) {
        return (error as Error).message;
      }
    };

    // Walk order decides which type a fold meets first; the message must not depend on it.
    expect(nativeMessage("g.V().values('k').max()")).toContain(want);
    expect(tsMessage(traversal(V(), values('k'), max()) as never)).toContain(want);
    expect(nativeMessage("g.V().values('k').min()")).toContain(want);
    expect(tsMessage(traversal(V(), values('k'), min()) as never)).toContain(want);
  });

  test('the class rule: a string beside a boolean raises, and local scope follows it, in both engines', () => {
    expect(native("g.inject('a', true).max()")).toBe('FAULT');
    expect(native("g.inject([1, 'a']).min(local)")).toBe('FAULT');
    expect(native("g.inject(['a', 'b']).max(local)")).toEqual(['b']);
    expect(native("g.inject(['a', 'b']).min(local)")).toEqual(['a']);
  });
});
