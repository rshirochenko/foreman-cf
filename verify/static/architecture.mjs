import {execFileSync} from 'node:child_process';
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse} from 'acorn';

const root = fileURLToPath(new URL('../../', import.meta.url));
const parseModule = source => parse(source, {ecmaVersion: 'latest', sourceType: 'module', locations: true});
const imports = new Map([
  ['cloudflare:workers', ['WorkflowEntrypoint:WorkflowEntrypoint']],
  ['../build/wasm/foreman_cf_bg.wasm', ['default:wasmModule']],
  ['../build/wasm/foreman_cf.js', ['execute:execute', 'initSync:initSync', 'scheduled:scheduled', 'workflow:workflow']],
]);
const hostCalls = new Set([
  'initSync', 'scheduled', 'workflow', 'execute', 'JSON.parse', 'JSON.stringify',
  'AbortSignal.timeout', 'env.AI.run', 'env.RUNNER.fetch', 'env.FACTORY_RUN.createBatch',
  'fetch', 'step.do', 'response.json', 'errors.map', 'console.info', 'Error',
]);
const observer = './runtime-observer.js';
const observerExports = ['canaryPercent', 'observeRuntime', 'selectedForCanary', 'stageOrdinal'];
const observerHostCalls = new Set([
  ...observerExports, 'observe', 'Math.floor', 'due.filter', 'errors.filter',
]);
const observerCalls = new Set([
  'console.info', 'Number.isSafeInteger', 'Number', 'write', 'JSON.stringify',
  'parseInt', 'id.slice', '<regexp>.test', '<regexp>.exec', 'Error',
]);
const rejected = new Set([
  'ImportExpression', 'ExportAllDeclaration', 'NewExpression', 'ForStatement',
  'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement', 'SwitchStatement',
]);
const policy = {
  native: ['jsonschema', 'serde_yaml_ng', 'yaml-rust2', 'sha2'],
  wasm: ['wasm-bindgen', 'wasm-bindgen-futures', 'js-sys', 'web-sys'],
};
function visit(node, fn) {
  if (!node?.type) return;
  fn(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const child of value) visit(child, fn);
    else visit(value, fn);
  }
}
function callee(node) {
  if (node?.type === 'Identifier') return node.name;
  if (node?.type === 'Literal' && node.regex) return '<regexp>';
  if (node?.type === 'MemberExpression' && !node.computed) {
    return [callee(node.object), node.property.name].join('.');
  }
  return '<indirect>';
}
const at = node => 'bridge/index.js:' + node.loc.start.line;
export function bridgeProblems(source) {
  const problems = [];
  const seen = new Set();
  const ast = parseModule(source);
  const usesObserver = ast.body.some(node => node.type === 'ImportDeclaration' && node.source.value === observer);
  const exports = new Set();
  visit(ast, node => {
    if (node.type === 'ImportDeclaration') {
      const source = node.source.value;
      const signature = node.specifiers.map(s => (s.imported?.name ?? s.imported?.value
        ?? (s.type === 'ImportDefaultSpecifier' ? 'default' : '*')) + ':' + s.local.name).sort();
      const expected = source === observer ? observerExports.map(name => name + ':' + name) : imports.get(source);
      if (seen.has(source) || JSON.stringify(signature) !== JSON.stringify(expected)) {
        problems.push(at(node) + ': unexpected host import ' + source);
      }
      seen.add(source);
    }
    if (node.type === 'ExportNamedDeclaration') {
      const declaration = node.declaration;
      if (declaration?.type === 'ClassDeclaration' && declaration.id.name === 'FactoryRun'
        && declaration.superClass?.name === 'WorkflowEntrypoint') exports.add('FactoryRun');
      else problems.push(at(node) + ': only the Cloudflare WorkflowEntrypoint may be a named export');
    }
    if (node.type === 'ExportDefaultDeclaration') {
      const properties = node.declaration.properties ?? [];
      if (properties.length === 1 && !properties[0].computed && properties[0].key?.name === 'scheduled'
        && properties[0].method && properties[0].value.async) exports.add('scheduled');
      else problems.push(at(node) + ': default export must only implement the async scheduled handler');
    }
    if (rejected.has(node.type)) problems.push(at(node) + ': keep ' + node.type + ' out of the host adapter');
    if (node.type === 'CallExpression') {
      const name = callee(node.callee);
      if (!hostCalls.has(name) && !(usesObserver && observerHostCalls.has(name))) {
        problems.push(at(node) + ': unexpected host call ' + name);
      }
    }
  });
  for (const name of imports.keys()) if (!seen.has(name)) problems.push('missing host import ' + name);
  for (const name of ['FactoryRun', 'scheduled']) if (!exports.has(name)) problems.push('missing export ' + name);
  return problems;
}
export function observerProblems(source) {
  const problems = [];
  const exports = [];
  visit(parseModule(source), node => {
    const location = 'bridge/runtime-observer.js:' + node.loc.start.line + ': ';
    if (['ExportAllDeclaration', 'ExportDefaultDeclaration', 'ImportDeclaration', 'ImportExpression'].includes(node.type)) {
      problems.push(location + 'unexpected ' + node.type + ' in standalone observer helper');
    }
    if (node.type === 'ExportNamedDeclaration') {
      const declaration = node.declaration;
      if (!node.source && declaration?.type === 'FunctionDeclaration') exports.push(declaration.id.name);
      else problems.push(location + 'observer helper may only export named functions');
    }
    if (['CallExpression', 'NewExpression'].includes(node.type) && !observerCalls.has(callee(node.callee))) {
      problems.push(location + 'unexpected observer call ' + callee(node.callee));
    }
  });
  if (JSON.stringify(exports.sort()) !== JSON.stringify(observerExports)) problems.push('unexpected observer export surface');
  return problems;
}
export function dependencyProblems(native, wasm) {
  return [
    ...policy.native.flatMap(name => [
      ...(wasm.has(name) ? ['native compiler dependency in Wasm: ' + name] : []),
      ...(!native.has(name) ? ['native compiler dependency missing: ' + name] : []),
    ]),
    ...policy.wasm.flatMap(name => [
      ...(native.has(name) ? ['Wasm host dependency in native planner: ' + name] : []),
      ...(!wasm.has(name) ? ['Wasm host dependency missing: ' + name] : []),
    ]),
  ];
}
function cargoPackages(target) {
  const args = ['tree', '--locked', '-e', 'normal', '--prefix', 'none', '--format', '{p}'];
  if (target) args.push('--target', target);
  const tree = execFileSync('cargo', args, {cwd: root, encoding: 'utf8'});
  return new Set(tree.trim().split('\n').map(line => line.trim().split(/\s+/)[0]));
}
export function unusedNodePackages(pkg, sources) {
  const used = new Set();
  for (const source of sources) {
    visit(parseModule(source), node => {
      const candidate = ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration',
        'ImportExpression'].includes(node.type) ? node.source?.value : null;
      if (typeof candidate === 'string') used.add(candidate.split('/').slice(0, candidate.startsWith('@') ? 2 : 1).join('/'));
    });
  }
  // Current project scripts invoke package binaries directly; recognize complete shell words.
  for (const script of Object.values(pkg.scripts ?? {})) {
    for (const token of script.split(/[\s;&|]+/)) used.add(token);
  }
  return Object.keys({...pkg.dependencies, ...pkg.devDependencies})
    .filter(name => !used.has(name)).map(name => 'unused direct npm dependency: ' + name);
}
function sourcesUnder(dir) {
  return readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourcesUnder(path);
    return /\.(m?js)$/.test(entry.name) ? [readFileSync(path, 'utf8')] : [];
  });
}
function run() {
  const read = name => readFileSync(join(root, name), 'utf8');
  const main = parseModule('(' + read('wrangler.jsonc') + '\n)').body[0].expression.properties
    .filter(p => !p.computed && (p.key?.name ?? p.key?.value) === 'main');
  const bridge = read('bridge/index.js');
  const usesObserver = parseModule(bridge).body.some(node => node.type === 'ImportDeclaration' && node.source.value === observer);
  const problems = [
    ...(main.length === 1 && main[0].value.value === 'bridge/index.js' ? []
      : ['Wrangler must deploy bridge/index.js']),
    ...bridgeProblems(bridge),
    ...(usesObserver ? observerProblems(read('bridge/runtime-observer.js')) : []),
    ...dependencyProblems(cargoPackages(), cargoPackages('wasm32-unknown-unknown')),
    ...unusedNodePackages(JSON.parse(read('package.json')),
      [...sourcesUnder(join(root, 'bridge')), ...sourcesUnder(join(root, 'scripts'))]),
  ];
  if (problems.length) {
    process.exitCode = 1;
    for (const problem of problems) console.error(problem);
  } else console.log('Static architecture and npm dependency checks passed.');
}
if (process.argv[1] === fileURLToPath(import.meta.url)) run();
