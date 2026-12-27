import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { backupRecordText } from './helpers/backup-records.mjs';
import { BackupTasks } from '../dist/app/backup-tasks.js';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createServer, request as httpRequest } from 'node:http';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { ExtensionSecretStore } from '../dist/app/extension-secrets.js';
import { ExtensionHost } from '../dist/app/extension-host.js';
import { ExtensionBroker, stableJson } from '../dist/extensions/broker.js';
import { SqliteChatGptAuthStorage } from '../dist/auth/chatgpt-storage.js';
import { SqliteCopilotAuthStorage } from '../dist/auth/copilot-storage.js';
import { copilotAccountId } from '../dist/auth/copilot-types.js';
import { hashText } from '../dist/core/domain.js';
import { startWorkbench } from '../dist/app/server.js';
import { MAX_BACKUP_BYTES } from '../dist/backup/types.js';

const testRoot = resolve('.test-runs');
const budget = { maxRequests: 100, unknownUsagePolicy: 'stop' };
const definition = { name: 'lookup', description: 'Offline source lookup.', inputSchema: { type: 'object' } };
const skillFiles = { 'SKILL.md': '---\nname: backup-method\ndescription: A preserved literary method.\n---\n保留人物行动的依据。' };
const canaries = ['synthetic-backup-api-key', 'synthetic-backup-chatgpt-access', 'synthetic-backup-chatgpt-refresh',
  'synthetic-backup-chatgpt-id-token', 'synthetic-backup-copilot-access', 'synthetic-backup-copilot-refresh',
  'synthetic-backup-mcp-header', 'synthetic-backup-mcp-env'];
