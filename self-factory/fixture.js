// Synthetic API fixtures only; no credentials or live repository data.
import assert from 'node:assert/strict';

export const REPO = 'rshirochenko/foreman-cf';
export const GH = 'https://api.github.com/repos/' + REPO;
export const HEAD = 'a'.repeat(40);
export const NOW = '2026-12-16T02:00:00.000Z';

const issue = (number, fields = {}) => ({
  number, assignee: null, assignees: [], labels: [], state: 'open',
  created_at: '2026-12-15T20:00:00Z', updated_at: '2026-12-15T20:00:00Z', ...fields,
});

const page = [
  issue(1), issue(2), issue(3, {assignees: [{login: 'synthetic'}]}),
  issue(4, {labels: [{name: 'NO-AUTO'}]}), issue(5, {labels: [{name: 'agent-in-progress'}]}),
  issue(6), issue(7, {pull_request: {}}), issue(8, {labels: [{name: "queue:2"}], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z'}),
  issue(9, {state: 'closed', closed_at: '2026-12-16T01:30:00Z'}),
];
const pulls = [
  {number: 20, state: 'open', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-02T00:00:00Z'},
  {number: 21, state: 'closed', created_at: '2026-12-15T22:00:00Z',
    merged_at: '2026-12-15T23:00:00Z', updated_at: '2026-12-15T23:00:00Z'},
  {number: 23, state: 'open', updated_at: '2026-12-16T01:00:00Z'},
  {number: 22, state: 'open', updated_at: '2026-12-16T01:30:00Z'},
];

export function apiFixture(onCall = () => {}, token = null) {
  return (input, init) => {
    const request = typeof input?.url === "string" ? input : new Request(input, init);
    const endpoint = new URL(request.url);
    onCall(request);
    assert.equal(endpoint.origin, 'https://api.github.com');
    const repository = '/repos/' + REPO;
    assert.ok(endpoint.pathname === repository || endpoint.pathname.startsWith(repository + '/'));
    assert.equal(request.method, 'GET');
    const path = endpoint.pathname.slice(repository.length);
    assert.equal(request.headers.get('Authorization'), token ? 'Bearer ' + token : null);
    if (!path) {
      return Response.json({full_name: REPO, private: false, visibility: 'public'});
    }
    if (path === '/issues') {
      const rows = endpoint.searchParams.get('state') === 'open'
        ? page.filter((item) => item.state === 'open') : page;
      return Response.json(rows, {headers: {Link: '<https://sink.invalid/?page=2>; rel="next"'}});
    }
    if (path === '/issues/1/timeline' || path === '/issues/8/timeline') return Response.json([]);
    if (path === '/issues/2/timeline') return Response.json([{event: 'cross-referenced',
      source: {issue: {number: 20, repository_url: GH, pull_request: {}}}}]);
    if (path === '/issues/6/timeline') return Response.json([{event: 'connected'}]);
    if (path === '/pulls') {
      return Response.json(endpoint.searchParams.get('state') === 'open'
        ? pulls.filter((p) => p.state === 'open') : pulls);
    }
    if (path === '/branches/main') return Response.json({commit: {sha: HEAD}});
    if (path === '/actions/workflows/ci.yml/runs') {
      assert.equal(endpoint.searchParams.get('head_sha'), HEAD);
      assert.equal(endpoint.searchParams.get('branch'), 'main');
      assert.equal(endpoint.searchParams.get('event'), 'push');
      return Response.json({workflow_runs: [
        {id: 101, head_sha: 'b'.repeat(40), head_branch: 'main', event: 'push',
          status: 'completed', conclusion: 'success'},
        {id: 102, head_sha: HEAD, head_branch: 'main', event: 'pull_request',
          status: 'completed', conclusion: 'success'},
        {id: 103, head_sha: HEAD, head_branch: 'main', event: 'push',
          status: 'completed', conclusion: 'failure'},
      ]});
    }
    if (path === '/commits') return Response.json([
      {commit: {committer: {date: '2026-12-15T02:00:00Z'}}},
      {commit: {committer: {date: NOW}}},
    ]);
    assert.fail('Unexpected or out-of-scope synthetic request: ' + endpoint.pathname);
  };
}
