#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd -- "$(dirname -- "$0")/../.." && pwd)"
: "${TLA2TOOLS_JAR:?Set TLA2TOOLS_JAR to the absolute path to the TLC tla2tools.jar}"
PYTHON="${PYTHON:-python3}"
LEAN="${LEAN:-lean}"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT

mkdir "$scratch/tla"
cp "$ROOT"/verify/formal/{Foreman.tla,*.cfg} "$scratch/tla/"
cd "$scratch/tla"
run_tlc() {
  java -XX:+UseParallelGC -cp "$TLA2TOOLS_JAR" tlc2.TLC \
    -workers 1 -metadir "$scratch/$1" -config "$1.cfg" Foreman.tla
}
run_tlc Foreman > "$scratch/Foreman.log" 2>&1 || {
  cat "$scratch/Foreman.log"
  exit 1
}
grep -E 'Model checking completed|states generated' "$scratch/Foreman.log"
expect_violation() {
  local rc=0
  run_tlc "$1" > "$scratch/$1.log" 2>&1 || rc=$?
  if [[ "$rc" == 0 ]] || ! grep -F "Error: Invariant $2 is violated." "$scratch/$1.log"; then
    cat "$scratch/$1.log"
    echo "Expected mutant $1 to violate $2 (TLC exit status $rc)" >&2
    exit 1
  fi
}
expect_violation Duplicate AtMostOneRetained
expect_violation Skip StageOrder
expect_violation ContinueFailure FailureStops

# Install the probe as a native example only in a temporary copy. Cargo
# selects and links dependencies, and the working tree is never modified.
mkdir -p "$scratch/project/examples"
cp -R "$ROOT"/{Cargo.toml,Cargo.lock,src,vendor} "$scratch/project/"
cp "$ROOT/verify/formal/trace.rs" "$scratch/project/examples/formal_trace.rs"
cargo run --quiet --locked --example formal_trace \
  --manifest-path "$scratch/project/Cargo.toml" --target-dir "$scratch/target" \
  > "$scratch/trace.jsonl"
"$PYTHON" "$ROOT/verify/formal/check_contract.py" "$scratch/trace.jsonl"
"$LEAN" --run "$ROOT/verify/formal/Minute.lean" "$scratch/trace.jsonl"
