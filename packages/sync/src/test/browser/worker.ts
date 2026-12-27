/** The SharedWorker of run.ts: a feed engine over HTTP, with its data kept in OPFS. */
import { createStore } from '@lenke/native';
import { createWasmEngineBackend } from '@lenke/native/wasm-engine';

import { createSyncEngine } from '../../feed/engine.js';
import type { FeedMessage, FullCopyMessage } from '../../feed/messages.js';
import { createSavedCopy } from '../../feed/saved.js';
import { importSnapshotKey } from '../../feed/storage.js';
import { serveSharedWorker } from '../../port.js';

// A real app gets the key at sign-in, over the port. The name is only a short way to pass it in a test.
const { userId, keyByte } = JSON.parse((globalThis as unknown as { name: string }).name) as {
  userId: string;
  keyByte: number;
};

/** One JSON value per line, as it arrives. */
// oxlint-disable-next-line func-style -- a generator cannot be an arrow function
async function* lines<T>(path: string, signal: AbortSignal): AsyncGenerator<T> {
  const response = await fetch(`${path}&user=${userId}`, { signal });

  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let rest = '';

  for (;;) {
    const { done, value } = await reader.read();

    if (done) {
      return;
    }

    const parts = (rest + decoder.decode(value, { stream: true })).split('\n');
    rest = parts.pop() ?? '';

    for (const part of parts) {
      yield JSON.parse(part) as T;
    }
  }
}

const boot = async () => {
  const key = await importSnapshotKey(new Uint8Array(32).fill(keyByte));
  const saved = createSavedCopy({ userId, key, version: '1', first: ['Task'] });
  const { graph, position, rest, error } = await saved.load(
    await createWasmEngineBackend(fetch('/wasm')),
  );

  if (error) {
    console.error(error);
  }

  return createSyncEngine({
    store: createStore(graph),
    position,
    rest,
    saved,
    saveInterval: 300,
    feed: (after, { signal }) => lines<FeedMessage>(`/feed?after=${after}`, signal),
    fullCopy: ({ signal }) => lines<FullCopyMessage>('/copy?', signal),
    calls: {
      rename: {
        apply: (tx, args: { id: string; title: string }) =>
          tx.query('MATCH (t:Task {id: $id}) SET t.title = $title', args),
        send: async (args, { signal }) => {
          const body = JSON.stringify(args);
          const response = await fetch(`/rename?user=${userId}`, { method: 'POST', body, signal });

          return (await response.json()) as { position: number };
        },
      },
    },
    idleTimeout: 1500,
    retry: { baseMs: 100, maxMs: 300 },
  });
};

serveSharedWorker(boot());
