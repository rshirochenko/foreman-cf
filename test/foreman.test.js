import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {compile} from '../scripts/factory.js';
import {cron, matches, due, dispatch} from '../src/schedule.js';
import {execute, runFactory} from '../src/runtime.js';

const tick = Date.parse('2026-12-16T00:00:00Z');
const jobs = compile('examples');
const [instance] = due(jobs, tick);
const automation = 'automations/digest/automation.md';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'foreman-'));
  t.after(() => rmSync(dir, {force: true, recursive: true}));
  cpSync('examples/daily', join(dir, 'daily'), {recursive: true});
  const file = p => join(dir, 'daily', p);
  return {
    build: () => compile(dir),
    edit: (p, from, to) => {
      const current = readFileSync(file(p), 'utf8');
      assert.ok(current.includes(from));
      writeFileSync(file(p), current.replace(from, to));
    },
    file,
  };
}

test('UTC cron supports aliases, lists, steps, ranges, Sunday as 7 and day OR', () => {
  const at = expr => matches(cron(expr), new Date(tick));
  assert.ok(at('*/5 0-23/2 1 6,12 3'));
  assert.ok(at('0 0 * * 1-5'));
  assert.ok(at('@daily'));
  assert.ok(!at('@weekly'));
  assert.ok(matches(cron('0 0 * * 7'), new Date('2026-12-20T00:00:00Z')));
  assert.ok(!at('0 1 * * *'));
  for (const bad of ['60 * * * *', '* * * *', '*/0 * * * *', '0 0 * * 6-1', '@every 15m']) {
    assert.throws(() => cron(bad));
  }
});

test('one workflow per scheduled minute, no dispatch on empty ticks', async () => {
  assert.equal(instance.params.stages[1].worker, 'editor');
  assert.deepEqual(due(jobs, tick + 59999), [instance]);
  assert.equal(await dispatch(null, jobs, tick - 60000), 0);
  const fake = (created, errors) => ({async createBatch({instances}) {
    assert.deepEqual(instances, [instance]);
    return {created, errors};
  }});
  assert.equal(await dispatch(fake([instance], []), jobs, tick), 1);
  assert.equal(await dispatch(fake([], [{code: 10405}]), jobs, tick), 0);
  await assert.rejects(dispatch(fake([], [{code: 10415}]), jobs, tick), /10415/);
});

test('direct triggers default to foreman, inherit model and honor automation override', t => {
  const {build, edit} = fixture(t);
  edit(automation, 'stage: draft', 'model: null');
  edit('workers/foreman/worker.md', 'workerRole:', 'model: worker-model\nworkerRole:');
  assert.equal(build()[0].run.stages[0].worker, 'foreman');
  assert.equal(build()[0].run.stages[0].model, 'worker-model');
  edit(automation, 'model: null', 'model: override');
  assert.equal(build()[0].run.stages[0].model, 'override');
  edit(automation, 'model: override', 'enabled: false');
  assert.deepEqual(build(), []);
});

for (const [reason, file, from, to] of [
  ['invalid schema', 'factory.yaml', '0.2.0', '0.1'],
  ['duplicate YAML keys', 'factory.yaml', 'name:', 'name: first\nname:'],
  ['missing worker', 'factory.yaml', 'worker: editor', 'worker: missing'],
  ['unknown stage', automation, 'stage: draft', 'stage: no'],
  ['transition cycle', 'factory.yaml', 'to: end', 'to: draft'],
  ['broken transition', 'factory.yaml', 'to: end', 'to: typo'],
  ['escape attempt', 'factory.yaml', 'stages/review.md', '../secret.md'],
  ['gate', 'factory.yaml', 'to: end', 'gates: {check: {outputs: ok}}\n      to: end'],
  ['stage override', automation, 'stage: draft', 'stage: draft\nmodel: override'],
  ['duplicate foreman', 'workers/editor/worker.md', 'review', 'foreman'],
  ['hooks', 'factory.yaml', 'repositories: []', 'repositories: []\nhooks: []'],
  ['unhandled filter', automation, 'event: cron_fired', 'event: cron_fired\n    filter: {}'],
  ['oversized plan', automation, 'Prepare', 'Z'.repeat(25000)],
]) {
  test('refuses ' + reason, t => {
    const {build, edit} = fixture(t);
    edit(file, from, to);
    assert.throws(build);
  });
}

test('refuses symlinked prompt', t => {
  const {file, build} = fixture(t);
  rmSync(file('stages/review.md'));
  symlinkSync(file('factory.yaml'), file('stages/review.md'));
  assert.throws(build, /regular file/);
});

test('stage hand-off is ordered, output retained and runner requests uniquely keyed', async () => {
  const requests = [];
  const result = await runFactory({instanceId: instance.id, payload: instance.params},
    {do: (_, opts, run) => { assert.equal(opts.retries.limit, 2); return run(); }},
    async request => { requests.push(request); return 'from ' + request.stage; });
  assert.equal(result.output, 'from review');
  assert.match(requests[1].messages[1].content, /from draft/);
  assert.deepEqual(requests.map(r => r.idempotencyKey), [instance.id + ':0', instance.id + ':1']);
});

test('Workers AI handles chat and legacy responses', async () => {
  const outputs = [{choices: [{message: {content: 'chat'}}]}, {response: 'legacy'}];
  const env = {EXECUTOR: 'workers-ai', AI: {run: async () => outputs.shift()}};
  assert.equal(await execute(env, {}), 'chat');
  assert.equal(await execute(env, {}), 'legacy');
});

test('HTTPS executor uses only trusted settings, refuses redirects and sends stable key', async () => {
  const env = {EXECUTOR: 'https', RUNNER_URL: 'https://example.org/run', RUNNER_TOKEN: 'test'};
  const payload = {idempotencyKey: 'fixed', url: 'https://ignored.invalid/'};
  const result = await execute(env, payload, async (url, opts) => {
    assert.equal(url.href, env.RUNNER_URL);
    assert.equal(opts.redirect, 'manual');
    assert.equal(opts.headers['Idempotency-Key'], 'fixed');
    assert.equal(opts.headers.Authorization, 'Bearer test');
    return Response.json({output: 'worked'});
  });
  assert.equal(result, 'worked');
  await assert.rejects(execute({...env, RUNNER_URL: 'http://example.org'}, payload), /HTTPS/);
  await assert.rejects(execute(env, payload, async () => new Response('', {status: 503})), /503/);
});
