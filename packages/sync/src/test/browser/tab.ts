/** The page of run.ts. The test drives it through `window.tab`. */
import type { createSyncClient } from '../../client.js';
import { connectSharedWorker } from '../../port.js';
import type { CallOutcome } from '../../protocol.js';

export type Seen = { titles: string[]; complete: boolean; connected: boolean | undefined };

const params = new URLSearchParams(location.search);
const name = JSON.stringify({
  userId: params.get('user'),
  keyByte: Number(params.get('key') ?? 1),
});
const client: ReturnType<typeof createSyncClient> = connectSharedWorker(
  () => new SharedWorker('/worker.js', { name, type: 'module' }),
);
const live = client.liveQuery('MATCH (t:Task) RETURN t.title AS title ORDER BY t.id LIMIT 5', {
  deps: ['Task', 'title', 'id'],
});
live.subscribe(() => {});

const tab = {
  seen: (): Seen => {
    const { rows, complete } = live.getSnapshot();

    return {
      titles: rows.map((row) => String(row.title)),
      complete,
      connected: client.getStatus()?.connected,
    };
  },
  /** What the saved copy has besides the first labels. */
  notes: () => client.query('MATCH (t:Task)-[:HAS]->(n:Note) RETURN t.id AS task, n.text AS text'),
  rename: (id: string, title: string): Promise<CallOutcome> =>
    client.run('rename', { id, title }).outcome,
};

export type Tab = typeof tab;

Object.assign(globalThis, { tab });
