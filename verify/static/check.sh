#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
if [ ! -f verify/static/node_modules/acorn/package.json ]; then
  npm ci --ignore-scripts --prefix verify/static
fi
cargo fmt --all --check
node verify/static/architecture.mjs
node --test verify/static/architecture.test.mjs
