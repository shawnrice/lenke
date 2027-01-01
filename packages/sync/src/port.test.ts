import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import { connectSharedWorker, servePort, serveSharedWorker, type PortLike } from './port.js';

// A fake host tracking the lifecycle calls servePort drives.
const makeFakeHost = () => {
  const calls = { received: [] as unknown[], closed: 0, statuses: 0 };

  return {
    host: {
      receive: (m: unknown) => calls.received.push(m),
      refresh: () => {},
      sendStatus: () => {
        calls.statuses += 1;
      },
      close: () => {
        calls.closed += 1;
      },
    },
    calls,
  };
};

// A fake engine that hands out fresh hosts and records how many it made.
const makeFakeEngine = () => {
  const hosts: ReturnType<typeof makeFakeHost>[] = [];

  return {
    hosts,
    engine: {
      createHost: () => {
        const h = makeFakeHost();
        hosts.push(h);

        return h.host as never;
      },
    },
  };
};

// A fake MessagePort: `deliver` simulates an inbound message; `sent` records
// outbound; `fireClose` simulates the (Chromium-only) close event.
const makeFakePort = () => {
  const sent: unknown[] = [];
  let onmessage: ((e: MessageEvent) => void) | null = null;
  let onClose: (() => void) | null = null;

  const port: PortLike = {
    postMessage: (m) => sent.push(m),
    start: () => {},
    set onmessage(fn: ((e: MessageEvent) => void) | null) {
      onmessage = fn;
    },
    get onmessage() {
      return onmessage;
    },
    addEventListener: (type, listener) => {
      if (type === 'close') {
        onClose = listener;
      }
    },
  };

  return {
    port,
    sent,
    // The helpers only read `.data`, so a minimal event stands in for a real one.
    deliver: (data: unknown) => onmessage?.({ data } as MessageEvent),
    fireClose: () => onClose?.(),
  };
};

describe('servePort', () => {
  test('opens a host, routes messages, and tears down on bye then revives', () => {
    const { engine, hosts } = makeFakeEngine();
    const fake = makeFakePort();

    servePort(engine, fake.port);
    expect(hosts).toHaveLength(1);

    fake.deliver({ type: 'subscribe', sub: 's1' });
    expect(hosts[0].calls.received).toHaveLength(1);

    // bye tears the host down (revivable), NOT terminal.
    fake.deliver({ type: 'bye' });
    expect(hosts[0].calls.closed).toBe(1);

    // a post-bye message revives a FRESH host (bfcache).
    fake.deliver({ type: 'subscribe', sub: 's2' });
    expect(hosts).toHaveLength(2);
    expect(hosts[1].calls.received).toHaveLength(1);
  });

  test('close event is terminal: shuts the host and fires onClose', () => {
    const { engine, hosts } = makeFakeEngine();
    const fake = makeFakePort();
    let closed = false;

    servePort(engine, fake.port, { onClose: () => (closed = true) });
    fake.fireClose();

    expect(hosts[0].calls.closed).toBe(1);
    expect(closed).toBe(true);
  });

  test('sendStatus targets the live host (no-op after bye)', () => {
    const { engine, hosts } = makeFakeEngine();
    const fake = makeFakePort();

    const served = servePort(engine, fake.port);
    served.sendStatus();
    expect(hosts[0].calls.statuses).toBe(1);

    fake.deliver({ type: 'bye' });
    served.sendStatus(); // host is gone → no throw, no extra status
    expect(hosts[0].calls.statuses).toBe(1);
  });
});

describe('serveSharedWorker', () => {
  test('sets onconnect, serves each connection once the engine resolves, and broadcasts status', async () => {
    const { engine, hosts } = makeFakeEngine();
    const svc = serveSharedWorker(Promise.resolve(engine as never));

    const global = globalThis as unknown as {
      onconnect: (e: { ports: readonly PortLike[] }) => void;
    };
    expect(typeof global.onconnect).toBe('function');

    const a = makeFakePort();
    const b = makeFakePort();
    global.onconnect({ ports: [a.port] });
    global.onconnect({ ports: [b.port] });

    // engine is a promise → serving is deferred a microtask.
    await Promise.resolve();
    await Promise.resolve();

    expect(svc.connectionCount()).toBe(2);
    expect(hosts).toHaveLength(2);

    svc.broadcastStatus();
    expect(hosts[0].calls.statuses).toBe(1);
    expect(hosts[1].calls.statuses).toBe(1);
  });
});

