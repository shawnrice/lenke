// Cross-runtime smoke: spawn the REAL Node server (napi addon) and drive it over
// HTTP the way the worker does: the full copy, the feed, and a call.
// Run: bun test examples/service-map/server.test.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import type { ElementData } from '@lenke/native';
import type { FeedMessage, FullCopyMessage } from '@lenke/sync';

import { generateFleet } from './datagen.ts';

const ADDON_BUILT = existsSync(new URL('../../packages/node/index.js', import.meta.url).pathname);

if (!ADDON_BUILT) {
  console.warn('[server.test] skipping: @lenke/node not built — run `napi build` first.');
}

const suite = ADDON_BUILT ? describe : describe.skip;
const PORT = 8987;
const URL_BASE = `http://localhost:${PORT}`;

const fullCopy = async (): Promise<{ elements: ElementData[]; position: number }> => {
  const text = await (await fetch(`${URL_BASE}/copy`)).text();
  const messages = text
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as FullCopyMessage);
  const last = messages.pop() as { position: number };

  return {
    elements: messages.flatMap((m) => ('elements' in m ? m.elements : [])),
    position: last.position,
  };
};

const setStatus = (sid: string, status: string): Promise<Response> =>
  fetch(`${URL_BASE}/set-status`, { method: 'POST', body: JSON.stringify({ sid, status }) });

/** Read the feed until a message satisfies `done`, and return all of them. */
const readFeed = async (
  after: number,
  done: (m: FeedMessage) => boolean,
): Promise<FeedMessage[]> => {
  const controller = new AbortController();
  const response = await fetch(`${URL_BASE}/feed?after=${after}`, { signal: controller.signal });
  const seen: FeedMessage[] = [];
  let rest = '';

  try {
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop()!;

      for (const part of parts) {
        seen.push(JSON.parse(part) as FeedMessage);

        if (done(seen.at(-1)!)) {
          return seen;
        }
      }
    }
  } finally {
    controller.abort();
  }

  return seen;
};

suite('service-map · Node server over HTTP', () => {
  let proc: ReturnType<typeof Bun.spawn>;

  beforeAll(async () => {
    proc = Bun.spawn(['node', 'server.ts'], {
      cwd: new URL('.', import.meta.url).pathname,
      env: { ...process.env, PORT: String(PORT) },
      stdout: 'ignore',
      stderr: 'inherit',
    });

    // Try until the server answers (Node boot + graph decode take a moment).
    for (let i = 0; ; i += 1) {
      try {
        await fetch(URL_BASE);
        break;
      } catch (error) {
        if (i > 100) {
          throw error;
        }

        await Bun.sleep(50);
      }
    }
  });

  afterAll(() => {
    proc?.kill();
  });

  test('the full copy is the whole fleet, then a position', async () => {
    const fleet = generateFleet();
    const { elements, position } = await fullCopy();

    expect(elements.filter((e) => e.type === 'node')).toHaveLength(fleet.services.length);
    expect(elements.filter((e) => e.type === 'edge')).toHaveLength(fleet.calls.length);
    expect(position).toBeGreaterThan(0);
  });

  test('a call is in the feed, at the position it answered with', async () => {
    const { elements, position: before } = await fullCopy();
    const [{ id }] = elements;
    const { position } = (await (await setStatus(id, 'down')).json()) as { position: number };
    const change = {
      position,
      changes: [{ op: 'merge', type: 'node', id, properties: { status: 'down' } }],
    };

    expect(position).toBeGreaterThan(before);
    // The missed change, then a heartbeat that says that was all.
    expect(await readFeed(before, (m) => 'changes' in m && m.changes.length === 0)).toEqual([
      change,
      { position, changes: [] },
    ] as FeedMessage[]);

    // The full copy has it too.
    const now = (await fullCopy()).elements.find((e) => e.id === id);
    expect(now?.properties?.status).toBe('down');
  });

  test('an open feed hears of a change when it happens', async () => {
    const { elements, position } = await fullCopy();
    const [, { id }] = elements;
    const heard = readFeed(position, (m) => 'changes' in m && m.changes.length > 0);
    await Bun.sleep(50);
    await setStatus(id, 'degraded');

    expect((await heard).at(-1)).toMatchObject({ changes: [{ id }] });
  });

  test('a call that is refused changes nothing', async () => {
    const { elements, position } = await fullCopy();

    expect((await setStatus('nobody', 'down')).status).toBe(400);
    expect((await setStatus(elements[0].id, 'on fire')).status).toBe(400);
    expect((await fullCopy()).position).toBe(position);
  });

  test('a position from before the server started is too far behind', async () => {
    expect(await readFeed(1, () => true)).toEqual([{ tooFarBehind: true }]);
  });
});
