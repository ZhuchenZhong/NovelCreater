import test from 'node:test';
import assert from 'node:assert/strict';
import { issueFixture, assessment, finishIssue } from './helpers/book-issue-review-fixture.mjs';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';

test('issue HTTP views expose current conclusions and separate request stages without granting mutation or cross-project access', async t => {
  const f = issueFixture(t), input = f.prepare(), request = f.beginIssue(input);
  const result = finishIssue(f, request, assessment(input));
  f.store.pauseBookReviewLease(f.lease, 'issue-review-finished');
  const connections = new ConnectionStore(':memory:', { vault: {
    async protect() { throw new Error('No credentials required for historical views.'); },
    async unprotect() { throw new Error('No credentials required for historical views.'); },
  } });
  const app = await startWorkbench({ store: f.store, connections, port: 0 });
  t.after(async () => { await app.close(); connections.close(); });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const api = async (path, body) => {
    const response = await fetch(app.url + '/api' + path, {
      headers: { 'content-type': 'application/json', 'x-novel-session': token },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const base = `/projects/${f.project.id}/book-reviews/${f.task.id}`;
  const detail = await api(base); assert.equal(detail.status, 200);
  assert.equal(detail.body.task.status, 'paused'); assert.equal(detail.body.task.reason, 'issue-review-finished');
  assert.deepEqual(detail.body.issues, { runId: f.run.id, issueCount: 1, assessedIssues: 1, navigationRequests: 0, pendingScopeId: null, activeIssueId: null, pageRequests: 2, unavailableIssues: 0, needsEvidencePages: 0 });
  const page = await api(base + '/issues?limit=1'); assert.equal(page.status, 200);
  assert.equal(page.body.total, 1); assert.equal(page.body.nextOffset, null);
  assert.equal(page.body.items[0].version, 2); assert.equal(page.body.items[0].disposition, 'open');
  assert.equal(page.body.items[0].rationale, result.submission.rationale);
  assert.equal(page.body.items[0].evidence[0].quote, result.submission.evidence[0].quote);
  assert.deepEqual((await api(base + '/issues?offset=1&limit=1')).body.items, []);
  const requests = (await api(base + '/requests?limit=100')).body.items;
  assert(requests.some(row => row.stage === 'leaf' && typeof row.unitId === 'string'));
  const model = requests.find(row => row.id === request.request.id);
  assert.equal(model.stage, 'issue-review'); assert.equal(model.unitId, null); assert.equal(model.unitHash, null);
  assert.equal(model.binding, undefined); assert.equal(model.input, undefined); assert.equal(model.ticket, undefined);
  const billing = await api(`/billing?projectId=${f.project.id}&bookReviewTaskId=${f.task.id}`);
  assert.equal(billing.status, 200); assert.equal(billing.body.summary.totalRequests, f.units.length + 3);
  assert.equal(billing.body.rows.find(row => row.id === request.request.id).subject.stage, 'issue-review');
  const other = f.store.createProject({ title: '另一部小说', genres: ['现实'], brief: '独立故事' });
  assert.equal((await api(`/projects/${other.id}/book-reviews/${f.task.id}/issues`)).status, 404);
  assert.equal((await api(`/projects/${f.project.id}/book-reviews/missing-task/issues`)).status, 404);
  for (const query of ['limit=101', 'offset=-1', 'limit=1&limit=2', 'runId=' + f.run.id]) {
    assert.equal((await api(base + '/issues?' + query)).status, 400);
  }
  assert.equal((await api(base + '/issues', result.submission)).status, 404);
  assert.equal(f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0].version, 2);
});
