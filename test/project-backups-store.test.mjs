import { confirmUnboundActors } from './helpers/confirm-unbound-actors.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';

const root = resolve('.test-runs');
const code = expected => error => error?.code === expected;
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]` : value && typeof value === 'object'
  ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}` : JSON.stringify(value);
const seal = archive => { const { hash, ...data } = archive; return JSON.stringify({ ...data, hash: hashText(stable(data)) }); };
const files = content => ({ 'SKILL.md': `---\nname: backup-writing\ndescription: Offline backup fixture.\n---\n${content}\n` });
const mcp = (id, extra = {}) => ({ id, displayName: '归档研究工具', transport: { type: 'http', url: 'https://example.invalid/mcp' },
  credentialRef: 'opaque-reference-not-a-secret', tools: [{ name: 'lookup', description: 'Lookup', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: false }], ...extra });

function setup(t) {
  mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, 'project-backup-')), handles = [], stores = [];
  const open = (name, options) => { const store = new NovelStore(join(directory, name), options); stores.push(store); return store; };
  t.after(async () => {
    for (const { child, exited } of handles) { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; }
    for (const store of stores) store.close();
    const inside = relative(root, resolve(directory)); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(directory, { recursive: true, force: true });
  });
  return { directory, open, handles };
}
function project(store, title = '备份小说') { return store.createProject({ title, brief: '只测试数据完整性，不使用真实模型。', genres: ['悬疑'] }); }
function plan(count) {
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '钥匙', intent: '追查' }, { id: 'vol', kind: 'volume', parentId: 'book', order: 0, title: '卷', intent: '查明' }];
  for (let i = 1; i <= count; i++) nodes.push({ id: `c${i}`, kind: 'chapter', parentId: 'vol', order: i, chapter: i, targetCharacters: 1000, title: '章', intent: '查明' },
    { id: `s${i}`, kind: 'scene', parentId: `c${i}`, order: 0, title: '交接', intent: '核对', storyTime: i, actors: [{ id: '林舟', desire: '保管钥匙' }], viewpoint: '林舟', intendedChange: '确定保管人', requiredMemoryIds: [] });
  return nodes;
}
function accept(store, lease, text) {
  const run = store.getRunSnapshot(lease.projectId, lease.jobId);
  confirmUnboundActors(store, lease);
  const context = store.compileChapterContext(lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } }); assert.equal(context.ready, true);
  const candidate = store.saveCandidate(lease, { text, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash, contextId: context.id });
  for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: lease.projectId, candidateId: candidate.id, kind, status: 'pass', textHash: candidate.textHash,
    baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash, issues: [], summary: 'fixture', ...(kind === 'state' ? { proposedDelta: { upsert: [{ id: 'key', layer: 'fact', subject: '林舟', value: text,
      evidence: [{ revisionId: candidate.id, start: 0, end: [...text].length, quote: text }] }], remove: [] } } : {}) });
  store.commitCandidate(lease, { candidateId: candidate.id, operationId: `accept:${candidate.id}` }); return candidate;
}
function completed(store, count = 3) {
  const p = project(store), job = store.createJob(p.id, count, { inceptionMode: 'legacy' }), lease = store.claimJob(p.id, job.id);
  store.savePlan(lease, { nodes: plan(count), links: [], expectedRevision: null, baseCanonRevision: 0 });
  for (let i = 1; i <= count; i++) accept(store, lease, `第${i}章。林舟保管钥匙。\r\n中文与 emoji 😀 保持原文。`);
  return p;
}
function invocation(lease, extra = {}) { return { operationId: 'research-once', operation: 'draft', kind: 'mcp', extensionId: 'source-server', toolName: 'lookup', args: {}, contextHash: 'a'.repeat(64), expectedChapter: 1, expectedCandidateId: null, ...extra }; }

