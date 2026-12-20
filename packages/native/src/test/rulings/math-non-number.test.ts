import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { Graph } from '@lenke/core';
import {
  as_,
  has,
  inject,
  math,
  out,
  project,
  run,
  sum,
  traversal,
  V,
  values,
} from '@lenke/gremlin';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';

/*
 * Owner ruling 2026-12-17: a Gremlin `math()` variable that is not a NUMBER raises, in both engines, as TinkerPop does.
 *
 * TINKERPOP GROUND TRUTH (`podman run -i docker.io/tinkerpop/gremlin-console:3.7.3`, and `:latest`, identical; a
 * TinkerGraph opened with `gremlin.tinkergraph.allowNullPropertyValues`) on the graph below:
 *
 *   g.V().has('k','a').values('n').math('_ + 1')       THROWS  The variable _ … must resolve to a Number … null
 *   g.V().has('k','d').values('n').math('_ + 1')       THROWS  … java.lang.String
 *   g.inject(true).math('_ + 1')                        THROWS  … java.lang.Boolean
 *   g.V().has('k','a').math('_ + 1').by('n')           THROWS  … null
 *   g.V().has('k','c').math('_ + 1').by('n')           []      (an ABSENT by() key drops the traverser)
 *   …as('x').out().has('k','a').as('y').math('x + y').by('n')   THROWS  The variable y … null
 *   …as('x').out().has('k','c').as('y').math('x + y').by('n')   []
 *   g.V().has('k','a').project('p').by('n').math('p + 1')        THROWS  The variable p … null
 *   g.V().out().values('n').math('_ * 2').sum()         THROWS  … null
 *   g.inject(null).math('1 + 1')                        [2.0]   (no variable, nothing to check)
 *
 * Before: TS read `Number(v)`, so a stored null was 0 (`_ + 1` answered 1) and a string NaN (null); native propagated a
 * null (`[null]`) and raised on a string. Native also ignored `by()` for a NAMED variable (`math('x + y').by('n')`
 * raised "got a node") — it now deals the `by()`s out in turn, as TS and TinkerPop do.
 */

const LIB = `${import.meta.dir}/../../../../../crates/lenke-engine/target/release/liblenke_engine.so`;

const DOC = [
  '{"type":"node","id":"a","labels":["P"],"properties":{"k":"a","n":null}}',
  '{"type":"node","id":"b","labels":["P"],"properties":{"k":"b","n":5}}',
  '{"type":"node","id":"c","labels":["P"],"properties":{"k":"c"}}',
  '{"type":"node","id":"d","labels":["P"],"properties":{"k":"d","n":"str"}}',
  '{"type":"node","id":"e","labels":["P"],"properties":{"k":"e","n":true}}',
  '{"type":"edge","id":"e1","from":"b","to":"a","labels":["R"],"properties":{}}',
  '{"type":"edge","id":"e2","from":"b","to":"c","labels":["R"],"properties":{}}',
].join('\n');

const raise = (variable: string, got: string): string =>
  `The variable ${variable} for math() step must resolve to a Number (got ${got})`;

