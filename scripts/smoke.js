// Run the same bundle Wrangler would upload, with only the executor replaced.
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {Miniflare, convertV4MiniflareOptions} from 'miniflare';
import {readFileSync} from 'node:fs';
import {due} from '../src/schedule.js';

const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
const jobs = JSON.parse(readFileSync('src/generated.json', 'utf8'));
const runTime = Date.parse('2026-12-16T00:00:00Z');
const [expected] = due(jobs, runTime);
assert.equal(expected?.params.factory, 'daily', 'Run smoke against the bundled example');
const calls = [];
const mf = new Miniflare(convertV4MiniflareOptions({
  name: config.name,
  modules: true, scriptPath: 'dist/index.js',
  compatibilityDate: config.compatibility_date,
  bindings: {EXECUTOR: 'service'},
  workflows: Object.fromEntries(config.workflows.map(({binding, name, class_name}) => [binding, {name, className: class_name}])),
  serviceBindings: {
    RUNNER: async request => {
      const body = await request.json();
      calls.push(body);
      return Response.json({output: body.stage + ' completed'});
    },
  },
}));
try {
  const worker = await mf.getWorker();
  const trigger = time => worker.scheduled({scheduledTime: time, cron: '* * * * *'});
  await trigger(runTime - 60000);
  assert.equal(calls.length, 0);
  await trigger(runTime);
  const {FACTORY_RUN} = await mf.getBindings();
  const instance = await FACTORY_RUN.get(expected.id);
  let result;
  for (let i = 0; i < 120; i++) {
    result = await instance.status();
    if (['complete', 'errored', 'terminated'].includes(result.status)) break;
    await sleep(250);
  }
  assert.equal(result.status, 'complete', JSON.stringify(result));
  assert.equal(result.output.output, 'review completed');
  await trigger(runTime);
  assert.deepEqual(calls.map(c => c.stage), ['draft', 'review']);
  assert.match(calls[1].messages[1].content, /draft completed/);
  console.log('Smoke passed: no-op tick, draft → review, output, duplicate tick.');
} finally {
  await mf.dispose();
}
