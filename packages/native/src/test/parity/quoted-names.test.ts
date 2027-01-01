// Quoted names and text, in both engines: each query runs on the TS engine and on the native one, and both must give the
// same rows or both must refuse it. The rules are ISO 39075's `<delimited identifier>` and `<character string literal>`.
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { Graph } from '@lenke/core';
import { query, quoteIdent } from '@lenke/gql';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';
import { graphFromNdjson } from '../../graph.js';
import { createStore, inferDeps } from '../../store.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB = new URL(
  `../../../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXTENSIONS[process.platform] ?? 'so'}`,
  import.meta.url,
).pathname;
const hasLib = existsSync(LIB);

if (!hasLib) {
  console.warn(`[quoted names] skipping: ${LIB} not found — run \`bun run build:rust\` first.`);
}

type Params = Record<string, string | number>;
type Outcome = { rows: unknown } | { refused: string };

const SETUP = [
  'INSERT (:`Order` {id: 1, `group`: 7, `my key`: "x"})-[:`Match` {w: 2}]->(:`Odd name` {id: 2, `group`: 8})',
  'INSERT (:Plain {id: 3, name: "it\'s"})',
];

const attempt = (run: () => unknown): Outcome => {
  try {
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- a TS record is an object of its own class; JSON makes it plain
    return { rows: JSON.parse(JSON.stringify(run())) };
  } catch (e) {
    return { refused: (e as Error).message };
  }
};

/** Run the steps on a fresh graph in each engine; the last step's outcome, or the first refusal. */
const both = (steps: readonly string[], params?: Params): { ts: Outcome; native: Outcome } => {
  const graph = new Graph();
  const native = graphFromNdjson(createFfiEngineBackend(LIB), '');
  const last = (q: (text: string, p?: Params) => unknown): Outcome =>
    attempt(() => {
      for (const s of SETUP) {
        q(s);
      }

      return steps.map((s) => q(s, params)).at(-1);
    });

  try {
    return {
      ts: last((t, p) => [...(query(graph, t, p) as Iterable<unknown>)]),
      native: last((t, p) => native.query(t, p)),
    };
  } finally {
    native.free();
  }
};

const suite = hasLib ? describe : describe.skip;

/** Each position, with `NAME` where the name goes, and the rows it gives for the name `Order`. */
const NAME_POSITIONS: Record<string, [steps: string[], rows: unknown]> = {
  'node label': [['MATCH (n:NAME) RETURN n.id AS id'], [{ id: 1 }]],
  'label after IS': [['MATCH (n IS NAME) RETURN n.id AS id'], [{ id: 1 }]],
  'label expression': [
    ['MATCH (n:Plain|NAME) RETURN n.id AS id ORDER BY id'],
    [{ id: 1 }, { id: 3 }],
  ],
  'negated label': [['MATCH (n:!NAME) RETURN n.id AS id ORDER BY id'], [{ id: 2 }, { id: 3 }]],
  'label test': [['MATCH (n) WHERE n:NAME RETURN n.id AS id'], [{ id: 1 }]],
  'IS LABELED': [['MATCH (n) WHERE n IS LABELED NAME RETURN n.id AS id'], [{ id: 1 }]],
  'INSERT label': [
    ['INSERT (:NAME {id: 9})', 'MATCH (n:`Order`) RETURN n.id AS id ORDER BY id'],
    [{ id: 1 }, { id: 9 }],
  ],
  'edge type': [
    [
      'INSERT (:Plain {id: 5})-[:NAME]->(:Plain {id: 6})',
      'MATCH ()-[:NAME]->(b) RETURN b.id AS id',
    ],
    [{ id: 6 }],
  ],
  'edge type list': [
    [
      'INSERT (:Plain {id: 5})-[:NAME]->(:Plain {id: 6})',
      'MATCH ()-[:Nope|NAME]->(b) RETURN b.id AS id',
    ],
    [{ id: 6 }],
  ],
  'SET label': [
    ['MATCH (n:Plain) SET n:NAME', 'MATCH (n:`Order`) RETURN n.id AS id ORDER BY id'],
    [{ id: 1 }, { id: 3 }],
  ],
  'REMOVE label': [['MATCH (n:`Order`) REMOVE n:NAME', 'MATCH (n:`Order`) RETURN n.id AS id'], []],
  alias: [['MATCH (n:Plain) RETURN n.id AS NAME'], [{ Order: 3 }]],
  'aggregate alias': [['MATCH (n:Plain) RETURN count(*) AS NAME'], [{ Order: 1 }]],
  'record field': [['RETURN {NAME: 1} AS r'], [{ r: { Order: 1 } }]],
};

