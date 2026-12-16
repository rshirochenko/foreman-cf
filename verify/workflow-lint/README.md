# Verify GitHub Actions workflows

Run from the repository root:

```sh
sh verify/workflow-lint/check.sh
```

The script downloads the pinned official actionlint 1.7.12 release into a
temporary directory, checks its SHA-256 before extracting it, and validates
every `.yml` and `.yaml` in `.github/workflows`. It supports Linux and macOS
on x86-64 and ARM64, and needs no GitHub or Cloudflare credentials.

The regression check reproduces [issue #9](https://github.com/rshirochenko/foreman-cf/issues/9):
GitHub rejected `${{ runner.temp }}` inside a job's `env` block before replay
tests could execute. The script checks that all real workflows pass and
that a separate invalid fixture fails with the specific context error.
Set per-runner paths in a step instead (for example, use `$RUNNER_TEMP`
within `run:`).

The workflow runs on pull requests and pushes that change CI configuration
or this guard. It checks Actions structure, expressions and context, not
the shell or Python programs embedded in steps. It does not execute those
programs or replace the Foreman test suites.
