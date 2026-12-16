# Generative scheduler verification

Run the dependency-free integration target against the locked dependency set:

```sh
cargo test --locked --test generative -- --nocapture
FOREMAN_TEST_SEED=309519067 cargo test --locked --test generative -- --nocapture
```

Each failure prints its suite, decimal seed, case number and relevant cron, timestamp
or tick. Copy its replay command, for example:

```sh
FOREMAN_TEST_SEED=20261216 FOREMAN_TEST_CASE=42 cargo test --locked --test generative cron_differential -- --nocapture
```

This suite uses an explicitly seeded, crate-independent generator, not a
coverage-guided fuzzer. Per seed it checks 1,024 generated expressions at seven
UTC timestamps each, 384 bounded malformed expressions, and 128 generated
sequences of 32 scheduler deliveries. The generator scores a structured cron
expression directly with predicates and calculates the UTC date using civil
calendar arithmetic, independently of the production bitfields and chrono
conversion. It treats a field beginning with '*' (including a wildcard step)
as unrestricted when selecting day-of-week/day-of-month AND versus OR. This is a
differential oracle for Foreman's documented numeric UTC subset, not general
POSIX, Quartz, or Cloudflare cron compatibility. Handwritten checks exercise
the advertised aliases, Sunday 0/7, calendar boundaries and out-of-range times.

The sequence model checks invocation identity, ordering and the latest tick's
selection across gaps, duplicate minutes and out-of-order deliveries. It checks
the ability to deduplicate using stable IDs, not remote Workflow retention or
exactly-once execution. The sample CLI test invokes 'plan' against public factory
YAML. CI runs two fixed seeds. This suite never calls a live Cloudflare service.