test('portable roundtrip preserves published and staged versions, frozen contexts and future policy history', t => {
  const f = setup(t), source = f.open('source.sqlite'), p = completed(source);
  const originals = source.listAccepted(p.id), oldPlan = source.getActivePlan(p.id), job = source.createRevisionJob(p.id, { chapter: 2, expectedCandidateId: originals[1].candidateId, instruction: '修改持有人', replacementText: '苏禾保管。', connectionId: 'old-model' });
  const lease = source.claimJob(p.id, job.id), staged = accept(source, lease, '新第二章。苏禾保管钥匙。');
  const backup = source.exportProjectBackup(p.id), target = f.open('target.sqlite'), preview = target.inspectProjectBackup(backup);
  assert.equal(preview.project.chapters, 3); assert.equal(preview.target, null); assert.equal(preview.counts.candidates, 4);
  target.restoreProjectBackup(backup, { mode: 'import' });
  assert.deepEqual(target.listAccepted(p.id), originals); assert.deepEqual(target.getActivePlan(p.id), oldPlan);
  assert.deepEqual(target.getCandidate(p.id, staged.id), staged); assert.deepEqual(target.getCandidateContext(p.id, staged.id), source.getCandidateContext(p.id, staged.id));
  assert.equal(target.getJob(p.id, job.id).status, 'paused'); assert.equal(target.getJob(p.id, job.id).revision.status, 'staging');
  assert.throws(() => target.resumeJob(p.id, job.id), code('RESTORATION_REQUIRED'));
  target.configureRestoredJob(p.id, job.id, { expectedFence: target.getJob(p.id, job.id).fence, connectionId: 'new-model', mcpBindings: [] });
  target.resumeJob(p.id, job.id); const resumed = target.claimJob(p.id, job.id); accept(target, resumed, '新第三章。苏禾使用钥匙。');
  assert.equal(target.getJob(p.id, job.id).revision.status, 'published'); assert.equal(target.listChapterVersions(p.id, 2).length, 2);
  assert.equal(target.getAcceptedChapter(p.id, 2).candidateId, staged.id); assert.equal(target.getAcceptedChapter(p.id, 1).textHash, originals[0].textHash);
  target.inspectProjectBackup(target.exportProjectBackup(p.id));
});

test('same-ID replacement is CAS guarded, makes an atomic non-recursive restore point and leaves other projects unchanged', t => {
  const f = setup(t), store = f.open('same.sqlite'), p = completed(store, 1), other = completed(store, 1), old = store.exportProjectBackup(p.id), otherBefore = store.getRestoration(other.id).fingerprint;
  store.updatePolicy(p.id, { ...store.getProject(p.id).policy, maxRevisions: 7 });
  const changed = store.getProject(p.id).policyHash, preview = store.inspectProjectBackup(old);
  assert.throws(() => store.restoreProjectBackup(old, { mode: 'replace', expectedProjectFingerprint: '0'.repeat(64) }), code('BACKUP_CONFLICT'));
  const restored = store.restoreProjectBackup(old, { mode: 'replace', expectedProjectFingerprint: preview.target.fingerprint });
  assert.equal(store.getRestoration(other.id).fingerprint, otherBefore); assert.notEqual(store.getProject(p.id).policyHash, changed);
  assert.equal(store.listRestorePoints(p.id).length, 1); assert.equal(store.listRestorePoints(p.id)[0].id, restored.restorePointId);
  assert.equal(JSON.parse(store.exportProjectBackup(p.id)).rows.backup_restore_points, undefined);
  store.restoreProjectPoint(p.id, restored.restorePointId, { expectedProjectFingerprint: store.getRestoration(p.id).fingerprint });
  assert.equal(store.getProject(p.id).policyHash, changed); assert.equal(store.listRestorePoints(p.id).length, 2);
});

test('pending billing remains unknown/countable and restored request owners reject old late settlements', t => {
  const f = setup(t), store = f.open('owners.sqlite'), p = project(store), job = store.createJob(p.id, 1, { planningMode: 'legacy', connectionId: 'old-model' }), lease = store.claimJob(p.id, job.id);
  const request = store.beginModelRequest(lease, { connectionId: 'old-model', modelId: 'fixture', protocol: 'openai-responses' });
  const backup = store.exportProjectBackup(p.id), preview = store.inspectProjectBackup(backup);
  store.finishModelRequest(lease, request.id, { status: 'succeeded', usage: { status: 'known', inputTokens: 4, outputTokens: 5, cachedInputTokens: null, reasoningTokens: null }, errorCode: null });
  assert.throws(() => store.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: preview.target.fingerprint }), code('BACKUP_CONFLICT'));
  store.pauseJob(p.id, job.id);
  store.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: store.getRestoration(p.id).fingerprint });
  assert.throws(() => store.finishModelRequest(lease, request.id, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'NETWORK' }), code('MODEL_REQUEST_OWNER'));
  assert.deepEqual(store.getModelUsage(p.id, job.id), { totalRequests: 1, pendingRequests: 0, unknownRequests: 1, knownInputTokens: 0, knownOutputTokens: 0 });
  store.configureRestoredJob(p.id, job.id, { expectedFence: store.getJob(p.id, job.id).fence, connectionId: 'new-model', mcpBindings: [] }); store.resumeJob(p.id, job.id);
  const current = store.claimJob(p.id, job.id);
  assert.throws(() => store.beginModelRequest(current, { connectionId: 'old-model', modelId: 'fixture', protocol: 'openai-responses' }), code('RESTORATION_REQUIRED'));
  assert.throws(() => store.beginModelRequest(current, { connectionId: 'new-model', modelId: 'fixture', protocol: 'openai-responses' }), code('MODEL_USAGE_UNKNOWN'));
});

