/**
 * `@lenke/sync` — the lenke sync engine: wire protocol, hosts, client, loop.
 *
 * - {@link createSyncHost} — serves standing queries over any port-shaped
 *   channel (Worker `postMessage`, WebSocket; one host per connection).
 * - {@link createSyncClient} — the client registry the UI consumes
 *   (dedupe, refcounts, stable `useSyncExternalStore`-ready snapshots).
 * - {@link createReconnectingClient} — the same client with connection
 *   lifecycle: re-dial with back-off, re-subscribe on reconnect, park requests
 *   while offline.
 * - {@link createSyncEngine} — keeps a stacked store in step with an
 *   authoritative server's feed: a call shows its change at once and takes it
 *   back if it fails. `engine.createHost()` serves a tab.
 * - {@link createSavedCopy} — keeps the engine's confirmed data and its feed
 *   position in OPFS, so that a start does not need a full copy.
 */

export {
  createSyncClient,
  type ClientCall,
  type ClientStatus,
  type ClientLiveQuery,
  type ClientSnapshot,
  type SyncClient,
  type SyncClientOptions,
} from './client.js';
export {
  createSyncEngine,
  type SyncEngine,
  type SyncEngineOptions,
  type SyncStatus,
} from './feed/engine.js';
export {
  createSavedCopy,
  type SavedCopy,
  type SavedCopyOptions,
  type SavedRest,
  userDirectory,
} from './feed/saved.js';
export { importSnapshotKey, memorySnapshotStorage, type SnapshotStorage } from './feed/storage.js';
export type { CallDefinition, CallDefinitions } from './feed/calls.js';
export type { FeedChange, FeedMessage, FullCopyMessage } from './feed/messages.js';
export { createSyncHost, type SyncHost, type SyncHostOptions } from './host.js';
export {
  createDedupRegistry,
  type DedupOptions,
  type DedupRegistry,
  type DedupTicket,
} from './dedup.js';
// Port lifecycle helpers — collapse the per-tab `bye`/bfcache host boilerplate
// a SharedWorker app otherwise hand-rolls on both sides.
export {
  connectSharedWorker,
  serveSharedWorker,
  servePort,
  type ByeMessage,
  type PortLike,
  type ServedPort,
  type SharedWorkerService,
} from './port.js';
// Re-exported so wire consumers can build safe Gremlin traversal strings (for
// `client.gremlin` / a `lang: 'gremlin'` live query) without importing native.
// `inferDeps` derives a live query's `deps` array — the escape hatch the
// `liveQuery` docs point at — so a sync consumer can reach it here rather than
// having to also depend on `@lenke/native`.
export { escapeGremlin, gremlin, inferDeps } from '@lenke/native';
export {
  createReconnectingClient,
  type ReconnectingClient,
  type ReconnectingClientOptions,
  type ReconnectingConnect,
  type ReconnectingConnection,
} from './reconnect.js';
export {
  isClientMessage,
  isHostMessage,
  runWrite,
  type AckMessage,
  type CalledMessage,
  type CallMessage,
  type CallOutcome,
  type ClientMessage,
  type ConnectionStatus,
  type HostMessage,
  type MutateMessage,
  type QueryMessage,
  type ResultMessage,
  type RowPatch,
  type RowsMessage,
  type StatusMessage,
  type SubscribeMessage,
  type SyncMessage,
  type SyncWrite,
  type UnsubscribeMessage,
  type WireError,
} from './protocol.js';