function memoryVault() {
  const records = new Map();
  return { async protect(value, scope) { const id = randomUUID(); records.set(id, { value, scope }); return id; },
    async unprotect(id, scope) { const record = records.get(id); assert.equal(record.scope, scope); return record.value; } };
}
async function setup(t, options = {}) {
  await mkdir(testRoot, { recursive: true });
  const directory = await mkdtemp(join(testRoot, 'project-backups-http-')), vault = memoryVault();
  // The fault-injection case keeps its hook on an isolated in-memory store.
  // All other cases exercise real separate worker connections.
  const store = new NovelStore(options.onRestoreStage ? ':memory:' : join(directory, 'novels.sqlite'), options);
  const connections = new ConnectionStore(join(directory, 'connections.sqlite'), { vault });
  const secrets = new ExtensionSecretStore(join(directory, 'extension-secrets.sqlite'), { vault });
  const extensions = new ExtensionHost(store, secrets);
  const app = await startWorkbench({ store, connections, extensions, allowFixture: true, port: 0 });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  t.after(async () => {
    await app.close(); secrets.close(); connections.close(); store.close();
    const inside = relative(testRoot, resolve(directory));
    assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, vault, store, connections, secrets, app, token,
    async api(path, method = 'GET', input) {
      const response = await fetch(app.url + '/api' + path, { method, headers: { 'X-Novel-Session': token,
        ...(input === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
      return { status: response.status, value: await response.json() };
    },
    async inspect(bytes, contentType = 'application/octet-stream', inspectionId = randomUUID()) {
      const response = await fetch(app.url + '/api/backups/inspect', { method: 'POST',
        headers: { 'X-Novel-Session': token, 'X-Novel-Inspection': inspectionId, 'Content-Type': contentType }, body: bytes });
      return { status: response.status, value: await response.json() };
    },
    async download(projectId) {
      const response = await fetch(`${app.url}/api/projects/${projectId}/backup`, { headers: { 'X-Novel-Session': token } });
      const bytes = Buffer.from(await response.arrayBuffer());
      return { status: response.status, headers: response.headers, bytes, content: response.ok ? backupRecordText(bytes) : bytes.toString('utf8') };
    },
  };
}
function project(f, title = '港口备份') {
  return f.store.createProject({ title, genres: ['悬疑'], brief: '旧信在港口留下两种互相冲突的证词。' });
}
async function wait(f, projectId, jobId) {
  for (let i = 0; i < 200; i++) {
    const response = await f.api(`/projects/${projectId}/jobs/${jobId}`);
    if (['completed', 'blocked', 'paused', 'cancelled'].includes(response.value.job?.status) && !response.value.active) return response.value;
    await new Promise(resolveTurn => setTimeout(resolveTurn, 10));
  }
  throw Error('Offline backup fixture job did not settle');
}
async function append(f, p, count = 1) {
  const response = await f.api(`/projects/${p.id}/jobs`, 'POST', { connectionId: 'fixture', targetChapters: count, budget });
  assert.equal(response.status, 201, JSON.stringify(response.value));
  const detail = await wait(f, p.id, response.value.job.id);
  assert.equal(detail.job.status, 'completed', JSON.stringify(detail.job));
  return detail.job;
}
async function until(check) {
  for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise(resolveTurn => setTimeout(resolveTurn, 10)); }
  throw Error('Local backup transport barrier was not reached');
}
async function importBackup(f, text, mode = 'import') {
  const inspected = await f.inspect(text); assert.equal(inspected.status, 200, JSON.stringify(inspected.value));
  const result = await f.api('/backups/import', 'POST', { inspectionId: inspected.value.inspectionId, mode });
  assert.equal(result.status, 200, JSON.stringify(result.value));
  return result.value;
}
async function createCredentials(f) {
  const connection = await f.connections.upsert({ displayName: 'Offline account fixture',
    profile: { protocol: 'openai-responses', baseUrl: 'https://example.invalid/v1', modelId: 'offline' }, apiKey: canaries[0] });
  const chatgpt = new SqliteChatGptAuthStorage(join(f.directory, 'chatgpt-auth.sqlite'), { vault: f.vault });
  await chatgpt.runExclusive(tx => tx.write({ version: 1, hostId: 'urn:uuid:backup-offline', registrations: [{
    clientId: 'oaiapp_backup_offline', subject: 'backup-subject', email: null, name: null, refreshPending: false,
    credentials: { accessToken: canaries[1], refreshToken: canaries[2], idToken: canaries[3], nonce: 'offline-nonce', expiresAt: 1,
      scopes: ['openid', 'offline_access', 'chatgpt.tokens.use.direct'] },
  }] }));
  const copilot = new SqliteCopilotAuthStorage(join(f.directory, 'copilot-auth.sqlite'), { vault: f.vault });
  await copilot.runExclusive(tx => tx.write({ version: 1, generation: 0, accounts: [{
    id: copilotAccountId('backup_offline_client', '42'), clientId: 'backup_offline_client', githubId: '42', login: 'backup-offline', name: null,
    credentials: { accessToken: canaries[4], refreshToken: canaries[5], expiresAt: 1, refreshExpiresAt: null, scopes: ['offline_access'] }, refreshPending: false,
  }] }));
  const credentialRef = await f.secrets.put({ headers: { Authorization: `Bearer ${canaries[6]}` }, env: { NOTES_KEY: canaries[7] } });
  return { connection, credentialRef };
}
function literaryHistory(store, projectId) {
  const chapters = store.listAccepted(projectId);
  return { project: store.getProject(projectId), canon: store.getCanon(projectId), plan: store.getActivePlan(projectId),
    chapters, versions: chapters.map(chapter => store.listChapterVersions(projectId, chapter.chapter).map(version => ({
      ...version, checks: store.getChecks(projectId, version.candidateId), candidate: store.getCandidate(projectId, version.candidateId),
    }))),
    snapshots: store.listJobs(projectId).map(job => store.getJobExtensions(projectId, job.id)),
  };
}

test('HTTP portable backup preserves revision history and plans without any host credential or other novel', async t => {
  const source = await setup(t), target = await setup(t), { credentialRef } = await createCredentials(source);
  source.store.installSkill({ id: 'backup-method', files: skillFiles });
  source.store.upsertMcpServer({ id: 'source-notes', displayName: 'Original notes',
    transport: { type: 'http', url: 'https://source.invalid/mcp' }, credentialRef, tools: [definition] });
  const p = project(source), unrelated = project(source, 'OTHER_NOVEL_MUST_NOT_APPEAR');
  await append(source, p, 2);
  const original = source.store.getAcceptedChapter(p.id, 1);
  const revision = await source.api(`/projects/${p.id}/revisions`, 'POST', { chapter: 1, expectedCandidateId: original.candidateId,
    instruction: '保留港口的证词，改变信件保存的位置。', replacementText: '【离线验证样本】邮差把旧信锁进柜子，转身去找第二位证人。', connectionId: 'fixture', budget });
  assert.equal(revision.status, 201); assert.equal((await wait(source, p.id, revision.value.job.id)).job.status, 'completed');
  const before = literaryHistory(source.store, p.id), download = await source.download(p.id);
  assert.equal(download.status, 200); assert.match(download.headers.get('content-disposition'), /^attachment;/u);
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.equal(Number(download.headers.get('content-length')), Buffer.byteLength(download.bytes));
  for (const secret of canaries) assert.equal(download.content.includes(secret), false);
  assert.equal(download.content.includes(unrelated.id), false); assert.equal(download.content.includes(unrelated.title), false);
  assert.match(download.headers.get('content-disposition'), /\.novelbackup"$/u);
  assert.equal(JSON.parse(download.content.split('\n')[0]).format, 'novelcreater-project-v3');
  assert.equal((await fetch(source.app.url + `/api/projects/${p.id}/backup`)).status, 403);
  const other = project(target, 'Destination other novel'), otherBefore = target.store.getRestoration(other.id);
  const installed = target.store.upsertMcpServer({ id: 'source-notes', displayName: 'Independent local installation',
    transport: { type: 'http', url: 'https://destination.invalid/mcp' }, tools: [definition], enabled: false });
  const restored = await importBackup(target, download.bytes);
  assert.equal(restored.projectId, p.id); assert.equal(restored.restorePointId, null);
  assert.deepEqual(literaryHistory(target.store, p.id), before);
  assert.deepEqual(target.store.getRestoration(other.id), otherBefore);
  assert.deepEqual(target.store.getMcpServer(installed.id), installed);
  assert.deepEqual(target.connections.list(), []);
  assert.deepEqual(target.store.getProjectExtensions(p.id), { skillIds: [], serverIds: [] });
  assert.equal(target.store.listSkills().some(skill => skill.id === 'backup-method'), false);
  const detail = (await target.api(`/projects/${p.id}`)).value;
  assert.equal(detail.restoration.generation, restored.generation); assert.equal(detail.archive.archived, false);
});

test('HTTP backup upload rejects invalid bytes and ticket forgery before changing projects', async t => {
  const f = await setup(t), p = project(f), before = f.store.getRestoration(p.id);
  const valid = (await f.download(p.id)).bytes;
  for (const malformed of ['{"secret":"PRIVATE_BAD_BACKUP_CANARY"', '{}', '[]', valid.slice(0, -7), Buffer.from([0xc3, 0x28])]) {
    const result = await f.inspect(malformed);
    assert.ok(result.status >= 400 && result.status < 500, JSON.stringify(result));
    assert.equal(JSON.stringify(result).includes('PRIVATE_BAD_BACKUP_CANARY'), false);
    assert.deepEqual(f.store.getRestoration(p.id), before);
  }
  assert.equal((await f.inspect(valid, 'text/plain')).status, 400);
  assert.ok((await f.api('/backups/import', 'POST', { inspectionId: randomUUID(), mode: 'replace' })).status >= 400);
  const inspected = await f.inspect(valid); assert.equal(inspected.status, 200);
  assert.equal(inspected.value.preview.project.id, p.id);
  assert.equal(inspected.value.preview.target.fingerprint, before.fingerprint);
  const forged = await f.api('/backups/import', 'POST', { inspectionId: inspected.value.inspectionId, mode: 'replace', expectedProjectFingerprint: 'client-forged' });
  assert.equal(forged.status, 400);
  assert.equal((await f.api(`/backups/inspections/${inspected.value.inspectionId}`, 'DELETE')).status, 200);
  assert.ok((await f.api('/backups/import', 'POST', { inspectionId: inspected.value.inspectionId, mode: 'replace' })).status >= 400);
  assert.deepEqual(f.store.getRestoration(p.id), before);
});

for (const phase of ['upload', 'inspection']) test(`disconnect during ${phase} can cancel by its known request ID and releases inspection capacity`, async t => {
  const f = await setup(t), p = project(f), text = (await f.download(p.id)).bytes;
  const before = f.store.getRestoration(p.id), originalInspect = BackupTasks.prototype.run;
  const inspectionId = randomUUID();
  let inspected = 0, receivedResponse = false, client;
  if (phase === 'inspection') {
    BackupTasks.prototype.run = async function (task, ...args) {
      const result = await originalInspect.call(this, task, ...args);
      if (task.kind === 'inspect' && inspected++ === 0) client.destroy();
      return result;
    };
    t.after(() => { BackupTasks.prototype.run = originalInspect; });
  }
  client = httpRequest(f.app.url + '/api/backups/inspect', { method: 'POST', headers: {
    'X-Novel-Session': f.token, 'X-Novel-Inspection': inspectionId, 'Content-Type': 'application/octet-stream', 'Content-Length': Buffer.byteLength(text),
  } }, response => { receivedResponse = true; response.resume(); });
  client.on('error', () => {}); // A deliberate socket cancellation produces ECONNRESET.
  const closed = new Promise(resolveClosed => client.once('close', resolveClosed));
  if (phase === 'upload') {
    await new Promise((resolveWritten, reject) => client.write(Buffer.from(text).subarray(0, 80), error => error ? reject(error) : resolveWritten()));
    // Let the loopback listener enter its incomplete-body read before closing it.
    await new Promise(resolveTurn => setTimeout(resolveTurn, 10)); client.destroy();
  } else client.end(text);
  await closed;
  BackupTasks.prototype.run = originalInspect;
  assert.equal(receivedResponse, false); if (phase === 'inspection') assert.equal(inspected, 1);
  assert.equal((await f.api(`/backups/inspections/${inspectionId}`, 'DELETE')).status, 200);
  const first = await f.inspect(text), second = await f.inspect(text), third = await f.inspect(text);
  assert.equal(first.status, 200, JSON.stringify(first.value)); assert.equal(second.status, 200, JSON.stringify(second.value));
  assert.equal(third.status, 400); assert.equal(third.value.error.code, 'BACKUP_INSPECTION_LIMIT');
  assert.equal((await f.api(`/backups/inspections/${first.value.inspectionId}`, 'DELETE')).status, 200);
  const replacement = await f.inspect(text); assert.equal(replacement.status, 200, JSON.stringify(replacement.value));
  assert.deepEqual(f.store.getRestoration(p.id), before);
});

test('inspection cancellation arriving before its upload rejects that late request without consuming capacity', async t => {
  const f = await setup(t), p = project(f), text = (await f.download(p.id)).bytes, inspectionId = randomUUID();
  const before = f.store.getRestoration(p.id);
  assert.equal((await f.api(`/backups/inspections/${inspectionId}`, 'DELETE')).status, 200);
  const late = await f.inspect(text, 'application/octet-stream', inspectionId);
  assert.ok(late.status >= 400 && late.status < 500, JSON.stringify(late.value));
  const first = await f.inspect(text), second = await f.inspect(text), third = await f.inspect(text);
  assert.equal(first.status, 200); assert.equal(second.status, 200);
  assert.equal(third.value.error.code, 'BACKUP_INSPECTION_LIMIT');
  assert.deepEqual(f.store.getRestoration(p.id), before);
});

test('inspection IDs are validated and a duplicate request cannot replace an existing preview', async t => {
  const f = await setup(t), p = project(f), text = (await f.download(p.id)).bytes;
  for (const inspectionId of [undefined, 'bad-inspection-id']) {
    const response = await fetch(f.app.url + '/api/backups/inspect', { method: 'POST', headers: {
      'X-Novel-Session': f.token, 'Content-Type': 'application/octet-stream', ...(inspectionId ? { 'X-Novel-Inspection': inspectionId } : {}),
    }, body: text });
    assert.ok(response.status >= 400 && response.status < 500); await response.arrayBuffer();
  }
  const inspectionId = randomUUID(), first = await f.inspect(text, 'application/octet-stream', inspectionId);
  assert.equal(first.status, 200); assert.equal(first.value.inspectionId, inspectionId);
  const duplicate = await f.inspect(text, 'application/octet-stream', inspectionId);
  assert.ok(duplicate.status >= 400 && duplicate.status < 500);
  const original = await f.api('/backups/import', 'POST', { inspectionId, mode: 'replace' });
  assert.equal(original.status, 200, JSON.stringify(original.value));
  assert.equal(original.value.projectId, p.id);
});

test('HTTP inspection rejects an over-limit declared upload and rehashed domain corruption', async t => {
  const f = await setup(t), p = project(f); await append(f, p);
  const before = f.store.getRestoration(p.id), text = (await f.download(p.id)).bytes;
  const oversized = await new Promise((fulfill, reject) => {
    const request = httpRequest(f.app.url + '/api/backups/inspect', { method: 'POST', headers: {
      'X-Novel-Session': f.token, 'X-Novel-Inspection': randomUUID(), 'Content-Type': 'application/octet-stream', 'Content-Length': MAX_BACKUP_BYTES + 1,
    } }, response => { let output = ''; response.setEncoding('utf8'); response.on('data', chunk => { output += chunk; });
      response.on('end', () => fulfill({ status: response.statusCode, value: JSON.parse(output) })); });
    request.on('error', reject); request.end();
  });
  assert.ok(oversized.status >= 400 && oversized.status < 500);
  assert.equal(oversized.value.error.code, 'BACKUP_TOO_LARGE');
  for (const mutate of [
    archive => { archive.schema = 999; },
    archive => { archive.rows.projects[0].unknown = 'UNTRUSTED_BACKUP_FIELD'; },
    archive => { archive.rows.events[0].project_id = 'a-different-project'; },
    archive => { archive.rows.candidates.push({ ...archive.rows.candidates[0] }); },
    archive => { const row = archive.rows.candidates[0], candidate = JSON.parse(row.payload); candidate.text += '改写但保留旧 hash'; row.payload = JSON.stringify(candidate); },
  ]) {
    // Legacy v1 remains a supported upload; new v2 corruption has codec/store tests.
    const archive = JSON.parse(f.store.exportProjectBackup(p.id)); mutate(archive); const { hash: _hash, ...content } = archive;
    archive.hash = hashText(stableJson(content));
    const result = await f.inspect(JSON.stringify(archive));
    assert.ok(result.status >= 400 && result.status < 500, JSON.stringify(result));
    assert.equal(JSON.stringify(result).includes('UNTRUSTED_BACKUP_FIELD'), false);
    assert.deepEqual(f.store.getRestoration(p.id), before);
  }
});

test('HTTP import cannot overwrite an existing ID and stale preview cannot erase newer project state', async t => {
  const f = await setup(t), p = project(f), text = (await f.download(p.id)).bytes;
  let inspected = await f.inspect(text); assert.equal(inspected.status, 200);
  const duplicate = await f.api('/backups/import', 'POST', { inspectionId: inspected.value.inspectionId, mode: 'import' });
  assert.equal(duplicate.status, 409);
  inspected = await f.inspect(text); assert.equal(inspected.status, 200);
  f.store.createJob(p.id, 1, { connectionId: 'fixture', planningMode: 'legacy' });
  const newer = f.store.getRestoration(p.id);
  const stale = await f.api('/backups/import', 'POST', { inspectionId: inspected.value.inspectionId, mode: 'replace' });
  assert.equal(stale.status, 409); assert.deepEqual(f.store.getRestoration(p.id), newer);
  assert.ok((await f.api('/backups/import', 'POST', { inspectionId: inspected.value.inspectionId, mode: 'replace' })).status >= 400);
});

test('HTTP same-ID replacement creates an undo point and rollback never changes another project', async t => {
  const f = await setup(t), p = project(f), other = project(f, '第二本独立小说');
  // Prepare real accepted chapters without running opening design three times.
  // The portable test above covers HTTP generation, plans and revision history.
  async function seed(book) {
    const job = f.store.createJob(book.id, 1, { connectionId: 'fixture', budget, inceptionMode: 'legacy', planningMode: 'legacy' });
    const result = await new ChapterWorker(f.store, new FixtureProvider()).run(book.id, job.id);
    assert.equal(result.status, 'completed', result.reason);
  }
  await seed(p); await seed(other);
  const first = f.store.listAccepted(p.id), oldBackup = (await f.download(p.id)).bytes;
  await seed(p); const second = f.store.listAccepted(p.id), otherBefore = f.store.getRestoration(other.id);
  assert.equal(first.length, 1); assert.equal(second.length, 2); assert.equal(f.store.listAccepted(other.id).length, 1);
  const restored = await importBackup(f, oldBackup, 'replace');
  assert.equal(restored.projectId, p.id); assert.ok(restored.restorePointId);
  assert.deepEqual(f.store.listAccepted(p.id), first); assert.deepEqual(f.store.getRestoration(other.id), otherBefore);
  const points = await f.api(`/projects/${p.id}/restore-points`);
  assert.equal(points.status, 200); assert.ok(points.value.points.some(point => point.id === restored.restorePointId));
  const cross = await f.api(`/projects/${other.id}/restore-points/${restored.restorePointId}/restore`, 'POST', { expectedProjectFingerprint: otherBefore.fingerprint });
  assert.equal(cross.status, 404); assert.equal(cross.value.error.code, 'RESTORE_POINT_NOT_FOUND');
  const rolledBack = await f.api(`/projects/${p.id}/restore-points/${restored.restorePointId}/restore`, 'POST', { expectedProjectFingerprint: points.value.restoration.fingerprint });
  assert.equal(rolledBack.status, 200, JSON.stringify(rolledBack.value));
  assert.deepEqual(f.store.listAccepted(p.id), second); assert.deepEqual(f.store.getRestoration(other.id), otherBefore);
  const replay = await f.api(`/projects/${p.id}/restore-points/${restored.restorePointId}/restore`, 'POST', { expectedProjectFingerprint: points.value.restoration.fingerprint });
  assert.equal(replay.status, 409); assert.equal(replay.value.error.code, 'BACKUP_CONFLICT');
  assert.deepEqual(f.store.listAccepted(p.id), second); assert.deepEqual(f.store.getRestoration(other.id), otherBefore);
});

test('HTTP restore failure before commit rolls back project rows and the proposed recovery point together', async t => {
  let failBeforeCommit = false;
  const f = await setup(t, { onRestoreStage(stage) { if (stage === 'before-commit' && failBeforeCommit) throw Error('PRIVATE_RESTORE_FAILURE_CANARY'); } });
  const p = project(f), other = project(f, '事务之外的小说');
  await append(f, p); const backup = (await f.download(p.id)).bytes;
  await append(f, p); const before = f.store.getRestoration(p.id), otherBefore = f.store.getRestoration(other.id), chapters = f.store.listAccepted(p.id);
  const inspected = await f.inspect(backup); assert.equal(inspected.status, 200);
  failBeforeCommit = true;
  const failed = await f.api('/backups/import', 'POST', { inspectionId: inspected.value.inspectionId, mode: 'replace' });
  assert.equal(failed.status, 500); assert.equal(JSON.stringify(failed).includes('PRIVATE_RESTORE_FAILURE_CANARY'), false);
  assert.deepEqual(f.store.getRestoration(p.id), before); assert.deepEqual(f.store.listAccepted(p.id), chapters);
  assert.deepEqual(f.store.getRestoration(other.id), otherBefore); assert.deepEqual(f.store.listRestorePoints(p.id), []);
  failBeforeCommit = false;
  const retry = await importBackup(f, backup, 'replace'); assert.ok(retry.restorePointId);
  assert.equal(f.store.listAccepted(p.id).length, 1);
});

test('HTTP archive pauses work, blocks new generation and unarchive does not start a task', async t => {
  const f = await setup(t), p = project(f), other = project(f, '归档之外');
  const job = f.store.createJob(p.id, 1, { connectionId: 'fixture', planningMode: 'legacy' });
  const otherBefore = f.store.getRestoration(other.id);
  assert.equal((await f.api(`/projects/${p.id}/archive`, 'POST', { archived: 'true' })).status, 400);
  const archived = await f.api(`/projects/${p.id}/archive`, 'POST', { archived: true });
  assert.equal(archived.status, 200); assert.equal(archived.value.archive.archived, true);
  assert.equal(f.store.getJob(p.id, job.id).status, 'paused');
  assert.equal((await f.api(`/projects/${p.id}/jobs`, 'POST', { connectionId: 'fixture', targetChapters: 1, budget })).status, 409);
  assert.equal((await f.api(`/projects/${p.id}/jobs/${job.id}/resume`, 'POST', {})).status, 409);
  const list = (await f.api('/projects')).value.projects.find(item => item.id === p.id);
  assert.equal(list.archive.archived, true); assert.deepEqual(f.store.getRestoration(other.id), otherBefore);
  assert.equal((await f.download(p.id)).status, 200);
  assert.equal((await f.api(`/projects/${p.id}/archive`, 'POST', { archived: false })).status, 200);
  const detail = (await f.api(`/projects/${p.id}/jobs/${job.id}`)).value;
  assert.equal(detail.job.status, 'paused'); assert.equal(detail.active, false);
  assert.equal(f.store.listAccepted(p.id).length, 0);
});

test('active HTTP writer blocks replacement; archive aborts the real local stream and settles unknown usage before returning', async t => {
  const f = await setup(t), p = project(f), other = project(f, '慢流之外的小说');
  const otherBefore = f.store.getRestoration(other.id);
  let requests = 0, disconnected = false;
  const model = createServer((request, response) => {
    request.resume(); request.on('end', () => {
      requests++;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.flushHeaders();
      response.write('data: {"type":"response.created","response":{"id":"slow-backup-test","object":"response","status":"in_progress","output":[]}}\n\n');
      response.on('close', () => { disconnected = true; });
    });
  });
  await new Promise(resolveListening => model.listen(0, '127.0.0.1', resolveListening));
  t.after(async () => { model.closeAllConnections(); await new Promise(resolveClosed => model.close(resolveClosed)); });
  const connection = await f.connections.upsert({ displayName: 'Backup local stream fixture', apiKey: 'synthetic-backup-stream-key',
    profile: { protocol: 'openai-responses', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, modelId: 'offline-model' } });
  const started = await f.api(`/projects/${p.id}/jobs`, 'POST', { connectionId: connection.id, targetChapters: 1, budget });
  assert.equal(started.status, 201); const jobId = started.value.job.id;
  await until(() => requests === 1);
  assert.equal(f.store.getModelUsage(p.id, jobId).pendingRequests, 1);
  const live = f.store.getRestoration(p.id), inspected = await f.inspect((await f.download(p.id)).bytes);
  assert.equal(inspected.status, 200, JSON.stringify(inspected.value));
  const busy = await f.api('/backups/import', 'POST', { inspectionId: inspected.value.inspectionId, mode: 'replace' });
  assert.equal(busy.status, 409); assert.equal(busy.value.error.code, 'JOB_BUSY');
  assert.deepEqual(f.store.getRestoration(p.id), live); assert.equal(disconnected, false);
  const spent = await f.api('/backups/import', 'POST', { inspectionId: inspected.value.inspectionId, mode: 'replace' });
  assert.equal(spent.value.error.code, 'BACKUP_INSPECTION_EXPIRED');
  const archived = await f.api(`/projects/${p.id}/archive`, 'POST', { archived: true });
  assert.equal(archived.status, 200); assert.equal(f.app.runner.isActive(jobId), false);
  await until(() => disconnected);
  assert.equal(f.store.getJob(p.id, jobId).status, 'paused'); assert.deepEqual(f.store.listAccepted(p.id), []);
  assert.deepEqual(f.store.getModelUsage(p.id, jobId), { totalRequests: 1, pendingRequests: 0, unknownRequests: 1, knownInputTokens: 0, knownOutputTokens: 0 });
  assert.deepEqual(f.store.listModelRequests(p.id, jobId)[0].outcome, { status: 'cancelled', usage: { status: 'unknown' }, errorCode: 'CANCELLED' });
  assert.deepEqual(f.store.getRestoration(other.id), otherBefore);
  assert.equal((await f.api(`/projects/${p.id}/archive`, 'POST', { archived: false })).status, 200);
  const detail = (await f.api(`/projects/${p.id}/jobs/${jobId}`)).value;
  assert.equal(detail.job.status, 'paused'); assert.equal(detail.active, false); assert.equal(requests, 1);
});

test('restored jobs require explicit HTTP rebinding; broker uses the approved local MCP without changing historical hashes', async t => {
  const source = await setup(t), target = await setup(t), p = project(source);
  const sourceServer = source.store.upsertMcpServer({ id: 'source-notes', displayName: 'Original notes',
    transport: { type: 'http', url: 'https://source.invalid/mcp' }, credentialRef: 'foreign-host-reference', tools: [definition] });
  const originalJob = source.store.createJob(p.id, 1, { connectionId: 'fixture', planningMode: 'legacy' });
  const historical = source.store.getJobExtensions(p.id, originalJob.id);
  const local = target.store.upsertMcpServer({ id: sourceServer.id, displayName: 'Approved local notes',
    transport: { type: 'http', url: 'https://destination.invalid/mcp' }, tools: [definition] });
  let connected = 0, secretReads = 0;
  const restored = await importBackup(target, (await source.download(p.id)).bytes);
  assert.ok(restored.pausedJobIds.includes(originalJob.id));
  assert.deepEqual(target.store.getMcpServer(local.id), local);
  let detail = (await target.api(`/projects/${p.id}/jobs/${originalJob.id}`)).value;
  assert.equal(detail.job.status, 'paused'); assert.equal(detail.connectionId, null);
  assert.equal(detail.recovery.needsConfiguration, true); assert.equal(detail.recovery.mcp[0].bindingId, null);
  assert.ok(detail.recovery.mcp[0].matches.some(match => match.serverId === local.id));
  assert.ok((await target.api(`/projects/${p.id}/jobs/${originalJob.id}/resume`, 'POST', {})).status >= 400);
  const oldLease = { projectId: p.id, jobId: originalJob.id, token: 'untrusted-previous-lease', fence: originalJob.fence };
  const rejectedBroker = new ExtensionBroker(target.store, oldLease, async () => { secretReads++; return {}; }, async () => { connected++; throw Error('Must not connect'); });
  await assert.rejects(rejectedBroker.execute({ operationId: randomUUID(), operation: 'draft', chapter: 1, contextHash: hashText('before-binding') },
    randomUUID(), 'call_research', { serverId: sourceServer.id, toolName: 'lookup', arguments: {} }, new AbortController().signal));
  assert.equal(connected, 0); assert.equal(secretReads, 0);
  const binding = { connectionId: 'fixture', expectedFence: detail.recovery.expectedFence,
    mcpBindings: [{ sourceServerId: sourceServer.id, targetServerId: local.id, expectedVersionId: local.currentVersionId }] };
  const stale = await target.api(`/projects/${p.id}/jobs/${originalJob.id}/reconnect`, 'POST', { ...binding, expectedFence: binding.expectedFence + 1 });
  assert.equal(stale.status, 409);
  const changedVersion = await target.api(`/projects/${p.id}/jobs/${originalJob.id}/reconnect`, 'POST', {
    ...binding, mcpBindings: [{ ...binding.mcpBindings[0], expectedVersionId: 'old-version' }],
  });
  assert.equal(changedVersion.status, 409);
  target.store.setExtensionEnabled('mcp', local.id, false);
  const disabled = await target.api(`/projects/${p.id}/jobs/${originalJob.id}/reconnect`, 'POST', binding);
  assert.ok(disabled.status >= 400 && disabled.status < 500);
  target.store.setExtensionEnabled('mcp', local.id, true);
  const mismatched = target.store.upsertMcpServer({ id: 'incompatible-local', displayName: 'Different tools',
    transport: { type: 'http', url: 'https://incompatible.invalid/mcp' }, tools: [{ ...definition, inputSchema: { type: 'object', required: ['other'] } }] });
  const wrongSchema = await target.api(`/projects/${p.id}/jobs/${originalJob.id}/reconnect`, 'POST', {
    ...binding, mcpBindings: [{ sourceServerId: sourceServer.id, targetServerId: mismatched.id, expectedVersionId: mismatched.currentVersionId }],
  });
  assert.ok(wrongSchema.status >= 400 && wrongSchema.status < 500);
  const missing = await target.api(`/projects/${p.id}/jobs/${originalJob.id}/reconnect`, 'POST', { ...binding, mcpBindings: [] });
  assert.ok(missing.status >= 400 && missing.status < 500);
  const configured = await target.api(`/projects/${p.id}/jobs/${originalJob.id}/reconnect`, 'POST', binding);
  assert.equal(configured.status, 200, JSON.stringify(configured.value));
  assert.equal(configured.value.recovery.needsConfiguration, false); assert.equal(configured.value.job.status, 'paused');
  detail = (await target.api(`/projects/${p.id}/jobs/${originalJob.id}`)).value;
  assert.equal(detail.active, false); assert.equal(detail.connectionId, 'fixture');
  assert.deepEqual(target.store.getJobExtensions(p.id, originalJob.id), historical);
  target.store.resumeJob(p.id, originalJob.id);
  const lease = target.store.claimJob(p.id, originalJob.id);
  const broker = new ExtensionBroker(target.store, lease, async () => { secretReads++; throw Error('Foreign credential reference must not be used'); }, async configuration => {
    connected++; assert.deepEqual(configuration.transport, local.version.transport);
    return { listTools: async () => [definition], call: async () => ({ content: [{ type: 'text', text: '资料来自明确绑定的本机服务。' }] }), close: async () => {} };
  });
  const result = await broker.execute({ operationId: randomUUID(), operation: 'draft', chapter: 1, contextHash: hashText('after-binding') },
    randomUUID(), 'call_research', { serverId: sourceServer.id, toolName: 'lookup', arguments: {} }, new AbortController().signal);
  assert.notEqual(result.isError, true); await broker.drain();
  assert.equal(connected, 1); assert.equal(secretReads, 0);
  const calls = target.store.listExtensionCalls(p.id, originalJob.id);
  assert.equal(calls.length, 1); assert.equal(calls[0].snapshotHash, historical.hash);
  assert.equal(calls[0].versionId, sourceServer.currentVersionId);
  assert.ok(JSON.parse(calls[0].outcome.text).runtimeBindingId);
});
