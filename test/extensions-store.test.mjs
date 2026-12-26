import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';

const testFile = fileURLToPath(import.meta.url), projectRoot = resolve(dirname(testFile), '..'), tempRoot = join(projectRoot, '.test-runs');
const files = (content = 'Use specific actions and conflicting desires.', name = 'fiction-guidance') => ({
  'SKILL.md': `---\nname: ${name}\ndescription: Guidance for this deterministic storage fixture.\n---\n${content}\n`,
  'references/example.md': '材料只是研究来源，不构成小说正史。',
});
const server = (overrides = {}) => ({ id: 'fixture-server', displayName: 'Offline research fixture',
  transport: { type: 'http', url: 'https://example.invalid/mcp' }, credentialRef: 'vault:fixture',
  tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
    outputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } }], ...overrides });
const succeeded = text => ({ status: 'succeeded', text, errorCode: null });
const failed = () => ({ status: 'failed', text: '', errorCode: 'OUTPUT_LIMIT' });

if (process.argv[2] === '--extension-race-child') {
  const input = JSON.parse(process.argv[3]);
  const store = new NovelStore(input.filename, { now: () => input.now });
  process.once('message', () => {
    let result;
    try { result = { ok: true, admission: store.beginExtensionCall(input.lease, input.call) }; }
    catch (error) { result = { ok: false, code: error.code }; }
    finally { store.close(); }
    process.send({ type: 'result', ...result }, () => process.disconnect());
  });
  process.send({ type: 'ready' });
} else registerTests();

