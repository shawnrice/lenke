//! The engine's C ABI — a deliberately small, flat exported surface (16 symbols)
//! that `packages/native` loads as its Rust backend.
//!
//! Design (see `docs/abi.md`):
//!   * **Pare down external symbols.** Variant families are folded behind an enum
//!     argument (`lnk_query(lang, format)`, `lnk_tx(action)`, `lnk_stat(which)`,
//!     `lnk_open`/`lnk_encode(format)`) rather than a symbol per variant.
//!   * **Exotic tiers, simple ABI.** Prepared statements, Arrow, CDC scope,
//!     binary snapshots, fork/merge all ride one generic [`lnk_command`] — adding
//!     a feature fills a match arm, never a new export.
//!
//! The handle is an engine [`Store`]. Buffers the engine returns are freed with
//! [`lnk_free`]; host-owned input memory (wasm) is [`lnk_alloc`]/[`lnk_dealloc`].
//! Errors ride the out-of-band channel in [`crate::ffi_error`].
//!
//! Failures ride the error channel with a canonical `E_*` code from the shared
//! `@lenke/errors` vocabulary (`E_SYNTAX`, `E_CONSTRAINT_VIOLATION`,
//! `E_INVALID_VALUE`, `E_UNSUPPORTED`, …) so the host maps them to the same
//! `LenkeError` the former core backend produces.

// C-ABI boundary module: keep every raw-pointer op an explicit `unsafe {}` block.
#![allow(unsafe_code)]
#![deny(unsafe_op_in_unsafe_fn)]

#[cfg(test)]
mod tests;

use crate::store::Store;

/// The ABI version the host asserts in lockstep (see `packages/native/src/abi.ts`).
pub const ABI_VERSION: u32 = 20;

// ------------------------------------------------------------------ helpers ---

/// Borrow a `Store` immutably (null → `None`).
///
/// # Safety
/// If non-null, `s` must point to a live `Store` not mutably aliased for `'a`.
unsafe fn store_ref<'a>(s: *const Store) -> Option<&'a Store> {
    // SAFETY: as_ref() yields None for null; else the caller's contract requires a live, non-aliased Store.
    unsafe { s.as_ref() }
}

/// Borrow a `Store` mutably (null → `None`).
///
/// # Safety
/// If non-null, `s` must point to a live `Store` not otherwise aliased for `'a`.
unsafe fn store_mut<'a>(s: *mut Store) -> Option<&'a mut Store> {
    // SAFETY: as_mut() yields None for null; else the caller's contract requires exclusive access.
    unsafe { s.as_mut() }
}

/// Borrow a caller-owned byte buffer as UTF-8 `&str` (null or non-UTF-8 → `None`).
///
/// # Safety
/// If non-null, `ptr`/`len` must describe a readable, initialized range valid for `'a`.
unsafe fn in_str<'a>(ptr: *const u8, len: usize) -> Option<&'a str> {
    if ptr.is_null() {
        return None;
    }
    // SAFETY: ptr non-null (checked); the caller's contract requires a readable, initialized range for 'a.
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    std::str::from_utf8(bytes).ok()
}

/// Borrow a caller-owned byte buffer (arbitrary bytes, not UTF-8; null → `None`).
///
/// # Safety
/// If non-null, `ptr`/`len` must describe a readable, initialized range valid for `'a`.
unsafe fn in_bytes<'a>(ptr: *const u8, len: usize) -> Option<&'a [u8]> {
    if ptr.is_null() {
        return None;
    }
    // SAFETY: ptr non-null (checked); the caller's contract requires a readable range for 'a.
    Some(unsafe { std::slice::from_raw_parts(ptr, len) })
}

/// Hand a heap `String` back as a `(ptr, len)` buffer freed with [`lnk_free`].
///
/// # Safety
/// `out_len` must be a valid, writable pointer.
unsafe fn out_string(s: String, out_len: *mut usize) -> *mut u8 {
    let bytes = s.into_bytes().into_boxed_slice();
    // SAFETY: the caller's contract requires out_len writable.
    unsafe { *out_len = bytes.len() };
    Box::into_raw(bytes) as *mut u8
}

/// Run a query closure behind a panic backstop: a fault fails this ONE call with
/// an error, never unwinds across the `extern "C"` boundary (which is UB).
fn guarded<T, F: FnOnce() -> Result<T, String>>(f: F) -> Result<T, String> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(r) => r,
        Err(_) => Err("query evaluation panicked".to_string()),
    }
}

/// Hand a heap `Vec<u8>` back as a `(ptr, len)` buffer freed with [`lnk_free`].
///
/// # Safety
/// `out_len` must be a valid, writable pointer.
unsafe fn out_bytes(bytes: Vec<u8>, out_len: *mut usize) -> *mut u8 {
    let boxed = bytes.into_boxed_slice();
    // SAFETY: the caller's contract requires out_len writable.
    unsafe { *out_len = boxed.len() };
    Box::into_raw(boxed) as *mut u8
}

/// Parse a prepared handle out of a `{"handle":"<h>"}` field (a decimal string,
/// since a generational handle can exceed a JS f64).
fn parse_handle_field(fields: &[(String, crate::ndjson::Json)]) -> Result<u64, String> {
    let j = crate::ndjson::req(fields, "handle")?;
    let s = crate::ndjson::json_string(j)?;
    s.parse::<u64>()
        .map_err(|_| format!("invalid prepared handle `{s}`"))
}

/// Parse a `prepare` payload `{"query":"…", "maxDepth": N?}` → (query, max_depth).
/// `maxDepth` is the per-prepare operator-chain ceiling (a prepared statement is
/// graph-independent, so this override — not any run-graph's limit — is what it is
/// checked against); absent → the engine default.
fn prepare_payload(input: &str) -> Result<(String, usize), String> {
    let crate::ndjson::Json::Obj(fields) = crate::ndjson::parse_json(input)? else {
        return Err("prepare payload must be a JSON object".into());
    };
    let query = crate::ndjson::json_string(crate::ndjson::req(&fields, "query")?)?;
    let max_depth = match crate::ndjson::field(&fields, "maxDepth") {
        Some(crate::ndjson::Json::Num(n)) if *n >= 1.0 => *n as usize,
        Some(_) => return Err("prepare maxDepth must be a positive number".into()),
        None => crate::gql::DEFAULT_MAX_EXPR_DEPTH,
    };
    Ok((query, max_depth))
}

/// A decoded `prepared_run` payload: the handle, its params, and the output format.
type PreparedRun = (u64, Vec<(String, crate::value::Value)>, String);

/// Parse a `prepared_run` payload `{"handle":"<h>", "params":{…}, "format":"…"}`.
/// `format` is `json` (default), `arrow`, or `arrow_ipc`.
fn prepared_payload(input: Option<&str>) -> Result<PreparedRun, String> {
    let text = input.ok_or("prepared_run requires a {handle, params} JSON payload")?;
    let crate::ndjson::Json::Obj(fields) = crate::ndjson::parse_json(text)? else {
        return Err("prepared_run payload must be a JSON object".into());
    };
    let handle = parse_handle_field(&fields)?;
    let params = match crate::ndjson::field(&fields, "params") {
        Some(p) => crate::ndjson::params_from_obj(p)?,
        None => Vec::new(),
    };
    let format = match crate::ndjson::field(&fields, "format") {
        Some(f) => crate::ndjson::json_string(f)?,
        None => "json".to_string(),
    };
    Ok((handle, params, format))
}

