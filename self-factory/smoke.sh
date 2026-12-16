#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export FACTORIES_DIR=self-factory/factories
npm run build
npx --no-install wrangler deploy --config self-factory/wrangler.audit.jsonc --dry-run --outdir "$PWD/dist/self/audit"
npx --no-install wrangler deploy --config self-factory/wrangler.coordinator.jsonc --dry-run --outdir "$PWD/dist/self/coordinator"
node self-factory/smoke.js
