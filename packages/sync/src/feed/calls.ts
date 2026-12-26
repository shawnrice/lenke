/** Calls to the server: each shows its guess at once, is sent when nothing before it is in the way, and has one outcome. */
import { ErrorCode, LenkeError } from '@lenke/errors';
import type { OpenTransaction, StackedStore, StackedTx } from '@lenke/native';

import { toWireError, type CallOutcome, type WireError } from '../protocol.js';
import { isPosition } from './messages.js';
import type { Timers } from './stream.js';

/** One kind of call, registered under a name. */
export type CallDefinition<Args = never> = {
  /** Make the guess. It is rerun when data below it changes. Leave it out for a call that has nothing to show. */
  apply?: (tx: StackedTx, args: Args) => void;
  /** Make the call. Resolves to a feed position that includes its effect; throws if it failed. */
  send: (args: Args, opts: { signal: AbortSignal }) => Promise<{ position: number }>;
  /** Milliseconds to wait for the answer, from when the request is sent. */
  timeout?: number;
};

export type CallDefinitions = Readonly<Record<string, CallDefinition>>;

type Call = {
  id: string;
  args: unknown;
  definition: CallDefinition<unknown>;
  guess: OpenTransaction | undefined;
  /** Earlier calls that must have an outcome first. */
  waitsFor: Set<string>;
  /** Set once it is sent. */
  request: { controller: AbortController; timer: unknown } | undefined;
  resolve: (outcome: CallOutcome) => void;
};

type CallsOptions = {
  store: StackedStore;
  definitions: CallDefinitions;
  timeout: number;
  timers: Timers;
  /** The position the base is at. */
  position: () => number | undefined;
  /** Why a call cannot be made now, or undefined if it can. */
  refusal: () => LenkeError | undefined;
  /** The number of calls without an outcome changed. */
  onChange: () => void;
};

export type Calls = {
  run: (name: string, args: unknown, id: string, after: readonly string[]) => Promise<CallOutcome>;
  /** Calls without an outcome. */
  pending: () => number;
  /** The guesses whose call succeeded and whose effect is in the feed at or before `position`. */
  settledBy: (position: number) => OpenTransaction[];
  /** Forget the guesses that are no longer open. */
  forgetClosed: () => void;
  /** Give up on every call not sent yet. */
  refuseWaiting: (error: LenkeError) => void;
  /** Give up on everything. */
  close: () => void;
};

/** An error for the app. One that `send` or `apply` threw keeps its own `code`, which the app can tell apart. */
const describe = (error: unknown): WireError => {
  const wire = toWireError(error);
  const code = (error as { code?: unknown } | null | undefined)?.code;

  return typeof code === 'string' ? { ...wire, code } : wire;
};

const idsOf = (guess: OpenTransaction | undefined, what: 'created' | 'changed'): string[] =>
  guess
    ? [...guess[what].nodes.map((id) => `n${id}`), ...guess[what].edges.map((id) => `e${id}`)]
    : [];

/**
 * Whether two requests sent together could arrive in the wrong order: both touched one element, or the later one
 * attached an edge to a node the earlier one created.
 */
const dependsOn = (later: Call, earlier: Call): boolean => {
  const created = new Set(idsOf(earlier.guess, 'created'));
  const touched = new Set([...created, ...idsOf(earlier.guess, 'changed')]);

  return (
    [...idsOf(later.guess, 'created'), ...idsOf(later.guess, 'changed')].some((id) =>
      touched.has(id),
    ) ||
    (later.guess?.attached.some((id) => created.has(`n${id}`)) ?? false)
  );
};

