/** The page of stress.ts, which drives it through `window.tab`. */
import { inferDeps } from '@lenke/native';

import type { createSyncClient } from '../../client.js';
import { connectSharedWorker } from '../../port.js';
import { asSet, QUERIES, type Spec } from './stress-queries.js';

const params = new URLSearchParams(location.search);
const name = JSON.stringify({ userId: params.get('user'), keyByte: 1 });
const client: ReturnType<typeof createSyncClient> = connectSharedWorker(
  () => new SharedWorker('/worker.js', { name, type: 'module' }),
);

type Open = { spec: Spec; rows: () => Record<string, unknown>[]; stop: () => void };
const open: Open[] = [];
/** How long a small query took to be answered, in ms. */
let waits: number[] = [];
let updates = 0;
/** Calls without an outcome. */
let pending = 0;

const ask = async (): Promise<void> => {
  for (;;) {
    const from = performance.now();
    await client.query('MATCH (p:Proj {id: $id}) RETURN p.id AS id', { id: 'p1' });
    waits.push(performance.now() - from);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

const tab = {
  watch: (spec: Spec): void => {
    const { text, key } = QUERIES[spec.name] as { text: string; key?: string };
    const live = client.liveQuery(text, {
      deps: inferDeps(text),
      key,
      params: text.includes('$id') ? { id: spec.id } : undefined,
    });
    const stop = live.subscribe(() => {
      updates += 1;
    });
    open.push({ spec, stop, rows: () => [...live.getSnapshot().rows] });
  },
  unwatch: (at: number): void => {
    open.splice(at % open.length, 1)[0]?.stop();
  },
  rename: (id: string, title: string): void => {
    pending += 1;
    void client.run('rename', { id, title }).outcome.then(() => {
      pending -= 1;
    });
  },
  shown: () => ({
    pending,
    queries: open.map(({ spec, rows }) => ({ spec, rows: asSet(rows()) })),
  }),
  measured: () => {
    const taken = { waits, updates };
    waits = [];
    updates = 0;

    return taken;
  },
};

export type StressTab = typeof tab;

Object.assign(globalThis, { tab });
void ask();