/// Fold a camelCase identifier to snake_case: each uppercase letter becomes `_` +
/// its lowercase. Idempotent on a snake_case input (no uppercase to fold), so it
/// maps `connectedComponents` → `connected_components` while leaving
/// `connected_components` unchanged. Used to accept both algo-name spellings.
fn camel_to_snake(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 4);
    for c in s.chars() {
        if c.is_ascii_uppercase() {
            out.push('_');
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}

/// Run the `algo` command: validate the config, run the procedure, optionally
/// write each result to `writeProperty`, and render the `{columns, rows}` JSON.
fn run_algo_command(
    store: &mut Store,
    fields: &[(String, crate::ndjson::Json)],
) -> Result<String, String> {
    // The shared Backend / direct-algo methods send the camelCase procedure name
    // (`connectedComponents`, `labelPropagation`, …); GQL `CALL` uses the engine's
    // snake_case (`connected_components`). Normalize camelCase → snake_case here so
    // BOTH spellings dispatch — the conversion is idempotent on a snake_case name
    // (no uppercase to fold), so CALL is unaffected.
    let raw_name = crate::ndjson::json_string(crate::ndjson::req(fields, "name")?)?;
    let name = camel_to_snake(&raw_name);
    let config = match crate::ndjson::field(fields, "config") {
        Some(o) => crate::ndjson::params_from_obj(o)?,
        None => Vec::new(),
    };
    crate::algo::validate_config(&config)?;
    // Every DIJKSTRA-based procedure (`shortest_path`/A*, weighted `closeness`, weighted
    // `betweenness`) requires NON-NEGATIVE weights — a negative edge never settles (the
    // relaxation can loop forever) and a NaN strands the search, so the distances are
    // undefined and the two engines diverge. Reject any negative/NaN weight UP FRONT,
    // matching the TS engine. Plain `Err` → `E_INVALID_VALUE` at the FFI
    // boundary.
    if matches!(name.as_str(), "shortest_path" | "closeness" | "betweenness") {
        if let Some((_, crate::value::Value::Str(wk))) =
            config.iter().find(|(k, _)| k == "weightProperty")
        {
            for eid in store.all_edges() {
                if let crate::value::Value::Num(w) = store.edge_prop(eid, wk) {
                    if w < 0.0 || w.is_nan() {
                        return Err(format!(
                            "`weightProperty` ({wk}) must hold non-negative numbers — \
                             Dijkstra does not admit negative weights"
                        ));
                    }
                }
            }
        }
    }
    let column = crate::algo::procedure_result_col(&name)
        .ok_or_else(|| format!("unknown algorithm `{raw_name}`"))?;
    let results = crate::algo::run_procedure(store, &name, &config)
        .ok_or_else(|| format!("algorithm `{name}` rejected its config"))?;

    // A `writeProperty` writes each result back to that node property (as the TS engine does).
    let write_prop = config.iter().find_map(|(k, v)| {
        if k == "writeProperty" {
            if let crate::value::Value::Str(s) = v {
                return Some(s.to_string());
            }
        }
        None
    });
    if write_prop.is_some() {
        base_only(store, "an algorithm's `writeProperty`")?;
    }
    if let Some(prop) = &write_prop {
        for (node, val) in &results {
            store.set_prop(*node, prop, val.clone());
        }
    }

    let mut out = String::with_capacity(results.len() * 24 + 32);
    out.push_str("{\"columns\":[\"node\",");
    crate::ndjson::encode_string(&mut out, column);
    out.push_str("],\"rows\":[");
    for (i, (node, val)) in results.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('[');
        crate::ndjson::encode_string(&mut out, &store.node_ext_id(*node).unwrap_or_default());
        out.push(',');
        crate::ndjson::encode_value(&mut out, val);
        out.push(']');
    }
    out.push_str("]}");
    Ok(out)
}

/// Parse a `prepared_free` payload `{"handle":"<h>"}`.
fn prepared_handle(input: Option<&str>) -> Result<u64, String> {
    let text = input.ok_or("prepared_free requires a {handle} JSON payload")?;
    let crate::ndjson::Json::Obj(fields) = crate::ndjson::parse_json(text)? else {
        return Err("prepared_free payload must be a JSON object".into());
    };
    parse_handle_field(&fields)
}

/// Refuse `what` on a stacked store unless its base is being written.
fn base_only(store: &Store, what: &str) -> Result<(), String> {
    if store.stack().is_some_and(|s| !s.in_base()) {
        return Err(format!(
            "E_INVALID_GRAPH_OP: {what} on a stacked graph is only possible inside base()"
        ));
    }
    Ok(())
}

/// Report a parse failure. It is `E_SYNTAX` unless the message carries a more specific code as a prefix: an unknown
/// function, a supplied-but-missing `$param`, a static type error, a `math()` failure. `E_NOT_IMPLEMENTED` is valid
/// syntax the parser sees and declines: coding it `E_SYNTAX` would tell the user they made a typo when they did not.
fn set_parse_error(e: &str) {
    const CODED: &[&str] = &[
        "E_UNKNOWN_FUNCTION",
        "E_MISSING_PARAMETER",
        "E_INVALID_VALUE",
        "E_RESOURCE_EXHAUSTED",
        "E_NOT_IMPLEMENTED",
    ];
    match e.split_once(": ") {
        Some((code, rest)) if CODED.contains(&code) => crate::ffi_error::set(code, rest),
        _ => crate::ffi_error::set("E_SYNTAX", e),
    }
}

/// Report a write/eval error on the error channel with its canonical wire code.
///
/// The exec layer signals over `Result<_, String>`; a constraint violation carries
/// an `E_*:`-prefixed message. Map the known prefixes to the shared `@lenke/errors`
/// codes (so a constraint failure surfaces as `E_CONSTRAINT_VIOLATION`, matching
/// the TS engine), stripping the prefix from the human message; anything else is a
/// generic `E_INVALID_VALUE` evaluation error.
fn set_exec_error(e: &str) {
    // Every constraint kind funnels to the one canonical violation code.
    const CONSTRAINT: &[&str] = &[
        "E_UNIQUE",
        "E_REQUIRED",
        "E_TYPE",
        "E_CARDINALITY",
        "E_VALIDATOR",
        "E_INVARIANT",
    ];
    if let Some((prefix, rest)) = e.split_once(": ") {
        if CONSTRAINT.contains(&prefix) {
            crate::ffi_error::set("E_CONSTRAINT_VIOLATION", rest);
            return;
        }
        match prefix {
            "E_INVALID_GRAPH_OP" => {
                crate::ffi_error::set("E_INVALID_GRAPH_OP", rest);
                return;
            }
            "E_MISSING_PARAMETER" => {
                crate::ffi_error::set("E_MISSING_PARAMETER", rest);
                return;
            }
            // A Gremlin `addE` to a non-existent endpoint vertex — the same code the codecs
            // use for a dangling edge endpoint, matching the TS engine.
            "E_MISSING_VERTEX" => {
                crate::ffi_error::set("E_MISSING_VERTEX", rest);
                return;
            }
            // A pattern that blows past its compute budget (the trail/step budget on a
            // dense var-length expansion) is a resource limit, not a bad value — carry
            // the more-specific code through instead of collapsing it to E_INVALID_VALUE.
            "E_RESOURCE_EXHAUSTED" => {
                crate::ffi_error::set("E_RESOURCE_EXHAUSTED", rest);
                return;
            }
            // Gremlin `fail([message])` — an explicit assertion abort a traverser reached.
            "E_FAIL" => {
                crate::ffi_error::set("E_FAIL", rest);
                return;
            }
            // A shape the engine understands but cannot run in this position (e.g. a
            // branching step inside a filter body). Not a bad value and not a parse
            // error — the query is well-formed, the placement is what is unsupported.
            // Distinct from `E_NOT_IMPLEMENTED` below: this one is not coming, the
            // caller has to restructure.
            "E_UNSUPPORTED" => {
                crate::ffi_error::set("E_UNSUPPORTED", rest);
                return;
            }
            // Recognized, well-formed, and simply not built yet. The distinction from
            // `E_UNSUPPORTED` is what the caller should do about it: wait, or work
            // around it forever.
            "E_NOT_IMPLEMENTED" => {
                crate::ffi_error::set("E_NOT_IMPLEMENTED", rest);
                return;
            }
            _ => {}
        }
    }
    crate::ffi_error::set("E_INVALID_VALUE", e);
}

