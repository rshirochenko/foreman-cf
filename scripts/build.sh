#!/bin/sh
set -eu
if ! command -v wasm-bindgen >/dev/null || [ "$(wasm-bindgen --version)" != "wasm-bindgen 0.2.105" ]; then
  echo "Install wasm-bindgen-cli 0.2.105 with: cargo install --locked wasm-bindgen-cli --version 0.2.105" >&2
  exit 1
fi
cargo run --locked --quiet -- build
cargo build --locked --release --lib --target wasm32-unknown-unknown --target-dir target
wasm-bindgen --target web --out-dir build/wasm --no-typescript target/wasm32-unknown-unknown/release/foreman_cf.wasm
