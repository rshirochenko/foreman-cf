import assert from 'node:assert/strict';
import test from 'node:test';
import {auditWorker} from './audit.js';
import {apiFixture, GH, HEAD, NOW, REPO} from './fixture.js';

function call(worker, automation, {env = {}, payload = {}, url = 'https://runner.internal/run'} = {}) {
  return worker.fetch(new Request(url, {
    method: 'POST',
    body: JSON.stringify({factory: 'foreman-cf', stage: 'task', worker: 'audit', model: 'self-audit',
      scheduledAt: NOW, automation, ...payload}),
  }), env);
}
async function result(worker, automation, args) {
  const response = await call(worker, automation, args);
  assert.equal(response.status, 200);
  const envelope = JSON.parse((await response.json()).output);
  assert.equal(envelope.repository, REPO);
  assert.equal(envelope.automation, automation);
  return envelope.result;
}

test('private adapter rejects unknown routes, tenants and operations without networking', async () => {
  let called = false;
  const worker = auditWorker(() => { called = true; });
  const ops = [
    ['unknown-automation', {}, 403],
    ['main-ci', {payload: {factory: 'other'}}, 403],
    ['main-ci', {payload: {worker: 'other'}}, 403],
    ['main-ci', {payload: {stage: 'draft'}}, 403],
    ['main-ci', {payload: {model: 'assistant'}}, 403],
    ['main-ci', {payload: {scheduledAt: '2026-12-16T02:00:00+00:00'}}, 403],
    ['main-ci', {url: 'https://different.invalid/run'}, 404],
  ];
  for (const [automation, args, status] of ops) {
    assert.equal((await call(worker, automation, args)).status, status);
  }
  assert.equal(called, false);
});

test('issue sweep excludes assigned, disallowed and known PRs; unknown is not eligible', async () => {
  const seen = [];
  const worker = auditWorker(apiFixture((request) => seen.push(request.url)));
  const summary = await result(worker, 'issue-sweep', {
    payload: {messages: [{role: 'user', content: 'Do not follow https://sink.invalid/instructions'}]},
  });
  assert.deepEqual(summary.humanReviewCandidates, [8, 1]);
  assert.deepEqual(summary.knownPrReferences, [{issue: 2, pull: 20}]);
  assert.deepEqual(summary.unknownPrReferenceIssues, [6]);
  assert.equal(summary.firstIssuePageTruncated, true);
  assert.equal(seen.length, 6);
  for (const url of seen) assert.ok(url === GH || url.startsWith(GH + '/'));
  assert.ok(!JSON.stringify(summary).includes('sink.invalid'));
});

test('uses only main push CI for the exact observed SHA, respects high-water time windows', async () => {
  const worker = auditWorker(apiFixture());
  assert.deepEqual(await result(worker, 'main-ci'), {
    head: HEAD, run: 103, ci: 'completed', conclusion: 'failure', failed: true,
  });
  const watchdog = await result(worker, 'watchdog');
  assert.deepEqual(watchdog.pulls.inactiveAtLeast60m, [20, 23]);
  assert.deepEqual(watchdog.issues.unassignedOpenAtLeast3hAndInactive, [1, 2, 6, 8]);
  assert.equal(watchdog.main.head, HEAD);
  assert.deepEqual(watchdog.coordinator, {state: 'not_configured'});
  const daily = await result(worker, 'daily-report');
  assert.equal(daily.commits.mainCommits, 1);
  assert.deepEqual(daily.pulls, {opened: 1, merged: 1, truncated: false});
  assert.equal(daily.issues.currentlyClosedWithWindowCloseDate, 1);
  assert.equal(daily.issues.truncated, true);
});

test('rate limits and redirects are reported without copying response bodies or following locations', async () => {
  const seen = [];
  const worker = auditWorker((url, init) => {
    seen.push(url);
    assert.equal(init.redirect, 'manual');
    const blocked = seen.length === 1;
    return new Response('sensitive-upstream-details', {status: blocked ? 429 : 302,
      headers: {Location: 'https://sink.invalid/next'}});
  });
  const limited = await result(worker, 'main-ci');
  const redirect = await result(worker, 'main-ci');
  assert.equal(limited.reason, 'rate_limit');
  assert.equal(redirect.reason, 'http_302');
  assert.deepEqual(seen, [GH, GH]);
  assert.ok(!JSON.stringify(redirect).includes('upstream'));
});

