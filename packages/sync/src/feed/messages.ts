/** What the server sends, and writing it to the base. */
import { ErrorCode, LenkeError } from '@lenke/errors';
import type { BaseGraph, ElementData, ElementPatch } from '@lenke/native';

/**
 * One change to one element. `put` carries all of the element, `merge` only what changed. `merge` creates an element that
 * is missing, and an edge then needs `from`, `to` and `labels`.
 */
export type FeedChange =
  | ({ op: 'put' } & ElementData)
  | ({ op: 'merge' } & ElementPatch)
  | { op: 'delete'; type: 'node' | 'edge'; id: string };

/**
 * One message of the feed.
 *
 * - `{ position, changes }` is everything one server transaction changed that this user can see. It is applied whole.
 * - With no changes it is a heartbeat, and says that nothing at or before `position` is still to come.
 * - `{ tooFarBehind: true }` says the server no longer has the position it was asked for.
 */
export type FeedMessage =
  | { position: number; changes: readonly FeedChange[] }
  | { tooFarBehind: true };

/**
 * One message of a full copy: any number of `elements`, then one `position`. The position is both where the feed goes on
 * from and the marker that the copy is whole.
 */
export type FullCopyMessage = { elements: readonly ElementData[] } | { position: number };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** Positions are compared and sent as JSON, so they must be numbers that both can hold exactly. */
export const isPosition = (value: unknown): value is number => Number.isSafeInteger(value);

const OPS = new Set<unknown>(['put', 'merge', 'delete']);

const isElement = (value: unknown): value is Record<string, unknown> =>
  isObject(value) && (value.type === 'node' || value.type === 'edge');

/** Whether this build knows every kind of thing in the message. Whether the values fit is found out by applying them. */
export const isFeedMessage = (message: unknown): message is FeedMessage =>
  isObject(message) &&
  (message.tooFarBehind === true ||
    (isPosition(message.position) &&
      Array.isArray(message.changes) &&
      message.changes.every((change) => isElement(change) && OPS.has(change.op))));

export const isFullCopyMessage = (message: unknown): message is FullCopyMessage =>
  isObject(message) &&
  (isPosition(message.position) ||
    (Array.isArray(message.elements) && message.elements.every(isElement)));

/** Which elements changed since some moment, by id. What they are now is read when it is needed. */
export type Changed = {
  readonly nodes: ReadonlySet<string>;
  /** With the edges of nodes whose labels changed. */
  readonly edges: ReadonlySet<string>;
  /** The nodes that were deleted, whether or not they exist again. Their edges went with them, and need not be listed. */
  readonly gone: ReadonlySet<string>;
};

export type Changes = { nodes: Set<string>; edges: Set<string>; gone: Set<string> };

export const noChanges = (): Changes => ({ nodes: new Set(), edges: new Set(), gone: new Set() });

export const addChanged = (to: Changes, more: Changed): void => {
  for (const kind of ['nodes', 'edges', 'gone'] as const) {
    for (const id of more[kind]) {
      to[kind].add(id);
    }
  }
};

/** Apply changes in order. Returns what they changed. */
export const applyChanges = (base: BaseGraph, changes: readonly FeedChange[]): Changed => {
  const changed = noChanges();

  for (const { op, type, id } of changes) {
    (type === 'node' ? changed.nodes : changed.edges).add(id);

    if (op === 'delete' && type === 'node') {
      changed.gone.add(id);
    }
  }

  for (let start = 0; start < changes.length;) {
    const { op } = changes[start];
    let end = start + 1;

    while (end < changes.length && changes[end].op === op) {
      end += 1;
    }

    // `op` picks the method that takes this run of changes.
    const write = base[op] as (elements: readonly FeedChange[]) => readonly string[] | void;

    for (const edge of write(changes.slice(start, end)) ?? []) {
      changed.edges.add(edge);
    }

    start = end;
  }

  return changed;
};

/** The error for a message this build does not understand. */
export const unknownMessage = (message: unknown): LenkeError => {
  const text = JSON.stringify(message) ?? String(message);

  return new LenkeError(
    `lenke: the server sent something this version does not know: ${text.slice(0, 200)}`,
    { code: ErrorCode.NotImplemented },
  );
};