// ----------------------------------------------------------------- plumbing ---

/// The ABI version this artifact implements.
#[no_mangle]
pub extern "C" fn lnk_abi_version() -> u32 {
    ABI_VERSION
}

/// Allocate `len` bytes of engine-owned scratch for the host to fill (wasm input
/// path). Free with [`lnk_dealloc`]. The bytes are uninitialized.
#[no_mangle]
pub extern "C" fn lnk_alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len);
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// Release a buffer from [`lnk_alloc`].
///
/// # Safety
/// `ptr`/`len` must be a prior [`lnk_alloc`] result, freed exactly once.
#[no_mangle]
pub unsafe extern "C" fn lnk_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        // SAFETY: ptr came from lnk_alloc with this capacity; reconstruct with len 0 so drop frees the capacity.
        drop(unsafe { Vec::from_raw_parts(ptr, 0, len) });
    }
}

/// Free any buffer the engine *returned* (query results, schema dump, encode,
/// error JSON, command output) — the single release path for engine allocations.
///
/// # Safety
/// `ptr`/`len` must be a `(ptr, out_len)` the engine returned, freed exactly once.
#[no_mangle]
pub unsafe extern "C" fn lnk_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        // SAFETY: the buffer was produced by out_string / Box<[u8]>::into_raw with this exact length.
        drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) });
    }
}

// re-export the error-channel reader so it lands in this crate's cdylib surface.
pub use crate::ffi_error::lnk_last_error_json;

// ---------------------------------------------------------------- lifecycle ---

/// Build a `Store`. `format`: 0 = NDJSON (a null `ptr` yields an empty graph),
/// 1 = binary snapshot, 2 = pg-json, 3 = pg-text, 4 = graphson, 5 = csv. Null on
/// error (detail on the error channel).
///
/// # Safety
/// If non-null, `ptr`/`len` must describe a readable byte range.
#[no_mangle]
pub unsafe extern "C" fn lnk_open(
    ptr: *const u8,
    len: usize,
    format: u8,
    threads: u32,
) -> *mut Store {
    crate::ffi_error::begin();
    match format {
        0 => {
            if ptr.is_null() {
                return Box::into_raw(Box::new(Store::default()));
            }
            // SAFETY: forwards this fn's contract to in_str.
            let Some(text) = (unsafe { in_str(ptr, len) }) else {
                crate::ffi_error::set("E_FFI", "NDJSON input is not valid UTF-8");
                return std::ptr::null_mut();
            };
            // `threads` parallelizes the NDJSON PARSE only (opt-in; 1 = serial). Other
            // formats ignore it (serial decode).
            match crate::ndjson::from_ndjson_threads(text, threads) {
                Ok(store) => Box::into_raw(Box::new(store)),
                Err(e) => {
                    // A malformed label / property key is a value error (routed via its
                    // prefix); everything else is a malformed-document JSON error.
                    if let Some(rest) = e.strip_prefix("E_INVALID_VALUE: ") {
                        crate::ffi_error::set("E_INVALID_VALUE", rest);
                    } else {
                        crate::ffi_error::set("E_INVALID_JSON", &e);
                    }
                    std::ptr::null_mut()
                }
            }
        }
        1 => {
            // SAFETY: forwards this fn's contract to the byte-slice shim.
            let Some(bytes) = (unsafe { in_bytes(ptr, len) }) else {
                crate::ffi_error::set("E_FFI", "null binary snapshot pointer");
                return std::ptr::null_mut();
            };
            match crate::binary::from_binary(bytes) {
                Ok(store) => Box::into_raw(Box::new(store)),
                Err(e) => {
                    crate::ffi_error::set("E_FFI", &e);
                    std::ptr::null_mut()
                }
            }
        }
        // The shared textual codecs (pg-json/pg-text/graphson/csv), via the neutral
        // GraphData bridge — one byte-identical implementation with the TS engine. Gated
        // behind the `codecs` feature; without it, an unknown format.
        // SAFETY: forwards this fn's contract to the codec helper.
        _ => unsafe { open_via_codec(ptr, len, format) },
    }
}

/// The textual-codec name for a `lnk_open`/`lnk_encode` format byte >= 2, or
/// `None` for an unknown byte. NDJSON (0) and binary (1) are handled inline.
#[cfg(feature = "codecs")]
fn codec_format_name(format: u8) -> Option<&'static str> {
    match format {
        2 => Some("pg-json"),
        3 => Some("pg-text"),
        4 => Some("graphson"),
        5 => Some("csv"),
        _ => None,
    }
}

/// Open a store from a textual-codec format (>= 2), via the shared crate.
///
/// # Safety
/// If non-null, `ptr`/`len` must describe a readable byte range.
#[cfg(feature = "codecs")]
unsafe fn open_via_codec(ptr: *const u8, len: usize, format: u8) -> *mut Store {
    let Some(name) = codec_format_name(format) else {
        crate::ffi_error::set("E_UNKNOWN_FORMAT", "unknown open format");
        return std::ptr::null_mut();
    };
    // SAFETY: forwards this fn's contract to in_str.
    let Some(text) = (unsafe { in_str(ptr, len) }) else {
        crate::ffi_error::set("E_FFI", "codec input is not valid UTF-8");
        return std::ptr::null_mut();
    };
    match crate::codec::deserialize(text, name) {
        Ok(store) => Box::into_raw(Box::new(store)),
        Err(e) => {
            crate::ffi_error::set(e.code, &e.message);
            std::ptr::null_mut()
        }
    }
}

/// The no-codecs build: every textual format is unknown.
///
/// # Safety
/// Trivially safe (touches no pointer); the signature matches the gated version.
#[cfg(not(feature = "codecs"))]
unsafe fn open_via_codec(_ptr: *const u8, _len: usize, _format: u8) -> *mut Store {
    crate::ffi_error::set(
        "E_UNKNOWN_FORMAT",
        "this build has no textual codecs (compiled without the `codecs` feature)",
    );
    std::ptr::null_mut()
}

/// Free a `Store` from [`lnk_open`] / [`lnk_clone`].
///
/// # Safety
/// `s` must be a handle from this module (or null), freed exactly once.
#[no_mangle]
pub unsafe extern "C" fn lnk_close(s: *mut Store) {
    if !s.is_null() {
        // SAFETY: the pointer came from Box::into_raw in this module and is freed exactly once.
        drop(unsafe { Box::from_raw(s) });
    }
}

