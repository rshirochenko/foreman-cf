# Contributing

Install Rust and Node.js using the README, then run `cargo fmt --all --check`,
`cargo clippy --locked --all-targets -- -D warnings`, `npm test` and `npm run smoke`.
The smoke test uses a fake private runner and needs no cloud credentials.

When adding a factory feature, link to its upstream schema or spec section,
include a runnable fixture, add a failure case and update the compatibility notes.
Never silently skip execution controls such as human gates or network policies.
Keep real prompts, credentials and account-specific configuration out of issues,
example factories, bundles and fixtures. Report sensitive security issues
privately to a maintainer.

For fast architecture and dependency feedback, run `sh verify/static/check.sh`.
See [Static architecture and agent feedback](verify/static/README.md) for
boundary ownership, regression controls and review expectations.

When changing GitHub Actions, run `sh verify/workflow-lint/check.sh` first.
See the [workflow validation guide](verify/workflow-lint/README.md).