test('replacement checks another store ownership inside the transaction, while expired or paused work can restore', t => {
  const f = setup(t); let now = 1000;
  const store = f.open('lease-restore.sqlite', { now: () => now }), other = f.open('lease-restore.sqlite', { now: () => now });
  const p = project(store), job = store.createJob(p.id, 1, { planningMode: 'legacy' });
  const lease = other.claimJob(p.id, job.id, 1000), backup = store.exportProjectBackup(p.id), preview = store.inspectProjectBackup(backup);
  assert.throws(() => store.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: preview.target.fingerprint }), code('JOB_BUSY'));
  assert.equal(other.getJob(p.id, job.id).status, 'running'); assert.equal(store.listRestorePoints(p.id).length, 0);
  now = 2000;
  store.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: preview.target.fingerprint });
  assert.equal(store.getJob(p.id, job.id).status, 'paused'); assert.ok(store.getJob(p.id, job.id).fence > lease.fence);
  assert.throws(() => other.heartbeat(lease), code('LEASE_LOST'));
  const paused = store.inspectProjectBackup(backup);
  store.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: paused.target.fingerprint });
  assert.equal(store.getJob(p.id, job.id).status, 'paused'); assert.equal(store.listRestorePoints(p.id).length, 2);
});

test('historical extensions are isolated from global IDs and MCP resumes only through pinned explicit local mappings', t => {
  const f = setup(t), source = f.open('ext-source.sqlite'), p = project(source);
  source.installSkill({ id: 'shared-skill', files: files('source version') }); source.upsertMcpServer(mcp('source-server'));
  const job = source.createJob(p.id, 1, { planningMode: 'legacy' }), lease = source.claimJob(p.id, job.id), call = source.beginExtensionCall(lease, invocation(lease)).call;
  const pin = source.getJobExtensions(p.id, job.id), backup = source.exportProjectBackup(p.id), target = f.open('ext-target.sqlite');
  target.installSkill({ id: 'shared-skill', files: files('destination version') }); const local = target.upsertMcpServer(mcp('local-server', { credentialRef: 'local-vault' }));
  const globalBefore = target.listSkills(); target.restoreProjectBackup(backup, { mode: 'import' });
  assert.deepEqual(target.listSkills(), globalBefore); assert.deepEqual(target.getJobExtensions(p.id, job.id), pin);
  assert.deepEqual(target.getProjectExtensions(p.id), { skillIds: [], serverIds: [] });
  assert.throws(() => target.finishExtensionCall(lease, call.id, { status: 'succeeded', text: 'late secret-free result', errorCode: null }), code('EXTENSION_CALL_OWNER'));
  const configure = () => target.configureRestoredJob(p.id, job.id, { expectedFence: target.getJob(p.id, job.id).fence, connectionId: 'new-model', mcpBindings: [{ sourceServerId: 'source-server', targetServerId: local.id, expectedVersionId: local.currentVersionId }] });
  target.setExtensionEnabled('mcp', local.id, false); assert.throws(configure, code('EXTENSION_NOT_ALLOWED')); target.setExtensionEnabled('mcp', local.id, true); configure();
  target.resumeJob(p.id, job.id); const current = target.claimJob(p.id, job.id), runtime = target.resolveJobMcpRuntime(current, 'source-server');
  assert.equal(runtime.server.credentialRef, 'local-vault'); assert.equal(runtime.server.id, local.currentVersionId); assert.ok(runtime.bindingId);
  assert.throws(() => target.beginExtensionCall(current, invocation(current, { operationId: 'new-call' })), code('RESTORATION_REQUIRED'));
  target.beginExtensionCall(current, invocation(current, { operationId: 'new-call', runtimeBindingId: runtime.bindingId }));
  const again = target.exportProjectBackup(p.id), third = f.open('third.sqlite');
  const wrongRuntime = JSON.parse(again), newCall = wrongRuntime.rows.extension_calls.find(row => row.operation_id === 'new-call'), payload = JSON.parse(newCall.payload); payload.runtimeBindingId = 'not-the-binding'; newCall.payload = JSON.stringify(payload);
  assert.throws(() => third.inspectProjectBackup(seal(wrongRuntime)), code('INVALID_BACKUP'));
  const wrongHead = JSON.parse(again); wrongHead.rows.backup_mcp_heads[0].source_server_id = 'not-the-source'; assert.throws(() => third.inspectProjectBackup(seal(wrongHead)), code('INVALID_BACKUP'));
  third.restoreProjectBackup(again, { mode: 'import' });
  assert.equal(third.getJobRecovery(p.id, job.id).needsConfiguration, true); assert.equal(third.getJobRecovery(p.id, job.id).mcp[0].bindingId, null);
});