/// Deep-copy a `Store`: what a read sees now, with no transaction open even if `s` has one. Null on error.
/// A STACKED store is copied whole, still stacked: finish with the `stack` command's `flatten`.
/// With `light` not 0 the copy has no indexes. It is quicker to make, for a copy that is only written out.
///
/// # Safety
/// `s` must be a valid handle (or null).
#[no_mangle]
pub unsafe extern "C" fn lnk_clone(s: *const Store, light: u32) -> *mut Store {
    crate::ffi_error::begin();
    // SAFETY: forwards this fn's contract to store_ref.
    let Some(store) = (unsafe { store_ref(s) }) else {
        crate::ffi_error::set("E_FFI", "null store handle");
        return std::ptr::null_mut();
    };
    // A stacked store is copied with its stack, so the host can then say what to keep (`stack` op `flatten`).
    let copy = if store.is_stacked() {
        store.clone_as(light != 0)
    } else {
        store.copy_visible(light != 0)
    };
    Box::into_raw(Box::new(copy))
}

/// Set a resource limit by its stable [`ConfigId`](crate::store::ConfigId). Returns
/// 1 when applied, 0 for a null handle / unknown id / zero value.
///
/// # Safety
/// `s` must be a valid handle (or null).
#[no_mangle]
pub unsafe extern "C" fn lnk_config(s: *mut Store, id: u32, value: u64) -> u32 {
    // SAFETY: forwards this fn's contract to store_mut.
    let Some(store) = (unsafe { store_mut(s) }) else {
        return 0;
    };
    let Some(id) = crate::store::ConfigId::from_u32(id) else {
        return 0;
    };
    if value == 0 {
        return 0; // reject a zero ceiling (matches the TS engine)
    }
    store.set_limit(id, value);
    1
}

/// Read a scalar statistic. `which`: 0 = vertex count, 1 = edge count (both without deleted elements),
/// 2 = version (mutation counter; a rollback restores it, and no number is reused). 0 for a null handle / unknown
/// selector. (Per-token epoch is NOT here — it takes a name, so it rides
/// `lnk_command` "epoch", not a bare selector.)
///
/// # Safety
/// `s` must be a valid handle (or null).
#[no_mangle]
pub unsafe extern "C" fn lnk_stat(s: *const Store, which: u32) -> u64 {
    // SAFETY: forwards this fn's contract to store_ref.
    let Some(store) = (unsafe { store_ref(s) }) else {
        return 0;
    };
    match which {
        0 => store.live_node_count() as u64,
        1 => store.live_edge_count() as u64,
        2 => store.version(),
        _ => 0,
    }
}

// -------------------------------------------------------------- query / exec ---

/// Run a query. `lang`: 0 = GQL, 1 = Gremlin. `p_ptr`/`p_len`: JSON params (null =
/// none). `format`: 0 = JSON rows, 1 = Arrow, 2 = Arrow IPC. Returns the carrier
/// for `(lang, format)`; null on error.
///
/// # Safety
/// `s` valid; `q_ptr`/`q_len` a valid UTF-8 range; `p_ptr` null or a valid range;
/// `out_len` writable.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn lnk_query(
    s: *mut Store,
    lang: u8,
    q_ptr: *const u8,
    q_len: usize,
    p_ptr: *const u8,
    p_len: usize,
    format: u8,
    out_len: *mut usize,
) -> *mut u8 {
    crate::ffi_error::begin();
    // Mutable borrow: a GQL write query (SET/INSERT/_MERGE/…) needs it; reads and
    // Gremlin reborrow it immutably.
    let (Some(store), Some(q)) = (unsafe { store_mut(s) }, unsafe { in_str(q_ptr, q_len) }) else {
        crate::ffi_error::set("E_FFI", "null store handle or non-UTF-8 query");
        return std::ptr::null_mut();
    };
    // RE-ARM THE CSR OVERLAY if enough reads have been served on a stale one (item 1122). The
    // query boundary is the only place this can happen: the read accessors take `&self` and hand
    // out borrows into the arrays a rebuild replaces, which is why item 851 excluded a lazy
    // rebuild inside them — here the mutable borrow is already held and nothing has been lent out.
    // A no-op when the overlay is fresh, when the cache is disabled, and until the threshold.
    store.rearm_if_warranted();
    // Decode the JSON params object (`{"name": value, …}`); null / empty = none.
    let params = if p_ptr.is_null() || p_len == 0 {
        Vec::new()
    } else {
        let Some(p) = (unsafe { in_str(p_ptr, p_len) }) else {
            crate::ffi_error::set("E_FFI", "params are not valid UTF-8");
            return std::ptr::null_mut();
        };
        // A JSON SYNTAX error is E_INVALID_JSON; a well-formed JSON whose VALUE is
        // outside the param model (a nested object, a malformed tagged temporal) is
        // E_INVALID_VALUE — the JSON parsed, the value did not.
        let obj = match crate::ndjson::parse_json(p) {
            Ok(obj) => obj,
            Err(e) => {
                crate::ffi_error::set("E_INVALID_JSON", &e);
                return std::ptr::null_mut();
            }
        };
        match crate::ndjson::params_from_obj(&obj) {
            Ok(params) => params,
            Err(e) => {
                crate::ffi_error::set("E_INVALID_VALUE", &e);
                return std::ptr::null_mut();
            }
        }
    };
    // Arrow output (GQL only): run to a Rows batch, then frame it. Format 1 is the raw
    // columnar ARW1 blob (column buffers at 8-aligned offsets within it — the global
    // allocator returns >=8-aligned memory on native and wasm, so typed-array views over
    // it are valid without a dedicated aligned allocator); format 2 is the portable Arrow
    // IPC / Feather byte stream for the DuckDB/Polars/pandas handoff. Both are plain byte
    // buffers freed by lnk_free.
    if format != 0 {
        if lang != 0 {
            crate::ffi_error::set("E_FFI", "Arrow output is only available for GQL queries");
            return std::ptr::null_mut();
        }
        // `guarded` so a panic in parse OR optimize becomes a coded error, not a host
        // abort / wasm trap (the exec below is already guarded).
        let max_depth = store.limits().operator_chain as usize;
        let plan = match guarded(|| {
            Ok(crate::opt::optimize_indexed(
                crate::parse_cache::parse_for_run(q, &params, max_depth)?,
                store,
            ))
        }) {
            Ok(plan) => plan,
            Err(e) => {
                crate::ffi_error::set("E_SYNTAX", &e);
                return std::ptr::null_mut();
            }
        };
        let rows = match guarded(|| crate::exec::try_run(&plan, store)) {
            Ok(r) => r,
            Err(e) => {
                crate::ffi_error::set("E_INVALID_VALUE", &e);
                return std::ptr::null_mut();
            }
        };
        return match format {
            // SAFETY: out_len is writable per this fn's contract.
            1 => unsafe { out_bytes(crate::arrow::to_arrow(&rows), out_len) },
            // Arrow IPC: format 2 = FILE (Feather, ARROW1 magic), 3 = STREAM. The host
            // picks per `queryArrowIpc`'s `format` option; a stream request that lands on
            // 2 (file) used to emit the wrong framing (the `_file` flag was dropped).
            2 => unsafe { out_bytes(crate::arrow::to_arrow_ipc(&rows, true), out_len) },
            3 => unsafe { out_bytes(crate::arrow::to_arrow_ipc(&rows, false), out_len) },
            _ => {
                crate::ffi_error::set("E_FFI", "unknown query format");
                std::ptr::null_mut()
            }
        };
    }
    // Parse (E_SYNTAX on failure) → optimize → run (E_INVALID_VALUE on failure).
    let result = match lang {
        0 => {
            // `guarded` so a PANIC in parse/optimize (not just exec) becomes a coded
            // error, never an unwind across the C boundary (a host abort on native, a
            // trap that kills the REPL on wasm). A real parse error still flows through
            // the prefix-code routing below unchanged.
            let max_depth = store.limits().operator_chain as usize;
            // Through the parse cache: equivalent to `gql::parse_with_params_limited` on every
            // call by construction (a text is admitted only after its prepared plan is verified
            // against the direct one), so the error routing below is unchanged — including the
            // `E_MISSING_PARAMETER` prefix, which the cache re-adds on a bound-parameter failure
            // because `bind_params` does not carry it and this `strip_prefix` is how the code is
            // recovered.
            let plan = match guarded(|| crate::parse_cache::parse_for_run(q, &params, max_depth)) {
                Ok(plan) => plan,
                Err(e) => {
                    set_parse_error(&e);
                    return std::ptr::null_mut();
                }
            };
            // The shared dispatcher handles transaction control, READ ONLY enforcement
            // and the write/read split (see `exec::run_query`); a returned read takes
            // the GQL streaming JSON path, everything else renders its materialized rows.
            guarded(|| match crate::exec::run_query(plan, store)? {
                crate::exec::Executed::Rows(rows) => Ok(crate::json::gql_rows_json(&rows)),
                crate::exec::Executed::Read(plan) => crate::exec::try_run_gql_json(&plan, store),
            })
        }
        1 => {
            // Gremlin bindings are a distinct mechanism (bytecode bindings); the engine
            // does not accept parameters on the Gremlin path yet.
            if !params.is_empty() {
                crate::ffi_error::set(
                    "E_NOT_IMPLEMENTED",
                    "Gremlin query parameters are not implemented yet",
                );
                return std::ptr::null_mut();
            }
            // Through the cache (item 361), as the GQL arm above has been since 318. The Gremlin
            // parse is a pure function of its text — no parameters are accepted on this path, so
            // nothing ambient can be folded in — which is why this needs no admission check.
            let plan = match guarded(|| crate::parse_cache::parse_gremlin_for_run(q)) {
                Ok(plan) => plan,
                Err(e) => {
                    set_parse_error(&e);
                    return std::ptr::null_mut();
                }
            };
            // Same shared dispatcher as GQL (see `exec::run_query`): a Gremlin write
            // (`addV`/`property`/`drop`/`addE`, or a `property(k,v).values(k)`
            // read-after-write) runs through the mutable executor and renders its rows
            // as the bare Gremlin value array; a read takes the streaming JSON path.
            // (Gremlin has no transaction-control syntax, so the `TxControl` arm of the
            // dispatcher never fires here — host-driven transactions come via `lnk_tx`.)
            guarded(|| match crate::exec::run_query(plan, store)? {
                crate::exec::Executed::Rows(rows) => Ok(crate::json::gremlin_results_json(&rows)),
                crate::exec::Executed::Read(plan) => {
                    crate::exec::try_run_gremlin_json(&plan, store)
                }
            })
        }
        _ => {
            crate::ffi_error::set("E_FFI", "unknown query language");
            return std::ptr::null_mut();
        }
    };
    match result {
        Ok(json) => {
            // SAFETY: out_len is writable per this fn's contract.
            unsafe { out_string(json, out_len) }
        }
        Err(e) => {
            set_exec_error(&e);
            std::ptr::null_mut()
        }
    }
}

