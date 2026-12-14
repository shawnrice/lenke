/*
 * Item 2568: the DECLARED-TYPE name vocabulary, measured on both engines.
 *
 * `PropType::from_name`/`to_name` in the Rust `store.rs` accept TEN names; the TS engine's
 * `ScalarTypeName` union and its `SCALARS` set in `packages/core/src/core/Graph.ts` have SEVEN —
 * no `localtime`, no `zoned_time`, no `zoned_datetime`. The native wrapper types its `type`
 * parameter as `ScalarTypeName`, so a typed TS caller cannot request the other three; a JS host,
 * or anything reaching `lnk_schema_apply` with `{"op":"type",…}` directly, can.
 *
 * Nothing measured that. The cross-engine constraint differential
 * (`constraint-conformance.test.ts`) exercises exactly ONE name, `'number'`. So this probe asks
 * both engines the same question for every name in either vocabulary, plus two malformed controls,
 * and prints the accept/reject table.
 *
 * CLOSED by item 3716 (owner ruling Q5): TS gained the three names, and this probe now reports
 * 0 of 14 disagreeing. `type-names-q5.test.ts` is the test that pins it.
 *
 * Run: bun packages/native/src/type-vocab-2568.ts
 */
import { existsSync } from 'node:fs';

import { Graph } from '@lenke/core';

import { createFfiEngineBackend } from './backend-ffi-engine.js';
import { graphFromNdjson } from './graph.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB_EXT = LIB_EXTENSIONS[process.platform] ?? 'so';
const LIB = new URL(
  `../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXT}`,
  import.meta.url,
).pathname;

if (!existsSync(LIB)) {
  throw new Error(`${LIB} not found — run \`bun run build:rust\` first.`);
}

/** Every name either vocabulary spells, plus the forms only one of them has. */
const NAMES: readonly string[] = [
  // The seven both sides agree on.
  'string',
  'number',
  'boolean',
  'date',
  'datetime',
  'duration',
  'list',
  // The three only the Rust table had, until item 3716.
  'localtime',
  'zoned_time',
  'zoned_datetime',
  // The record forms.
  'record',
  'any record',
  // Controls: a name NEITHER should accept, and a valid name with the NOT NULL suffix.
  'zoned_tyme',
  'string NOT NULL',
];

const SEED = '{"type":"node","id":"seed","labels":["Seed"],"properties":{}}';

const verdict = (run: () => unknown): string => {
  try {
    run();

    return 'accept';
  } catch (e) {
    const err = e as { code?: string; message?: string };

    return `reject ${err.code ?? ''} ${(err.message ?? String(e)).slice(0, 38)}`;
  }
};

const rows: string[] = [];
let disagreements = 0;

for (const name of NAMES) {
  // A fresh graph per name: a constraint left behind would change the next answer.
  const ts = verdict(() => {
    const g = new Graph();

    // `@lenke/core` already takes a plain `string` here; it is the NATIVE wrapper that narrows
    // the parameter to `ScalarTypeName`, which is why only that side needs a cast below.
    g.createTypeConstraint('L', 'k', name);
  });
  const rust = verdict(() => {
    const g = graphFromNdjson(createFfiEngineBackend(LIB), SEED);

    (g.createTypeConstraint as unknown as (l: string, k: string, t: string) => void)(
      'L',
      'k',
      name,
    );
  });
  const agree = ts.slice(0, 6) === rust.slice(0, 6);

  if (!agree) {
    disagreements += 1;
  }

  rows.push(`${agree ? '    ' : 'DIFF'} ${name.padEnd(17)} ts=${ts.padEnd(44)} rust=${rust}`);
}

for (const r of rows) {
  // eslint-disable-next-line no-console
  console.log(r);
}

// eslint-disable-next-line no-console
console.log(`\n${disagreements} of ${NAMES.length} names disagree on accept-vs-reject.`);
