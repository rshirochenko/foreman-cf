# Targeted mutation tests

Would a passing test actually catch a specific implementation regression?
This gate introduces **one fault at a time** into a throwaway copy of Foreman.
It requires a particular test to pass on the clean copy and fail on its mutant.
A compile error, test filter that matches nothing, unrelated failure, or
stale/ambiguous mutation site does **not** count as a kill.

## Reproduce from the repository root

Use the normal Rust toolchain (CI pins Rust 1.100.1). No Cloudflare account,
credentials, AI credits, Wasm build or Node install are needed.

```sh
h=verify/mutation/Cargo.toml
cargo fetch --locked
cargo fetch --locked --manifest-path "$h"
cargo test --frozen --manifest-path "$h"     # harness self-tests
cargo run --frozen --manifest-path "$h"      # entire fault set
cargo run --frozen --manifest-path "$h" -- ignore-minute  # replay one fault
```

Only the fetch phase needs the registry. The harness copies the locked Cargo
files, Rust sources, native tests, public examples and vendored schemas into
a temporary directory. It rejects symlinks, ignores local factory configuration,
and uses a private target directory for all test binaries, so two concurrent
runs do not mutate each other's source or build cache. Cargo runs offline
with lockfiles enforced; this is **not** process-level network isolation.

## What the suite checks

| Fault ID | Regression a test must detect |
| --- | --- |
| `restricted-day-and` | Both restricted day fields must match, instead of either. |
| `wildcard-day-or` | A wildcard day field bypasses the restricted weekday. |
| `sunday-alias` | Weekday 7 stops working as an alias for Sunday. |
| `ignore-minute` | A job can run on a wrong minute in the same hour. |
| `truncate-before-epoch` | -1 ms rounds to midnight rather than the previous minute. |
| `run-disabled` | A disabled automation is dispatched. |
| `wrong-duplicate-code` | A non-duplicate Cloudflare error is silently accepted. |
| `lose-handoff` | A stage no longer receives the previous output. |
| `discard-chat-response` | A valid Workers AI chat response is discarded. |

To add a fault, declare one original Rust expression, a replacement, and a
named witness in [the runner](src/main.rs). The syntax tree must contain
exactly one matching expression in the selected file. Use a witness in
`tests/foreman.rs` or `tests/mutation_boundaries.rs`. When a mutant survives,
add a test for its missing behavior before changing the fault or the witness.

The [workflow](../../.github/workflows/verify-mutation.yml) runs on relevant
pull requests, manual dispatch and Mondays at 05:13 UTC. A pass means every
**selected** fault was detected. This is not an exhaustive mutation score,
a proof, or a test of a production Cloudflare environment.