// ------------------------------------------------------------- transactions ---

/// Transaction control. `action`: 0 = begin, 1 = commit, 2 = rollback. 0 on
/// success, -1 on an unknown action / null handle.
///
/// # Safety
/// `s` must be a valid handle (or null).
#[no_mangle]
pub unsafe extern "C" fn lnk_tx(s: *mut Store, action: u8) -> i32 {
    crate::ffi_error::begin();
    // SAFETY: forwards this fn's contract to store_mut.
    let Some(store) = (unsafe { store_mut(s) }) else {
        crate::ffi_error::set("E_FFI", "null store handle");
        return -1;
    };
    if store.is_stacked() {
        set_exec_error(&crate::stack::tx_control_refused());
        return -1;
    }
    match action {
        0 => {
            // A query can have opened one (`START TRANSACTION`), which the host's own depth does not show.
            if store.in_transaction() {
                crate::ffi_error::set("E_INVALID_GRAPH_OP", "a transaction is already active");
                return -1;
            }
            store.begin();
        }
        // Commit runs the DEFERRED declared-constraint checks against the fully-staged
        // graph first; a violation rolls the whole transaction back and fails the commit
        // with its coded error (so the host `transaction()` throws, matching the TS engine).
        1 => {
            if let Err(e) = crate::exec::commit_with_deferred_checks(store) {
                set_exec_error(&e);
                return -1;
            }
        }
        2 => store.rollback(),
        _ => {
            crate::ffi_error::set("E_FFI", "unknown tx action");
            return -1;
        }
    }
    0
}

// -------------------------------------------------------------------- schema ---

/// Apply one schema op described by JSON (see `docs/abi.md`). 0 ok · -1 arg/parse
/// error · -2 rejected by current data. Detail on the error channel.
///
/// # Safety
/// `s` valid; `json_ptr`/`json_len` a valid UTF-8 range (or null).
#[no_mangle]
pub unsafe extern "C" fn lnk_schema_apply(
    s: *mut Store,
    json_ptr: *const u8,
    json_len: usize,
) -> i32 {
    crate::ffi_error::begin();
    // SAFETY: forwards this fn's contract to the shims.
    let (Some(store), Some(json)) = (unsafe { store_mut(s) }, unsafe {
        in_str(json_ptr, json_len)
    }) else {
        crate::ffi_error::set("E_FFI", "null store handle or non-UTF-8 payload");
        return -1;
    };
    if let Err(e) = base_only(store, "a schema change") {
        set_exec_error(&e);
        return -1;
    }
    use crate::schema_op::SchemaError;
    // The exec layer is the single schema entry point: it handles validator /
    // invariant ops (which need the query evaluator) and delegates the rest. Behind a
    // panic backstop so a fault becomes a coded error, not a host abort / wasm trap.
    let applied = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        crate::exec::apply_schema_op(store, json)
    }));
    let applied = match applied {
        Ok(r) => r,
        Err(_) => {
            crate::ffi_error::set(
                "E_INVALID_VALUE",
                "the engine panicked applying the schema op",
            );
            return -1;
        }
    };
    match applied {
        Ok(()) => 0,
        Err(SchemaError::BadRequest(msg)) => {
            crate::ffi_error::set("E_FFI", &msg);
            -1
        }
        Err(SchemaError::Invalid(msg)) => {
            crate::ffi_error::set("E_INVALID_VALUE", &msg);
            -1
        }
        Err(SchemaError::Syntax(msg)) => {
            crate::ffi_error::set("E_SYNTAX", &msg);
            -1
        }
        Err(SchemaError::GraphOp(msg)) => {
            crate::ffi_error::set("E_INVALID_GRAPH_OP", &msg);
            -1
        }
        Err(SchemaError::Rejected(msg)) => {
            crate::ffi_error::set("E_CONSTRAINT_VIOLATION", &msg);
            -2
        }
    }
}

/// Dump the full schema as a JSON op-list (the single schema read; subsumes the
/// per-element index lists). Null on error.
///
/// # Safety
/// `s` valid; `out_len` writable.
#[no_mangle]
pub unsafe extern "C" fn lnk_schema_dump(s: *const Store, out_len: *mut usize) -> *mut u8 {
    crate::ffi_error::begin();
    // SAFETY: forwards this fn's contract to store_ref.
    let Some(store) = (unsafe { store_ref(s) }) else {
        crate::ffi_error::set("E_FFI", "null store handle");
        return std::ptr::null_mut();
    };
    // Indexes and constraints, in the same `{"op":…}` vocabulary lnk_schema_apply
    // consumes, so dump -> apply round-trips (see schema_op::dump).
    let ops = crate::schema_op::dump(store);
    // SAFETY: out_len is writable per this fn's contract.
    unsafe { out_string(ops, out_len) }
}

