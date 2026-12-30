/** The SharedWorker of stress.ts. It also tells the server how many tabs have live queries here. */
import { serveSharedWorker } from '../../port.js';
import { boot, userId } from './boot.js';

const start = async () => {
  const engine = await boot();
  let tabs = 0;
  setInterval(() => {
    void fetch(`/serving?user=${userId}&tabs=${tabs}`, { method: 'POST' });
  }, 200);

  return {
    createHost: (opts: Parameters<typeof engine.createHost>[0]) => {
      const host = engine.createHost(opts);
      tabs += 1;

      return {
        ...host,
        close: () => {
          tabs -= 1;
          host.close();
        },
      };
    },
  };
};

serveSharedWorker(start());
