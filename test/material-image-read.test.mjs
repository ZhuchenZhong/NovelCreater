import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { MATERIAL_SCHEMA, MaterialPersistence, evidenceAgainst, storedMaterialReceipts, storedMaterialImageDeliveries, validateMaterialImageDelivery } from '../dist/materials/persistence.js';
import { prepareImageMaterial } from '../dist/materials/image-admission.js';
import { materialRef } from '../dist/materials/domain.js';
import { materialDigest, materialHash, materialUnits } from '../dist/materials/parser.js';
import { BILLING_SCHEMA, BillingPersistence } from '../dist/billing/persistence.js';
import { MATERIAL_IMAGE_READ_LIMITS } from '../dist/materials/types.js';
import { validateImageReadAnchor } from '../dist/materials/image-read.js';

const code = value => error => error?.code === value;
const image = await sharp({ create: { width: 40, height: 25, channels: 4, background: '#bf783a' } }).png().toBuffer();
function fixture(t, { ticking = true } = {}) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE projects(id TEXT PRIMARY KEY) STRICT; CREATE TABLE jobs(id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,project_id TEXT NOT NULL,job_id TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE model_requests(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,job_id TEXT NOT NULL,owner_token TEXT NOT NULL,owner_fence INTEGER NOT NULL,
      chapter INTEGER NOT NULL,candidate_id TEXT,phase TEXT NOT NULL,metadata TEXT NOT NULL,outcome TEXT,created_at INTEGER NOT NULL,finished_at INTEGER) STRICT;
    ${MATERIAL_SCHEMA}${BILLING_SCHEMA}`);
  for (const id of ['p', 'q']) db.prepare('INSERT INTO projects VALUES (?)').run(id);
  for (const id of ['j', 'k']) db.prepare('INSERT INTO jobs VALUES (?)').run(id);
  const state = { now: 1000, generation: 0, sources: [], version: 'material-read-v2', active: true };
  const lease = { projectId: 'p', jobId: 'j', token: 'owner', fence: 1 };
  const host = { now: () => ticking ? state.now++ : state.now, project: id => ({ id }), assertAvailable: () => {}, restorationGeneration: () => state.generation,
    assertLease: value => { if (!state.active || value.token !== lease.token || value.fence !== lease.fence || value.projectId !== lease.projectId || value.jobId !== lease.jobId) throw Object.assign(new Error(), { code: 'LEASE_LOST' }); return { id: 'j' }; },
    assertCreationScope: () => state.sources, creationScopeVersion: () => state.version };
  const store = new MaterialPersistence(db, host), billing = new BillingPersistence(db);
  const tx = fn => { db.exec('BEGIN'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  async function save(raw = image) {
    const cap = await prepareImageMaterial('p', state.generation, raw, 'png');
    return tx(() => store.savePreparedImage('p', { filename: '图.png', title: '参考图', sourceNote: '', format: 'png', encoding: 'binary', purpose: 'idea', selected: true, hidden: false,
      rawBase64: raw.toString('base64'), imageReference: { target: 'scene', description: '甲𠮷说：保留红屋顶。', focus: ['屋顶'] } }, cap));
  }
  function begin(key = 'one') { return tx(() => store.begin(lease, { inputHash: materialHash('input'), creationRevision: 1, creationHash: materialHash('admitted'), attemptKey: `intake:${key}:1` })); }
  function request(id, { settle = 'succeeded', explicit = true, owner = lease.token, fence = lease.fence, projectId = 'p', jobId = 'j', timestamp, eventTimestamp } = {}) {
    const metadata = { connectionId: 'test-connection', modelId: 'test-model', protocol: 'openai-responses' };
    const at = timestamp ?? host.now();
    db.prepare('INSERT INTO model_requests VALUES (?,?,?,?,?,?,NULL,?,?,NULL,?,NULL)').run(id, projectId, jobId, owner, fence, 1, 'draft', JSON.stringify(metadata), at);
    const ordinal = Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id=? AND job_id=? AND type='model.request-started'").get(projectId, jobId).n) + 1;
    db.prepare('INSERT INTO events(project_id,job_id,type,data,created_at) VALUES (?,?,?,?,?)').run(projectId, jobId, 'model.request-started', JSON.stringify({ requestId: id, ...(explicit ? { requestOrdinal: ordinal } : {}) }), eventTimestamp ?? at);
    billing.reserve({ version: 'billing-request-v1', id, projectId, projectTitle: 'test', jobId, ...metadata, chapter: 1, candidateId: null, phase: 'draft', createdAt: at,
      billing: { source: 'legacy', mode: 'unknown', displayName: 'legacy', revision: null } });
    if (settle) finish(id, settle);
    return id;
  }
  function finish(id, status = 'succeeded') {
    const outcome = { status, usage: { status: 'unknown' }, errorCode: status === 'succeeded' ? null : status === 'cancelled' ? 'CANCELLED' : 'PROVIDER_ERROR' };
    const at = host.now(); db.prepare('UPDATE model_requests SET outcome=?,finished_at=? WHERE id=?').run(JSON.stringify(outcome), at, id); billing.settle(id, outcome, at);
  }
  function read(scope, source, call = 'read-image') { return tx(() => store.read(lease, scope.id, call, { kind: 'image', source })); }
  function deliver(scope, read, id, extra = {}) { return tx(() => store.recordImageDelivery(lease, scope.id, { readId: read.id, requestId: id, viewHash: read.result.view.hash, wireHash: read.result.view.hash, ...extra })); }
  const visual = read => ({ kind: 'image', basis: 'visual', readId: read.id, source: read.result.source, artifactHash: read.result.artifactHash, viewHash: read.result.view.hash, path: '/observation' });
  return { db, store, state, lease, tx, save, begin, request, finish, read, deliver, visual };
}

test('image metadata read and host-only bytes use exact source, bounded receipt, and idempotent tool call', async t => {
  const f = fixture(t), version = await f.save(), source = materialRef(version); f.state.sources = [source];
  const scope = f.begin(), read = f.read(scope, source), bytes = f.store.imageForRead(f.lease, scope.id, read.id);
  assert.equal(scope.version, 'material-read-v2'); assert.equal(read.result.kind, 'image');
  assert.deepEqual(read.requestAnchor, { ordinal: 0, requestId: null }); assert.equal(read.units, materialUnits(read));
  assert.equal(read.result.textHash, undefined); assert.equal(read.result.dataBase64, undefined); assert.equal(read.result.view.hash, materialHash(Buffer.from(bytes.dataBase64, 'base64')));
  assert.deepEqual(f.read(scope, source), read); assert.deepEqual(f.store.manifest('p', scope.id).imageDeliveries, []);
  const readEvents = f.db.prepare("SELECT * FROM events WHERE type='material.image-read'").all(); assert.equal(readEvents.length, 1);
  assert.deepEqual(JSON.parse(readEvents[0].data), { scopeId: scope.id, readId: read.id, toolCallId: read.toolCallId, resultHash: read.resultHash, requestAnchor: read.requestAnchor });
  assert.equal(readEvents[0].project_id, scope.projectId); assert.equal(readEvents[0].job_id, scope.jobId); assert.equal(readEvents[0].created_at, read.createdAt);
  assert.throws(() => f.store.read(f.lease, scope.id, 'bad', { kind: 'image', source, url: 'https://invalid.test' }));
  assert.throws(() => f.store.read(f.lease, scope.id, 'text', { kind: 'text', source, offset: 0 }), code('MATERIAL_NOT_TEXT'));
  assert.throws(() => f.store.imageForRead(f.lease, scope.id, 'invented'), code('MATERIAL_SOURCE_NOT_ALLOWED'));
});

test('same-turn, earlier, pending, failed and cancelled requests cannot prove image delivery', async t => {
  const f = fixture(t), version = await f.save(); f.state.sources = [materialRef(version)]; const scope = f.begin();
  f.request('earlier'); f.request('tool-response'); const read = f.read(scope, materialRef(version));
  assert.deepEqual(read.requestAnchor, { ordinal: 2, requestId: 'tool-response' });
  for (const id of ['earlier', 'tool-response']) assert.throws(() => f.deliver(scope, read, id), code('MATERIAL_IMAGE_DELIVERY'));
  for (const [id, settle] of [['pending', null], ['failed', 'failed'], ['cancelled', 'cancelled']]) {
    f.request(id, { settle }); assert.throws(() => f.deliver(scope, read, id), code('MATERIAL_IMAGE_DELIVERY'));
  }
  assert.throws(() => f.store.validateEvidence(f.lease, scope.id, [f.visual(read)], { observation: '红屋顶' }), code('MATERIAL_EVIDENCE'));
  f.request('next-success'); const delivery = f.deliver(scope, read, 'next-success');
  assert.equal(delivery.requestOrdinal, 6); assert.equal(delivery.request.outcome.status, 'succeeded');
  assert.deepEqual(f.deliver(scope, read, 'next-success'), delivery); assert.equal(f.store.manifest('p', scope.id).imageDeliveries.length, 1);
  f.store.validateEvidence(f.lease, scope.id, [f.visual(read)], { observation: '红屋顶' });
});

test('request ownership, project/job, scope source, wire hash and generation are independent gates', async t => {
  const f = fixture(t), version = await f.save(); f.state.sources = [materialRef(version)]; const scope = f.begin(), read = f.read(scope, materialRef(version));
  for (const [id, options] of [['wrong-owner', { owner: 'old' }], ['wrong-fence', { fence: 9 }], ['other-project', { projectId: 'q' }], ['other-job', { jobId: 'k' }]]) {
    f.request(id, options); assert.throws(() => f.deliver(scope, read, id), code('MATERIAL_IMAGE_DELIVERY'));
  }
  f.request('valid'); assert.throws(() => f.deliver(scope, read, 'valid', { wireHash: 'f'.repeat(64) }), code('MATERIAL_IMAGE_DELIVERY'));
  const other = f.begin('other'); assert.throws(() => f.store.imageForRead(f.lease, other.id, read.id), code('MATERIAL_SOURCE_NOT_ALLOWED'));
  f.state.generation++; assert.throws(() => f.store.imageForRead(f.lease, scope.id, read.id), code('MATERIAL_SCOPE_CHANGED'));
  f.state.generation--; f.state.active = false; assert.throws(() => f.deliver(scope, read, 'valid'), code('LEASE_LOST'));
});

test('visual evidence and exact Unicode user-description evidence are distinct and require acknowledged image bytes', async t => {
  const f = fixture(t), version = await f.save(); f.state.sources = [materialRef(version)]; const scope = f.begin(), read = f.read(scope, materialRef(version));
  f.request('seen'); f.deliver(scope, read, 'seen');
  const visual = f.visual(read), description = { ...visual, basis: 'user-description', start: 1, end: 2, quote: '𠮷', path: '/requirement' };
  const submission = { observation: '红屋顶', requirement: '保留来源中的要求' };
  f.store.validateEvidence(f.lease, scope.id, [visual, description], submission);
  for (const changed of [{ ...description, end: 3 }, { ...description, quote: '甲' }, { ...description, start: 0, end: 999, quote: read.result.reference.description },
    { ...visual, quote: 'OCR' }, { ...visual, artifactHash: 'a'.repeat(64) }, { ...visual, path: '/missing' },
    { readId: read.id, source: read.result.source, textHash: 'a'.repeat(64), start: 0, end: 1, quote: '图', path: '/observation' }]) {
    assert.throws(() => f.store.validateEvidence(f.lease, scope.id, [changed], submission));
  }
  f.tx(() => f.store.seal(f.lease, scope.id, scope.binding, [visual, description], submission, { revision: 2, hash: materialHash('result') }));
  assert.equal(f.store.manifest('p', scope.id).scope.sealed, true);
  assert.throws(() => f.store.imageForRead(f.lease, scope.id, read.id), code('MATERIAL_SCOPE_CHANGED'));
});

test('delivery replay survives event global renumber and uses preserved successful billing instead of live pending cleanup', async t => {
  const f = fixture(t), version = await f.save(); f.state.sources = [materialRef(version)]; const scope = f.begin();
  f.request('legacy', { explicit: false }); const read = f.read(scope, materialRef(version)); f.request('seen'); const delivery = f.deliver(scope, read, 'seen');
  f.db.exec('UPDATE events SET sequence=sequence+1000');
  f.db.prepare('UPDATE model_requests SET outcome=?,finished_at=10000,owner_token=? WHERE id=?').run(JSON.stringify({ status: 'failed', usage: { status: 'unknown' }, errorCode: 'CANCELLED' }), 'restored-owner', 'seen');
  validateMaterialImageDelivery(f.db, scope, [read], delivery);
  const stored = storedMaterialImageDeliveries(f.db, 'p', scope.id); assert.deepEqual(stored, [delivery]);
  evidenceAgainst(scope, storedMaterialReceipts(f.db, 'p', scope.id), [f.visual(read)], { observation: '参考' }, stored);
  f.db.prepare('UPDATE billing_requests SET outcome=NULL,finished_at=NULL WHERE request_id=?').run('seen');
  assert.throws(() => validateMaterialImageDelivery(f.db, scope, [read], delivery), code('MATERIAL_IMAGE_DELIVERY'));
});

test('new delivery requires explicit stable request ordinal, including equal timestamp requests', async t => {
  const f = fixture(t, { ticking: false }), version = await f.save(); f.state.sources = [materialRef(version)]; const scope = f.begin();
  f.request('same-time-before'); const read = f.read(scope, materialRef(version));
  f.request('same-time-after'); const equalTime = f.deliver(scope, read, 'same-time-after'); assert.equal(equalTime.requestOrdinal, 2);
  assert.equal(equalTime.request.createdAt, read.createdAt); assert.equal(equalTime.request.finishedAt, read.createdAt);
  const timestamp = f.state.now++; const eventTimestamp = f.state.now++;
  f.request('later-event-tick', { timestamp, eventTimestamp }); assert.equal(f.deliver(scope, read, 'later-event-tick').requestOrdinal, 3);
  f.request('missing-ordinal', { explicit: false }); assert.throws(() => f.deliver(scope, read, 'missing-ordinal'), code('MATERIAL_IMAGE_DELIVERY'));
  f.request('wrong-ordinal'); f.db.prepare("UPDATE events SET data=? WHERE json_extract(data,'$.requestId')=?").run(JSON.stringify({ requestId: 'wrong-ordinal', requestOrdinal: 100 }), 'wrong-ordinal');
  assert.throws(() => f.deliver(scope, read, 'wrong-ordinal'), code('MATERIAL_IMAGE_DELIVERY'));
});

test('rehashed forged delivery cannot change request, scope, view or original request metadata', async t => {
  const f = fixture(t), version = await f.save(); f.state.sources = [materialRef(version)]; const scope = f.begin(), read = f.read(scope, materialRef(version));
  f.request('seen'); const original = f.deliver(scope, read, 'seen');
  for (const patch of [{ requestOrdinal: 0 }, { scopeId: 'other' }, { readId: 'other' }, { viewHash: 'a'.repeat(64), wireHash: 'a'.repeat(64) },
    { request: { ...original.request, modelId: 'different' } }, { requestAnchor: { ordinal: 0, requestId: 'invented' } }]) {
    const { hash: _, ...body } = { ...original, ...patch }, forged = { ...body, hash: materialDigest(body) };
    assert.throws(() => validateMaterialImageDelivery(f.db, scope, [read], forged));
  }
});

test('legacy text scopes keep exact receipt/manifest shape and cannot be upgraded by an image query', async t => {
  const f = fixture(t); f.state.version = 'material-read-v1';
  const v = f.tx(() => f.store.save('p', { filename: '文.txt', title: '文', sourceNote: '', format: 'txt', encoding: 'utf-8', purpose: 'idea', selected: true, hidden: false, rawBase64: Buffer.from('甲𠮷乙').toString('base64') }));
  f.state.sources = [materialRef(v)]; const scope = f.begin();
  const read = f.tx(() => f.store.read(f.lease, scope.id, 'text', { kind: 'text', source: materialRef(v), offset: 0 }));
  assert.equal(Object.hasOwn(read, 'requestAnchor'), false); assert.equal(Object.hasOwn(f.store.manifest('p', scope.id), 'imageDeliveries'), false);
  assert.equal(f.db.prepare('SELECT request_anchor FROM material_reads WHERE id=?').get(read.id).request_anchor, null);
  assert.equal(read.resultHash, materialDigest(read.result)); assert.equal(read.units, materialUnits(read));
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='material.image-read'").get().n, 0);
  const imageVersion = await f.save(); f.state.sources = [materialRef(imageVersion)]; const legacyImageScope = f.begin('legacy-image');
  assert.throws(() => f.read(legacyImageScope, materialRef(imageVersion)), code('MATERIAL_SOURCE_NOT_ALLOWED'));
});

test('image read receipt and ordering event roll back together if the event cannot be stored', async t => {
  const f = fixture(t), version = await f.save(), source = materialRef(version); f.state.sources = [source]; const scope = f.begin();
  f.db.exec("CREATE TRIGGER deny_image_read BEFORE INSERT ON events WHEN NEW.type='material.image-read' BEGIN SELECT RAISE(ABORT,'event rejected'); END;");
  assert.throws(() => f.read(scope, source), /event rejected/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_reads').get().n, 0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='material.image-read'").get().n, 0);
  f.db.exec('DROP TRIGGER deny_image_read');
  const read = f.read(scope, source); assert.ok(validateImageReadAnchor(f.db, scope, read));
});

test('image read ordering event is unique and matches the entire saved receipt identity', async t => {
  const f = fixture(t), version = await f.save(); f.state.sources = [materialRef(version)]; const scope = f.begin(), read = f.read(scope, materialRef(version));
  const original = f.db.prepare("SELECT * FROM events WHERE type='material.image-read'").get();
  const data = JSON.parse(original.data);
  const insert = row => f.db.prepare('INSERT INTO events(project_id,job_id,type,data,created_at) VALUES (?,?,?,?,?)').run(row.project_id, row.job_id, row.type, row.data, row.created_at);
  for (const patch of [{ project_id: 'q' }, { job_id: 'k' }, { created_at: original.created_at + 1 },
    ...[{ scopeId: 'other' }, { toolCallId: 'other' }, { resultHash: 'a'.repeat(64) }, { requestAnchor: { ordinal: 1, requestId: 'invented' } }, { extra: true }]
      .map(change => ({ data: JSON.stringify({ ...data, ...change }) }))]) {
    f.db.prepare("DELETE FROM events WHERE type='material.image-read'").run(); insert({ ...original, ...patch });
    assert.throws(() => validateImageReadAnchor(f.db, scope, read), undefined, JSON.stringify(patch));
  }
  f.db.prepare("DELETE FROM events WHERE type='material.image-read'").run();
  assert.throws(() => validateImageReadAnchor(f.db, scope, read), code('MATERIAL_IMAGE_DELIVERY'));
  insert(original); insert(original);
  assert.throws(() => validateImageReadAnchor(f.db, scope, read), code('MATERIAL_IMAGE_DELIVERY'));
});

test('read event order rejects coherently rehashed zero or earlier anchors at equal timestamps', async t => {
  const f = fixture(t, { ticking: false }), version = await f.save(); f.state.sources = [materialRef(version)]; const scope = f.begin();
  f.request('first'); f.request('latest'); const original = f.read(scope, materialRef(version));
  for (const anchor of [{ ordinal: 0, requestId: null }, { ordinal: 1, requestId: 'first' }, { ordinal: 2, requestId: 'first' }]) {
    const read = { ...original, requestAnchor: anchor };
    do { read.units = materialUnits(read); } while (read.units !== materialUnits(read));
    f.db.prepare('UPDATE material_reads SET request_anchor=?,result_units=? WHERE id=?').run(JSON.stringify(anchor), read.units, read.id);
    f.db.prepare("UPDATE events SET data=? WHERE type='material.image-read'").run(JSON.stringify({ scopeId: scope.id, readId: read.id, toolCallId: read.toolCallId, resultHash: read.resultHash, requestAnchor: anchor }));
    assert.throws(() => validateImageReadAnchor(f.db, scope, read), code('MATERIAL_IMAGE_DELIVERY'));
  }
});

test('a later request event cannot certify a request or event timestamp predating the image read', async t => {
  const f = fixture(t), version = await f.save(); f.state.sources = [materialRef(version)]; const scope = f.begin(), read = f.read(scope, materialRef(version));
  f.request('old-request-time', { timestamp: read.createdAt - 1, eventTimestamp: read.createdAt });
  assert.throws(() => f.deliver(scope, read, 'old-request-time'), code('MATERIAL_IMAGE_DELIVERY'));
  f.request('old-event-time', { timestamp: read.createdAt, eventTimestamp: read.createdAt - 1 });
  assert.throws(() => f.deliver(scope, read, 'old-event-time'), code('MATERIAL_IMAGE_DELIVERY'));
  f.request('valid'); assert.equal(f.deliver(scope, read, 'valid').requestId, 'valid');
});

test('image scope permits only its one fixed image and rejects a valid prepared view above the model byte cap', async t => {
  const f = fixture(t), a = await f.save(), b = await f.save(); f.state.sources = [materialRef(a), materialRef(b)];
  const scope = f.begin('many'); assert.throws(() => f.read(scope, materialRef(a)), code('MATERIAL_SOURCE_NOT_ALLOWED'));
  const noise = Buffer.alloc(700 * 700 * 3); let seed = 1;
  for (let i = 0; i < noise.length; i++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; noise[i] = seed & 255; }
  const raw = await sharp(noise, { raw: { width: 700, height: 700, channels: 3 } }).png().toBuffer();
  const huge = await f.save(raw); assert.ok(huge.extraction.view.bytes > MATERIAL_IMAGE_READ_LIMITS.viewBytes);
  f.state.sources = [materialRef(huge)]; const bounded = f.begin('large'); assert.throws(() => f.read(bounded, materialRef(huge)), code('MATERIAL_IMAGE_READ_LIMIT'));
  assert.equal(f.store.manifest('p', bounded.id).reads.length, 0);
});
