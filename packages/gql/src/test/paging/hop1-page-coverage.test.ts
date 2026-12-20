import { describe, expect, test } from 'bun:test';

/**
 * Item 3157: item 3105's one-hop level page has its OWN start-label coverage threshold (0.75%, swept), not the shared
 * `EDGE_DRIVEN_MIN_COVERAGE` (0.4). Both routes answer correctly, so only a direct call can see the decision: the page
 * DECLINES (`null`, the bucket route answers) below the threshold; above it, inside the newly admitted band, it
 * declines the FIRST ask in a topology generation (second-ask CSR policy) and ANSWERS the second. Answers are checked against the
 * general path (a `WHERE z IS NOT NULL`, which the page refuses).
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectHop1LevelPage } from '../../executor/paging/hop1-level-page.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const N = 1000;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const labels = ['P'];

    // ONE vertex (0.1%), 10 (1%) and 100 (10%) carry the narrow labels.
    if (i === 7) {
      labels.push('A');
    }

    if (i % 100 === 3) {
      labels.push('B');
    }

    if (i % 10 === 4) {
      labels.push('C');
    }

    g.addVertex({ id: `v${i}`, labels, properties: { n: (i * 37) % 1009 } });
  }

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 13 + j * 101 + 5) % N}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const pageRung = (text: string): ReturnType<typeof detectHop1LevelPage> => {
  const parsed = parse(text) as { parts?: readonly { clauses: readonly Clause[] }[] };
  const [{ clauses }] = parsed.parts!;

  return detectHop1LevelPage(clauses, clauses.map(compileClause));
};

describe('the one-hop level page by start-label coverage (item 3157)', () => {
  const g = build();

  for (const [label, answers] of [
    ['A', false],
    ['B', true],
    ['C', true],
  ] as const) {
    for (const ret of [
      'RETURN z ORDER BY z.n LIMIT 5',
      'RETURN z.n AS n ORDER BY n DESC LIMIT 4',
    ]) {
      const text = `MATCH (a:${label})-[:E]->(z) ${ret}`;

      test(text, () => {
        const fresh = build();
        const rung = pageRung(text);

        expect(rung).not.toBeNull();
        // Inside the admitted band (below the old 0.4) the FIRST ask declines (second-ask CSR policy); the second
        // answers. Below the threshold both decline.
        expect(rung!(fresh, {})).toBeNull();
        expect(rung!(fresh, {}) !== null).toBe(answers);
        expect(JSON.stringify(query(g, text))).toBe(
          JSON.stringify(query(g, `MATCH (a:${label})-[:E]->(z) WHERE z IS NOT NULL ${ret}`)),
        );
      });
    }
  }
});