/** Positions where a reserved word needs no quotes, like `obj.count` in JS. */
const PROPERTY_POSITIONS: Record<string, [steps: string[], rows: unknown]> = {
  'after a dot': [['MATCH (n {id: 1}) RETURN n.NAME AS v'], [{ v: 7 }]],
  'map key': [['MATCH (n {NAME: 7}) RETURN n.id AS id'], [{ id: 1 }]],
  'map key before text': [['MATCH (n {id: 1, NAME: 7}) RETURN n.id AS id'], [{ id: 1 }]],
  'compared with a number': [['MATCH (n) WHERE n.NAME = 7 RETURN n.id AS id'], [{ id: 1 }]],
  'compared, reversed': [['MATCH (n) WHERE 7 = n.NAME RETURN n.id AS id'], [{ id: 1 }]],
  SET: [['MATCH (n:Plain) SET n.NAME = 9', 'MATCH (n:Plain) RETURN n.`group` AS v'], [{ v: 9 }]],
  REMOVE: [
    ['MATCH (n {id: 1}) REMOVE n.NAME', 'MATCH (n {id: 1}) RETURN n.`group` AS v'],
    [{ v: null }],
  ],
  PROPERTY_EXISTS: [
    ['MATCH (n) WHERE PROPERTY_EXISTS(n, NAME) RETURN n.id AS id ORDER BY id'],
    [{ id: 1 }, { id: 2 }],
  ],
  'field of a record': [
    ['INSERT (:T {r: {`group`: 4}})', 'MATCH (n:T) RETURN n.r.NAME AS v'],
    [{ v: 4 }],
  ],
  'INSERT key': [['INSERT (:T {NAME: 4})', 'MATCH (n:T) RETURN n.`group` AS v'], [{ v: 4 }]],
};

const VARIABLE_POSITIONS: Record<string, [steps: string[], rows: unknown]> = {
  node: [['MATCH (NAME:Plain) RETURN NAME.id AS id'], [{ id: 3 }]],
  edge: [['MATCH ()-[NAME:`Match`]->() RETURN NAME.w AS w'], [{ w: 2 }]],
  'INSERT, SET and DELETE': [
    [
      'INSERT (NAME:T {id: 4})',
      'MATCH (NAME:T) SET NAME.id = 5',
      'MATCH (NAME:T) DELETE NAME',
      'MATCH (n:T) RETURN n',
    ],
    [],
  ],
  LET: [['MATCH (n:Plain) LET NAME = 2 RETURN NAME + 1 AS v'], [{ v: 3 }]],
  FOR: [['FOR NAME IN [1, 2] RETURN NAME AS v'], [{ v: 1 }, { v: 2 }]],
  path: [['MATCH NAME = (:`Order`)-[]->() RETURN path_length(NAME) AS v'], [{ v: 1 }]],
  'ORDER BY': [
    ['MATCH (n) RETURN n.id AS NAME ORDER BY NAME DESC LIMIT 1 NEXT RETURN NAME AS v'],
    [{ v: 3 }],
  ],
  'inside EXISTS': [
    ['MATCH (NAME) WHERE EXISTS { (NAME)-[:`Match`]->() } RETURN NAME.id AS id'],
    [{ id: 1 }],
  ],
};

const spell = (steps: string[], name: string): string[] =>
  steps.map((s) => s.replaceAll('NAME', () => name));

