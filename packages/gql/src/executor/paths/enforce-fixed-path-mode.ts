/**
 * Item 3700 (owner ruling 2026-12-09): a WRITTEN restrictive path mode holds on a FIXED-LENGTH pattern too.
 *
 * The ruling: a plain `MATCH` counts WALKS on a fixed-length pattern (every fixed-length rung stays valid) and keeps
 * TRAIL on a variable-length one; an explicit `TRAIL` / `ACYCLIC` / `SIMPLE` means what it says everywhere. Both engines
 * used to ignore every mode on a fixed-length pattern: on one vertex with one self-loop,
 * `MATCH TRAIL (x)-[:E]->(y)-[:E]->(z)` answered 1, as did `ACYCLIC` and `SIMPLE`, where each answers 0.
 *
 * The mode is enforced by REWRITING the pattern, so every route below (rung or general) sees an ordinary predicate and
 * is correct by construction: each anonymous element the restrictor constrains gets a RESERVED variable, and the
 * clause's `WHERE` gains pairwise `<>` conjuncts.
 *
 * - `TRAIL`: no edge twice, so every pair of edge positions differs (two hops at least).
 * - `ACYCLIC`: no node twice, so every pair of node positions differs.
 * - `SIMPLE`: as `ACYCLIC`, except the first and last positions may coincide (a closed cycle).
 *
 * A pattern with a quantifier keeps the walker's own enforcement and is left alone, as is a non-`walk` selector (a
 * shortest search) and an explicit `WALK`. The reserved names start with `RESERVED_PREFIX`, which no GQL identifier
 * can produce, and `RETURN *` / `WITH *` skip them.
 */
import type { Clause, Expr, MatchClause, NodePattern, PathPattern } from '../../ast.js';

/** No GQL identifier, quoted or not, contains a control character, so these names cannot collide with a user's. */
export const RESERVED_PREFIX = '\u0001';

export const isReservedName = (name: string): boolean => name.startsWith(RESERVED_PREFIX);

const isFixed = (p: PathPattern): boolean =>
  (p.selector === undefined || p.selector === 'walk') &&
  p.segments.every(
    (s) =>
      s.rel.quantifier === undefined &&
      s.unitRest === undefined &&
      s.hopFrom === undefined &&
      s.hopTo === undefined,
  );

const ne = (a: string, b: string): Expr => ({
  kind: 'compare',
  op: '<>',
  left: { kind: 'var', name: a },
  right: { kind: 'var', name: b },
});

const pairwise = (names: readonly string[], skip?: (i: number, j: number) => boolean): Expr[] => {
  const out: Expr[] = [];

  for (let i = 0; i < names.length; i += 1) {
    for (let j = i + 1; j < names.length; j += 1) {
      if (skip?.(i, j) !== true) {
        out.push(ne(names[i], names[j]));
      }
    }
  }

  return out;
};

/** The pattern with its constrained anonymous elements named, and the conjuncts its mode needs (empty when none). */
const enforce = (p: PathPattern, tag: string): { pattern: PathPattern; conjuncts: Expr[] } => {
  const mode = p.mode ?? 'trail';

  if (p.modeExplicit !== true || mode === 'walk' || !isFixed(p)) {
    return { pattern: p, conjuncts: [] };
  }

  if (mode === 'trail') {
    if (p.segments.length < 2) {
      return { pattern: p, conjuncts: [] };
    }

    const names: string[] = [];
    const segments = p.segments.map((s, i) => {
      const name = s.rel.variable ?? `${RESERVED_PREFIX}${tag}e${i}`;
      names.push(name);

      return s.rel.variable === undefined ? { ...s, rel: { ...s.rel, variable: name } } : s;
    });

    return { pattern: { ...p, segments }, conjuncts: pairwise(names) };
  }

  // acyclic / simple: the node positions.
  if (p.segments.length < 1) {
    return { pattern: p, conjuncts: [] };
  }

  const names: string[] = [];
  const named = (n: NodePattern, i: number): NodePattern => {
    const name = n.variable ?? `${RESERVED_PREFIX}${tag}n${i}`;
    names.push(name);

    return n.variable === undefined ? { ...n, variable: name } : n;
  };
  const start = named(p.start, 0);
  const segments = p.segments.map((s, i) => ({ ...s, node: named(s.node, i + 1) }));
  const last = names.length - 1;
  const conjuncts = pairwise(
    names,
    mode === 'simple' ? (i, j) => i === 0 && j === last : undefined,
  );

  return { pattern: { ...p, start, segments }, conjuncts };
};

const enforceMatch = (c: MatchClause, clauseIndex: number): MatchClause => {
  const extra: Expr[] = [];
  const patterns = c.patterns.map((p, i) => {
    const r = enforce(p, `${clauseIndex}_${i}_`);
    extra.push(...r.conjuncts);

    return r.pattern;
  });

  if (extra.length === 0) {
    return c;
  }

  const items = c.where === undefined ? extra : [c.where, ...extra];

  return { ...c, patterns, where: items.length === 1 ? items[0] : { kind: 'and', items } };
};

/** The rewrite pass: FIRST in `PASSES`, so every later pass and rung sees the constrained pattern. */
export const enforceFixedPathMode = (clauses: readonly Clause[]): readonly Clause[] => {
  let changed = false;
  const out = clauses.map((c, i) => {
    if (c.kind !== 'match') {
      return c;
    }

    const next = enforceMatch(c, i);
    changed ||= next !== c;

    return next;
  });

  return changed ? out : clauses;
};