describe('connectSharedWorker', () => {
  test('wires a client over a port (accepts a SharedWorker-like or a bare port)', () => {
    const fake = makeFakePort();
    const client = connectSharedWorker({ port: fake.port });

    // The client sends over the port; a mutate posts a wire message.
    void client.mutate('INSERT (:Person {name: $n})', { n: 'ada' });
    expect(fake.sent.length).toBeGreaterThan(0);
    expect((fake.sent.at(-1) as { type?: string }).type).toBe('mutate');
  });
});

/** Web Locks, as far as port.ts uses them. `die` releases what a crashed owner held. */
const makeFakeLocks = () => {
  const held = new Map<string, LockMode>();
  const waiting = new Map<string, (() => void)[]>();
  const waitedIn = new Set<LockMode>();
  const release = (name: string): void => {
    held.delete(name);
    waiting.get(name)?.forEach((go) => go());
    waiting.delete(name);
  };

  return {
    names: (owner: string) => [...held.keys()].filter((name) => name.startsWith(`lenke-${owner}-`)),
    die: release,
    waitedIn,
    query: async () => ({ held: [...held].map(([name, mode]) => ({ name, mode })) }),
    request: async (name: string, ...rest: unknown[]) => {
      const run = rest.at(-1) as () => Promise<void> | undefined;
      const { signal, mode = 'exclusive' } = (rest.length > 1 ? rest[0] : {}) as LockOptions;

      if (held.has(name)) {
        waitedIn.add(mode);
        await new Promise<void>((resolve, reject) => {
          waiting.set(name, [...(waiting.get(name) ?? []), resolve]);
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }

      const result = run();

      if (result) {
        held.set(name, mode);
        await result;
        release(name);
      }
    },
  };
};

const soon = () => new Promise((resolve) => setTimeout(resolve, 5));
const typesOf = (sent: unknown[]) => sent.map((m) => (m as { type: string }).type);

describe('an end that dies without a word', () => {
  let locks: ReturnType<typeof makeFakeLocks>;

  beforeEach(() => {
    locks = makeFakeLocks();
    Object.defineProperty(globalThis.navigator, 'locks', { value: locks, configurable: true });
  });
  afterEach(() => {
    Reflect.deleteProperty(globalThis.navigator, 'locks');
  });

  /** A tab whose worker is a list of ports, one for each time it was made. */
  const connectTab = () => {
    const ports: ReturnType<typeof makeFakePort>[] = [];
    const client = connectSharedWorker(() => {
      ports.push(makeFakePort());

      return { port: ports.at(-1)!.port };
    });
    const live = client.liveQuery('MATCH (p:Person) RETURN p.name AS name', { deps: ['Person'] });
    live.subscribe(() => {});

    return { client, ports };
  };
  /** What a worker does when a tab connects. */
  const workerAnswers = (port: ReturnType<typeof makeFakePort>, lock: string): void => {
    void locks.request(lock, () => new Promise<void>(() => {}));
    port.deliver({ type: 'alive', lock });
  };

  test('a tab: the worker closes what it had for it', async () => {
    const { engine, hosts } = makeFakeEngine();
    const service = serveSharedWorker(engine);
    const { onconnect } = globalThis as unknown as {
      onconnect: (e: { ports: readonly PortLike[] }) => void;
    };
    const [a, b] = [makeFakePort(), makeFakePort()];
    onconnect({ ports: [a.port] });
    onconnect({ ports: [b.port] });
    await soon();
    expect(a.sent).toEqual([{ type: 'alive', lock: locks.names('worker')[0] }]);

    void locks.request('lenke-tab-a', () => new Promise<void>(() => {}));
    a.deliver({ type: 'alive', lock: 'lenke-tab-a' });
    await soon();
    expect(service.connectionCount()).toBe(2);
    locks.die('lenke-tab-a');
    await soon();
    expect(hosts.map((h) => h.calls.closed)).toEqual([1, 0]);
    expect(hosts[0].calls.received).toEqual([]);
    expect(service.connectionCount()).toBe(1);
  });

  test('the worker: the tab makes a new one, and continues there', async () => {
    const { client, ports } = connectTab();
    workerAnswers(ports[0], 'lenke-worker-1');
    ports[0].deliver({ type: 'status', protocol: 1, pendingWrites: 0, connected: true });
    const call = client.run('rename', {});
    await soon();
    expect(ports).toHaveLength(1);
    expect(client.getStatus()?.connected).toBe(true);
    const [lock] = locks.names('tab');
    expect(ports[0].sent).toContainEqual({ type: 'alive', lock });

    // Exclusively, this tab would look like a worker to the others.
    expect([...locks.waitedIn]).toEqual(['shared']);
    locks.die('lenke-worker-1');
    await soon();
    expect(ports).toHaveLength(2);
    expect(await call.outcome).toMatchObject({ ok: false, reason: 'unconfirmed' });
    expect(typesOf(ports[1].sent).sort()).toEqual(['alive', 'subscribe']);
    // The new worker has not said yet whether it reached the server.
    expect(client.getStatus()?.connected).toBe(false);
    expect(locks.names('tab')).toHaveLength(1);
    expect(locks.names('tab')).not.toEqual([lock]);

    // And again.
    workerAnswers(ports[1], 'lenke-worker-2');
    await soon();
    locks.die('lenke-worker-2');
    await soon();
    expect(ports).toHaveLength(3);
  });

  test('the worker, before it answered: the tab knows from the lock that was held when it connected', async () => {
    void locks.request('lenke-worker-dying', () => new Promise<void>(() => {}));
    const { ports } = connectTab();
    await soon();
    locks.die('lenke-worker-dying');
    await soon();
    expect(ports).toHaveLength(2);
    workerAnswers(ports[1], 'lenke-worker-new');
    await soon();
    expect(ports).toHaveLength(2);
  });

  test('a lock that another tab was just given is not taken for that of a worker', async () => {
    void locks.request('lenke-worker-dead', { mode: 'shared' }, () => new Promise<void>(() => {}));
    const { ports } = connectTab();
    await soon();
    locks.die('lenke-worker-dead');
    await soon();
    expect(ports).toHaveLength(1);
  });

  test('another worker: a tab that has heard from its own stays', async () => {
    void locks.request('lenke-worker-other', () => new Promise<void>(() => {}));
    const { ports } = connectTab();
    workerAnswers(ports[0], 'lenke-worker-mine');
    await soon();
    locks.die('lenke-worker-other');
    await soon();
    expect(ports).toHaveLength(1);
  });

  test('a worker that never answers: the tab tries again, and waits longer each time', async () => {
    const waits: { ms: number; run: () => void }[] = [];
    const cleared: unknown[] = [];
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
      run: () => void,
      ms: number,
    ) => waits.push({ run, ms })) as never);
    const clear = spyOn(globalThis, 'clearTimeout').mockImplementation((id: unknown) =>
      cleared.push(id),
    );

    try {
      const { ports } = connectTab();

      for (let i = 0; i < 5; i += 1) {
        waits[i].run();
      }

      expect(waits.map((w) => w.ms)).toEqual([3000, 6000, 12_000, 24_000, 30_000, 30_000]);
      expect(ports).toHaveLength(6);
      workerAnswers(ports[5], 'lenke-worker-1');
      expect(cleared).toContain(6);
    } finally {
      timer.mockRestore();
      clear.mockRestore();
    }
  });

  test('a hidden page says bye, is silent, lets go of its lock, and connects anew when it is back', async () => {
    const { client, ports } = connectTab();
    workerAnswers(ports[0], 'lenke-worker-1');
    ports[0].deliver({ type: 'status', protocol: 1, pendingWrites: 0, connected: true });
    await soon();
    globalThis.dispatchEvent(new Event('pagehide'));
    await soon();
    expect(locks.names('tab')).toEqual([]);
    void client.query('MATCH (p:Person) RETURN p.name AS name');
    expect(typesOf(ports[0].sent).sort()).toEqual(['alive', 'bye', 'subscribe']);
    locks.die('lenke-worker-1');
    await soon();
    expect(ports).toHaveLength(1);

    globalThis.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    await soon();
    expect(ports).toHaveLength(2);
    expect(typesOf(ports[1].sent).sort()).toEqual(['alive', 'query', 'subscribe']);
    expect(client.getStatus()?.connected).toBe(false);
  });

  test('without locks nothing is retried', async () => {
    Reflect.deleteProperty(globalThis.navigator, 'locks');
    const timer = spyOn(globalThis, 'setTimeout');
    const { ports } = connectTab();
    expect(timer).not.toHaveBeenCalled();
    expect(ports).toHaveLength(1);
    timer.mockRestore();
  });
});
