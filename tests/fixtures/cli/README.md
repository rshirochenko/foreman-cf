# Foreman CLI goldens

`factories/studio` is a synthetic Open Factory Spec 0.2.0 input. It covers two
named schedules due in the same minute, an unnamed direct worker run, Sunday
as day 7, a disabled automation, and a file-based second stage. The expected
plans also cover the seconds immediately before and after the configured minute.

Run `cargo test --locked --test cli_golden`. To investigate a golden mismatch,
run this from the repository root and substitute a timestamp from
`plan-golden.json`:

```sh
FACTORIES_DIR=tests/fixtures/cli/factories cargo run --locked -- plan 2026-12-16T08:30:59.999Z
```

The test parses JSON so output formatting does not matter. Review any
snapshot change carefully: instance IDs are an operational deduplication
contract and separate named schedules must have distinct identities.
