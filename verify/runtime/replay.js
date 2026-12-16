// Local workerd only. It uses the default public example manifest and a single fake runner.
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {Miniflare, convertV4MiniflareOptions} from 'miniflare';
import {canaryPercent, observeRuntime, selectedForCanary} from '../../bridge/runtime-observer.js';

const fixture = new URL('./digest-trace.json', import.meta.url);
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
const bundle = readFileSync('dist/index.js', 'utf8');
const wasmPath = /from ["']\.\/([^"']+\.wasm)["']/.exec(bundle)?.[1];
assert.ok(wasmPath, 'Build the Wrangler dry-run bundle first.');
const tick = Date.parse('2026-12-16T00:00:00.000Z');
const expectedId = '7184d31982a296220ed0bf9b-29956320';

const unitLogs = [];
observeRuntime(undefined, line => unitLogs.push(line))('never');
observeRuntime('true', line => unitLogs.push(JSON.parse(line)))('stage.attempt.failed', {
  run: 'https://credentials.example/secret', stage: 0, messages: ['PROMPT_MARKER'],
  error: 'ERROR_MARKER', output: 'OUTPUT_MARKER', runnerToken: 'TOKEN_MARKER',
});
assert.deepEqual(unitLogs, [{schema: 1, system: 'foreman', event: 'stage.attempt.failed', stage: 0}]);
assert.equal(canaryPercent(undefined), 100);
assert.throws(() => canaryPercent('25%'));
assert.throws(() => canaryPercent('025'));
assert.equal(selectedForCanary(expectedId, 0), false);
assert.equal(selectedForCanary(expectedId, 100), true);
const cohort = parseInt(expectedId.slice(0, 8), 16) % 100;
assert.equal(selectedForCanary(expectedId, cohort), false);
assert.equal(selectedForCanary(expectedId, cohort + 1), true);
assert.equal(selectedForCanary(expectedId.replace(/-\d+$/, '-29957760'), cohort + 1), true);

const logs = [];
async function runLocal(percent, assertRuns = false) {
  const calls = [];
  const trace = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: config.name,
    modulesRoot: 'dist',
    modules: [
      {type: 'ESModule', path: 'dist/index.js', contents: bundle},
      {type: 'CompiledWasm', path: 'dist/' + wasmPath, contents: readFileSync('dist/' + wasmPath)},
    ],
    compatibilityDate: config.compatibility_date,
    handleStructuredLogs: ({message}) => {
      if (message.startsWith('{"schema":1,"system":"foreman",')) logs.push(JSON.parse(message));
    },
    outboundService: async () => { throw new Error("Unexpected outbound network request"); },
    bindings: {EXECUTOR: 'service', FOREMAN_RUNTIME_EVENTS: 'true', RUNNER_TOKEN: 'TOKEN_MARKER',
      FOREMAN_CANARY_PERCENT: percent},
    workflows: Object.fromEntries(config.workflows.map(({binding, name, class_name}) =>
      [binding, {name, className: class_name}])),
    serviceBindings: {
      RUNNER: async request => {
        const body = await request.json();
        // Capture only metadata. Failures and output are local synthetic data.
        assert.equal(request.headers.get('Authorization'), null);
        assert.equal(request.headers.get('Idempotency-Key'), body.idempotencyKey);
        assert.equal(new URL(request.url).href, 'https://runner.internal/run');
        assert.equal(body.scheduledAt, new Date(tick).toISOString());
        const attempt = calls.filter(call => call.stage === body.stage).length + 1;
        const result = body.stage === 'review' && attempt === 1 ? 'retry' : 'success';
        calls.push({stage: body.stage, attempt, idempotencyKey: body.idempotencyKey, result});
        if (body.stage === 'review') {
          assert.match(body.messages[1].content, /OUTPUT_MARKER draft/);
        }
        return result === 'retry' ? new Response('ERROR_MARKER', {status: 503})
          : Response.json({output: 'OUTPUT_MARKER ' + body.stage});
      },
    },
  }));
  try {
    const worker = await mf.getWorker();
    const trigger = value => worker.scheduled({scheduledTime: value, cron: '* * * * *'});
    if (!assertRuns) {
      await trigger(tick);
      assert.deepEqual(calls, []);
      return;
    }
    await trigger(tick - 60000);
    assert.deepEqual(calls, []);
    trace.push({event: 'cron.noop'});
    await trigger(tick);
    trace.push({event: 'cron.due'});
    const {FACTORY_RUN} = await mf.getBindings();
    const instance = await FACTORY_RUN.get(expectedId);
    let result;
    for (let i = 0; i < 220; i++) {
      result = await instance.status();
      if (['complete', 'errored', 'terminated'].includes(result.status)) break;
      await sleep(250);
    }
    assert.equal(result.status, 'complete', JSON.stringify(result));
    assert.equal(result.output.output, 'OUTPUT_MARKER review');
    assert.deepEqual(calls.map(c => [c.stage, c.attempt, c.result]), [
      ['draft', 1, 'success'], ['review', 1, 'retry'], ['review', 2, 'success'],
    ]);
    assert.deepEqual(calls.map(c => c.idempotencyKey), [
      expectedId + ':0', expectedId + ':1', expectedId + ':1',
    ]);
    trace.push(...calls.map(call => ({event: 'runner.attempt', ...call})), {event: 'workflow.complete'});
    await trigger(tick);
    // A second workflow invocation would schedule another runner call.
    assert.equal((await instance.status()).status, 'complete');
    assert.equal(calls.length, 3);
    trace.push({event: 'cron.duplicate'});
    return trace;
  } finally {
    await mf.dispose();
  }
}

const trace = await runLocal(String(cohort + 1), true);
await runLocal('0');
for (const event of logs) {
  assert.doesNotMatch(JSON.stringify(event), /MARKER|runner\.internal|\/run/);
}
// Workerd timing can reorder tick and workflow logs after dispatch, so compare their
// projections separately; runner-stage ordering and per-event fields remain exact.
const tickEvents = logs.filter(event => event.event === 'tick.completed').map(({due, selected, created, duplicates, failed}) =>
  ({due, selected, created, duplicates, failed}));
assert.deepEqual(tickEvents, [
  {due: 0, selected: 0, created: 0, duplicates: 0, failed: 0},
  {due: 1, selected: 1, created: 1, duplicates: 0, failed: 0},
  {due: 1, selected: 1, created: 0, duplicates: 1, failed: 0},
  {due: 1, selected: 0, created: 0, duplicates: 0, failed: 0},
]);
const workEvents = logs.filter(event => /^(stage|run)\./.test(event.event)).map(({event, run, stage}) =>
  ({event, run, ...(stage === undefined ? {} : {stage})}));
assert.deepEqual(workEvents.map(event => [event.event, event.stage ?? null]), [
  ['stage.attempt.started', 0], ['stage.attempt.succeeded', 0],
  ['stage.attempt.started', 1], ['stage.attempt.failed', 1],
  ['stage.attempt.started', 1], ['stage.attempt.succeeded', 1],
  ['run.completed', null],
]);
assert.ok(workEvents.every(event => event.run === expectedId));
const observed = {schema: 1, traces: trace, ticks: tickEvents, work: workEvents};
if (process.argv[2] === '--record') {
  writeFileSync(fixture, JSON.stringify(observed, null, 2) + '\n');
} else {
  assert.equal(process.argv.length, 2, 'Usage: replay.js [--record]');
  assert.deepEqual(observed, JSON.parse(readFileSync(fixture, 'utf8')));
}
console.log('Foreman runtime trace: no-op, canary admission/skip, failure/retry, complete, and duplicate verified.');
