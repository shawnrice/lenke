// Random sequences of GQL statements in both engines (item 3779): reads, writes and CALL bodies in any order, subqueries
// that read the row, and conditions inside a pattern that read another element. The differential fuzzer makes one read
// at a time. These are the shapes it left out because the native engine refused them.
//
// Both engines must give the same rows and leave the same graph. Nothing here depends on the order rows come in, which
// no engine promises: no LIMIT, and a SET gives an element a value that depends on that element alone.
//
// FUZZ_SEED=<n> replays a run; FUZZ_STATEMENTS=<n> sets how many it makes.
import { describe, expect, test } from 'bun:test';

import { NATIVE_LIB, nativeReady } from '../../conformance-harness.js';
import { comparer } from '../parity/both-engines.js';

if (!nativeReady) {
  console.warn(`[statement fuzz] skipping: ${NATIVE_LIB} not found`);
}

const suite = nativeReady ? describe : describe.skip;

const SEED = Number(process.env.FUZZ_SEED ?? Math.floor(Math.random() * 1e9));
const STATEMENTS = Number(process.env.FUZZ_STATEMENTS ?? 20_000);

const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0;

  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const LABELS = ['P', 'A', 'B', 'C', 'Post', 'New'];
const TYPES = ['E', 'R', 'KNOWS', 'E|R', '!E'];
const KEYS = ['n', 'k', 'x', 'id', 't', 'u'];
const COMPARE = ['=', '<', '>', '<=', '<>'];

/** What a statement may name. */
type Bound = { nodes: string[]; edges: string[]; values: string[] };

