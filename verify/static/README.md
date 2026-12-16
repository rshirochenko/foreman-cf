# Static architecture and agent feedback

Run `sh verify/static/check.sh` from a checkout for fast feedback. The
first run installs the pinned, isolated AST parser and may populate Cargo's
cache. It does not compile Rust, deploy, or require Cloudflare credentials.

## Ownership

| Boundary | Owns | Must not own |
| --- | --- | --- |
| Native compiler and planner (`src/main.rs`, `src/compiler.rs`) | Factory schema/Markdown/YAML loading, validation, compilation and local planning | Cloudflare host calls |
| Shared policy (`src/calendar.rs`, `src/runtime.rs`) | Schedule/instance IDs, workflow stages and output contracts | Filesystem/config parsing, generated JS or host bindings |
| Deployed Wasm (`src/wasm.rs`) | Manifest and Rust policy; executor selection, request policy and host ABI | Native parsing dependencies or filesystem access |
| Cloudflare host (`bridge/index.js`) | Wrangler entry point; host calls, durable-step options, JSON/HTTP plumbing, logging and rollout cohort filtering | Factory loading, calendar decisions, stage branching or a second executor policy |

The AST check guards the Wrangler entry point, the bridge's known imports,
exports and call surface. The optional standalone runtime observer is an
explicitly named helper with a checked export and call surface of its own:
it may count and filter already-due jobs for canary rollout, but may not
import other dependencies or own schedule/booking semantics. Comments and
formatting don't affect the checks. Cargo
checks the resolved normal dependency graph in both targets, not just the
text of Cargo.toml. Clippy fails on warnings (including compiler-detectable
dead code) on native and Wasm. Cargo-machete reports likely unused declared
Rust dependencies; the npm check covers imports in bridge/scripts and
CLI names in package scripts. These checks are intentionally conservative:
they do not prove Rust or JS semantics or detect every reachable/dead path.
Review changes to allowlists, legitimate side-effect imports, unreferenced
public APIs, and alternate ways to call package binaries rather than
blindly suppressing reports.

## Repeatable change review

1. Read the upstream spec and existing boundary before editing. Keep a
   change on the owning side; explain any new dependency or host operation.
2. Add a deterministic positive test and negative control. Run the fast
   check and the affected Rust tests. For scheduling/runtime changes, run
   `npm ci && npm run smoke` with the documented local tools and fake runner;
   do not invoke the live deploy entry point to verify a change.
3. Give the reviewer exact commands, pass/fail output and what remains
   untested. For every failed check, propose the smallest source fix before
   proposing an exception. A human reviews spec interpretation and whether a
   new bridge API, feature flag, allowlist exception, or rule change is
   justified. Never rubber-stamp an automated recommendation.

The agent evaluation is repeatable without LLM calls: the Node test suite
must accept the unmodified bridge and formatting/comments, and reject
native/third-party imports, an import alias swap, dynamic imports, stage
loops, unexpected calls, dependency leaks in either direction a helper importing third-party code, and a newly
unused npm dependency. A reviewer can rerun these controls with
`node --test verify/static/architecture.test.mjs`. For a new migration, use
an AST codemod only if it is a real repeated syntactic rewrite, and include
a before/after fixture and an idempotence test. There is no migration in
this change: the existing bridge already has the desired architecture.
