# Contributing

Start with Node.js 24, then run `npm ci`, `npm test` and `npm run smoke`.
The smoke test must use a fake executor and must not require cloud credentials.

When adding a factory feature, link to its upstream schema or spec section, include
a runnable fixture, add a failure case and update the compatibility notes.
Never silently skip execution controls such as human gates or network policies.
Please keep real prompts, credentials and account-specific configuration out of
issues, example factories, bundles and fixtures. Report security issues privately
to a maintainer rather than including secrets in a public issue.
