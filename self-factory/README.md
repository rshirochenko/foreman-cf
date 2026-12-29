# Foreman runs its own repository checks

This optional Open Factory Spec 0.2.0 factory monitors public metadata for
`rshirochenko/foreman-cf` only. The Rust scheduler invokes an isolated
Cloudflare service Worker. A hard-coded adapter maps known automation names to
read-only requests and ignores the text in submitted prompts, issues, comments
and source URLs. The adapter never starts Codex, calls an AI model, applies
patches, posts comments, assigns issues, merges PRs, deploys changes or sends
messages. Reports appear as JSON text in Cloudflare Workflows run output.

| Automation | Bangkok time | What it reports |
| -- | -- | -- |
| `issue-sweep` | Every 2h on even local hours | Candidate issue numbers, known same-repo PR references and unknowns. Assigned issues and labels `no-auto` or `agent-in-progress` are excluded. |
| `main-ci` | Every 30 min | Push CI state for the current `main` SHA, including failures, or no matching run. Polling is a compatibility fallback, not an event subscription. |
| `cloudflare-health` | Hourly at :05, disabled by default | Counts of coordinator invocations and errors for the prior hour. No raw logs or request data. |
| `watchdog` | Hourly at :39 | Open PRs inactive for 60 minutes and eligible unassigned issues at least 3 hours old and inactive for 3 hours, latest main CI and optional prior-hour coordinator counts. |
| `daily-report` | 09:00 daily | Sampled 24h counts of main commits, opening/merging PRs, opening/closing issues, and current main CI. No inferred work time or private data. |

The [factory directory](factories/foreman-cf) contains the schedules. GitHub
responses are bounded to 25 records per query; issue sweeps also check the first
five candidate timelines. Within the issue sample, the lowest valid
`queue:N` label takes priority, followed by `bug`/`finding`, then oldest
creation time. The watchdog measures inactivity only, not CI failure, review
readiness or mergeability. A partial or inaccessible timeline is marked unknown.
A same-repo cross-reference is used conservatively to withhold an issue from the
candidate list, even if it isn't a PR that would automatically close the issue.
Absence of a sampled reference is **not proof** of absence. List truncation,
sampling and out-of-scope associations can cause undercounts. For example an
item updated after the reporting window can affect page ordering; the daily
report measures the visible sample, not every repository event. API failures
are recorded as unavailable, not zero. Repeated CI failure is visible in
Workflow history but does not generate duplicate notifications because no
notifications are sent.

## Verify locally

Run from the repository root after following [the main build setup](../README.md).

```sh
npm ci
node --test self-factory/audit.test.js
FACTORIES_DIR=self-factory/factories npm run plan -- 2026-12-16T02:00:00Z
sh self-factory/smoke.sh
```

The smoke test compiles the real Rust/Wasm coordinator and both Wrangler
bundles in dry-run mode. It runs through a private service binding in workerd
against synthetic API responses, not GitHub or Cloudflare production telemetry.
The audit Worker also has unit tests for requested scopes and failure handling.

## Deploy the separate self profile

The default `npm run deploy` still builds the project's example. To enable this
profile instead, sign in to the intended Cloudflare account with
`npx wrangler login` and verify it with `npx wrangler whoami`. Deploy the
private service Worker before the coordinator:

```sh
npx wrangler deploy --config self-factory/wrangler.audit.jsonc
FACTORIES_DIR=self-factory/factories npm run build
npx wrangler deploy --config self-factory/wrangler.coordinator.jsonc
```

This creates `foreman-cf-self-audit` (private service, no public route) and
`foreman-cf-self` (cron and `foreman-cf-self-run` Workflow binding). It does
not replace or alter an existing `foreman-cf` Worker. If migrating equivalent
existing automation, identify its actual Worker and stop its duplicate schedule
before turning this profile on. Do not copy settings or tokens from other
projects. Run `sh self-factory/smoke.sh` before a release; it replaces only the
local generated bundle, so rebuild with the intended factories before deploying.

Anonymous GitHub reads are supported but rate limited. Optionally set
`GITHUB_READ_TOKEN` on the private audit Worker via
`npx wrangler secret put GITHUB_READ_TOKEN --config self-factory/wrangler.audit.jsonc`.
Use a fine-grained token scoped to this repo only, with read-only Actions,
Contents, Issues, Pull requests and Metadata access. Before each GitHub report,
verify that the fixed repository is public (exact name, `private: false`, and
`visibility: public`). When the optional token is set, the visibility check and
subsequent reads use its authenticated quota; a failed check stops all other
reads and never falls back to anonymous access. The token cannot authorize
processing a private or mismatched repository. The Worker uses GET only
on GitHub's API, never follows redirects, never fetches source URLs and never
reads repository contents or job logs.

To activate Cloudflare health, use a new token scoped to the intended account
with **Account Analytics: Read** only. Set `CF_ANALYTICS_ACCOUNT_ID` and
`CF_ANALYTICS_READ_TOKEN` via Wrangler secrets on the private audit Worker.
Then remove `enabled: false` in
[the health automation](factories/foreman-cf/automations/cloudflare-health/automation.md),
rebuild the self profile and redeploy its coordinator. The adapter queries the
[documented invocation aggregate](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/observability/#graphql-analytics-api)
for the fixed coordinator `foreman-cf-self` using read-only GraphQL. It never
downloads logs, queries other Workers or exposes the account ID in a report.
The watchdog also shows this summary once configured. These counts are a health
signal, not proof that every schedule ran, nor a direct count of audit Worker
failures.

## First-deployment verification (manual)

No first-deploy automation is enabled. In **Workers & Pages → Workflows →
foreman-cf-self-run**, find a run at an expected UTC time using
`FACTORIES_DIR=self-factory/factories npm run plan -- <UTC timestamp>`.
Check that the matching instance completed and its output contains the intended
repository and automation. An output with `state: unavailable` or
`not_configured` is not evidence of a healthy source. Distinguish missing
schedules from API errors and verify any existing cron ownership before switching
it off. Do not treat successful local tests as live deployment verification.

## Resource use

The coordinator receives 1,440 cron ticks/day. The enabled schedules create
about 85 runs/day (109 with hourly health enabled), one step per run and one
parallel or sequential set of bounded reads. There are no model calls and no
database. Check current [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
and [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/).
This targets small free-tier workloads; token limits, CF quotas, sampling, source
outages and Workflows retention still apply. Reports age out with the platform's
retention, and truly missed cron ticks are not backfilled.
