/** The SharedWorker of run.ts. */
import { serveSharedWorker } from '../../port.js';
import { boot } from './boot.js';

serveSharedWorker(boot());
