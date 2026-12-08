# Enki patch for Wry 0.55.1

Source: crates.io `wry` 0.55.1, checksum
`186f9871daa55fd9c016578b810d149de58367113db7fb72b462d2323ce19514`.
Upstream licenses are preserved. Cargo resolves this local copy from the app's
`[patch.crates-io]`, so the fix is included in signed source updates and builds.

The patch only changes the Apple scheme response path. Asynchronous responders
dispatch to the main queue before checking the retained WebView's task UUID or
calling WebKit; the borrowed WebView ID is now owned by the response callback.
All three response callbacks run inside an Objective-C `@try`, including the
404 fallback. A WebKit `NSException` no longer unwinds through a Rust callback
under `panic = "abort"`. The task registry is not locked across WebKit calls.

Acceptance on macOS (build the frontend first):

- `cargo test --locked --manifest-path src-tauri/Cargo.toml --test scheme_response`:
  native fake scheme task throws at response/data/finish; also checks normal and
  no-body completion.
- `cargo run --locked --manifest-path src-tauri/Cargo.toml --example webkit_scheme_cancel`:
  temporary nonpersistent WebKit window with delayed asynchronous responses,
  cancellation and subsequent successful requests; no Enki Runtime or chat data.

When updating Wry, remove the override only after an equivalent upstream fix
passes both checks. Do not globally change the release panic strategy to work
around this boundary.
