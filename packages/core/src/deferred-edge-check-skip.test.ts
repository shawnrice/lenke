/*
 * Item 3350 — the EDGE twin of item 2181: a transaction stops recording touched edges when NO commit-time edge check
 * could read them. `MATCH (a:Q)-[r:E]->(b) SET r.w2 = r.w * 2` over 400,000 edges on a graph with zero constraints
 * spent 21% in `commitTransaction` (its `runDeferredChecks` re-reading every edge) and 6% in `deferEdgeConstraint`.
 *
 * THE TESTS THAT MATTER are the per-kind ones: the skip is sound only because the edge half of `runDeferredChecks`
 * reads exactly the six collections `hasDeferrableEdgeChecks` tests, so each one gets a case that must still throw.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from './index.js';

const build = (): Graph => {
  const g = new Graph();

  g.addVertex({ id: 'a', labels: ['P'], properties: {} });
  g.addVertex({ id: 'b', labels: ['P'], properties: {} });

  return g;
};

const edge = (g: Graph, id: string, properties: Record<string, unknown>): void => {
  g.addEdge({
    id,
    from: g.getVertexById('a')!,
    to: g.getVertexById('b')!,
    labels: ['E'],
    properties,
  });
};

describe('the deferred EDGE-check skip (item 3350)', () => {
  test('with NO constraints, a transactional edge write commits, and a rollback restores', () => {
    const g = build();

    edge(g, 'e1', { w: 1 });
    g.transaction(() => {
      g.getEdgeById('e1')!.setProperty('w', 9);
    });

    expect(g.getEdgeById('e1')!.properties.w).toBe(9);
    expect(() => {
      g.transaction(() => {
        g.getEdgeById('e1')!.setProperty('w', 5);

        throw new Error('rollback');
      });
    }).toThrow();
    expect(g.getEdgeById('e1')!.properties.w).toBe(9);
  });

  describe('every edge constraint kind is still enforced INSIDE a transaction', () => {
    test('a REQUIRED constraint (edgeRequiredConstraints)', () => {
      const g = build();

      g.createEdgeRequiredConstraint('E', 'req');
      edge(g, 'e1', { req: 'x' });

      expect(() => {
        g.transaction(() => {
          g.getEdgeById('e1')!.setProperty('req', null);
        });
      }).toThrow();
      expect(g.getEdgeById('e1')!.properties.req).toBe('x');
    });

    test('a UNIQUE constraint (edgeUniqueConstraints)', () => {
      const g = build();

      g.createEdgeUniqueConstraint('E', 'u');
      edge(g, 'e1', { u: 1 });
      edge(g, 'e2', { u: 2 });

      expect(() => {
        g.transaction(() => {
          g.getEdgeById('e2')!.setProperty('u', 1);
        });
      }).toThrow();
      expect(g.getEdgeById('e2')!.properties.u).toBe(2);
    });

    test('a TYPE constraint (edgeTypeConstraints)', () => {
      const g = build();

      g.createEdgeTypeConstraint('E', 't', 'string');
      edge(g, 'e1', { t: 'ok' });

      expect(() => {
        g.transaction(() => {
          g.getEdgeById('e1')!.setProperty('t', 42);
        });
      }).toThrow();
      expect(g.getEdgeById('e1')!.properties.t).toBe('ok');
    });

    test('a NOT NULL type constraint (edgeTypeNotNull)', () => {
      const g = build();

      g.createEdgeTypeConstraint('E', 't', 'string NOT NULL');
      edge(g, 'e1', { t: 'ok' });

      expect(() => {
        g.transaction(() => {
          g.getEdgeById('e1')!.setProperty('t', null);
        });
      }).toThrow();
      expect(g.getEdgeById('e1')!.properties.t).toBe('ok');
    });

    test('a RECORD type constraint (edgeRecordConstraints)', () => {
      const g = build();

      g.createEdgeTypeConstraint('E', 'r', 'RECORD');
      edge(g, 'e1', { r: { a: 1 } });

      expect(() => {
        g.transaction(() => {
          g.getEdgeById('e1')!.setProperty('r', 'not a record');
        });
      }).toThrow();
    });

    test('a VALIDATOR on the edge type (validatorRegistry)', () => {
      const g = build();

      /* `(label, varName, src, fn)` — the validator returns FALSE to reject. */
      g.registerValidator('E', 'r', 'r.n <= 5', (element: unknown) => {
        const n = (element as { properties?: Record<string, unknown> }).properties?.n;

        return !(typeof n === 'number' && n > 5);
      });
      edge(g, 'e1', { n: 1 });

      expect(() => {
        g.transaction(() => {
          g.getEdgeById('e1')!.setProperty('n', 99);
        });
      }).toThrow();
    });

    test('a constraint created INSIDE the open transaction is honoured for a later write', () => {
      const g = build();

      edge(g, 'e1', { req: 'x' });

      expect(() => {
        g.transaction(() => {
          g.createEdgeRequiredConstraint('E', 'req');
          g.getEdgeById('e1')!.setProperty('req', null);
        });
      }).toThrow();
      expect(g.getEdgeById('e1')!.properties.req).toBe('x');
    });

    test('a write BEFORE the constraint is created in the same transaction STILL throws (creation validates)', () => {
      const g = build();

      edge(g, 'e1', { req: 'x' });

      expect(() => {
        g.transaction(() => {
          g.getEdgeById('e1')!.setProperty('req', null);
          g.createEdgeRequiredConstraint('E', 'req');
        });
      }).toThrow();
      expect(g.getEdgeById('e1')!.properties.req).toBe('x');
    });
  });
});