// ------------------------------------------------------------------ snapshot ---

/// Encode the graph's data channel. `format`: 0 = NDJSON, 1 = binary, 2 = pg-json,
/// 3 = pg-text, 4 = graphson, 5 = csv. Pairs with [`lnk_schema_dump`] for a full
/// snapshot. Null on error.
///
/// # Safety
/// `s` valid; `out_len` writable.
#[no_mangle]
pub unsafe extern "C" fn lnk_encode(s: *const Store, format: u8, out_len: *mut usize) -> *mut u8 {
    crate::ffi_error::begin();
    // SAFETY: forwards this fn's contract to store_ref.
    let Some(store) = (unsafe { store_ref(s) }) else {
        crate::ffi_error::set("E_FFI", "null store handle");
        return std::ptr::null_mut();
    };
    match format {
        0 => {
            let text = crate::ndjson::to_ndjson(store);
            // SAFETY: out_len is writable per this fn's contract.
            unsafe { out_string(text, out_len) }
        }
        1 => {
            // SAFETY: out_len is writable per this fn's contract.
            unsafe { out_bytes(crate::binary::to_binary(store), out_len) }
        }
        // The shared textual codecs, via the neutral GraphData bridge (the `codecs`
        // feature; an unknown format without it).
        // SAFETY: out_len is writable per this fn's contract.
        _ => unsafe { encode_via_codec(store, format, out_len) },
    }
}

/// Encode a store in a textual-codec format (>= 2), via the shared crate.
///
/// # Safety
/// `out_len` must be a valid, writable pointer.
#[cfg(feature = "codecs")]
unsafe fn encode_via_codec(store: &Store, format: u8, out_len: *mut usize) -> *mut u8 {
    let Some(name) = codec_format_name(format) else {
        crate::ffi_error::set("E_UNKNOWN_FORMAT", "unknown encode format");
        return std::ptr::null_mut();
    };
    match crate::codec::serialize(store, name) {
        // SAFETY: out_len is writable per this fn's contract.
        Ok(text) => unsafe { out_string(text, out_len) },
        Err(e) => {
            crate::ffi_error::set(e.code, &e.message);
            std::ptr::null_mut()
        }
    }
}

/// The no-codecs build: every textual format is unknown.
///
/// # Safety
/// Trivially safe (touches no pointer); the signature matches the gated version.
#[cfg(not(feature = "codecs"))]
unsafe fn encode_via_codec(_store: &Store, _format: u8, _out_len: *mut usize) -> *mut u8 {
    crate::ffi_error::set(
        "E_UNKNOWN_FORMAT",
        "this build has no textual codecs (compiled without the `codecs` feature)",
    );
    std::ptr::null_mut()
}

// -------------------------------------------------------------- escape hatch ---

