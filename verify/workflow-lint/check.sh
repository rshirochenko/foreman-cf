#!/bin/sh
# Validate GitHub Actions schemas and expression context before workflow jobs run.
set -eu
cd "$(dirname "$0")/../.."

version=1.7.12
# Release asset digests: https://github.com/rhysd/actionlint/releases/tag/v1.7.12
case "$(uname -s)/$(uname -m)" in
    Linux/x86_64)
        platform=linux_amd64
        digest=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8 ;;
    Linux/aarch64|Linux/arm64)
        platform=linux_arm64
        digest=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6 ;;
    Darwin/x86_64)
        platform=darwin_amd64
        digest=5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644 ;;
    Darwin/arm64)
        platform=darwin_arm64
        digest=aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f ;;
    *) echo "Unsupported actionlint platform: $(uname -sm)" >&2; exit 1 ;;
esac

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 1' HUP INT TERM

archive="actionlint_${version}_${platform}.tar.gz"
url="https://github.com/rhysd/actionlint/releases/download/v${version}/${archive}"
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --connect-timeout 10 --max-time 60 --retry 3 --output "$tmp/$archive" "$url"
if command -v sha256sum >/dev/null 2>&1; then
    (cd "$tmp"; printf '%s  %s\n' "$digest" "$archive" | sha256sum -c -)
else
    (cd "$tmp"; printf '%s  %s\n' "$digest" "$archive" | shasum -a 256 -c -)
fi
tar -xzf "$tmp/$archive" -C "$tmp" actionlint

# Do not rely on whether optional shellcheck/pyflakes tools happen to be
# installed. This gate checks workflow structure and Actions expressions.
lint() {
    "$tmp/actionlint" -no-color -shellcheck= -pyflakes= "$@"
}

# Expand both workflow suffixes while still supporting an absent suffix.
set --
for workflow in .github/workflows/*.yml .github/workflows/*.yaml; do
    [ -f "$workflow" ] && set -- "$@" "$workflow"
done
if [ "$#" -eq 0 ]; then
    echo "No GitHub Actions workflows found" >&2
    exit 1
fi
lint "$@"
printf 'Validated %s GitHub Actions workflows.\n' "$#"

if lint verify/workflow-lint/invalid-job-context.yml >"$tmp/negative.log" 2>&1; then
    echo 'Expected the invalid jobs.<job_id>.env runner context to fail.' >&2
    exit 1
fi
if ! grep -F 'context "runner" is not allowed here' "$tmp/negative.log" >/dev/null; then
    cat "$tmp/negative.log" >&2
    echo 'Negative control failed for an unexpected reason.' >&2
    exit 1
fi
echo 'Negative control: rejected runner.temp in job-level env as expected.'