suite('quoted names, in both engines', () => {
  for (const [where, [steps, rows]] of Object.entries(NAME_POSITIONS)) {
    test(`${where}: either quote works, and a bare reserved word is refused with the fix`, () => {
      for (const name of ['`Order`', '"Order"', '@`Order`', '`Ord\\u0065r`']) {
        expect(both(spell(steps, name))).toEqual({ ts: { rows }, native: { rows } });
      }

      const { ts, native } = both(spell(steps, 'Order'));

      for (const outcome of [ts, native]) {
        expect('refused' in outcome && outcome.refused).toContain('with backticks: `Order`');
      }
    });
  }

  for (const [where, [steps, rows]] of Object.entries(PROPERTY_POSITIONS)) {
    test(`property, ${where}: quoted or bare`, () => {
      for (const name of ['group', '`group`', '"group"']) {
        expect(both(spell(steps, name))).toEqual({ ts: { rows }, native: { rows } });
      }
    });
  }

  for (const [where, [steps, rows]] of Object.entries(VARIABLE_POSITIONS)) {
    test(`variable, ${where}: backticks only`, () => {
      for (const name of ['v1', '`Order`', '`a b`']) {
        expect(both(spell(steps, name))).toEqual({ ts: { rows }, native: { rows } });
      }

      const bare = both(spell(steps, 'Order'));

      expect('refused' in bare.ts && 'refused' in bare.native).toBe(true);
    });
  }

  test('double quotes do not name a variable', () => {
    for (const q of [
      'MATCH ("v") RETURN 1 AS x',
      'MATCH (n) LET "v" = 1 RETURN 1 AS x',
      'FOR "v" IN [1] RETURN 1 AS x',
    ]) {
      const { ts, native } = both([q]);

      expect('refused' in ts && 'refused' in native).toBe(true);
    }
  });

  test('a quoted word is never a keyword or a function', () => {
    for (const q of [
      '`MATCH` (n) RETURN n',
      'MATCH (n) `RETURN` n',
      'MATCH (n) RETURN n.id `AS` id',
      'MATCH (n) RETURN n.id AS id `ORDER` BY id',
      'RETURN `abs`(1) AS v',
      'RETURN `count`(1) AS v',
      'RETURN `true` AS v',
      'RETURN 1 `IN` [1] AS v',
      'RETURN CAST(1 AS `STRING`) AS v',
    ]) {
      const { ts, native } = both([q]);

      expect([q, 'refused' in ts, 'refused' in native]).toEqual([q, true, true]);
    }
  });

  // Text where a value stands, in every spelling of the quotes.
  const TEXT: [literal: string, value: string][] = [
    [`'a'`, 'a'],
    [`"a"`, 'a'],
    [`''`, ''],
    [`""`, ''],
    [`'it''s'`, "it's"],
    [`"it's"`, "it's"],
    [`"say ""hi"""`, 'say "hi"'],
    [`'"'`, '"'],
    [`'\`'`, '`'],
    [`'\\\`\\'\\"\\\\'`, '`\'"\\'],
    [`'\\t\\u00e9\\U01F600'`, '\té😀'],
    [`@'a\\nb'`, 'a\\nb'],
    [`@"a\\"`, 'a\\'],
    [`@'it''s'`, "it's"],
  ];

  for (const [literal, value] of TEXT) {
    test(`text ${literal}`, () => {
      const rows = [{ v: value }];

      expect(both([`RETURN ${literal} AS v`])).toEqual({ ts: { rows }, native: { rows } });
      expect(
        both([
          `INSERT (:T {v: ${literal}})`,
          `MATCH (n:T {v: ${literal}}) WHERE n.v = ${literal} RETURN n.v AS v`,
        ]),
      ).toEqual({ ts: { rows }, native: { rows } });
    });
  }

  test('text that does not end, or holds a bad escape, is refused', () => {
    for (const s of [
      `'a`,
      `"a`,
      '`a',
      `'a''`,
      `@'a`,
      `'\\u12'`,
      `'\\U110000'`,
      `'\\u+123'`,
      '@a',
      '@',
    ]) {
      const { ts, native } = both([`RETURN ${s} AS v`]);

      expect([s, 'refused' in ts, 'refused' in native]).toEqual([s, true, true]);
    }
  });

  // A seeded generator, so a failure names the text that caused it.
  test('random quoted text reads the same in both engines, or is refused by both', () => {
    const pieces = [
      "'",
      '"',
      '`',
      '\\',
      '@',
      'a',
      'n',
      'u00e9',
      'U01F600',
      'u12',
      ' ',
      'é',
      '😀',
      '--',
      '/*',
      '$',
    ];
    const native = graphFromNdjson(createFfiEngineBackend(LIB), '');
    const graph = new Graph();
    let state = 1;
    let answered = 0;

    const below = (n: number): number => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;

      return (state >> 8) % n;
    };

    for (let i = 0; i < 20_000; i += 1) {
      const body = Array.from({ length: below(6) }, () => pieces[below(pieces.length)]).join('');
      const quote = ["'", '"', '`'][below(3)];
      const quoted = `${below(3) === 0 ? '@' : ''}${quote}${body}${quote}`;
      const text = quote === "'" ? `RETURN ${quoted} AS v` : `RETURN 1 AS ${quoted}`;
      const ts = attempt(() => [...(query(graph, text) as Iterable<unknown>)]);
      const rs = attempt(() => native.query(text));

      if ('rows' in ts && 'rows' in rs) {
        answered += 1;
        expect([text, rs.rows]).toEqual([text, ts.rows]);
      } else {
        expect([text, 'refused' in rs]).toEqual([text, 'refused' in ts]);
      }
    }

    native.free();
    expect(answered).toBeGreaterThan(5000);
  });

  test('a parameter name can be quoted', () => {
    const rows = [{ v: 5 }];

    for (const p of ['`my param`', '"my param"', '@`my param`']) {
      expect(both([`RETURN $${p} AS v`], { 'my param': 5 })).toEqual({
        ts: { rows },
        native: { rows },
      });
    }
  });

  test('a bare name may use letters beyond ASCII', () => {
    const rows = [{ é1: 1 }];
    const steps = [
      'INSERT (:Tâche {größe: 1, 名前: 2})',
      'MATCH (ñ:Tâche {名前: 2}) RETURN ñ.größe AS é1',
    ];

    expect(both(steps)).toEqual({ ts: { rows }, native: { rows } });
    expect(both(['RETURN $größe AS é1'], { größe: 1 })).toEqual({ ts: { rows }, native: { rows } });
  });

  test('`shortest` is not reserved, so it needs no quotes', () => {
    const rows = [{ v: 1 }];
    const steps = ['INSERT (:Shortest {v: 1})', 'MATCH (shortest:Shortest) RETURN shortest.v AS v'];

    expect(both(steps)).toEqual({ ts: { rows }, native: { rows } });
  });

  test('quoteIdent writes any name so that it reads back as itself', () => {
    for (const name of [
      'a',
      'Order',
      'a b',
      'a`b',
      'a\\',
      'a\\nb',
      '\\`',
      '`',
      '"',
      "'",
      'Tâche',
      '1st',
      '@x',
    ]) {
      const label = quoteIdent(name);
      const rows = [{ l: [name], [name]: 1 }];

      expect(
        both([
          `INSERT (:${label} {id: 9, ${label}: 1})`,
          `MATCH (n:${label} {id: 9}) RETURN labels(n) AS l, n.${label} AS ${label}`,
        ]),
      ).toEqual({ ts: { rows }, native: { rows } });
    }
  });

  test('a live query over quoted names reruns when its data changes', () => {
    using store = createStore(graphFromNdjson(createFfiEngineBackend(LIB), ''));
    const text = 'MATCH (n:`Order`) RETURN n."my key" AS v';
    const live = store.liveQuery(text, { deps: inferDeps(text) });

    expect(live.getSnapshot()).toEqual([]);
    store.mutate((g) => g.query('INSERT (:`Order` {`my key`: 1})'));
    expect(live.getSnapshot()).toEqual([{ v: 1 }]);
    store.mutate((g) => g.query('MATCH (n:`Order`) SET n.`my key` = 2'));
    expect(live.getSnapshot()).toEqual([{ v: 2 }]);
  });
});

