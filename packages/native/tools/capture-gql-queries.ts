import { afterAll } from 'bun:test';
import { appendFileSync, readFileSync } from 'node:fs';

// Preloaded into `bun test` of packages/gql by `src/test/parity/gql-suite-both-engines.test.ts`. Appends every query that
// suite parses to the file LENKE_CAPTURE_QUERIES names, one JSON string per line.
import { plugin } from 'bun';

const out = process.env.LENKE_CAPTURE_QUERIES;

if (out === undefined) {
  throw new Error('LENKE_CAPTURE_QUERIES names the file to write');
}

const seen = new Set<string>();

(globalThis as { captureQuery?: (src: unknown) => void }).captureQuery = (src) => {
  if (typeof src === 'string') {
    seen.add(src);
  }
};

const ANCHOR = '  const tokens = tokenize(src);\n  let pos = 0;\n';

plugin({
  name: 'capture-gql-queries',
  setup(build) {
    build.onLoad({ filter: /packages\/gql\/src\/parser\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, 'utf8');

      if (source.split(ANCHOR).length !== 2) {
        throw new Error('parser.ts: `parse` no longer starts the way this hook expects');
      }

      return {
        contents: source.replace(ANCHOR, () => `  globalThis.captureQuery(src);\n${ANCHOR}`),
        loader: 'ts',
      };
    });
  },
});

// A query longer than this tests a size limit, not the language.
const LONGEST = 2000;

afterAll(() => {
  const lines = [...seen].filter((q) => q.length <= LONGEST).map((q) => `${JSON.stringify(q)}\n`);
  seen.clear();
  appendFileSync(out, lines.join(''));
});
