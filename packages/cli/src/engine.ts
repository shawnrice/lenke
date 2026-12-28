import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { createWasmEngineBackend } from '@lenke/native/wasm-engine';

type Backend = Awaited<ReturnType<typeof createWasmEngineBackend>>;

// Locate the wasm engine: an explicit path / $LENKE_WASM, else the one `@lenke/native` exports.
export const resolveWasmPath = (override?: string): string => {
  const explicit = override ?? process.env.LENKE_WASM;

  if (explicit) {
    return explicit;
  }

  try {
    const found = fileURLToPath(import.meta.resolve('@lenke/native/lenke_engine.wasm'));

    if (existsSync(found)) {
      return found;
    }
  } catch {
    // Some runtimes throw here when the file is missing, others give its path.
  }

  throw new Error(
    'Could not find lenke_engine.wasm. Build it with `bun run build:wasm` in packages/native, or set LENKE_WASM=/path/to/lenke_engine.wasm.',
  );
};

export const openBackend = async (wasmPath?: string): Promise<Backend> =>
  createWasmEngineBackend(await readFile(resolveWasmPath(wasmPath)));