/// Run a named command with a JSON/bytes input, returning a JSON/bytes buffer.
/// This is the single home for the exotic tiers (algo, prepared statements, CDC
/// scope, fork/merge, …): adding one fills a match arm here, never a new symbol.
/// Null on error / unknown name.
///
/// # Safety
/// `s` valid; `name_ptr`/`name_len` a valid UTF-8 range; `in_ptr` null or a valid
/// range; `out_len` writable.
#[no_mangle]
pub unsafe extern "C" fn lnk_command(
    s: *mut Store,
    name_ptr: *const u8,
    name_len: usize,
    in_ptr: *const u8,
    in_len: usize,
    out_len: *mut usize,
) -> *mut u8 {
    crate::ffi_error::begin();
    // SAFETY: forwards this fn's contract to the shims.
    let (Some(store), Some(name)) = (unsafe { store_mut(s) }, unsafe {
        in_str(name_ptr, name_len)
    }) else {
        crate::ffi_error::set("E_FFI", "null store handle or non-UTF-8 command name");
        return std::ptr::null_mut();
    };
    // The per-command JSON/bytes payload (interpretation is command-specific).
    let input = unsafe { in_str(in_ptr, in_len) };
    match name {
        // CDC: the content-derived scopes the last commit touched, plus a fail-open
        // flag. Input is the scope-key property name; output `{"scopes":[…],"open":b}`.
        "last_write_scope" => {
            let Some(scope_key) = input else {
                crate::ffi_error::set(
                    "E_FFI",
                    "last_write_scope requires the scope-key name as the input payload",
                );
                return std::ptr::null_mut();
            };
            // SAFETY: out_len is writable per this fn's contract.
            unsafe { out_string(store.last_write_scope_json(scope_key), out_len) }
        }
        // First-wins bulk merge of an NDJSON document (matching the TS engine). Input is the
        // NDJSON text; output the `MergeReport`
        // `{"nodesAdded","edgesAdded","nodesSkipped":[…],"edgesSkipped":[…],"phantomVertices":[…]}`.
        "merge" => {
            let Some(text) = input else {
                crate::ffi_error::set("E_FFI", "merge requires an NDJSON payload as input");
                return std::ptr::null_mut();
            };
            if let Err(e) = base_only(store, "a bulk merge") {
                set_exec_error(&e);
                return std::ptr::null_mut();
            }
            // A bare auto-commit merge must be a CHECKED transaction, exactly like an
            // auto-commit INSERT: wrap it so the deferred declared-constraint checks run
            // against the merged graph and a violation rolls the WHOLE merge back. Without
            // this, a bulk append could smuggle in data that breaks a live constraint
            // (e.g. two rows under one unique key) — a silent corruption, and it is also
            // the snapshot-reload path. Inside a user transaction the checks run at THEIR
            // commit, so we leave the frame open and don't nest a `begin`.
            // `guarded` so a panic mid-merge becomes an Err (→ rollback below / the
            // caller's frame) rather than unwinding across the C boundary with the tx
            // frame torn open.
            let outcome = if store.in_transaction() {
                guarded(|| crate::ndjson::merge_ndjson(store, text))
            } else {
                store.begin();
                match guarded(|| crate::ndjson::merge_ndjson(store, text)) {
                    // commit_with_deferred_checks rolls the whole merge back itself on a
                    // constraint violation, then returns the error.
                    Ok(report) => crate::exec::commit_with_deferred_checks(store).map(|()| report),
                    // merge_ndjson faulted mid-way (bad payload) — the frame is still open.
                    Err(e) => {
                        store.rollback();
                        Err(e)
                    }
                }
            };
            match outcome {
                Ok(report) => {
                    let mut json = String::new();
                    json.push_str(&format!(
                        "{{\"nodesAdded\":{},\"edgesAdded\":{},\"nodesSkipped\":",
                        report.nodes_added, report.edges_added
                    ));
                    crate::ndjson::encode_str_array(&mut json, &report.nodes_skipped);
                    json.push_str(",\"edgesSkipped\":");
                    crate::ndjson::encode_str_array(&mut json, &report.edges_skipped);
                    json.push_str(",\"phantomVertices\":");
                    crate::ndjson::encode_str_array(&mut json, &report.phantom_vertices);
                    json.push('}');
                    // SAFETY: out_len is writable per this fn's contract.
                    unsafe { out_string(json, out_len) }
                }
                Err(e) => {
                    // A coded error (a constraint violation from the deferred check, or an
                    // element-name value error from ingest) routes to its wire code; a bare
                    // staging error is a malformed-NDJSON payload.
                    if e.split_once(": ").is_some_and(|(p, _)| p.starts_with("E_")) {
                        set_exec_error(&e);
                    } else {
                        crate::ffi_error::set("E_INVALID_JSON", &e);
                    }
                    std::ptr::null_mut()
                }
            }
        }
        // Per-token change epoch (finer invalidation than the global version).
        // Input is the token name (label / edge-type / property-key); output `{"epoch":N}`.
        "epoch" => {
            let Some(token) = input else {
                crate::ffi_error::set(
                    "E_FFI",
                    "epoch requires the token name as the input payload",
                );
                return std::ptr::null_mut();
            };
            let json = format!("{{\"epoch\":{}}}", store.epoch(token));
            // SAFETY: out_len is writable per this fn's contract.
            unsafe { out_string(json, out_len) }
        }
        // Prepared statements (Design A: parse once, bind + optimize + run per call —
        // amortizes parse cost across a loop). Handles live in a generational slab
        // (`crate::prepared`), so a stale/double handle is a clean error, never a bad
        // dereference. The handle is a decimal string (it can exceed a JS f64). The
        // caller owns lifetime: prepare then N prepared_run then prepared_free — and a
        // host `using` / FinalizationRegistry reclaims a forgotten one.
        "prepare" => {
            let Some(payload) = input else {
                crate::ffi_error::set("E_FFI", "prepare requires a {query, maxDepth?} payload");
                return std::ptr::null_mut();
            };
            let (query, max_depth) = match prepare_payload(payload) {
                Ok(v) => v,
                Err(e) => {
                    crate::ffi_error::set("E_FFI", &e);
                    return std::ptr::null_mut();
                }
            };
            match crate::gql::parse_prepared_limited(&query, max_depth) {
                Ok(plan) => {
                    let handle = crate::prepared::insert(plan);
                    // SAFETY: out_len is writable per this fn's contract.
                    unsafe { out_string(format!("{{\"handle\":\"{handle}\"}}"), out_len) }
                }
                Err(e) => {
                    crate::ffi_error::set("E_SYNTAX", &e);
                    std::ptr::null_mut()
                }
            }
        }
        "prepared_run" => {
            // Input: {"handle":"<ptr>", "params":{...}}. Clone the cached plan, bind
            // the params, optimize + run against this store (the plan is graph-agnostic,
            // so one prepared statement serves any store).
            let (handle, params, format) = match prepared_payload(input) {
                Ok(hp) => hp,
                Err(e) => {
                    crate::ffi_error::set("E_FFI", &e);
                    return std::ptr::null_mut();
                }
            };
            // A stale/freed handle resolves to None here — a clean error, not a
            // dangling dereference (the whole point of the generational slab).
            let Some(mut plan) = crate::prepared::get_clone(handle) else {
                crate::ffi_error::set("E_FFI", "invalid or freed prepared handle");
                return std::ptr::null_mut();
            };
            if let Err(e) = crate::bind::bind_params(&mut plan, &params) {
                crate::ffi_error::set("E_MISSING_PARAMETER", &e);
                return std::ptr::null_mut();
            }
            // RE-ARM THE CSR OVERLAY, exactly as `lnk_query` does (item 1128 closing item 1127's
            // gap). This is a full query path — clone, bind, optimize, execute — and it was the one
            // query surface item 1122's hook missed, so a host serving reads through PREPARED
            // statements got none of its 1.68x/2.74x. Both probes behind 1122 drive `g.query(…)`,
            // which is `lnk_query`, so no benchmark could have caught it.
            //
            // NOT widened to the rest of `lnk_command`, and item 1166 MEASURED why rather than
            // leaving it open. A re-arm would be safe on the algo surface (taken while `&mut` is
            // held, before `algo.rs` takes `&Store` under the rayon pool) — it is simply worth
            // nothing. One store driven through the states, 200k nodes at degree 4, PageRank x10,
            // min of 7, three rounds:
            //
            //     A FRESH 30.9/28.4/28.8    B STALE 34.4/34.4/34.7
            //     C REBUILT 34.5/34.0/34.2  D STALE AGAIN 34.5/34.5/34.3
            //     one rebuild_csr: 23.8-25.1 ms      degree control: 0.99x flat
            //
            // B == C == D: fresh and stale are INDISTINGUISHABLE, and C-vs-D differ in nothing but
            // `csr_fresh`. Only A — the first measurement on a freshly built store — is faster,
            // and a rebuild does not get back to it, so that gap is not staleness. Meanwhile a
            // rebuild costs ~80% of the PageRank it would precede.
            //
            // THE REASON, which generalizes to the next consumer: the up-to-24x cliff is a
            // TYPED-PARTITION effect (fresh, `out_typed_flat` scans one type's partition; stale,
            // the hop walks every edge and filters). An algorithm sweeps every edge by
            // construction, so it has no partition to lose — only the flat CSR's locality, which
            // is immaterial against its own arithmetic. A read that is not TYPE-SELECTIVE should
            // not be expected to recover anything from a re-arm.
            store.rearm_if_warranted();
            let plan = crate::opt::optimize_indexed(plan, store);
            // JSON rows (default) or an Arrow carrier (raw ARW1 / IPC), so a prepared
            // statement has the same output surface as `lnk_query`. Route through the
            // shared `run_query` dispatcher (NOT the read-only `try_run*` directly): it
            // owns the write/read split + transaction/READ ONLY enforcement, so a prepared
            // WRITE actually applies instead of silently no-op'ing as an empty read.
            match format.as_str() {
                "arrow" | "arrow_ipc" => {
                    let ipc = format == "arrow_ipc";
                    match guarded(|| -> Result<Vec<u8>, String> {
                        let rows = match crate::exec::run_query(plan, store)? {
                            crate::exec::Executed::Rows(rows) => rows,
                            crate::exec::Executed::Read(plan) => {
                                crate::exec::try_run(&plan, store)?
                            }
                        };

                        Ok(if ipc {
                            crate::arrow::to_arrow_ipc(&rows, true)
                        } else {
                            crate::arrow::to_arrow(&rows)
                        })
                    }) {
                        // SAFETY: out_len is writable per this fn's contract.
                        Ok(bytes) => unsafe { out_bytes(bytes, out_len) },
                        Err(e) => {
                            set_exec_error(&e);
                            std::ptr::null_mut()
                        }
                    }
                }
                _ => match guarded(|| match crate::exec::run_query(plan, store)? {
                    crate::exec::Executed::Rows(rows) => Ok(crate::json::gql_rows_json(&rows)),
                    crate::exec::Executed::Read(plan) => {
                        crate::exec::try_run_gql_json(&plan, store)
                    }
                }) {
                    // SAFETY: out_len is writable per this fn's contract.
                    Ok(json) => unsafe { out_string(json, out_len) },
                    Err(e) => {
                        set_exec_error(&e);
                        std::ptr::null_mut()
                    }
                },
            }
        }
        "prepared_free" => {
            let handle = match prepared_handle(input) {
                Ok(h) => h,
                Err(e) => {
                    crate::ffi_error::set("E_FFI", &e);
                    return std::ptr::null_mut();
                }
            };
            // A double-free / unknown handle returns false — a clean error, not a
            // second drop of freed memory.
            if !crate::prepared::free(handle) {
                crate::ffi_error::set("E_FFI", "invalid or already-freed prepared handle");
                return std::ptr::null_mut();
            }
            // SAFETY: out_len is writable per this fn's contract.
            unsafe { out_string("{}".to_string(), out_len) }
        }
        // Run a native graph algorithm directly (also reachable via GQL `CALL`).
        // Input `{"name": "<algo>", "config": {…}}`; output a
        // `{"columns":["node","<result>"],"rows":[["<ext id>", value], …]}` row set
        // (same shape as the TS engine's `lnk_algo`). A `writeProperty` in the config writes
        // each result back to that node property.
        "algo" => {
            let Some(text) = input else {
                crate::ffi_error::set("E_FFI", "algo requires a {name, config} JSON payload");
                return std::ptr::null_mut();
            };
            let fields = match crate::ndjson::parse_json(text) {
                Ok(crate::ndjson::Json::Obj(f)) => f,
                Ok(_) => {
                    crate::ffi_error::set("E_FFI", "algo payload must be a JSON object");
                    return std::ptr::null_mut();
                }
                Err(e) => {
                    crate::ffi_error::set("E_INVALID_JSON", &e);
                    return std::ptr::null_mut();
                }
            };
            // `guarded` so a panic in an algorithm becomes a coded error, not a host abort.
            match guarded(|| run_algo_command(store, &fields)) {
                Ok(json) => unsafe { out_string(json, out_len) },
                Err(e) => {
                    set_exec_error(&e);
                    std::ptr::null_mut()
                }
            }
        }
        // Whole blocks in: add them to the base that `stack`'s `nextBegin` with `keep` began.
        "next_blocks" => {
            // SAFETY: forwards this fn's contract to the byte-slice shim.
            let Some(blocks) = (unsafe { in_bytes(in_ptr, in_len) }) else {
                crate::ffi_error::set("E_FFI", "next_blocks requires blocks as its payload");
                return std::ptr::null_mut();
            };
            match guarded(|| crate::stack::next_add(store, blocks)) {
                // SAFETY: out_len is writable per this fn's contract.
                Ok(()) => unsafe { out_string("{}".to_string(), out_len) },
                Err(e) => {
                    set_exec_error(&e);
                    std::ptr::null_mut()
                }
            }
        }
        // `{lang, text, labels}` in; out, `{"only": …}`: whether the query reads only nodes with those labels.
        "reads_only" => {
            let parsed = input.map(crate::ndjson::parse_json);
            let Some(Ok(crate::ndjson::Json::Obj(f))) = parsed else {
                crate::ffi_error::set(
                    "E_FFI",
                    "reads_only requires a {lang, text, labels} payload",
                );
                return std::ptr::null_mut();
            };
            let text = |k: &str| {
                crate::ndjson::field(&f, k).and_then(|j| crate::ndjson::json_string(j).ok())
            };
            let labels = crate::ndjson::field(&f, "labels")
                .and_then(|j| crate::ndjson::json_str_array(j).ok())
                .unwrap_or_default();
            let query = text("text").unwrap_or_default();
            // A query that does not parse has no answer that could be whole.
            let plan = guarded(|| match text("lang").as_deref() {
                Some("gremlin") => crate::gremlin::parse(&query),
                _ => crate::gql::parse_prepared_limited(
                    &query,
                    store.limits().operator_chain as usize,
                ),
            });
            let only = plan.is_ok_and(|p| crate::reads::reads_only(&p, &labels));
            // SAFETY: out_len is writable per this fn's contract.
            unsafe { out_string(format!("{{\"only\":{only}}}"), out_len) }
        }
        // Which live queries a change can affect (`crate::watch`): one JSON op in, JSON out.
        "watch" => {
            let Some(text) = input else {
                crate::ffi_error::set("E_FFI", "watch requires an {op, …} JSON payload");
                return std::ptr::null_mut();
            };
            match guarded(|| crate::watch::command(store, text)) {
                // SAFETY: out_len is writable per this fn's contract.
                Ok(json) => unsafe { out_string(json, out_len) },
                Err(e) => {
                    set_exec_error(&e);
                    std::ptr::null_mut()
                }
            }
        }
        // One block of the graph: `{at, max}` in; out, where the next one starts (u32 LE, all ones after the last) and then
        // the block.
        "block" => {
            let fields = match input.map(crate::ndjson::parse_json) {
                Some(Ok(crate::ndjson::Json::Obj(f))) => f,
                _ => Vec::new(),
            };
            let number = |k: &str| match crate::ndjson::field(&fields, k) {
                Some(crate::ndjson::Json::Num(n)) if *n >= 0.0 && *n < 4_294_967_295.0 => {
                    Some(*n as u32)
                }
                _ => None,
            };
            let (Some(at), Some(max)) = (number("at"), number("max")) else {
                crate::ffi_error::set("E_FFI", "block requires an {at, max} JSON payload");
                return std::ptr::null_mut();
            };
            let labels = match crate::ndjson::field(&fields, "labels") {
                Some(j) => match crate::ndjson::json_str_array(j) {
                    Ok(labels) => Some(labels),
                    Err(e) => {
                        crate::ffi_error::set("E_FFI", &e);
                        return std::ptr::null_mut();
                    }
                },
                None => None,
            };
            let rest = matches!(
                crate::ndjson::field(&fields, "rest"),
                Some(crate::ndjson::Json::Bool(true))
            );
            let only = labels.as_deref().map(|l| (l, rest));
            let (block, next) = crate::store::blocks::block(store, at, max.max(1) as usize, only);
            let mut bytes = Vec::with_capacity(block.len() + 4);
            bytes.extend_from_slice(&next.unwrap_or(u32::MAX).to_le_bytes());
            bytes.extend_from_slice(&block);
            // SAFETY: out_len is writable per this fn's contract.
            unsafe { out_bytes(bytes, out_len) }
        }
        // Stacked transactions (`crate::stack`): one JSON op in, JSON out.
        "stack" => {
            let Some(text) = input else {
                crate::ffi_error::set("E_FFI", "stack requires an {op, …} JSON payload");
                return std::ptr::null_mut();
            };
            match crate::stack::command(store, text) {
                // SAFETY: out_len is writable per this fn's contract.
                Ok(json) => unsafe { out_string(json, out_len) },
                Err(crate::stack::RunError::Parse(e)) => {
                    set_parse_error(&e);
                    std::ptr::null_mut()
                }
                Err(crate::stack::RunError::Exec(e)) => {
                    set_exec_error(&e);
                    std::ptr::null_mut()
                }
            }
        }
        /*
         * A future command fills an arm above, never a new symbol — that is the point of
         * dispatching on a name.
         *
         * This comment used to read "remaining exotic tiers (prepared statements, epoch, merge,
         * binary snapshot) are not yet built in the engine". Measured at item 2544, three of those
         * four ARE built: `prepare` / `prepared_run` / `prepared_free`, `epoch` and `merge` each
         * have a working arm that validates its payload and reports `E_FFI` when it is missing. A
         * reader looking for prepared statements would have concluded they were unavailable.
         *
         * What is genuinely absent is a binary-snapshot command (the binary format is reached
         * through `lnk_encode`'s format discriminant instead). Pinned by
         * `every_implemented_command_rejects_a_missing_payload_rather_than_reporting_unimplemented`,
         * which asserts the CODE each name answers with — so if a name is added or removed, the
         * test says so rather than this comment drifting again.
         */
        other => {
            crate::ffi_error::set(
                "E_NOT_IMPLEMENTED",
                &format!("command '{other}' is not yet implemented"),
            );
            std::ptr::null_mut()
        }
    }
}