export const createCalls = (options: CallsOptions): Calls => {
  const { store, definitions, timers } = options;
  // Calls without an outcome, in the order they were made.
  const open = new Map<string, Call>();
  // Guesses whose call succeeded, waiting for the feed to bring the real change.
  const succeeded = new Map<OpenTransaction, number>();

  const dropGuesses = (calls: readonly Call[]): void => {
    const settles = calls.flatMap(({ guess }) => (guess ? [guess] : []));

    if (settles.length > 0) {
      store.base(() => undefined, { settles }); // one step, so the others are rerun once
    }
  };

  /** Give calls their outcome, then send those that waited only for them. */
  const finish = (calls: readonly Call[], outcome: CallOutcome): void => {
    for (const call of calls) {
      open.delete(call.id);
      timers.clear(call.request?.timer);
    }

    if (!outcome.ok) {
      dropGuesses(calls);
    }

    for (const call of calls) {
      call.resolve(outcome);
    }

    for (const other of open.values()) {
      for (const { id } of calls) {
        other.waitsFor.delete(id);
      }

      if (other.waitsFor.size === 0 && !other.request) {
        send(other);
      }
    }

    options.onChange();
  };

  const succeed = (call: Call, answer: { position: number }): void => {
    if (!isPosition(answer?.position)) {
      throw new LenkeError('lenke: the call did not return a feed position', {
        code: ErrorCode.InvalidShape,
      });
    }

    if (call.guess) {
      if (answer.position <= (options.position() ?? -Infinity)) {
        dropGuesses([call]); // the feed was faster than the answer
      } else {
        succeeded.set(call.guess, answer.position);
      }
    }

    finish([call], { ok: true });
  };

  const send = (call: Call): void => {
    const controller = new AbortController();
    const timeout = call.definition.timeout ?? options.timeout;
    const timer = timers.set(() => {
      controller.abort();
      const error = new LenkeError(`lenke: no answer after ${timeout} ms`, {
        code: ErrorCode.Timeout,
      });
      finish([call], { ok: false, reason: 'unconfirmed', error: describe(error) });
    }, timeout);
    call.request = { controller, timer };

    Promise.resolve()
      .then(() => call.definition.send(call.args, { signal: controller.signal }))
      .then((answer) => {
        if (open.get(call.id) === call) {
          succeed(call, answer);
        }
      })
      .catch((error: unknown) => {
        if (open.get(call.id) === call) {
          finish([call], { ok: false, reason: 'failed', error: describe(error) });
        }
      });
  };

  /** Check a call and make its guess. Throws if it cannot be made. */
  const prepare = (name: string, args: unknown, id: string): Omit<Call, 'resolve'> => {
    const refusal = options.refusal();

    if (refusal) {
      throw refusal;
    }

    if (!Object.hasOwn(definitions, name)) {
      throw new LenkeError(`lenke: no call is registered as '${name}'`, {
        code: ErrorCode.NotImplemented,
      });
    }

    if (open.has(id)) {
      throw new LenkeError(`lenke: a call with id '${id}' is already waiting`, {
        code: ErrorCode.InvalidGraphOp,
      });
    }

    const definition = definitions[name] as CallDefinition<unknown>;
    const { apply } = definition;
    const guess = apply && store.begin((tx) => apply(tx, args));

    return { id, args, definition, guess, waitsFor: new Set(), request: undefined };
  };

  const run: Calls['run'] = (name, args, id, after) =>
    new Promise((resolve) => {
      let call: Call;

      try {
        call = { ...prepare(name, args, id), resolve };
      } catch (error) {
        resolve({ ok: false, reason: 'not-sent', error: describe(error) });

        return;
      }

      for (const earlier of open.values()) {
        if (after.includes(earlier.id) || dependsOn(call, earlier)) {
          call.waitsFor.add(earlier.id);
        }
      }

      open.set(id, call);

      if (call.waitsFor.size === 0) {
        send(call);
      }

      options.onChange();
    });

  const refuseWaiting = (error: LenkeError): void => {
    const waiting = [...open.values()].filter((call) => !call.request);

    if (waiting.length > 0) {
      finish(waiting, { ok: false, reason: 'not-sent', error: describe(error) });
    }
  };

  return {
    run,
    pending: () => open.size,
    settledBy: (position) =>
      [...succeeded].filter(([, needs]) => needs <= position).map(([guess]) => guess),
    forgetClosed: () => {
      for (const guess of succeeded.keys()) {
        if (!guess.open) {
          succeeded.delete(guess);
        }
      }
    },
    refuseWaiting,
    close: () => {
      const error = new LenkeError('lenke: the sync engine was closed', {
        code: ErrorCode.Offline,
      });
      refuseWaiting(error);
      const sent = [...open.values()];

      for (const call of sent) {
        call.request?.controller.abort();
      }

      finish(sent, { ok: false, reason: 'unconfirmed', error: describe(error) });
    },
  };
};
