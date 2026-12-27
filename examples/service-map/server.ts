// The authoritative server: the whole fleet in an embedded lenke store (the
// napi addon, the fast production Node path). Run: node server.ts
// (Node 23+ type stripping; no build step)
//
// It provides the three things a lenke sync engine needs (docs/guides/frontend-worker.md):
//
//   GET  /feed?after=N   every change after position N, then new ones as they happen
//   GET  /copy           everything there is, and the position of that same moment
//   POST /set-status     a call; answers with a position that includes its effect
//
// The streams are one JSON value per line. How the server stores its data is its
// own business: with a database, only what is behind these three would differ.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { createStore, graphFromNdjson } from '@lenke/native';
import { createNodeBackend } from '@lenke/node/backend';
import type { FeedMessage, FullCopyMessage } from '@lenke/sync';

import { generateFleet, STATUSES } from './datagen.ts';

const PORT = Number(process.env.PORT ?? 8787);
const HEARTBEAT_MS = 5000;

const fleet = generateFleet();
const store = createStore(
  graphFromNdjson(createNodeBackend(), new TextEncoder().encode(fleet.ndjson)),
);

// ---------------------------------------------------------------------------
// the log
// ---------------------------------------------------------------------------

// The log is in memory, so a restart forgets it. A position must never be used
// twice, because a browser may have saved one: starting from the clock keeps
// them going up. A browser from before the restart is then too far behind, and
// takes a full copy.
const start = Date.now();
let position = start;
const log: Extract<FeedMessage, { position: number }>[] = [];
const feeds = new Set<ServerResponse>();

const line = (message: FeedMessage | FullCopyMessage): string => `${JSON.stringify(message)}\n`;

const commit = (changes: (typeof log)[number]['changes']): void => {
  position += 1;
  const message = { position, changes };
  log.push(message);

  for (const feed of feeds) {
    feed.write(line(message));
  }
};

/** Says that nothing at or before `position` is still to come. */
const heartbeat = (): string => line({ position, changes: [] });

setInterval(() => {
  for (const feed of feeds) {
    feed.write(heartbeat());
  }
}, HEARTBEAT_MS);

// ---------------------------------------------------------------------------
// the endpoints
// ---------------------------------------------------------------------------

const feed = (after: number, response: ServerResponse): void => {
  if (!(after >= start)) {
    response.end(line({ tooFarBehind: true }));

    return;
  }

  for (const message of log) {
    if (message.position > after) {
      response.write(line(message));
    }
  }

  response.write(heartbeat());
  feeds.add(response);
  console.log(`  ${feeds.size} connection(s)`);
  response.on('close', () => {
    feeds.delete(response);
    console.log(`  ${feeds.size} connection(s)`);
  });
};

const copy = (response: ServerResponse): void => {
  // NDJSON has one element per line, in the shape the full copy wants, nodes first.
  const elements = new TextDecoder()
    .decode(store.graph.toNdjson())
    .split('\n')
    .filter((text) => text !== '')
    .map((text) => JSON.parse(text));

  response.write(line({ elements }));
  response.end(line({ position })); // last: it also says that the copy is whole
};

const setStatus = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
  let body = '';

  for await (const chunk of request) {
    body += chunk;
  }

  const { sid, status } = JSON.parse(body) as { sid: string; status: string };

  const known =
    (STATUSES as readonly string[]).includes(status) &&
    store.graph.query('MATCH (s:Service) WHERE s.sid = $sid RETURN s.sid', { sid }).length === 1;

  if (!known) {
    response.writeHead(400).end();

    return;
  }

  store.mutate((g) =>
    g.query('MATCH (s:Service) WHERE s.sid = $sid SET s.status = $status', { sid, status }),
  );
  commit([{ op: 'merge', type: 'node', id: sid, properties: { status } }]);
  response.end(JSON.stringify({ position }));
};

createServer((request, response) => {
  // The page comes from another port. A real server names its own origin here.
  response.setHeader('access-control-allow-origin', '*');
  const url = new URL(request.url ?? '/', 'http://localhost');

  switch (`${request.method} ${url.pathname}`) {
    case 'GET /feed':
      feed(Number(url.searchParams.get('after')), response);
      break;
    case 'GET /copy':
      copy(response);
      break;
    case 'POST /set-status':
      setStatus(request, response).catch(() => response.writeHead(400).end());
      break;
    default:
      response.writeHead(404).end();
  }
}).listen(PORT, () => {
  console.log(
    `service-map server: ${store.graph.vertexCount} services, ${store.graph.edgeCount} calls ` +
      `across ${fleet.clusters.join(', ')}, on http://localhost:${PORT}`,
  );
});
