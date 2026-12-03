// Item 3035 MEMORY census: each query's PEAK memory above the graph build, at 200,000 nodes / fanout 8. Run each row ALONE inside `systemd-run --user --scope` (ONLY=<substring>): the process reads its own cgroup's `memory.peak` after the build and after one query, and prints the delta. ONLY=<substring> runs the matching rows alone.
import { Graph } from '@lenke/core';
import { query } from '@lenke/gql';

const g = new Graph();
const N = 200000;

for (let i = 0; i < N; i++) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties: i % 7 === 0 ? { n: i } : { k: i % 97, n: i },
  });
}

for (let e = 0; e < N * 8; e++) {
  const i = e % N;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${(i * 7 + 3 + Math.floor(e / N) * 2654435761) % N}`)!,
    labels: ['E'],
    properties: { w: e % 5 },
  });
}

import { openSync, readFileSync, readSync, writeSync } from 'node:fs';

const H2 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) ';
const H3 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) ';
const shapes: [string, string][] = [
  ['baseline (no query)', ''],
  ['2h count(*)', `${H2}RETURN count(*) AS c`],
  ['2h two keys a.k, z.k count', `${H2}RETURN a.k AS x, z.k AS y, count(*) AS c`],
  ['2h count(*) a.k = z.k', `${H2}WHERE a.k = z.k RETURN count(*) AS c`],
  ['2h z.k, count(DISTINCT b)', `${H2}RETURN z.k AS k, count(DISTINCT b) AS d`],
  ['2h WHERE z.n > a.n', `${H2}WHERE z.n > a.n RETURN count(*) AS c`],
  ['2h DISTINCT key pairs', `${H2}RETURN count(DISTINCT [a.k, z.k]) AS c`],
  ['1h sum(r.w) grouped by a.k', 'MATCH (a:P)-[r:E]->(b:P) RETURN a.k AS k, sum(r.w) AS s'],
  ['3h z.k grouped count', `${H3}RETURN z.k AS k, count(*) AS c`],
  ['3h WHERE a <> z', `${H3}WHERE a <> z RETURN count(*) AS c`],
  ['3h z.k, count(DISTINCT a)', `${H3}RETURN z.k AS k, count(DISTINCT a) AS c`],
  ['3h a.k, sum(z.n)', `${H3}RETURN a.k AS k, sum(z.n) AS s`],
  ['3h z.k, count(DISTINCT a.k)', `${H3}RETURN z.k AS k, count(DISTINCT a.k) AS c`],
];

// `memory.peak` RESETS PER FILE DESCRIPTOR (Linux 6.12+): writing to an open fd restarts the peak for reads of THAT fd.
// Without the reset the graph build's own transient peak (~2 GiB) hides every query's.
const peakFile = (): string =>
  `/sys/fs/cgroup${readFileSync('/proc/self/cgroup', 'utf8').trim().split('::')[1]}/memory.peak`;
const readPeak = (fd: number): number => {
  const buf = new Uint8Array(64);
  const n = readSync(fd, buf, 0, 64, 0);

  return Number(new TextDecoder().decode(buf.subarray(0, n)).trim()) / 2 ** 20;
};
const current = (): number =>
  Number(readFileSync(peakFile().replace('memory.peak', 'memory.current'), 'utf8')) / 2 ** 20;

for (const [name, text] of shapes.filter(([n]) => n.includes(process.env.ONLY ?? '\u0000'))) {
  // WARM FIRST (item 3037): the first run of a query also builds the per-type CSR tables the engine CACHES on the
  // graph, which is one-time work, not this query's. Measure a SECOND run, after a full GC.
  if (text !== '' && process.env.COLD === undefined) {
    const warm = [...query(g, text)];

    console.log(`warm rows ${warm.length}`);
  }

  Bun.gc(true);

  const base = current();
  const fd = openSync(peakFile(), 'r+');

  writeSync(fd, 'reset');

  if (text !== '') {
    const rows = [...query(g, text)];

    console.log(`rows ${rows.length}`);
  }

  const top = readPeak(fd);

  console.log(
    name.padEnd(36),
    `resident ${base.toFixed(0).padStart(6)} MiB`,
    `query peak +${(top - base).toFixed(1).padStart(7)} MiB`,
  );
}
