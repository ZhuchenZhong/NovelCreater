import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { ExtensionHost } from '../dist/app/extension-host.js';
import { ExtensionSecretStore } from '../dist/app/extension-secrets.js';
import { ExtensionBroker } from '../dist/extensions/broker.js';
import { startWorkbench } from '../dist/app/server.js';
import { hashText } from '../dist/core/domain.js';

const files = (body = '固定测试方法。') => ({ 'SKILL.md': `---\nname: workbench-method\ndescription: A test method.\n---\n${body}` });
async function setup(t) {
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:'), secrets = new ExtensionSecretStore(':memory:');
  const extensions = new ExtensionHost(store, secrets);
  const app = await startWorkbench({ store, connections, extensions, port: 0, allowFixture: true });
  const session = await (await fetch(app.url + '/api/session')).json();
  t.after(async () => { await app.close(); secrets.close(); connections.close(); store.close(); });
  return { store, extensions, app, session, async api(path, method = 'GET', input) {
    const response = await fetch(app.url + path, { method, headers: { 'X-Novel-Session': session.token, ...(input === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
    return { status: response.status, value: await response.json() };
  } };
}

test('extension HTTP routes preserve exact package versions, enforce CAS and expose a redacted catalog', async t => {
  const f = await setup(t); assert.equal(f.session.capabilities.extensions, true);
  assert.equal((await fetch(f.app.url + '/api/extensions')).status, 403);
  const first = await f.api('/api/extensions/skills', 'POST', { id: 'test-method', files: files() });
  assert.equal(first.status, 200); assert.equal(Object.hasOwn(first.value.skill.version, 'files'), false);
  assert.deepEqual((await f.api('/api/extensions/skills/test-method')).value.skill.version.files, files());
  const conflict = await f.api('/api/extensions/skills', 'POST', { id: 'test-method', files: files('新版本。') });
  assert.equal(conflict.status, 409); assert.equal(conflict.value.error.code, 'EXTENSION_VERSION_CONFLICT');
  const update = await f.api('/api/extensions/skills', 'POST', { id: 'test-method', expectedVersionId: first.value.skill.currentVersionId, files: files('新版本。') });
  assert.equal(update.status, 200); assert.notEqual(update.value.skill.currentVersionId, first.value.skill.currentVersionId);
  assert.equal((await f.api('/api/extensions/skills/test-method/enabled', 'POST', { enabled: false })).value.skill.enabled, false);
  const invalid = await f.api('/api/extensions/skills', 'POST', { files: { '../SKILL.md': 'private-input-canary' } });
  assert.equal(invalid.status, 400); assert.equal(invalid.value.error.code, 'INVALID_SKILL_PACKAGE'); assert.equal(JSON.stringify(invalid).includes('private-input-canary'), false);
  assert.equal((await f.api('/api/extensions/skills/missing')).status, 404);
});

test('HTTP skill import permits valid escaped packages beyond the generic body cap', async t => {
  const f = await setup(t), packageFiles = { ...files(), 'references/large.md': '\u0001'.repeat(128 * 1024) };
  assert.ok(Buffer.byteLength(JSON.stringify({ files: packageFiles })) > 512000);
  const imported = await f.api('/api/extensions/skills', 'POST', { files: packageFiles });
  assert.equal(imported.status, 200);
  const saved = await f.api(`/api/extensions/skills/${imported.value.skill.id}`);
  assert.deepEqual(saved.value.skill.version.files, packageFiles);
});

test('a failed extension drain still closes the HTTP listener and reports the failure', async () => {
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
  const failure = new Error('synthetic cleanup failure');
  const app = await startWorkbench({ store, connections, port: 0, extensions: { async close() { throw failure; } } });
  try {
    await assert.rejects(app.close(), error => error === failure);
    await assert.rejects(fetch(app.url + '/api/session'));
  } finally { connections.close(); store.close(); }
});

test('project selection and job history preserve pinned versions; result paging cannot cross projects', async t => {
  const f = await setup(t), skill = f.store.installSkill({ id: 'test-method', files: files() });
  const server = f.store.upsertMcpServer({ id: 'test-research', displayName: 'Fixture research', transport: { type: 'http', url: 'https://example.invalid/mcp' }, credentialRef: 'private-reference', tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] });
  const project = f.store.createProject({ title: '测试小说', brief: '验证工具历史', genres: ['现实'] });
  const base = `/api/projects/${project.id}`;
  assert.equal((await f.api(base + '/extensions')).value.selection, null);
  const selection = { skillIds: [skill.id], serverIds: [server.id] };
  assert.equal((await f.api(base + '/extensions', 'POST', { selection })).status, 200);
  const job = f.store.createJob(project.id, 1, { planningMode: 'legacy' }), lease = f.store.claimJob(project.id, job.id);
  const broker = new ExtensionBroker(f.store, lease, async () => { throw Error('No secrets should be read'); });
  const scope = { operationId: randomUUID(), operation: 'draft', chapter: 1, contextHash: hashText('fixture') };
  await broker.execute(scope, randomUUID(), 'read_skill', { skillId: skill.id }, new AbortController().signal);
  f.store.installSkill({ id: skill.id, expectedVersionId: skill.currentVersionId, files: files('更新后的方法。') });
  const endpoint = base + `/jobs/${job.id}/extensions`;
  const detail = await f.api(endpoint); assert.equal(detail.status, 200);
  assert.equal(detail.value.snapshot.skills[0].id, skill.currentVersionId); assert.equal(detail.value.calls[0].status, 'settled');
  const serialized = JSON.stringify(detail.value); assert.equal(serialized.includes('private-reference'), false); assert.equal(serialized.includes('https://example.invalid'), false);
  assert.equal(Object.hasOwn(detail.value.snapshot.skills[0], 'files'), false);
  const call = detail.value.calls[0], page = await f.api(endpoint + `/results/${call.artifactId}?offset=1&length=2`);
  assert.equal(page.status, 200); assert.equal([...page.value.artifact.text].length, 2); assert.equal(page.value.artifact.offset, 1);
  assert.equal((await f.api(endpoint + '?before=' + call.sequence)).value.calls.length, 0);
  assert.equal((await f.api(endpoint + '?before=nope')).status, 400);
  const other = f.store.createProject({ title: '另一部小说', brief: '不同项目', genres: ['科幻'] });
  assert.equal((await f.api(`/api/projects/${other.id}/jobs/${job.id}/extensions/results/${call.artifactId}`)).status, 404);
  assert.equal((await f.api(endpoint + '/results/missing')).status, 404);
  assert.equal((await f.api(base + '/extensions', 'POST', { selection: null })).status, 200);
});
