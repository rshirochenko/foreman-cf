import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {bridgeProblems, dependencyProblems, observerProblems, unusedNodePackages} from './architecture.mjs';

const bridge = readFileSync(new URL('../../bridge/index.js', import.meta.url), 'utf8');
const native = new Set(['jsonschema', 'serde_yaml_ng', 'yaml-rust2', 'sha2']);
const wasm = new Set(['wasm-bindgen', 'wasm-bindgen-futures', 'js-sys', 'web-sys']);

test('current bridge passes with equivalent formatting and comments', () => {
  assert.deepEqual(bridgeProblems(bridge + '\n// import process from "node:process";\n'), []);
});
test('rejects npm and native imports in Cloudflare host code', () => {
  assert.ok(bridgeProblems(bridge + '\nimport x from "yaml";').some(p => p.includes('unexpected host import yaml')));
  assert.ok(bridgeProblems(bridge + '\nimport("node:fs");').some(p => p.includes('ImportExpression')));
  assert.ok(bridgeProblems(bridge.replace('initSync, scheduled', 'initSync, workflow as scheduled')).some(p => p.includes('unexpected host import')));
});
test('rejects moving loops or unapproved calls into host adapter', () => {
  assert.ok(bridgeProblems(bridge + '\nfor (const stage of stages) {}').some(p => p.includes('ForOfStatement')));
  assert.ok(bridgeProblems(bridge + '\nexternalPolicy();').some(p => p.includes('unexpected host call externalPolicy')));
});
test('rejects compiler/Wasm graph leaks in either direction', () => {
  assert.deepEqual(dependencyProblems(native, wasm), []);
  assert.deepEqual(dependencyProblems(new Set([...native, 'web-sys']), new Set([...wasm, 'serde_yaml_ng'])), [
    'native compiler dependency in Wasm: serde_yaml_ng',
    'Wasm host dependency in native planner: web-sys',
  ]);
});
test('reports unused npm packages but honors scoped imports and package CLIs', () => {
  assert.deepEqual(unusedNodePackages({
    devDependencies: {wrangler: '1', '@scope/core': '2', ghost: '3'},
    scripts: {build: 'wrangler deploy --dry-run'},
  }, ['export {x} from "@scope/core/subpath";']), ['unused direct npm dependency: ghost']);
});

test('permits only the known standalone observer helper, not transitively imported policy', () => {
  const binding = 'import {observeRuntime, canaryPercent, selectedForCanary, stageOrdinal} from "./runtime-observer.js";';
  const helper = `export function observeRuntime() {}
    export function canaryPercent() { return Number(0); }
    export function selectedForCanary() { return true; }
    export function stageOrdinal() { return 0; }`;
  assert.deepEqual(bridgeProblems((bridge.includes('from \'./runtime-observer.js\'') ? bridge : binding + '\n' + bridge) + '\nobserveRuntime();'), []);
  assert.deepEqual(observerProblems(helper), []);
  assert.ok(bridgeProblems(bridge + '\nimport {run} from "./business-policy.js";')
    .some(p => p.includes('unexpected host import')));
  assert.ok(observerProblems(helper + '\nimport "yaml";').some(p => p.includes('ImportDeclaration')));
  assert.ok(observerProblems(helper + '\nrequire("yaml");').some(p => p.includes('unexpected observer call require')));
});