test('a recomputed archive digest cannot conceal broken prose, gate, evidence, indexes or configuration hashes', t => {
  const f = setup(t), source = f.open('invalid-source.sqlite'), p = completed(source, 2), original = JSON.parse(source.exportProjectBackup(p.id)), target = f.open('invalid-target.sqlite');
  const cases = [
    a => { const c = JSON.parse(a.rows.candidates[0].payload); c.text += 'tampered'; a.rows.candidates[0].payload = JSON.stringify(c); },
    a => { const r = JSON.parse(a.rows.reports[0].payload); r.status = 'fail'; a.rows.reports[0].payload = JSON.stringify(r); },
    a => { const entries = JSON.parse(a.rows.snapshots[1].entries); entries[0].evidence[0].quote = 'wrong'; a.rows.snapshots[1].entries = JSON.stringify(entries); },
    a => { a.rows.narrative_dependency_edges.pop(); },
    a => { const memory = JSON.parse(a.rows.narrative_memory[0].payload); memory.availableFromChapter = 999; a.rows.narrative_memory[0].payload = JSON.stringify(memory); },
    a => { const context = JSON.parse(a.rows.narrative_contexts[0].payload); context.planId = 'foreign'; a.rows.narrative_contexts[0].payload = JSON.stringify(context); },
    a => { a.rows.jobs[0].unsupported = 'secret'; },
    a => { a.rows.reports[0].project_id = 'other-project'; },
    a => { a.rows.jobs[0].fence = Number.MAX_SAFE_INTEGER; },
    a => { const id = a.projectId; const changed = JSON.parse(JSON.stringify(a).replaceAll(id, 'path/invalid')); Object.assign(a, changed); },
  ];
  for (const mutate of cases) { const broken = structuredClone(original); mutate(broken); assert.throws(() => target.restoreProjectBackup(seal(broken), { mode: 'import' }), code('INVALID_BACKUP')); assert.equal(target.listProjects().length, 0); }
});

test('archive atomically pauses/fences open work while normal late usage can still settle', t => {
  const f = setup(t), store = f.open('archive.sqlite'), p = project(store), job = store.createJob(p.id, 1, { planningMode: 'legacy' }), lease = store.claimJob(p.id, job.id);
  const request = store.beginModelRequest(lease, { connectionId: 'fixture', modelId: 'fixture', protocol: 'openai-responses' });
  store.setProjectArchived(p.id, true, store.getRestoration(p.id).fingerprint);
  assert.equal(store.getJob(p.id, job.id).status, 'paused'); assert.throws(() => store.heartbeat(lease), code('PROJECT_ARCHIVED'));
  assert.throws(() => store.resumeJob(p.id, job.id), code('PROJECT_ARCHIVED'));
  assert.throws(() => store.createJob(p.id, 1, { inceptionMode: 'legacy' }), code('PROJECT_ARCHIVED'));
  assert.throws(() => store.updatePolicy(p.id, store.getProject(p.id).policy), code('PROJECT_ARCHIVED'));
  assert.throws(() => store.setProjectExtensions(p.id, { skillIds: [], serverIds: [] }), code('PROJECT_ARCHIVED'));
  assert.throws(() => store.setModelBudget(p.id, job.id, store.getModelBudget(p.id, job.id)), code('PROJECT_ARCHIVED'));
  store.finishModelRequest(lease, request.id, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'CANCELLED' });
  store.setProjectArchived(p.id, false); store.resumeJob(p.id, job.id); assert.ok(store.claimJob(p.id, job.id).fence > lease.fence);
});

