# Runtime verification

The replay exercises the bundled Worker and Rust/Wasm using local workerd's
Cron and Workflow entry points. It uses the public example factory, a fake
Workflow runner binding, and no Cloudflare account, real AI, real runner or
production data. Worker-initiated outbound networking is disabled in the
harness. Miniflare Workflow state is temporary.

With the Rust/Wasm and Node prerequisites from the root README:

```sh
npm ci
npm run build
WRANGLER_SEND_METRICS=false npx --no-install wrangler deploy --dry-run --outdir dist
node verify/runtime/replay.js
```

This is an execution replay, not a static model: the fixture supplies an
immutable synthetic timeline and a fake stage result. The local test observes a
no-op tick, a due tick, a successful draft, a failed review, successful review
retry with the same idempotency key, and a repeated tick that creates no second
Workflow instance. A second local run verifies a canary skip. The test compares
both runner observations and normalized structured events to the checked
fixture. It checks the original draft appears in retry context; no prompts or
stage outputs are kept in the fixture. To intentionally update the fixture, run
`node verify/runtime/replay.js --record`, review the diff, and rerun in normal
mode. This does not replay production traces or inspect private records.

## Flags (unset by default)

Configure these as Worker variable **strings**:

- `FOREMAN_RUNTIME_EVENTS="true"`: emits versioned JSON logs with safe
  metadata only. Tick events include UTC minute, due, selected, created,
  duplicate and failed counts. Workflow events include the opaque deterministic
  run ID and, for attempt events, the numeric stage index. No prompts, outputs,
  runner URL/headers/secrets, model names, or arbitrary exceptions are added
  to these events. Templates, runner telemetry and platform error logging are
  separate and need their usual production review. Attempt events are
  best-effort diagnostics, not a durable audit trail or an exactly-once receipt.
- `FOREMAN_CANARY_PERCENT="0" .. "100"`: selects a deterministic cohort
  of **logical schedules**, not a target traffic share. IDs are hashed by the
  scheduler, and the Worker uses the stable job prefix (not the minute).
  `0` stages no new jobs; `100` or unset admits all due jobs. Invalid values
  fail closed before batch dispatch. A skipped occurrence is not queued and
  will not be backfilled. The public example is bucket 1, so 1% skips it and 2%
  admits it, irrespective of the day.

Canary is an admission gate, not a dual-run/shadow mechanism. Keep exactly one
Cron owner for each real factory, with the same Workflow binding and stable IDs
across rollouts. Do not copy a production schedule into a second Worker or
Workflow namespace to compare versions. A manual parallel dry-run should use
synthetic inputs and an isolated fake runner instead. After a canary, widen the
cohort or unset the flag; reducing it does not cancel Workflows already created.
The flag can intentionally miss schedule occurrences, so enable it only for a
cohort with an approved skip policy. Existing runner idempotency is still needed
for external effects after ambiguous delivery or retry.

CI and local workerd do not confirm real Cron delivery, Cloudflare log retention,
or production Workflow retry/retention limits. Deployment and real alert routes
require operator configuration. On an approved deployed Worker, compare
tick counts between due and admitted schedules, and monitor terminal failures
or persistent missed occurrences; do not assume a local retry proves a remote
side effect ran exactly once.
