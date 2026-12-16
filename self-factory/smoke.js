import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Miniflare, convertV4MiniflareOptions} from 'miniflare';
import {apiFixture, HEAD} from './fixture.js';

const config = JSON.parse(readFileSync('self-factory/wrangler.coordinator.jsonc', 'utf8'));
const audit = JSON.parse(readFileSync('self-factory/wrangler.audit.jsonc', 'utf8'));
const jobs = JSON.parse(readFileSync('build/manifest.json', 'utf8'));
assert.deepEqual(jobs.map((job) => job.run.automation).sort(),
  ['daily-report', 'issue-sweep', 'main-ci', 'watchdog']);

const coordinatorDir = resolve('dist/self/coordinator');
const coordinator = resolve(coordinatorDir, 'index.js');
const bundle = readFileSync(coordinator, 'utf8');
const wasm = /from ["']\.\/([^/"']+\.wasm)["']/.exec(bundle)?.[1];
assert.ok(wasm, 'No Wasm module found in coordinator dry-run output');
const wasmPath = resolve(coordinatorDir, wasm);
const auditDir = resolve('dist/self/audit');
const auditJs = resolve(auditDir, 'audit.js');
const seen = [];
const fake = apiFixture((request) => seen.push(request.url));

const mf = new Miniflare(convertV4MiniflareOptions({
  workers: [{
    name: config.name,
    modulesRoot: coordinatorDir,
    modules: [
      {type: 'ESModule', path: coordinator, contents: bundle},
      {type: 'CompiledWasm', path: wasmPath, contents: readFileSync(wasmPath)},
    ],
    compatibilityDate: config.compatibility_date,
    bindings: config.vars,
    workflows: Object.fromEntries(config.workflows.map(({binding, name, class_name}) =>
      [binding, {name, className: class_name}])),
    serviceBindings: Object.fromEntries(config.services.map(({binding, service}) =>
      [binding, service])),
    outboundService: () => { throw Error('Coordinator must use the bound service'); },
  }, {
    name: audit.name,
    modulesRoot: auditDir,
    modules: [{type: 'ESModule', path: auditJs, contents: readFileSync(auditJs, 'utf8')}],
    compatibilityDate: audit.compatibility_date,
    outboundService: fake,
  }],
}));

try {
  const cf = await mf.getWorker(config.name);
  const {FACTORY_RUN} = await mf.getBindings(config.name);
  async function get(automation, time) {
    const job = jobs.find((entry) => entry.run.automation === automation);
    const id = job.key + '-' + Math.floor(Date.parse(time) / 60_000);
    const instance = await FACTORY_RUN.get(id);
    const deadline = Date.now() + 12_000;
    let last;
    while (Date.now() < deadline) {
      last = await instance.status();
      if (last.status === 'complete') {
        const result = JSON.parse(last.output.output);
        assert.equal(result.automation, automation);
        assert.equal(result.scheduledAt, new Date(time).toISOString());
        return result.result;
      }
      assert.notEqual(last.status, 'errored', JSON.stringify(last));
      await sleep(50);
    }
    assert.fail('Workflow did not complete: ' + JSON.stringify(last));
  }
  const fire = (time) => cf.scheduled({scheduledTime: Date.parse(time), cron: '* * * * *'});

  const idle = '2026-12-16T01:05:00Z';
  await fire(idle);
  assert.equal(seen.length, 0, 'optional health should stay disabled');
  const sweepTime = '2026-12-16T01:00:00Z';
  await fire(sweepTime);
  const sweep = await get('issue-sweep', sweepTime);
  assert.deepEqual(sweep.humanReviewCandidates, [8, 1], JSON.stringify({sweep, seen}));
  assert.equal((await get('main-ci', sweepTime)).failed, true);

  const watchTime = '2026-12-16T01:39:00Z';
  await fire(watchTime);
  assert.deepEqual((await get('watchdog', watchTime)).pulls.inactiveAtLeast60m, [20]);

  const reportTime = '2026-12-16T02:00:00Z';
  await fire(reportTime);
  const daily = await get('daily-report', reportTime);
  assert.equal(daily.main.head, HEAD);
  assert.equal(daily.commits.mainCommits, 1);
  assert.equal((await get('main-ci', reportTime)).run, 103);

  const calls = seen.length;
  assert.ok(calls > 0);
  await fire(reportTime);
  assert.equal(seen.length, calls, 'duplicate schedule should not run audits again');
  console.log('Self-factory passed: private service binding, issue sweep, exact-main CI, watchdog, daily report, duplicate suppression; telemetry disabled.');
} finally {
  await mf.dispose();
}
