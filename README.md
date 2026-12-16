# foreman-cf

Run scheduled [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) jobs
on Cloudflare with a Rust Worker compiled to WebAssembly. No always-on VM, desktop session, chatbot scheduler or GitHub
Actions timer. Define a task in a factory directory, deploy, then close your laptop.

**Rust port · schedule-first subset of Open Factory Spec v0.2.0 · independent of Warp.**
The default executor generates text using Workers AI. To take actions, connect
a private Worker or your own authenticated runner. This project is an
orchestrator, not a coding sandbox.

```text
factory.yaml + worker.md + automation.md
       │  npm run build: schema + references + capability checks
       ▼
one Cloudflare Cron Trigger ── every minute UTC ──► due schedules only
                                                        │
                                               Cloudflare Workflows
                                               draft → review → result
                                                        │
                                       Workers AI | service binding | HTTPS
```

## Try it without a Cloudflare account

Use [stable Rust](https://rustup.rs/) and Node.js 24 with npm. Run in the repository root.

```sh
rustup target add wasm32-unknown-unknown
cargo install --locked wasm-bindgen-cli --version 0.2.105
```

The compiler and planner are native Rust and require no Node packages. The Worker
uses Rust/Wasm for cron matching, request construction, orchestration, validation
and executor selection. The small JavaScript host adapter registers Cloudflare's
`WorkflowEntrypoint`, wires durable-step callbacks and binds networking APIs. Node
is used for Wrangler’s deployment tooling and the Miniflare smoke test only.

```sh
npm ci
cargo run --locked -- plan 2026-12-16T00:00:00Z
npm run plan -- 2026-12-16T00:00:00Z
npm test
npm run smoke
```

Either plan command prints the matching instance ID and stages without running
them. The included [daily exercise](examples/daily) runs at **00:00 UTC on
weekdays**. The foreman drafts an example and the editor revises it. Change
the timestamp to 00:01 for an empty plan. The smoke test bundles the real
Worker with Wrangler's dry run and exercises its real Rust/Wasm scheduled handler and Workflow
locally in Miniflare with a fake runner. No AI requests, deployments or secrets.

## Deploy a factory

1. Sign in with `npx wrangler login`. For automation, keep Cloudflare credentials
   in your trusted deployment environment, never in this repository.
2. To deploy the public example, run `npm run deploy`. For your own factories,
   use the commands below **instead**. Check the Wrangler Worker and Workflow
   names first; change them if another project uses them.
3. Inspect instances under Cloudflare **Workers & Pages → Workflows →
   foreman-cf-run**. The final step's text is in the Workflow output.
   No automatic delivery to third parties. For a known time, use the ID from
   `npm run plan` to find a particular run. Cron changes may take several minutes
   to propagate.

```sh
# POSIX shell: keep private factories in a separate, ignored directory.
mkdir -p factories
cp -R examples/daily factories/my-factory
export FACTORIES_DIR=./factories
# Edit the copy, then:
npm run plan -- 2026-12-16T00:00:00Z
npm run check
npm run deploy
```

The directory contains one subdirectory per factory. The default is `examples/`.
Keep `FACTORIES_DIR` set for each build or deploy. To pause an automation,
set `enabled: false` in its frontmatter and **redeploy**. To stop the minute
tick too, set `triggers.crons` to `[]` in `wrangler.jsonc` and redeploy.
Already-started Workflows can be managed separately. No polling of GitHub:
a changed file takes effect only after deployment. The build generates the local manifest and bytecode in ignored directories; the deployment includes only the generated Worker code and its Wasm module. Use the npm scripts to avoid
deploying stale generated files. CI tests only; it never deploys.

## Author a schedule

```text
my-factory/
  factory.yaml
  workers/foreman/worker.md
  workers/editor/worker.md
  automations/digest/automation.md
  stages/review.md
```

The trigger is in [automation.md](examples/daily/automations/digest/automation.md)
frontmatter, **not** a made-up `schedule` key in
[factory.yaml](examples/daily/factory.yaml). For example:

```md
---
stage: draft
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      name: morning
      cron: "0 0 * * 1-5"
---
Prepare a backend engineering exercise about reliability or latency.
```

Set `stage` to enter a blueprint there and follow unconditional `to` edges
until `end`. To invoke a worker directly, replace `stage: draft` with
`worker: editor`, or omit both keys for one foreman call. The Markdown body
is the task; the worker body is its system prompt. Direct calls inherit
`workerDefaults.model` → worker → automation. Stage calls use their worker's
resolved model. Each stage receives the task, stage instructions and previous
stage's text, not the full history. Execution is a sequence of independent
text calls, not Warp's native parent/child sessions.

## Executors and trust

Choose **one** `vars.EXECUTOR` in `wrangler.jsonc`; keep the file valid JSON
for the bundled smoke test. The base configuration uses `workers-ai` with an
AI binding and [Gemma 4](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/).
Change `workerDefaults.model` to another compatible chat model if desired.
Check model availability and billing for your account. The AI adapter sends
`messages` and `max_completion_tokens: 512`, and accepts chat choices or
a legacy text response. It cannot access your repos, invoke tools or send mail.

For a **private Cloudflare Worker** replace `vars` and `ai` with these fields:

```json
"vars": {"EXECUTOR": "service"},
"services": [{"binding": "RUNNER", "service": "my-private-runner"}]
```

The binding receives a POST to `/run`. For a trusted **external HTTPS runner**,
replace those fields with `"vars": {"EXECUTOR": "https", "RUNNER_URL": "https://your-runner.example/run"}`
and set `npx wrangler secret put RUNNER_TOKEN` before enabling schedules.
The endpoint is operator-controlled, never read from a factory. Requests use
Bearer authentication, disallow redirects and time out after 90 seconds.

Both runners receive JSON like this and must return `{"output":"text"}`:

```json
{
  "factory":"daily", "automation":"digest", "schedule":"morning",
  "scheduledAt":"2026-12-16T00:00:00.000Z",
  "stage":"draft", "worker":"foreman", "model":"@cf/google/gemma-4-26b-a4b-it",
  "idempotencyKey":"7184d31982a296220ed0bf9b-29956320:0",
  "messages":[{"role":"system","content":"..."},{"role":"user","content":"..."}]
}
```

**Deduplicate the `Idempotency-Key` header before side effects.** Step retries
can repeat requests. Scope runners to a deployment and enforce a capability
allowlist in the runner, not in a prompt. Treat all input and generated text as
untrusted; do not execute it as shell commands. Review changes before deploying.
Factory prompts are embedded in the compiled manifest, Wasm bundle and Workflow state and are sent to
the chosen executor; never put credentials in them. The Rust port preserves the previous scheduler’s Workflow instance IDs for the same factory paths and scheduled minutes. No public fetch handler,
HTTP route or preview URL is configured.

## Boundaries and costs

- Build-time validation uses [upstream schemas](vendor/warp) and rejects
  unsupported resources and fields rather than ignoring them. Exactly one
  foreman, `repositories: []`, model shorthand only. A single `factory.yml`
  alias is allowed locally. No hooks, human gates, skills, imported components,
  nested/conditional graphs, non-schedule triggers, filters, tool declarations,
  repo checkout or runner provisioning. Use simple stage slugs and
  `stages/<slug>.md` for file prompts; symlinked resources, duplicate YAML keys and YAML aliases are rejected.
- UTC five-field numeric cron supports lists, ranges, wildcard/range steps,
  Sunday 0 or 7, and hourly/daily/midnight/weekly/monthly/yearly/annually
  descriptors prefixed with @. Restricted day-of-month and day-of-week use OR.
  No @every, named days, seconds or local-time conversion.
- At most 10 enabled schedules per deployment, 16 stages per run, 24 KiB of
  compiled input per run, and 16,000 characters per output. Steps have a
  two-minute timeout with up to two exponential retries. Concurrent runs can
  overlap. Workflow IDs hash factory directory, automation and schedule name,
  then append the UTC minute. Duplicate delivery is suppressed during Workflow
  retention only. A truly missed tick is not backfilled. This is not an uptime SLA.
- Designed for small **Workers Free** workloads: 1,440 ticks/day plus matching
  Workflow invocations, no idle VM, KV or D1. Free CPU budgets are tight
  (10 ms per tick and per Workflow step); test your real load, especially when the Wasm module starts cold. Free Workflow
  state and logs are retained for three days. Workers AI has a separate shared
  allocation of 10,000 neurons/day; model choice, input length, retries and
  any external executor affect cost. Free limits may stop runs; paid plans
  can incur usage charges. Confirm current [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
  [Workflow limits](https://developers.cloudflare.com/workflows/reference/limits/),
  [Workflow pricing](https://developers.cloudflare.com/workflows/reference/pricing/) and
  [AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/).

[Contributions](CONTRIBUTING.md) welcome. [MIT](LICENSE); schemas under [Warp's MIT license](vendor/warp/LICENSE).