test('rejected raw observations survive restoration but cannot become accepted without passing the gate', t => {
  const f = setup(t), source = f.open('observations.sqlite'), p = project(source), job = source.createJob(p.id, 1, { planningMode: 'legacy' }), lease = source.claimJob(p.id, job.id);
  const c = source.saveCandidate(lease, { text: '她收起钥匙。', baseCanonRevision: 0, policyHash: p.policyHash });
  const binding = { projectId: p.id, candidateId: c.id, textHash: c.textHash, baseCanonRevision: 0, policyHash: p.policyHash, status: 'pass', issues: [], summary: 'invalid fixture observation' };
  source.recordCheck(lease, { ...binding, kind: 'continuity' });
  source.recordCheck(lease, { ...binding, kind: 'state', proposedDelta: { upsert: [{ id: 'key', layer: 'fact', subject: '她', value: '收起钥匙', evidence: [{ revisionId: c.id, start: 0, end: 999, quote: c.text }] }], remove: [] } });
  assert.throws(() => source.commitCandidate(lease, { candidateId: c.id, operationId: 'bad' }));
  const reports = source.getChecks(p.id, c.id), target = f.open('observations-target.sqlite'); target.restoreProjectBackup(source.exportProjectBackup(p.id), { mode: 'import' });
  assert.deepEqual(target.getChecks(p.id, c.id), reports);
  target.configureRestoredJob(p.id, job.id, { expectedFence: target.getJob(p.id, job.id).fence, connectionId: 'new', mcpBindings: [] }); target.resumeJob(p.id, job.id);
  assert.throws(() => target.commitCandidate(target.claimJob(p.id, job.id), { candidateId: c.id, operationId: 'still-bad' })); assert.equal(target.listAccepted(p.id).length, 0);
});

test('valid hashes and exact quotes from another private branch cannot be substituted into a published snapshot', t => {
  const f = setup(t), source = f.open('branches.sqlite'), p = completed(source, 2), original = source.listAccepted(p.id);
  const job = source.createRevisionJob(p.id, { chapter: 1, expectedCandidateId: original[0].candidateId, instruction: '改稿' }), lease = source.claimJob(p.id, job.id), privateFirst = accept(source, lease, '另一分支，苏禾保管。');
  const archive = JSON.parse(source.exportProjectBackup(p.id)), version = archive.rows.chapter_versions.find(row => row.candidate_id === original[1].candidateId), snapshot = archive.rows.snapshots.find(row => row.revision === version.canon_revision);
  const delta = JSON.parse(version.delta); delta.upsert[0].evidence = [{ revisionId: privateFirst.id, start: 0, end: [...privateFirst.text].length, quote: privateFirst.text }]; version.delta = JSON.stringify(delta); snapshot.entries = JSON.stringify(delta.upsert);
  const winning = JSON.parse(version.report_ids), state = archive.rows.reports.find(row => winning.includes(row.id) && row.kind === 'state'), payload = JSON.parse(state.payload); payload.proposedDelta = delta; state.payload = JSON.stringify(payload);
  const target = f.open('branches-target.sqlite'); assert.throws(() => target.restoreProjectBackup(seal(archive), { mode: 'import' }), code('INVALID_BACKUP')); assert.equal(target.listProjects().length, 0);
});