const maker = (r: () => number) => {
  let made = 0;
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const fresh = (kind: string): string => `${kind}${(made += 1)}`;
  const chance = (p: number): boolean => r() < p;

  const anyValue = (b: Bound): string => {
    const choices = [
      ...b.nodes.map((v) => `${v}.${pick(KEYS)}`),
      ...b.edges.map((v) => `${v}.w`),
      ...b.values,
      String(Math.floor(r() * 4)),
    ];

    return pick(choices);
  };

  /** A node of a pattern. `b` gains what it binds. */
  const node = (b: Bound, reuse: number): string => {
    const again = b.nodes.length > 0 && chance(reuse);
    const made = again || chance(0.2) ? '' : fresh('n');
    const name = again ? pick(b.nodes) : made;
    const label = chance(0.35) ? `:${pick(LABELS)}` : '';
    const visible = { ...b, nodes: name === '' || again ? b.nodes : [...b.nodes, name] };
    let condition = '';

    const kind = r();

    if (kind < 0.15) {
      condition = ` {${pick(KEYS)}: ${anyValue(b)}}`;
    } else if (name !== '' && kind < 0.28) {
      condition = ` WHERE ${name}.${pick(KEYS)} ${pick(COMPARE)} ${anyValue(visible)}`;
    }

    b.nodes = visible.nodes;

    return `(${name}${label}${condition})`;
  };

  const hop = (b: Bound): string => {
    const name = chance(0.3) ? fresh('e') : '';
    let condition = '';

    if (name !== '' && chance(0.3)) {
      condition = ` WHERE ${name}.w ${pick(COMPARE)} ${anyValue(b)}`;
    } else if (chance(0.15)) {
      condition = ` {w: ${anyValue(b)}}`;
    }

    if (name !== '') {
      b.edges = [...b.edges, name];
    }

    const inner = `[${name}:${pick(TYPES)}${condition}]`;

    return pick([`-${inner}->`, `-${inner}->`, `<-${inner}-`, `-${inner}-`]);
  };

  /** `((x)-[e:E]->(y) WHERE …){1,2}`, whose condition reads its own nodes, its edge and what is bound already. */
  const group = (b: Bound): string => {
    const [x, e, y] = [fresh('x'), fresh('g'), fresh('y')];
    const inside = { nodes: [...b.nodes, x, y], edges: [...b.edges, e], values: b.values };
    const edge = pick(['', ` {w: ${x}.n}`, ` WHERE ${e}.w ${pick(COMPARE)} ${anyValue(inside)}`]);
    const where = chance(0.5)
      ? ` WHERE ${anyValue(inside)} ${pick(COMPARE)} ${anyValue(inside)}`
      : '';

    return `((${x})-[${e}:${pick(TYPES)}${edge}]->(${y})${where}){${pick(['0,1', '1', '1,2'])}}`;
  };

  /** `-[e:E WHERE …]->{1,2}`, or the same with no name for the edge. */
  const repeated = (b: Bound, named = chance(0.5)): string => {
    const g = named ? fresh('g') : '';
    const edge = named
      ? ` WHERE ${g}.w ${pick(COMPARE)} ${anyValue({ ...b, edges: [...b.edges, g] })}`
      : ` {w: ${anyValue(b)}}`;

    return `-[${g}:${pick(TYPES)}${chance(0.6) ? edge : ''}]->{${pick(['0,1', '1', '1,2'])}}`;
  };

  const pattern = (b: Bound, reuse = 0.5): string => {
    let out = node(b, reuse);
    const hops = Math.floor(r() * 3);

    for (let i = 0; i < hops; i += 1) {
      const walk = pick([hop, hop, hop, hop, hop, hop, repeated, group]);
      out += `${walk(b)}${node(b, 0.2)}`;
    }

    return out;
  };

  const copy = (b: Bound): Bound => ({ nodes: b.nodes, edges: b.edges, values: b.values });

  const subquery = (b: Bound): string => {
    const own = copy(b);
    const body = `${chance(0.5) ? 'MATCH ' : ''}${pattern(own, 0.9)}`;

    if (chance(0.6)) {
      return `COUNT { ${body} }`;
    }

    const match = body.startsWith('MATCH') ? body : `MATCH ${body}`;
    const of = pick(['count(*)', `max(${anyValue(own)})`, `sum(${anyValue(own)}) + 1`]);

    return `VALUE { ${match} RETURN ${of} }`;
  };

  const condition = (b: Bound): string => {
    if (b.nodes.length > 0 && chance(0.3)) {
      return `${chance(0.3) ? 'NOT ' : ''}EXISTS { ${pattern(copy(b), 0.9)} }`;
    }

    return `${anyValue(b)} ${pick(COMPARE)} ${chance(0.2) ? subquery(b) : anyValue(b)}`;
  };

  /** One or all of the shortest paths between two nodes. Which one is free, so nothing reads it. */
  const selected = (b: Bound): string => {
    const start = node(b, 0.5);
    const selector = pick(['ANY', 'ANY SHORTEST', 'ALL SHORTEST', 'SHORTEST 1 GROUP']);

    return `MATCH ${selector} ${start}${repeated(b, false)}${node(b, 0.2)}`;
  };

  const match = (b: Bound): string => {
    if (chance(0.07)) {
      return selected(b);
    }

    // Only the native engine names a path that repeats part of a longer pattern.
    const plain = pattern(b);
    const path = chance(0.15) && !plain.includes('}') ? fresh('p') : undefined;
    const first = `${path === undefined ? '' : `${path} = `}${plain}`;
    b.values = path === undefined ? b.values : [...b.values, `path_length(${path})`];
    const more = chance(0.2) ? `, ${pattern(b)}` : '';

    return `MATCH ${first}${more}${chance(0.3) ? ` WHERE ${condition(b)}` : ''}`;
  };

  /** A SET whose value is the element's own, so that it does not matter which row comes last. */
  const set = (b: Bound): string => {
    const v = pick(b.nodes);
    const own = pick([
      '1',
      `${v}.${pick(KEYS)}`,
      `${v}.n + 1`,
      `COUNT { (${v})-[:${pick(TYPES)}]->() }`,
    ]);

    return pick([`SET ${v}.${pick(['t', 'u'])} = ${own}`, `SET ${v}:New`, `REMOVE ${v}.t`]);
  };

  const insert = (b: Bound): string => {
    const v = fresh('i');
    const props = `{t: ${anyValue(b)}}`;
    const edge = b.nodes.length > 0 && chance(0.5) ? `-[:E {w: 1}]->(${pick(b.nodes)})` : '';
    b.nodes = [...b.nodes, v];

    return `INSERT (${v}:New ${props})${edge}`;
  };

  const call = (b: Bound): string => {
    const own = copy(b);
    // A body that inserts runs on what the rows before it inserted, so it must not match more each time.
    const inserts = b.nodes.length > 0 && chance(0.15);
    const body = inserts
      ? [`MATCH (${pick(b.nodes)})-[:E]->()`, insert(own)]
      : [match(own), ...(chance(0.15) ? [set(own)] : [])];
    const name = fresh('v');
    const value = pick(['count(*)', anyValue(own), anyValue(own)]);
    const scope = [...b.nodes, ...b.edges, ...b.values.filter((v) => !v.includes('('))].join(', ');
    const other = chance(0.15)
      ? ` ${pick(['UNION', 'UNION ALL', 'EXCEPT'])} ${match(copy(b))} RETURN 1 AS ${name}`
      : '';
    b.values = [...b.values, name];

    return `${chance(0.3) ? 'OPTIONAL ' : ''}CALL (${scope}) { ${body.join(' ')} RETURN ${value} AS ${name}${other} }`;
  };

  const carry = (b: Bound): string => {
    const name = fresh('v');
    const kept = b.nodes.slice(0, 2);
    const value = chance(0.4) ? 'count(*)' : anyValue(b);
    b.nodes = kept;
    b.edges = [];
    b.values = [name];

    return `WITH ${[...kept, `${value} AS ${name}`].join(', ')}`;
  };

  const assign = (b: Bound): string => {
    const value = chance(0.5) ? subquery(b) : anyValue(b);
    const name = fresh('v');
    b.values = [...b.values, name];

    return `LET ${name} = ${value}`;
  };

  return (): string => {
    const b: Bound = { nodes: [], edges: [], values: [] };
    const out = [chance(0.1) ? assign(b) : match(b)];
    const steps = Math.floor(r() * 4);

    for (let i = 0; i < steps; i += 1) {
      const p = r();

      if (p < 0.3) {
        out.push(`${chance(0.3) ? 'OPTIONAL ' : ''}${match(b)}`);
      } else if (p < 0.45 && b.nodes.length > 0) {
        out.push(set(b));
      } else if (p < 0.55) {
        out.push(insert(b));
      } else if (p < 0.7) {
        out.push(call(b));
      } else if (p < 0.8) {
        out.push(carry(b));
      } else if (p < 0.87) {
        out.push(assign(b));
      } else if (p < 0.9) {
        const name = fresh('v');
        out.push(`FOR ${name} IN [1, ${anyValue(b)}]`);
        b.values = [...b.values, name];
      } else {
        out.push(`FILTER ${condition(b)}`);
      }
    }

    const key = anyValue(b);
    const last = pick([
      `RETURN ${key} AS a, ${anyValue(b)} AS b`,
      `RETURN DISTINCT ${key} AS a`,
      `LET g = ${key} RETURN g AS a, count(*) AS c, max(${anyValue(b)}) AS d GROUP BY g`,
      `RETURN count(*) AS c, sum(${anyValue(b)}) AS d`,
      ...(b.nodes.length + b.edges.length + b.values.length > 0 ? ['RETURN *'] : []),
      ...(b.nodes.length > 0 ? [`DETACH DELETE ${pick(b.nodes)} RETURN count(*) AS c`] : []),
    ]);

    return `${out.join(' ')} ${last}`;
  };
};

suite('sequences of statements, in both engines', () => {
  test(`seed ${SEED}`, () => {
    const { compare, free, answered } = comparer();
    const differ: string[] = [];

    for (let i = 0; i < STATEMENTS && differ.length < 10; i += 1) {
      const q = maker(mulberry32(SEED + i * 1_000_003))();
      const found = compare(q);

      if (found !== undefined) {
        differ.push(`${q}\n  ${found.what}`);
      }
    }

    const { rows, nothing, refused } = answered();
    free();
    expect(differ).toEqual([]);
    // Most must give rows: two refusals agree without testing anything.
    expect(rows).toBeGreaterThan((rows + nothing + refused) * 0.3);
    expect(refused).toBeLessThan((rows + nothing + refused) * 0.1);
  }, 300_000);
});
