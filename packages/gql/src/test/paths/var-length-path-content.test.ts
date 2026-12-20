/**
 * Item 3324: a var-length path's CONTENT, pinned element by element. Mutants reversing a path's vertices or its edges
 * passed all 10,116 gql tests: answers were checked as counts, ends or ids of endpoints, never as the ordered path. A
 * chain with a branch, a parallel edge and a back edge, so order, choice of parallel edge and the `in` direction each
 * show. Paths are compared as `vertex ids | edge ids`, as a multiset (row order is the walk's).
 */
import { describe, expect, test } from 'bun:test';

import type { Path } from '@lenke/core';
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const v = (id: string) => g.addVertex({ id, labels: ['N'], properties: {} });
  const [a, b, c, d] = [v('a'), v('b'), v('c'), v('d')];
  const e = (id: string, from: typeof a, to: typeof a) =>
    g.addEdge({ id, from, to, labels: ['E'], properties: {} });

  e('ab', a, b);
  e('ab2', a, b); // parallel
  e('bc', b, c);
  e('bd', b, d);
  e('ca', c, a); // back edge

  return g;
};

const paths = (g: Graph, text: string): string[] =>
  query(g, text)
    .map((r) => {
      const p = r.p as Path;

      return `${p.vertices.map((x) => String(x.id)).join(',')}|${p.edges.map((x) => String(x.id)).join(',')}`;
    })
    .toSorted();

describe('a var-length path’s content, in order (item 3324)', () => {
  const g = build();

  test('out {1,2} from a', () => {
    expect(paths(g, "MATCH p = (x:N WHERE element_id(x) = 'a')-[:E]->{1,2}(y) RETURN p")).toEqual([
      'a,b,c|ab,bc',
      'a,b,c|ab2,bc',
      'a,b,d|ab,bd',
      'a,b,d|ab2,bd',
      'a,b|ab',
      'a,b|ab2',
    ]);
  });

  test('in {2,2} into a walks the edges backwards, the path still from the start', () => {
    expect(paths(g, "MATCH p = (x:N WHERE element_id(x) = 'a')<-[:E]-{2,2}(y) RETURN p")).toEqual([
      'a,c,b|ca,bc',
    ]);
  });

  test('{0,1} includes the zero-length path', () => {
    expect(paths(g, "MATCH p = (x:N WHERE element_id(x) = 'c')-[:E]->{0,1}(y) RETURN p")).toEqual([
      'c,a|ca',
      'c|',
    ]);
  });
});