test('schema 5 migration backfills legacy acceptance indexes and supports a portable roundtrip', t => {
  const f = setup(t), store = f.open('schema5.sqlite'), p = project(store), job = store.createJob(p.id, 1, { planningMode: 'legacy' }), lease = store.claimJob(p.id, job.id);
  const c = store.saveCandidate(lease, { text: '早期版本正文。', baseCanonRevision: 0, policyHash: p.policyHash });
  for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: p.id, candidateId: c.id, textHash: c.textHash, baseCanonRevision: 0, policyHash: p.policyHash, status: 'pass', kind, issues: [], summary: 'legacy', ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  store.commitCandidate(lease, { candidateId: c.id, operationId: 'legacy' }); const original = store.listAccepted(p.id); store.close();
  const db = new DatabaseSync(join(f.directory, 'schema5.sqlite'));
  db.exec(`DROP TABLE backup_mcp_heads; DROP TABLE backup_mcp_bindings; DROP TABLE backup_job_recovery; DROP TABLE backup_job_extensions; DROP TABLE backup_project_state; DROP TABLE backup_restore_points; DROP TABLE policy_versions;
    DROP TABLE extension_calls; DROP TABLE job_extensions; DROP TABLE project_extensions; DROP TABLE extension_skill_versions; DROP TABLE extension_server_versions; DROP TABLE extension_skills; DROP TABLE extension_servers;
    DELETE FROM narrative_dependency_edges; DELETE FROM narrative_dependency_nodes; PRAGMA user_version=5;`); db.close();
  const migrated = f.open('schema5.sqlite'), target = f.open('schema5-target.sqlite'); target.restoreProjectBackup(migrated.exportProjectBackup(p.id), { mode: 'import' });
  assert.deepEqual(target.listAccepted(p.id), original); target.inspectProjectBackup(target.exportProjectBackup(p.id));
});

test('cross-project identity conflicts and before-commit failures roll back both replacement and recovery point', t => {
  const f = setup(t), source = f.open('collision-source.sqlite'), p = project(source), job = source.createJob(p.id, 1, { planningMode: 'legacy' });
  const target = f.open('collision-target.sqlite'), other = project(target), otherJob = target.createJob(other.id, 1, { planningMode: 'legacy' });
  const archive = JSON.parse(source.exportProjectBackup(p.id).replaceAll(job.id, otherJob.id));
  const before = target.getRestoration(other.id).fingerprint;
  assert.throws(() => target.restoreProjectBackup(seal(archive), { mode: 'import' }), code('BACKUP_ID_CONFLICT')); assert.equal(target.getRestoration(other.id).fingerprint, before);
  let inject = false; const broken = f.open('rollback.sqlite', { onRestoreStage(stage) { if (inject && stage === 'before-commit') throw Error('fault'); } }), own = completed(broken, 1), backup = broken.exportProjectBackup(own.id), baseline = broken.getRestoration(own.id).fingerprint;
  inject = true; assert.throws(() => broken.restoreProjectBackup(backup, { mode: 'replace', expectedProjectFingerprint: baseline }), /fault/);
  assert.equal(broken.getRestoration(own.id).fingerprint, baseline); assert.equal(broken.listRestorePoints(own.id).length, 0);
});

for (const stage of ['before-commit', 'after-commit']) test(`real process death ${stage} leaves a whole old or restored project`, async t => {
  const f = setup(t), file = join(f.directory, 'kill.sqlite'), store = f.open('kill.sqlite'), p = completed(store, 1), backup = store.exportProjectBackup(p.id);
  const backupPath = join(f.directory, 'backup.json'); writeFileSync(backupPath, backup);
  store.updatePolicy(p.id, { ...store.getProject(p.id).policy, maxRevisions: 8 }); const changedHash = store.getProject(p.id).policyHash, expected = store.getRestoration(p.id).fingerprint; store.close();
  const child = fork(resolve('test/helpers/backup-process.mjs'), [file, backupPath, expected, stage], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] });
  const exited = new Promise(resolveExit => child.once('exit', resolveExit)); f.handles.push({ child, exited });
  await new Promise((resolveReady, reject) => { const timer = setTimeout(() => reject(Error('restore barrier timeout')), 10000); child.once('message', message => { clearTimeout(timer); assert.equal(message, stage); resolveReady(); }); child.once('error', reject); });
  child.kill('SIGKILL'); await exited;
  const reopened = f.open('kill.sqlite'); assert.equal(reopened.getProject(p.id).policyHash === changedHash, stage === 'before-commit');
  assert.equal(reopened.listRestorePoints(p.id).length, stage === 'before-commit' ? 0 : 1);
  reopened.inspectProjectBackup(reopened.exportProjectBackup(p.id));
});
