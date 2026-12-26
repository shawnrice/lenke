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

/** Apply changes in order. */
export const applyChanges = (base: BaseGraph, changes: readonly FeedChange[]): void => {
  for (let start = 0; start < changes.length;) {
    const { op } = changes[start];
    let end = start + 1;

    while (end < changes.length && changes[end].op === op) {
      end += 1;
    }

    // `op` picks the method that takes this run of changes.
    (base[op] as (elements: readonly FeedChange[]) => void)(changes.slice(start, end));
    start = end;
  }
};

/** Elements per write, which bounds the JSON text a large copy is turned into at any one time. */
const CHUNK = 5000;

const inChunks = <T>(list: readonly T[], write: (part: readonly T[]) => void): void => {
  for (let i = 0; i < list.length; i += CHUNK) {
    write(list.slice(i, i + CHUNK));
  }
};

/**
 * Make the base exactly `elements`. What is already right is not written, so a live query over it does not run again.
 */
export const replaceAll = (base: BaseGraph, elements: readonly ElementData[]): void => {
  const nodes = elements.filter((element) => element.type === 'node');
  const edges = elements.filter((element) => element.type === 'edge');
  inChunks(nodes, base.put);
  inChunks(edges, base.put);

  const drop = (type: 'node' | 'edge', kept: readonly ElementData[], all: string): void => {
    const keep = new Set(kept.map((element) => element.id));
    const gone = base.query<{ id: string }>(all).filter((row) => !keep.has(row.id));
    inChunks(
      gone.map(({ id }) => ({ type, id })),
      base.delete,
    );
  };

  drop('edge', edges, 'MATCH ()-[e]->() RETURN element_id(e) AS id');
  drop('node', nodes, 'MATCH (n) RETURN element_id(n) AS id');
};

/** The error for a message this build does not understand. */
export const unknownMessage = (message: unknown): LenkeError => {
  const text = JSON.stringify(message) ?? String(message);

  return new LenkeError(
    `lenke: the server sent something this version does not know: ${text.slice(0, 200)}`,
    { code: ErrorCode.NotImplemented },
  );
};