describe('inferDeps', () => {
  const CASES: [text: string, deps: string[]][] = [
    ['MATCH (p:`Project`) RETURN p.`order`', ['Project', 'order']],
    ['MATCH (p:"My ""T""" {"a b": 1}) RETURN p.@`c\\d`', ['My "T"', 'a b', 'c\\d']],
    ['MATCH (a:A|B&!C)-[:T|`U V`]->(:!(D|E)) RETURN 1 AS x', ['A', 'B', 'C', 'D', 'E', 'T', 'U V']],
    [
      'MATCH (a IS A) WHERE a IS NOT LABELED B AND PROPERTY_EXISTS(a, k) RETURN 1 AS x',
      ['A', 'B', 'k'],
    ],
    ["MATCH (a:A) WHERE a.k = 'it''s :B' /* don't :C */ RETURN a.n -- don't :D", ['A', 'k', 'n']],
    ["MATCH (a:A) -- don't\nWHERE a.k = 1 RETURN a.n", ['A', 'k', 'n']],
    ['MATCH (a:`A\\u0042`) RETURN a."x\\"y"', ['AB', 'x"y']],
    ['MATCH (a:Tâche) RETURN a.größe', ['Tâche', 'größe']],
  ];

  for (const [text, deps] of CASES) {
    test(text, () => {
      expect(inferDeps(text).sort()).toEqual([...deps].sort());
    });
  }
});
