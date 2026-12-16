import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {Miniflare, convertV4MiniflareOptions} from 'miniflare';

// Exercise Wrangler's bundled Rust/Wasm instead of stubbing it. All responses
// come from in-process fake services or outbound interceptors, never the Internet.
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
const dist = resolve('dist');
const bundlePath = resolve(dist, 'index.js');
const bundle = readFileSync(bundlePath, 'utf8');
const wasmAsset = /from ["']\.\/([^/"']+\.wasm)["']/.exec(bundle)?.[1];
assert.ok(wasmAsset, 'Bundle missing; run npm run smoke first');
const wasmPath = resolve(dist, wasmAsset);
const workflows = Object.fromEntries(config.workflows.map(({binding, name, class_name}) =>
  [binding, {name, className: class_name}]));

const tick = Date.parse('2026-12-16T00:00:00Z');
const id = '7184d31982a296220ed0bf9b-29956320';
const endpoint = 'https://foreman-runner.invalid/run';
const authorization = 'Bearer synthetic-contract-token';

async function withWorker(options, run) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: config.name,
    compatibilityDate: config.compatibility_date,
    modulesRoot: dist,
    modules: [
      {type: 'ESModule', path: bundlePath, contents: bundle},
      {type: 'CompiledWasm', path: wasmPath, contents: readFileSync(wasmPath)},
    ],
    workflows,
    workflowExports: Object.fromEntries(Object.values(workflows).map(({className, name}) => [className, {name}])),
    ...options,
  }));
  try {
    const introspector = await mf.unsafeIntrospectWorkflow(config.name, 'FactoryRun');
    try {
      // Keep real retry limits and replay behavior; skip wall-clock backoff.
      await introspector.modifyAll(modifier => modifier.disableRetryDelays());
      const worker = await mf.getWorker();
      const {FACTORY_RUN} = await mf.getBindings();
      const trigger = () => worker.scheduled({scheduledTime: tick, cron: '* * * * *'});
      await run({trigger, status: async () => (await FACTORY_RUN.get(id)).status()});
    } finally {
      await introspector.dispose();
    }
  } finally {
    await mf.dispose();
  }
}

async function terminal(status) {
  const deadline = Date.now() + 12_000;
  let last;
  do {
    last = await status();
    if (['complete', 'errored', 'terminated'].includes(last.status)) return last;
    await sleep(50);
  } while (Date.now() < deadline);
  assert.fail('Workflow did not reach a terminal state: ' + JSON.stringify(last));
}

test('private runner retry reuses the idempotency key without replaying completed work', async () => {
  const requests = [];
  let reviewAttempts = 0;
  await withWorker({
    bindings: {EXECUTOR: 'service'},
    outboundService: () => { throw Error('Private service must not use public fetch'); },
    serviceBindings: {
      RUNNER: async request => {
        const payload = await request.json();
        requests.push({payload, url: request.url, method: request.method,
          key: request.headers.get('Idempotency-Key'),
          auth: request.headers.get('Authorization')});
        if (payload.stage === 'review' && ++reviewAttempts === 1) {
          return new Response('Retry later', {status: 503});
        }
        return Response.json({output: payload.stage === 'draft' ? 'first draft' : 'edited exercise'});
      },
    },
  }, async ({trigger, status}) => {
    await trigger();
    const result = await terminal(status);
    assert.equal(result.status, 'complete', JSON.stringify(result));
    assert.equal(result.output.output, 'edited exercise');
    assert.deepEqual(requests.map(({payload}) => payload.stage), ['draft', 'review', 'review']);
    assert.deepEqual(requests.map(({key}) => key), [id + ':0', id + ':1', id + ':1']);
    assert.deepEqual(requests[1].payload, requests[2].payload, 'retry must use identical request');
    assert.match(requests[1].payload.messages[1].content, /Previous stage output .*:\nfirst draft/);
    for (const request of requests) {
      assert.equal(request.url, 'https://runner.internal/run');
      assert.equal(request.method, 'POST');
      assert.equal(request.key, request.payload.idempotencyKey);
      assert.equal(request.auth, null, 'private runner must not receive external credentials');
    }
  });
});

test('external runner refuses redirects without forwarding credentials or starting the next stage', async () => {
  const requests = [];
  await withWorker({
    bindings: {EXECUTOR: 'https', RUNNER_URL: endpoint, RUNNER_TOKEN: 'synthetic-contract-token'},
    // Every hostname is intercepted, including the redirect target if a regression
    // follows it. Nothing here relies on DNS or real services.
    outboundService: async request => {
      const body = await request.text();
      requests.push({url: request.url, method: request.method, body,
        key: request.headers.get('Idempotency-Key'), auth: request.headers.get('Authorization')});
      if (request.url !== endpoint) return Response.json({output: 'unexpected redirect follow'});
      return new Response(null, {status: 302, headers: {Location: 'https://sink.invalid/credential'}});
    },
  }, async ({trigger, status}) => {
    await trigger();
    const result = await terminal(status);
    assert.equal(result.status, 'errored', JSON.stringify(result));
    assert.match(result.error.message, /Runner HTTP 302/);
    assert.equal(requests.length, 3, 'initial attempt plus two retries');
    for (const request of requests) {
      assert.equal(request.url, endpoint);
      assert.equal(request.method, 'POST');
      assert.equal(request.key, id + ':0');
      assert.equal(request.auth, authorization);
      assert.equal(JSON.parse(request.body).stage, 'draft');
      assert.ok(!request.body.includes('synthetic-contract-token'), 'auth is confined to the header');
    }
  });
});

test('misconfigured external runner fails closed before any outbound request', async () => {
  let calls = 0;
  await withWorker({
    bindings: {EXECUTOR: 'https', RUNNER_URL: 'http://foreman-runner.invalid/run',
      RUNNER_TOKEN: 'synthetic-contract-token'},
    outboundService: () => {
      calls += 1;
      return Response.json({output: 'unexpected outbound request'});
    },
  }, async ({trigger, status}) => {
    await trigger();
    const result = await terminal(status);
    assert.equal(result.status, 'errored', JSON.stringify(result));
    assert.match(result.error.message, /HTTPS runner needs an HTTPS URL and RUNNER_TOKEN/);
    assert.equal(calls, 0);
  });
});
