/**
 * Item 3410: is `page` a VALID answer to `text`'s ordered, windowed `RETURN`, under the ordering contract (CLAUDE.md,
 * 2026-11-22: an equal-key group under a sort is a MULTISET, and which tied rows a `LIMIT` keeps is the walk's)?
 *
 * The oracle is `oracleText` run WITHOUT its window and WITH each sort key added as a hidden column (`__k0`, …). With
 * `W` the oracle's window, the page is valid when:
 *
 *   - it has `W`'s length and, position by position, `W`'s sort-key sequence;
 *   - for every key group, the page's rows at that group's positions are a sub-MULTISET of the oracle's whole group;
 *   - and a group the window holds ENTIRELY is reproduced exactly (as a multiset).
 *
 * Returns `'ok'`, or the first violation as text (so a failing test prints why). Handles the simple spellings the page
 * tests use: `<items> ORDER BY <keys> [SKIP s] [LIMIT n]`, items `<expr> [AS alias]`, keys `<expr|alias> [ASC|DESC]
 * [NULLS FIRST|LAST]`. An element is compared by its `id`.
 */
type Row = Record<string, unknown>;
type Run = (text: string) => readonly Row[];

const norm = (v: unknown): unknown =>
  v !== null && typeof v === 'object' && 'id' in v ? { id: v.id } : v;
const rowKey = (r: Row): string =>
  JSON.stringify(
    Object.entries(r)
      .filter(([k]) => !k.startsWith('__k'))
      .map(([k, v]) => [k, norm(v)]),
  );

export const validPage = (run: Run, text: string, oracleText: string): string => {
  const at = oracleText.lastIndexOf(' RETURN ');
  const head = oracleText.slice(0, at);
  const ret = oracleText.slice(at + ' RETURN '.length);
  const m = /^(.*) ORDER BY (.*?)(?: SKIP (\d+))?(?: LIMIT (\d+))?$/.exec(ret);

  if (m === null) {
    return `unparsed RETURN: ${ret}`;
  }

  const [, itemsText, orderText, skipText, limitText] = m;
  const alias = new Map<string, string>();

  for (const item of itemsText.split(', ')) {
    const a = / AS (\w+)$/.exec(item);

    if (a !== null) {
      alias.set(a[1], item.slice(0, a.index));
    }
  }

  const keys = orderText.split(', ').map((k) => {
    const bare = k.replace(/ (ASC|DESC)/, '').replace(/ NULLS (FIRST|LAST)/, '');

    return alias.get(bare) ?? bare;
  });
  const keyed = `${head} RETURN ${itemsText}, ${keys.map((k, i) => `${k} AS __k${i}`).join(', ')} ORDER BY ${orderText}`;
  const full = run(keyed);
  const skip = Number(skipText ?? 0);
  const window = full.slice(skip, limitText === undefined ? undefined : skip + Number(limitText));
  const page = run(text);
  const groupOf = (r: Row): string => JSON.stringify(keys.map((_, i) => norm(r[`__k${i}`])));

  if (page.length !== window.length) {
    return `length ${page.length}, want ${window.length}`;
  }

  const wanted = new Map<string, string[]>();
  const got = new Map<string, string[]>();

  window.forEach((w, i) => {
    const g = groupOf(w);

    (wanted.get(g) ?? wanted.set(g, []).get(g)!).push(rowKey(w));
    (got.get(g) ?? got.set(g, []).get(g)!).push(rowKey(page[i]));
  });

  for (const [g, rows] of got) {
    const pool = full.filter((r) => groupOf(r) === g).map(rowKey);

    for (const r of rows) {
      const i = pool.indexOf(r);

      if (i < 0) {
        return `row ${r} is not in the oracle's key group ${g} (or repeats it too often)`;
      }

      pool.splice(i, 1);
    }

    // A group the window holds entirely must be reproduced exactly.
    if (pool.length === 0 && [...rows].sort().join() !== [...wanted.get(g)!].sort().join()) {
      return `whole group ${g} differs`;
    }
  }

  return 'ok';
};