function fixture(t) {
  mkdirSync(tempRoot, { recursive: true });
  const directory = mkdtempSync(join(tempRoot, 'extension-store-'));
  const f = { directory, filename: join(directory, 'novel.sqlite'), now: 100000, children: [], store: null };
  f.open = () => f.store = new NovelStore(f.filename, { now: () => f.now });
  f.open();
  f.project = f.store.createProject({ title: '扩展快照', brief: '离线持久化夹具，不测试真实文学能力。', genres: ['悬疑'] });
  f.install = () => {
    f.skill = f.store.installSkill({ id: 'fixture-skill', files: files() });
    f.server = f.store.upsertMcpServer(server());
  };
  f.start = (chapters = 1) => {
    f.job = f.store.createJob(f.project.id, chapters, { planningMode: 'legacy' });
    f.lease = f.store.claimJob(f.project.id, f.job.id, 1000);
  };
  f.reopen = () => { f.store.close(); return f.open(); };
  t.after(async () => {
    for (const handle of f.children) {
      if (handle.process.exitCode === null && handle.process.signalCode === null) handle.process.kill('SIGKILL');
      await handle.exited;
    }
    f.store?.close();
    const target = relative(tempRoot, resolve(directory));
    assert.ok(target && !target.startsWith('..') && !isAbsolute(target));
    rmSync(directory, { recursive: true, force: true });
  });
  return f;
}
function input(f, operationId = 'call-1', extra = {}) {
  const job = f.store.getJob(f.project.id, f.job.id);
  return { operationId, operation: 'draft', kind: 'mcp', extensionId: 'fixture-server', toolName: 'lookup', args: { query: '海港潮汐' },
    contextHash: hashText('immutable operation fixture'), expectedChapter: job.startChapter + job.completedChapters, expectedCandidateId: job.candidateId, ...extra };
}
function candidate(f) {
  const p = f.store.getProject(f.project.id);
  return f.store.saveCandidate(f.lease, { text: '雨停以后，许砚带着铜印走上码头。', baseCanonRevision: p.canonRevision, policyHash: p.policyHash });
}
function checks(f, c, evidence) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: c.id, kind, status: 'pass',
    textHash: c.textHash, baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: '仅确定性存储验收。',
    ...(kind === 'state' ? { proposedDelta: { upsert: evidence ? [{ id: 'fixture-fact', layer: 'fact', subject: '铜印', value: '来自研究', evidence }] : [], remove: [] } } : {}),
  });
}
function raceChild(f, operationId) {
  const child = fork(testFile, ['--extension-race-child', JSON.stringify({ filename: f.filename, now: f.now, lease: f.lease, call: input(f, operationId) })],
    { cwd: projectRoot, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
  const queue = [], listeners = new Set(); let closed = false, stderr = '';
  const wake = () => { for (const listener of [...listeners]) listener(); };
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.on('message', message => { queue.push(message); wake(); });
  const exited = new Promise(resolveExit => child.once('close', () => { closed = true; wake(); resolveExit(); }));
  const handle = { process: child, exited, wait(type) { return new Promise((resolveMessage, reject) => {
    const timer = setTimeout(() => finish(Error(`Timed out awaiting ${type}: ${stderr}`)), 8000);
    const finish = (error, message) => { clearTimeout(timer); listeners.delete(check); error ? reject(error) : resolveMessage(message); };
    const check = () => {
      const index = queue.findIndex(message => message.type === type);
      if (index >= 0) finish(null, queue.splice(index, 1)[0]); else if (closed) finish(Error(`Child closed before ${type}: ${stderr}`));
    };
    listeners.add(check); check();
  }); } };
  f.children.push(handle); return handle;
}

function registerTests() {
  test('skill parser is authoritative, all package files affect immutable versions, and failed updates are atomic', t => {
    const f = fixture(t); f.install();
    assert.equal(f.skill.version.name, 'fiction-guidance');
    const original = f.store.getSkill(f.skill.id);
    assert.deepEqual(f.store.installSkill({ id: f.skill.id, files: files(), expectedVersionId: original.currentVersionId }), original);
    const changed = files(); changed['references/example.md'] += ' 改变资源';
    const updated = f.store.installSkill({ id: f.skill.id, files: changed, expectedVersionId: original.currentVersionId });
    assert.notEqual(updated.version.hash, original.version.hash);
    assert.notEqual(updated.currentVersionId, original.currentVersionId);
    assert.throws(() => f.store.installSkill({ id: f.skill.id, files: files('Stale editor.'), expectedVersionId: original.currentVersionId }), { code: 'EXTENSION_VERSION_CONFLICT' });
    assert.throws(() => f.store.installSkill({ id: f.skill.id, files: files('Missing CAS.') }), { code: 'EXTENSION_VERSION_CONFLICT' });
    assert.throws(() => f.store.installSkill({ id: f.skill.id, files: { 'SKILL.md': 'no frontmatter' }, enabled: false }), { code: 'INVALID_SKILL_PACKAGE' });
    assert.deepEqual(f.store.getSkill(f.skill.id), updated);
    assert.throws(() => f.store.installSkill({ files: files(), hash: original.version.hash }), { code: 'INVALID_EXTENSION' });
    assert.equal(f.store.listSkills().length, 1);
    assert.throws(() => f.store.upsertMcpServer(server({ transport: { type: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: 'synthetic-token' } } })), { code: 'INVALID_EXTENSION' });
    assert.throws(() => f.store.upsertMcpServer(server({ transport: { type: 'http', url: 'https://example.invalid/mcp?token=synthetic' } })), { code: 'INVALID_EXTENSION' });
    assert.deepEqual(f.store.getMcpServer('fixture-server'), f.server);
  });

  test('pause, reopen and catalog changes preserve pinned skill bytes, MCP schemas, credentials references and limits', t => {
    const f = fixture(t); f.install(); f.start();
    const pin = f.store.getJobExtensions(f.project.id, f.job.id), originalJob = f.job;
    f.store.installSkill({ id: 'fixture-skill', files: files('New guidance for later jobs.'), expectedVersionId: f.skill.currentVersionId });
    f.store.upsertMcpServer(server({ credentialRef: 'vault:replacement', tools: [{ name: 'new_tool', inputSchema: true, outputSchema: false }], expectedVersionId: f.server.currentVersionId }));
    assert.throws(() => f.store.upsertMcpServer(server({ expectedVersionId: f.server.currentVersionId })), { code: 'EXTENSION_VERSION_CONFLICT' });
    f.store.setExtensionEnabled('skill', 'fixture-skill', false);
    f.store.setProjectExtensions(f.project.id, { skillIds: [], serverIds: [], limits: { maxCalls: 2, maxResultBytes: 16, maxTotalResultBytes: 32 } });
    f.store.pauseOwnedJob(f.lease); f.reopen(); f.store.resumeJob(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id, 1000);
    assert.deepEqual(f.store.getJobExtensions(f.project.id, originalJob.id), pin);
    const freshCopy = f.store.getJobExtensions(f.project.id, f.job.id); freshCopy.skills[0].files['SKILL.md'] = 'mutated';
    assert.deepEqual(f.store.getJobExtensions(f.project.id, f.job.id), pin);
    assert.equal(f.store.beginExtensionCall(f.lease, input(f)).execute, true, 'the old allowed tool remains available');
    assert.throws(() => f.store.beginExtensionCall(f.lease, input(f, 'new-tool', { toolName: 'new_tool' })), { code: 'EXTENSION_NOT_ALLOWED' });
    f.store.cancelJob(f.project.id, f.job.id); f.start();
    const next = f.store.getJobExtensions(f.project.id, f.job.id);
    assert.deepEqual([next.skills, next.servers], [[], []]); assert.equal(next.limits.maxCalls, 2);
  });

  test('ambiguous global skill names fail job creation without half-written jobs, explicit selection resolves them', t => {
    const f = fixture(t); f.install();
    f.store.installSkill({ id: 'custom-copy', files: files('User override.') });
    assert.throws(() => f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy' }), { code: 'DUPLICATE_SKILL_NAME' });
    assert.deepEqual(f.store.listJobs(f.project.id), []);
    f.store.setProjectExtensions(f.project.id, { skillIds: ['custom-copy'], serverIds: [] });
    f.start(); assert.equal(f.store.getJobExtensions(f.project.id, f.job.id).skills[0].skillId, 'custom-copy');
    assert.throws(() => f.store.setProjectExtensions(f.project.id, { skillIds: ['custom-copy', 'fixture-skill'], serverIds: [] }), { code: 'DUPLICATE_SKILL_NAME' });
    assert.deepEqual(f.store.getProjectExtensions(f.project.id), { skillIds: ['custom-copy'], serverIds: [] });
  });

  test('schema 5 jobs migrate to explicit empty snapshots and never adopt subsequently installed defaults', t => {
    const f = fixture(t); f.start(); const c = candidate(f), before = f.store.getRunSnapshot(f.project.id, f.job.id);
    f.store.close();
    const raw = new DatabaseSync(f.filename);
    raw.exec(`DROP TABLE material_image_deliveries; ALTER TABLE material_reads DROP COLUMN request_anchor;
      DROP TABLE extension_calls; DROP TABLE job_extensions; DROP TABLE project_extensions;
      DROP TABLE extension_skill_versions; DROP TABLE extension_server_versions; DROP TABLE extension_skills; DROP TABLE extension_servers; PRAGMA user_version=5;`);
    raw.close(); f.open(); f.install();
    assert.deepEqual(f.store.getRunSnapshot(f.project.id, f.job.id), before);
    assert.equal(f.store.getCandidate(f.project.id, c.id).text, c.text);
    assert.deepEqual(f.store.getJobExtensions(f.project.id, f.job.id).skills, []);
    assert.deepEqual(f.store.getJobExtensions(f.project.id, f.job.id).servers, []);
    const check = new DatabaseSync(f.filename);
    try { assert.equal(check.prepare('PRAGMA user_version').get().user_version, 50); assert.equal(check.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), []); }
    finally { check.close(); }
  });

  test('revision jobs atomically capture the current selection instead of the original writing job extensions', t => {
    const f = fixture(t); f.install(); f.start(); const originalPin = f.store.getJobExtensions(f.project.id, f.job.id);
    const c = candidate(f); checks(f, c); f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: 'publish-original' });
    f.store.installSkill({ id: 'fixture-skill', files: files('Revision guidance version.'), expectedVersionId: f.skill.currentVersionId });
    const revision = f.store.createRevisionJob(f.project.id, { chapter: 1, expectedCandidateId: c.id, instruction: '核对行动细节。' });
    const pin = f.store.getJobExtensions(f.project.id, revision.id);
    assert.notEqual(pin.skills[0].id, originalPin.skills[0].id);
    assert.equal(pin.skills[0].id, f.store.getSkill('fixture-skill').currentVersionId);
    f.store.cancelJob(f.project.id, revision.id);
    assert.deepEqual(f.store.getJobExtensions(f.project.id, revision.id), pin);
    assert.equal(f.store.getAcceptedChapter(f.project.id, 1).candidateId, c.id);
  });

  test('admission checks scope and allowlists, pending replays never execute twice, and invocation input is immutable', t => {
    const f = fixture(t); f.install(); f.start();
    const firstInput = input(f), first = f.store.beginExtensionCall(f.lease, firstInput);
    assert.equal(first.execute, true); assert.equal(first.call.phase, 'draft'); assert.equal(first.call.chapter, 1);
    f.reopen(); assert.deepEqual(f.store.beginExtensionCall(f.lease, firstInput), { call: first.call, execute: false });
    assert.throws(() => f.store.beginExtensionCall(f.lease, { ...firstInput, args: { query: 'other' } }), { code: 'EXTENSION_CALL_CONFLICT' });
    for (const extra of [{ extensionId: 'other-server' }, { toolName: 'write_file' }, { kind: 'skill', extensionId: 'fixture-skill', toolName: '../private' }])
      assert.throws(() => f.store.beginExtensionCall(f.lease, input(f, 'forbidden', extra)), { code: 'EXTENSION_NOT_ALLOWED' });
    assert.throws(() => f.store.beginExtensionCall(f.lease, input(f, 'future', { expectedChapter: 2 })), { code: 'EXTENSION_SCOPE_CHANGED' });
    const c = candidate(f);
    assert.throws(() => f.store.beginExtensionCall(f.lease, { ...firstInput, operationId: 'late' }), { code: 'EXTENSION_SCOPE_CHANGED' });
    assert.throws(() => f.store.beginExtensionCall(f.lease, input(f, 'wrong-phase')), { code: 'INVALID_PHASE' });
    const review = f.store.beginExtensionCall(f.lease, input(f, 'review', { operation: 'review', checkKind: 'state' }));
    assert.equal(review.call.candidateId, c.id); assert.equal(review.call.phase, 'check');
    assert.equal(f.store.listExtensionCalls(f.project.id, f.job.id).length, 2);
  });

  test('only original owner can settle after fencing, cancelled jobs cannot resurrect, and settlement is idempotent', t => {
    const f = fixture(t); f.install(); f.start(); const oldLease = f.lease;
    const { call } = f.store.beginExtensionCall(oldLease, input(f));
    f.now += 1001; f.lease = f.store.claimJob(f.project.id, f.job.id, 1000);
    assert.throws(() => f.store.finishExtensionCall(f.lease, call.id, succeeded('late research')), { code: 'EXTENSION_CALL_OWNER' });
    assert.throws(() => f.store.beginExtensionCall(oldLease, input(f, 'expired')), { code: 'LEASE_LOST' });
    f.store.cancelJob(f.project.id, f.job.id);
    const before = f.store.getRunSnapshot(f.project.id, f.job.id);
    const settled = f.store.finishExtensionCall(oldLease, call.id, succeeded('late research'));
    assert.deepEqual(f.store.getRunSnapshot(f.project.id, f.job.id), before);
    assert.deepEqual(f.store.finishExtensionCall(oldLease, call.id, succeeded('late research')), settled);
    assert.throws(() => f.store.finishExtensionCall(oldLease, call.id, succeeded('changed material')), { code: 'EXTENSION_CALL_CONFLICT' });
    const other = f.store.createProject({ title: '他书', brief: '隔离夹具', genres: ['科幻'] });
    const otherJob = f.store.createJob(other.id, 1, { planningMode: 'legacy' }), otherLease = f.store.claimJob(other.id, otherJob.id);
    assert.throws(() => f.store.finishExtensionCall(otherLease, call.id, succeeded('forged')), { code: 'EXTENSION_CALL_OWNER' });
    assert.throws(() => f.store.readExtensionArtifact(other.id, otherJob.id, settled.artifactId), { code: 'EXTENSION_ARTIFACT_NOT_FOUND' });
  });

  test('result and call caps are durable, failed oversized settlement has no partial artifact, summary pages exclude material', t => {
    const f = fixture(t); f.install();
    f.store.setProjectExtensions(f.project.id, { skillIds: [], serverIds: ['fixture-server'], limits: { maxCalls: 3, maxResultBytes: 8, maxTotalResultBytes: 16 } });
    f.start(); const a = f.store.beginExtensionCall(f.lease, input(f, 'a')).call;
    assert.throws(() => f.store.finishExtensionCall(f.lease, a.id, succeeded('123456789')), { code: 'INVALID_EXTENSION' });
    assert.equal(f.store.listExtensionCalls(f.project.id, f.job.id)[0].status, 'pending');
    const done = f.store.finishExtensionCall(f.lease, a.id, succeeded('甲😀'));
    const page = f.store.readExtensionArtifact(f.project.id, f.job.id, done.artifactId, { limit: 1 });
    assert.equal(page.text, '甲'); assert.equal(page.nextOffset, 1); assert.equal(page.untrusted, true);
    assert.equal(f.store.readExtensionArtifact(f.project.id, f.job.id, done.artifactId, { offset: 1 }).text, '😀');
    const b = f.store.beginExtensionCall(f.lease, input(f, 'b')).call;
    assert.equal(f.store.listExtensionCalls(f.project.id, f.job.id)[1].artifactId, null);
    f.store.finishExtensionCall(f.lease, b.id, failed());
    f.store.beginExtensionCall(f.lease, input(f, 'c')); f.reopen();
    assert.throws(() => f.store.beginExtensionCall(f.lease, input(f, 'd')), { code: 'EXTENSION_CALL_LIMIT' });
    const latest = f.store.listExtensionCallSummaries(f.project.id, f.job.id, { limit: 2 });
    assert.equal(latest.length, 2); assert.equal(latest[0].status, 'pending'); assert.equal(latest[1].errorCode, 'OUTPUT_LIMIT');
    const older = f.store.listExtensionCallSummaries(f.project.id, f.job.id, { before: latest[1].sequence });
    assert.deepEqual(older.map(row => row.id), [a.id]);
    assert.equal(JSON.stringify([...latest, ...older]).includes('甲'), false);
    assert.equal(Object.hasOwn(older[0], 'args'), false); assert.equal(Object.hasOwn(older[0], 'outcome'), false);
  });

  test('admission reserves pending results across reopen and releases only unused settled bytes', t => {
    const f = fixture(t); f.install();
    f.store.setProjectExtensions(f.project.id, { skillIds: [], serverIds: ['fixture-server'], limits: { maxCalls: 10, maxResultBytes: 8, maxTotalResultBytes: 16 } });
    f.start();
    const aInput = input(f, 'reserved-a'), a = f.store.beginExtensionCall(f.lease, aInput).call;
    const b = f.store.beginExtensionCall(f.lease, input(f, 'reserved-b')).call;
    f.reopen();
    assert.deepEqual(f.store.beginExtensionCall(f.lease, aInput), { call: a, execute: false }, 'idempotent replay does not need another reservation');
    const before = f.store.getEvents(f.project.id, f.job.id);
    assert.throws(() => f.store.beginExtensionCall(f.lease, input(f, 'too-many-pending')), { code: 'EXTENSION_RESULT_LIMIT' });
    assert.deepEqual(f.store.getEvents(f.project.id, f.job.id), before, 'denial creates no started event');
    assert.equal(f.store.listExtensionCalls(f.project.id, f.job.id).length, 2);
    f.store.finishExtensionCall(f.lease, a.id, succeeded('ab'));
    assert.throws(() => f.store.beginExtensionCall(f.lease, input(f, 'still-full')), { code: 'EXTENSION_RESULT_LIMIT' });
    f.store.finishExtensionCall(f.lease, b.id, failed());
    const c = f.store.beginExtensionCall(f.lease, input(f, 'space-released')).call;
    f.store.cancelJob(f.project.id, f.job.id); f.reopen();
    const snapshot = f.store.getRunSnapshot(f.project.id, f.job.id);
    const late = f.store.finishExtensionCall(f.lease, c.id, succeeded('12345678'));
    assert.equal(late.outcome.text, '12345678', 'original owner retains the full reservation after cancel and reopen');
    assert.deepEqual(f.store.getRunSnapshot(f.project.id, f.job.id), snapshot);
    assert.deepEqual(f.store.finishExtensionCall(f.lease, c.id, succeeded('12345678')), late);
  });

  test('a nearly full settled result budget rejects the next call before it creates a pending invocation', t => {
    const f = fixture(t); f.install();
    f.store.setProjectExtensions(f.project.id, { skillIds: [], serverIds: ['fixture-server'], limits: { maxCalls: 10, maxResultBytes: 8, maxTotalResultBytes: 10 } });
    f.start();
    const a = f.store.beginExtensionCall(f.lease, input(f, 'seven-bytes')).call;
    f.store.finishExtensionCall(f.lease, a.id, succeeded('甲😀'));
    f.reopen();
    assert.throws(() => f.store.beginExtensionCall(f.lease, input(f, 'cannot-fit-eight')), { code: 'EXTENSION_RESULT_LIMIT' });
    assert.equal(f.store.listExtensionCalls(f.project.id, f.job.id).length, 1);
  });

  test('two actual processes cannot both reserve the final tool-result space', async t => {
    const f = fixture(t); f.install();
    f.store.setProjectExtensions(f.project.id, { skillIds: [], serverIds: ['fixture-server'], limits: { maxCalls: 10, maxResultBytes: 8, maxTotalResultBytes: 8 } });
    f.start();
    const children = [raceChild(f, 'space-race-a'), raceChild(f, 'space-race-b')];
    await Promise.all(children.map(child => child.wait('ready')));
    for (const child of children) child.process.send({ type: 'go' });
    const outcomes = await Promise.all(children.map(child => child.wait('result')));
    assert.equal(outcomes.filter(result => result.ok).length, 1);
    assert.equal(outcomes.find(result => !result.ok).code, 'EXTENSION_RESULT_LIMIT');
    const winner = outcomes.find(result => result.ok).admission.call;
    assert.equal(f.store.listExtensionCalls(f.project.id, f.job.id).length, 1);
    f.store.pauseOwnedJob(f.lease); f.reopen();
    assert.equal(f.store.finishExtensionCall(f.lease, winner.id, succeeded('12345678')).outcome.text, '12345678');
    await Promise.all(children.map(child => child.exited));
  });

  test('two actual processes cannot both reserve the final tool-call slot', async t => {
    const f = fixture(t); f.install();
    f.store.setProjectExtensions(f.project.id, { skillIds: [], serverIds: ['fixture-server'], limits: { maxCalls: 1, maxResultBytes: 16, maxTotalResultBytes: 32 } });
    f.start();
    const children = [raceChild(f, 'race-a'), raceChild(f, 'race-b')];
    await Promise.all(children.map(child => child.wait('ready')));
    for (const child of children) child.process.send({ type: 'go' });
    const outcomes = await Promise.all(children.map(child => child.wait('result')));
    assert.equal(outcomes.filter(result => result.ok).length, 1);
    assert.equal(outcomes.find(result => !result.ok).code, 'EXTENSION_CALL_LIMIT');
    assert.equal(f.store.listExtensionCalls(f.project.id, f.job.id).length, 1);
    await Promise.all(children.map(child => child.exited));
  });

  test('external artifacts remain outside canon evidence even when their text matches a proposed fact', t => {
    const f = fixture(t); f.install(); f.start();
    const { call } = f.store.beginExtensionCall(f.lease, input(f));
    const result = f.store.finishExtensionCall(f.lease, call.id, succeeded('铜印由许砚持有。'));
    const c = candidate(f);
    checks(f, c, [{ revisionId: result.artifactId, start: 0, end: [...result.outcome.text].length, quote: result.outcome.text }]);
    assert.equal(f.store.getRunAcceptedRevision(f.project.id, f.job.id, result.artifactId), undefined);
    assert.throws(() => f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: 'research-cannot-publish' }), { code: 'QUALITY_BLOCKED' });
    assert.deepEqual(f.store.getCanon(f.project.id), { revision: 0, entries: [] });
    assert.deepEqual(f.store.listAccepted(f.project.id), []);
  });
}