const CASES: [string, unknown[], string, unknown[] | string][] = [
  [
    'a stored null',
    [V(), has('k', 'a'), values('n'), math('_ + 1')],
    "g.V().has('k','a').values('n').math('_ + 1')",
    raise('_', 'null'),
  ],
  [
    'every n',
    [V(), values('n'), math('_ + 1')],
    "g.V().values('n').math('_ + 1')",
    'E_INVALID_VALUE',
  ],
  [
    'a string',
    [V(), has('k', 'd'), values('n'), math('_ + 1')],
    "g.V().has('k','d').values('n').math('_ + 1')",
    raise('_', 'a string'),
  ],
  [
    'a boolean',
    [V(), has('k', 'e'), values('n'), math('_ * 2')],
    "g.V().has('k','e').values('n').math('_ * 2')",
    raise('_', 'a boolean'),
  ],
  [
    'a vertex, no by()',
    [V(), has('k', 'b'), math('_ + 1')],
    "g.V().has('k','b').math('_ + 1')",
    raise('_', 'an unsupported value'),
  ],
  [
    'inject(null)',
    [inject(null), math('_ + 1')],
    "g.inject(null).math('_ + 1')",
    raise('_', 'null'),
  ],
  [
    'by(n), stored null',
    [V(), has('k', 'a'), math('_ + 1').by('n')],
    "g.V().has('k','a').math('_ + 1').by('n')",
    raise('_', 'null'),
  ],
  [
    'by(n), absent',
    [V(), has('k', 'c'), math('_ + 1').by('n')],
    "g.V().has('k','c').math('_ + 1').by('n')",
    [],
  ],
  [
    'by(n), a number',
    [V(), has('k', 'b'), math('_ + 1').by('n')],
    "g.V().has('k','b').math('_ + 1').by('n')",
    [6],
  ],
  [
    'by(n), the two P vertices without a null',
    [V(), has('k', 'c'), math('_ * 2').by('n'), sum()],
    "g.V().has('k','c').math('_ * 2').by('n').sum()",
    [],
  ],
  [
    'named y over a stored null',
    [V(), has('k', 'b'), as_('x'), out(), has('k', 'a'), as_('y'), math('x + y').by('n')],
    "g.V().has('k','b').as('x').out().has('k','a').as('y').math('x + y').by('n')",
    raise('y', 'null'),
  ],
  [
    'named y over an absent key',
    [V(), has('k', 'b'), as_('x'), out(), has('k', 'c'), as_('y'), math('x + y').by('n')],
    "g.V().has('k','b').as('x').out().has('k','c').as('y').math('x + y').by('n')",
    [],
  ],
  [
    'named, both numbers (native once ignored the by)',
    [V(), has('k', 'b'), as_('x'), as_('y'), math('x * y').by('n')],
    "g.V().has('k','b').as('x').as('y').math('x * y').by('n')",
    [25],
  ],
  [
    'two by()s dealt in turn',
    [V(), has('k', 'b'), as_('x'), out(), has('k', 'a'), as_('y'), math('x + y').by('n').by('k')],
    "g.V().has('k','b').as('x').out().has('k','a').as('y').math('x + y').by('n').by('k')",
    raise('y', 'a string'),
  ],
  [
    'an absent by() wins over a string elsewhere',
    [V(), has('k', 'b'), as_('x'), out(), has('k', 'c'), as_('y'), math('x + y').by('k').by('n')],
    "g.V().has('k','b').as('x').out().has('k','c').as('y').math('x + y').by('k').by('n')",
    [],
  ],
  [
    'a project() entry that is null',
    [V(), has('k', 'a'), project('p').by('n'), math('p + 1')],
    "g.V().has('k','a').project('p').by('n').math('p + 1')",
    raise('p', 'null'),
  ],
  [
    'out().values(n).math().sum()',
    [V(), out(), values('n'), math('_ * 2'), sum()],
    "g.V().out().values('n').math('_ * 2').sum()",
    raise('_', 'null'),
  ],
  [
    'values(n).math().sum()',
    [V(), values('n'), math('_ + 1'), sum()],
    "g.V().values('n').math('_ + 1').sum()",
    'E_INVALID_VALUE',
  ],
  [
    'no variable',
    [V(), has('k', 'a'), values('n'), math('1 + 1')],
    "g.V().has('k','a').values('n').math('1 + 1')",
    [2],
  ],
];

const suite = existsSync(LIB) ? describe : describe.skip;

suite('math() over a non-number raises in both engines (owner ruling 2026-12-17)', () => {
  const backend = existsSync(LIB) ? createFfiEngineBackend(LIB) : null;
  const bytes = new TextEncoder().encode(DOC);

  /** An answer, or the error's code and message. */
  const native = (text: string): unknown[] | string => {
    const h = backend!.graphFromNdjson(bytes);

    try {
      return JSON.parse(new TextDecoder().decode(backend!.gremlinJson(h, text))) as unknown[];
    } catch (error) {
      return `${(error as { code?: string }).code} ${String(error)}`;
    } finally {
      backend!.graphFree(h);
    }
  };

  const ts = (steps: unknown[]): unknown[] | string => {
    try {
      const raw = run(traversal(...(steps as never[])), tsDeserialize(DOC, 'ndjson', new Graph()));

      return Array.isArray(raw) ? raw : Array.from(raw);
    } catch (error) {
      return `${(error as { code?: string }).code} ${String(error)}`;
    }
  };

  for (const [name, steps, text, expected] of CASES) {
    test(name, () => {
      for (const got of [ts(steps), native(text)]) {
        if (typeof expected === 'string') {
          expect(typeof got).toBe('string');
          expect(got as string).toStartWith('E_INVALID_VALUE ');
          expect(got as string).toContain(expected);
        } else {
          expect(got).toEqual(expected);
        }
      }
    });
  }
});