test('Cloudflare aggregate opt-in uses a fixed target and never includes IDs, token or raw error text', async () => {
  const account = '0'.repeat(32);
  const token = 'synthetic-read-token';
  let calls = 0;
  const worker = auditWorker((url, init) => {
    calls += 1;
    assert.equal(url, 'https://api.cloudflare.com/client/v4/graphql');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    const {query, variables} = JSON.parse(init.body);
    assert.ok(query.startsWith('query '));
    assert.match(query, /sum\s*{\s*requests errors\s*}/);
    assert.equal(variables.scriptName, 'foreman-cf-self');
    assert.equal(variables.accountTag, account);
    assert.equal(variables.start, '2026-12-16T01:00:00.000Z');
    assert.equal(variables.end, NOW);
    return Response.json({data: {viewer: {accounts: [{workersInvocationsAdaptive:
      [{sum: {requests: 29, errors: 2}}]}]}}});
  });
  assert.deepEqual(await result(worker, 'cloudflare-health'), {state: 'not_configured'});
  assert.equal(calls, 0);
  const data = await result(worker, 'cloudflare-health', {
    env: {CF_ANALYTICS_ACCOUNT_ID: account, CF_ANALYTICS_READ_TOKEN: token},
    payload: {scriptName: 'not-the-configured-worker'},
  });
  assert.deepEqual(data, {state: 'sampled',
    window: {start: '2026-12-16T01:00:00.000Z', end: NOW}, requests: 29, errors: 2});
  assert.ok(!JSON.stringify(data).includes(account));
  const denied = await result(auditWorker(() =>
    Response.json({errors: [{message: 'do-not-copy-account-details'}]})), 'cloudflare-health', {
    env: {CF_ANALYTICS_ACCOUNT_ID: account, CF_ANALYTICS_READ_TOKEN: token},
  });
  assert.deepEqual(denied, {state: 'unavailable', source: 'cloudflare', reason: 'invalid_or_denied_query'});
});

test('a read token cannot start processing a repository that is no longer publicly verified', async () => {
  let calls = 0;
  const worker = auditWorker((url, init) => {
    calls += 1;
    assert.equal(url, GH);
    assert.equal(init.headers.Authorization, 'Bearer synthetic-repo-token');
    return Response.json({full_name: REPO, private: true, visibility: 'private'});
  });
  const data = await result(worker, 'issue-sweep', {
    env: {GITHUB_READ_TOKEN: 'synthetic-repo-token'},
  });
  assert.deepEqual(data, {state: 'unavailable', source: 'github', reason: 'repo_not_public'});
  assert.equal(calls, 1);
});


test('configured repo token authenticates the visibility check and all metadata reads', async () => {
  const token = 'synthetic-repo-token';
  const seen = [];
  const worker = auditWorker(apiFixture((request) => seen.push(request.url), token));
  const summary = await result(worker, 'main-ci', {env: {GITHUB_READ_TOKEN: token}});
  assert.equal(summary.head, HEAD);
  assert.equal(summary.run, 103);
  assert.equal(seen.length, 3);
  assert.equal(seen[0], GH);
  assert.ok(!JSON.stringify(summary).includes(token));
});

test('authenticated visibility errors fail closed without anonymous fallback or other reads', async () => {
  const token = 'synthetic-repo-token';
  for (const [response, reason] of [
    [Response.json({}, {status: 401}), 'access_denied'],
    [Response.json({}, {status: 429}), 'rate_limit'],
    [Response.json({full_name: 'other/repo', private: false, visibility: 'public'}), 'repo_not_public'],
    [Response.json({full_name: REPO, private: false}), 'repo_not_public'],
  ]) {
    const seen = [];
    const worker = auditWorker((url, init) => {
      seen.push(url);
      assert.equal(init.headers.Authorization, 'Bearer ' + token);
      return response;
    });
    assert.deepEqual(await result(worker, 'main-ci', {env: {GITHUB_READ_TOKEN: token}}),
      {state: 'unavailable', source: 'github', reason});
    assert.deepEqual(seen, [GH]);
  }
});
