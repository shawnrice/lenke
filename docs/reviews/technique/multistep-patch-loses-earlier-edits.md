# Multistep patch loses earlier edits

_A python patch script that asserts midway and writes only at the end DISCARDS its successful earlier steps — it shipped the same half-applied bug twice (items 189, 191). Use one Edit per change_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

A multi-step `python3 - <<'PY'` patch that does several `s.replace(...)` with `assert` guards and
**one `p.write_text(s)` at the end** is all-or-nothing: an assertion failure on a stale anchor
partway through aborts the script and **loses the steps that already succeeded**.

**Why it matters more than it sounds:** the half-applied state is not merely incomplete, it is
often the _worst_ state — a GATE relaxed with the behaviour it was gating absent. That exact shape
shipped twice:

- **item 189** — the `ORDER BY` gate opened with no sort behind it, so the dedup walk silently
  ignored `ORDER BY` and returned unsorted rows.
- **item 191** — the `SKIP`/`LIMIT` gate opened with no paging behind it, so the walk returned
  every row and ignored the window.

**How to apply:**

- Make each change its own `Edit` call. A failed Edit changes nothing and says so.
- When a script is genuinely worth it (several mechanical replacements), have it write after EACH
  successful step, or print exactly which steps applied.
- **After any aborted patch, check what actually landed before doing anything else** —
  `grep -c` each intended change. In item 191 this turned a repeat of the 189 bug into a
  one-step diagnosis.
- `rustfmt`/`oxfmt` reflow anchors between runs, which is what makes the anchors go stale; prefer
  short, distinctive anchors or line-based edits.

The failure is invisible to a build (the code still compiles) and to any test that does not cover
the gated behaviour — so the tests from the item that opened the gate are what catch it.

Related: [passing-suite-is-not-equivalence](passing-suite-is-not-equivalence.md), `fuzzers-read-built-dists`.
