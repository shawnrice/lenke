/**
 * `@lenke/sync` — the lenke sync engine: wire protocol, hosts, client, loop.
 *
 * - {@link createSyncHost} — serves standing queries over any port-shaped
 *   channel (Worker `postMessage`, WebSocket; one host per connection).
 * - {@link createSyncClient} — the client registry the UI consumes
 *   (dedupe, refcounts, stable `useSyncExternalStore`-ready snapshots).
 * - {@link createReconnectingClient} — the same client with connection
 *   lifecycle: re-dial with back-off, re-subscribe on reconnect, park writes
 *   while offline (durability still belongs to the engine's write-back queue).
 * - {@link createFeedEngine} — follows an authoritative server's feed, over a
 *   stacked store: a call shows its change at once and takes it back if it fails.
 * - {@link createSyncEngine} — the sync loop between store and network:
 *   per-collection completeness, demand-fill loaders, push ingestion, and the
 *   optimistic write-back queue. `engine.createHost()` wires a host into it.
 *
 * Persistence for the feed engine is {@link createSavedCopy}: the confirmed data and
 * its feed position, in OPFS. For the older engine:
 * {@link createSnapshotStore} (the OPFS snapshot, warmth only) and
 * {@link openWriteJournal} (the pending-write journal, which is truth). That
 * engine stays persistence-agnostic: hydrate the store, hand it the journal.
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
  type CollectionDefinition,
  type CollectionScope,
  type CollectionState,
  type SyncWrite,
  type SyncEngine,
  type SyncEngineOptions,
} from './engine.js';
export {
  createFeedEngine,
  type FeedEngine,
  type FeedEngineOptions,
  type FeedStatus,
} from './feed/engine.js';
export {
  createSavedCopy,
  type SavedCopy,
  type SavedCopyOptions,
  userDirectory,
} from './feed/saved.js';
export type { CallDefinition, CallDefinitions } from './feed/calls.js';
export type { FeedChange, FeedMessage, FullCopyMessage } from './feed/messages.js';
export { createSyncHost, type SyncHost, type SyncHostOptions } from './host.js';
export {
  createWriteLog,
  type WriteLog,
  type WriteLogEntry,
  type WriteLogOptions,
} from './writelog.js';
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
  decodeJournal,
  encodeJournal,
  openWriteJournal,
  type RestoredJournal,
  type WriteJournal,
  type WriteJournalOptions,
} from './journal.js';
export {
  createSnapshotStore,
  decodeSnapshot,
  encodeSnapshot,
  graphFromSnapshot,
  importSnapshotKey,
  memorySnapshotStorage,
  opfsStorage,
  peekHeader,
  readSnapshot,
  type Snapshot,
  type SnapshotCrypto,
  type SnapshotExpectation,
  type SnapshotHeader,
  type SnapshotSaveMeta,
  type SnapshotStore,
  type SnapshotStorage,
} from './snapshot.js';
export {
  applySchemaOp,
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
  type SchemaOp,
  type StatusMessage,
  type SubscribeMessage,
  type SyncMessage,
  type UnsubscribeMessage,
  type WireError,
} from './protocol.js';
export { applySchema, type ApplySchemaOptions } from './schema.js';
