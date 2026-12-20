// Owner ruling Q5 (item 3716): the TS type-constraint vocabulary gains the three temporal
// names native already had — `localtime`, `zoned_time`, `zoned_datetime` — so both engines
// accept the same ten scalar names. Before, TS had seven, and its `valueType` filed a stored
// time or zoned value under `string`: a `string` constraint ACCEPTED a `local_time(…)` in TS
// and rejected it natively. This runs one write script per name on both engines and asserts
// the same outcome for every write.
//
// Run: bun test packages/native/src/test/rulings/type-names-q5.test.ts
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { Graph, type ScalarTypeName } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';
import { graphFromNdjson } from '../../graph.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB_EXT = LIB_EXTENSIONS[process.platform] ?? 'so';
const LIB = new URL(
  `../../../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXT}`,
  import.meta.url,
).pathname;
const suite = existsSync(LIB) ? describe : describe.skip;

const SEED = '{"type":"node","id":"seed","labels":["Seed"],"properties":{}}';

/** One literal per scalar name, as a GQL expression. */
const LITERALS: Record<ScalarTypeName, string> = {
  string: `'s'`,
  number: `1`,
  boolean: `true`,
  date: `date('2024-01-02')`,
  localtime: `local_time('10:11:12')`,
  datetime: `local_datetime('2024-01-02T10:11:12')`,
  zoned_time: `zoned_time('10:11:12+01:00')`,
  zoned_datetime: `zoned_datetime('2024-01-02T10:11:12+01:00')`,
  duration: `duration('P1D')`,
  list: `[1]`,
};
const NAMES = Object.keys(LITERALS) as ScalarTypeName[];

const outcome = (run: () => unknown): string => {
  try {
    run();

    return 'ok';
  } catch (e) {
    return String((e as { code?: unknown }).code);
  }
};

suite('Q5: the ten type-constraint names agree across engines', () => {
  for (const name of NAMES) {
    test(`a '${name}' constraint admits exactly its own values, on both engines`, () => {
      const ts = tsDeserialize(SEED, 'ndjson', new Graph());
      const native = graphFromNdjson(createFfiEngineBackend(LIB), SEED);
      ts.createTypeConstraint('T', 'v', name);
      native.createTypeConstraint('T', 'v', name);

      for (const other of NAMES) {
        const sql = `INSERT (:T {v: ${LITERALS[other]}})`;
        const want = other === name ? 'ok' : 'E_CONSTRAINT_VIOLATION';
        expect({ other, ts: outcome(() => tsQuery(ts, sql)) }).toEqual({ other, ts: want });
        expect({ other, native: outcome(() => native.query(sql)) }).toEqual({
          other,
          native: want,
        });
      }

      expect(ts.typeConstraint('T', 'v')).toBe(name);
    });
  }
});
