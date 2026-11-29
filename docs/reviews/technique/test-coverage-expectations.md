# Test coverage expectations

_user expects the native cargo test count to climb visibly with each feature; add many focused unit tests, not one omnibus test_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

The user watches the native `cargo test` count as a proxy for coverage and expects it to climb _faster_ than one test per feature. A single omnibus unit test plus a byte-identity conformance suite is NOT enough — the conformance suites live in the TS `packages/native` bun harness, so they don't move the cargo number at all.

**Why:** the cargo count is the user's at-a-glance signal that a feature is actually exercised at the engine level; a flat count reads as "barely tested" even when conformance is green.

**How to apply:** for every native GQL/Gremlin feature, add SEVERAL focused `#[test]`s in `crates/lenke-core/src/gql/tests.rs` (or `gremlin/tests.rs`) — one per edge case: empty result, boundary quantifiers, cycles, each path mode, error/rejection paths, ordering, interaction with other clauses. Backfill thin areas too. Keep the byte-identity conformance suites as well (they're the cross-engine guarantee), but treat granular cargo tests as the default, not an afterthought. Related: `gql-conformance-state`.

**POLICY (stated 2026-07-25): every bug gets AT LEAST ONE test.** When you find/fix a bug, add a dedicated regression test that provably FAILS without the fix (verify by temporarily reverting the fix and watching it fail, then restore). Don't lean on an incidental/conformance test to "cover" it — write the focused test that names the bug. Example this session: the `prop_of` Column::Vec read returned NULL; fixed it but only had conformance catching it → the user called it out → added 3 GQL tests confirmed to fail without the arm. This is non-negotiable, not per-feature discretion.
