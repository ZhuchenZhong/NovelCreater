import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { prepareMaterialUpdateDelivery } from '../dist/creation/material-update-admission.js';

const root = resolve('.test-runs/material-update-capacity');
const code = value => error => error?.code === value;
const usage = { status: 'known', inputTokens: 120, outputTokens: 30, cachedInputTokens: null, reasoningTokens: null };
const outcome = { status: 'succeeded', usage, errorCode: null };
const metadata = { connectionId: 'fixture-update', modelId: 'local-fixture', protocol: 'openai-completions',
  billing: { source: 'openrouter', mode: 'api', displayName: '本机受控OpenRouter账单夹具', revision: 1 } };
const rows = (cost, table) => cost.tableRows[table] ?? 0;

function fixture(t) {
  mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, 'case-')), path = join(directory, 'project.sqlite'), stores = [];
  const open = (name = 'project.sqlite', options = {}) => { const store = new NovelStore(join(directory, name), { now: () => 10000, ...options }); stores.push(store); return store; };
  const f = { path, directory, open, store: open() };
  t.after(() => {
    for (const store of stores) store.close();
    const child = relative(root, directory); assert(child && !child.startsWith('..') && !isAbsolute(child));
    rmSync(directory, { recursive: true, force: true });
  });
  f.project = f.store.createProject({ title: '材料更新容量', genres: ['关系'], brief: '实际开书与版本材料，用受控返回验证容量边界。' });
  const job = f.store.createJob(f.project.id, 1), lease = f.store.claimJob(f.project.id, job.id, 300000);
  for (let i = 0; i < 4; i++) {
    const before = f.store.getJobCreation(f.project.id, job.id).state;
    const state = f.store.beginCreationAttempt(lease, { revision: before.revision, hash: before.hash }).state;
    f.store.submitCreation(lease, { revision: state.revision, hash: state.hash }, creationSubmission(f.store.getCreationContext(f.project.id, job.id)));
  }
  f.store.cancelJob(f.project.id, job.id);
  const material = f.store.saveMaterial(f.project.id, { filename: '新增设定.md', title: '不得失忆', sourceNote: '作者输入',
    format: 'md', encoding: 'utf-8', purpose: 'requirement', selected: true, hidden: false,
    rawBase64: Buffer.from('渡口医生始终记得两封信，不能失忆。𠮷').toString('base64') });
  const input = f.store.prepareMaterialUpdateInput(f.project.id, { changes: [{ kind: 'add', source: { materialId: material.materialId, version: material.version, hash: material.hash } }],
    intent: '采用新要求并保留原设计。', scope: { kind: 'future-only' } });
  f.task = f.store.createMaterialUpdateTask(f.project.id, { requestId: 'capacity-update', input, connectionId: metadata.connectionId,
    budget: { maxRequests: 12, unknownUsagePolicy: 'stop' } });
  f.lease = f.store.claimMaterialUpdateTask(f.project.id, f.task.id, 300000);
  f.scope = f.store.prepareMaterialUpdateWork(f.lease); assert.equal(f.scope.phase, 'intake');
  const inner = f.scope.input, segment = inner.scope.segments[0];
  const evidence = { scopeId: inner.scopeId, source: segment.source, textHash: segment.textHash,
    start: segment.start, end: segment.start + 1, quote: [...segment.text][0] };
  f.submission = { version: 'material-update-intake-submission-v1', scopeId: inner.scopeId, disposition: 'use',
    summary: '保留医生不得失忆的要求。', reason: '完整原文中明确约束。',
    facts: [{ key: 'memory', text: '医生始终记得两封信。', authority: 'requirement' }], conflicts: [],
    sourceUses: [{ ...evidence, path: '/summary' }, { ...evidence, path: '/facts/0/text' }] };
  f.raw = { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
    toolCalls: [{ id: 'material-capacity-call', name: f.scope.toolName, arguments: JSON.stringify(f.submission) }] };
  f.reserved = () => f.store.getProjectCapacityUsage(f.project.id).materialUpdateReserved;
  f.begin = () => f.store.beginMaterialUpdateRequest(f.lease, { scopeId: f.scope.id, metadata });
  f.deliver = call => f.store.recordMaterialUpdateDelivery(call.ticket, prepareMaterialUpdateDelivery(call.request.binding,
    { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: call.packet.text }] }) }));
  f.reopen = capacityLimits => { f.store.close(); f.store = open('project.sqlite', { capacityLimits }); };
  f.read = (sql, ...values) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return db.prepare(sql).get(...values); } finally { db.close(); }
  };
  return f;
}

test('material update prepays raw and current result, retains adoption across close and pause, and admits the next scope separately', t => {
  const f = fixture(t), call = f.begin();
  f.raw.text = '𠮷'.repeat(128000 - [...JSON.stringify(f.raw)].length);
  assert.equal([...JSON.stringify(f.raw)].length, 128000); assert(Buffer.byteLength(JSON.stringify(f.raw)) > 500000);
  const admitted = f.store.getProjectCapacityUsage(f.project.id).usage;
  assert.equal(rows(f.reserved(), 'material_update_received_outputs'), 1);
  assert.equal(rows(f.reserved(), 'billing_observations'), 128);
  assert(f.reserved().logicalBytes > 1000000, 'full current work result and exact-binding original are both reserved');
  f.reopen({ compressedBytes: admitted.frameBytes, expandedBytes: admitted.logicalBytes,
    recordBytes: admitted.maxRecordBytes, totalRows: admitted.rows, stagePages: admitted.stagePages,
    tableRows: Math.max(...Object.values(admitted.tableRows)) });
  f.deliver(call);
  f.store.recordReceivedMaterialUpdateOutput(call.ticket, f.raw);
  const observation = { source: 'response-usage', usage, cost: { currency: 'USD', amount: '0.0003' } };
  f.store.observeMaterialUpdateRequest(call.ticket, observation);
  f.store.observeMaterialUpdateRequest(call.ticket, observation);
  assert.equal(rows(f.reserved(), 'billing_observations'), 127, 'duplicate observation consumes no second slot');
  f.store.settleMaterialUpdateRequest(call.ticket, outcome);
  f.store.closeMaterialUpdateRequest(call.ticket);
  const channel = () => JSON.parse(f.read('SELECT cost FROM capacity_material_update_channels WHERE request_id=?', call.request.id).cost);
  assert.equal(channel().rows, 0, 'adoption updates the existing work row');
  assert(channel().logicalBytes >= 512000, 'accounting close retains the work result growth');
  const oldLease = f.lease;
  f.store.pauseOwnedMaterialUpdateTask(f.lease, 'paused-before-adoption');
  assert(channel().logicalBytes >= 512000, 'pause must retain the recoverable same-generation result');
  f.store.resumeMaterialUpdateTask(f.project.id, f.task.id);
  f.lease = f.store.claimMaterialUpdateTask(f.project.id, f.task.id, 300000);
  assert.throws(() => f.store.adoptMaterialUpdateResult(oldLease, call.request.id, f.submission), code('MATERIAL_UPDATE_LEASE_LOST'));
  assert.equal(f.store.getRecoverableMaterialUpdateRequest(f.lease, f.scope.id).request.id, call.request.id);
  const closed = f.store.getProjectCapacityUsage(f.project.id).usage;
  f.reopen({ totalRows: closed.rows });
  const result = f.store.adoptMaterialUpdateResult(f.lease, call.request.id, f.submission);
  assert.equal(result.requestId, call.request.id); assert.equal(channel().logicalBytes, 0);
  const after = f.store.getProjectCapacityUsage(f.project.id).usage;
  for (const key of ['frameBytes', 'logicalBytes', 'rows', 'stagePages', 'maxRecordBytes']) assert(after[key] <= admitted[key], key);
  assert.throws(() => f.store.prepareMaterialUpdateWork(f.lease), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.equal(f.store.getMaterialUpdateHistory(f.project.id, f.task.id).length, 1);
  assert.equal(f.store.getMaterialUpdateHistory(f.project.id, f.task.id)[0].result.id, result.id);
  assert.equal(f.store.listMaterialUpdateRequests(f.project.id, f.task.id).items.length, 1);
  assert.equal(f.store.getBillingRequest(call.request.id).cost.amount, '0.0003');
  t.diagnostic(JSON.stringify({ actualRawBytes: Buffer.byteLength(JSON.stringify(f.raw)), rawCodePoints: 128000, nextScopeRejectedAfterAdoption: true }));
});

test('material update replacement preserves late raw and accounting capacity without restoring the old adoption capability', t => {
  const f = fixture(t), before = f.store.exportProjectBackup(f.project.id), call = f.begin(); f.deliver(call);
  f.store.pauseOwnedMaterialUpdateTask(f.lease, 'replace-while-draining');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.equal(f.read('SELECT COUNT(*) n FROM material_update_requests WHERE id=?', call.request.id).n, 0);
  assert.equal(f.read('SELECT COUNT(*) n FROM material_update_request_authorities WHERE request_id=? AND closed_at IS NULL', call.request.id).n, 1);
  assert.equal(rows(f.reserved(), 'material_update_received_outputs'), 1);
  assert.equal(rows(f.reserved(), 'billing_observations'), 128);
  f.store.recordReceivedMaterialUpdateOutput(call.ticket, f.raw);
  f.store.observeMaterialUpdateRequest(call.ticket, { source: 'response-usage', usage, cost: { currency: 'USD', amount: '0.0007' } });
  assert.equal(rows(f.reserved(), 'billing_observations'), 127);
  f.store.settleMaterialUpdateRequest(call.ticket, outcome); f.store.closeMaterialUpdateRequest(call.ticket);
  assert.equal(JSON.parse(f.read('SELECT cost FROM capacity_material_update_channels WHERE request_id=?', call.request.id).cost).logicalBytes, 0);
  assert.throws(() => f.store.adoptMaterialUpdateResult(f.lease, call.request.id, f.submission), code('MATERIAL_UPDATE_LEASE_LOST'));
  const serialized = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(serialized);
  assert.equal(archive.rows.material_update_requests.length, 0);
  assert.deepEqual(JSON.parse(archive.rows.material_update_received_outputs[0].payload), f.raw);
  assert.equal(f.store.getBillingRequest(call.request.id).cost.amount, '0.0007');
  const imported = f.open('import.sqlite'); imported.restoreProjectBackup(serialized, { mode: 'import' });
  assert.equal(imported.getBillingRequest(call.request.id).cost.amount, '0.0007');
  assert.equal(imported.getProjectCapacityUsage(f.project.id).materialUpdateReserved.rows, 0);
  assert.equal(imported.getMaterialUpdateHistory(f.project.id, f.task.id)[0].result, null);
  assert.throws(() => imported.recordReceivedMaterialUpdateOutput(call.ticket, f.raw), code('MATERIAL_UPDATE_REQUEST_OWNER'));
});

test('material update refuses an unreservable request before any request, billing or authority is persisted', t => {
  const f = fixture(t), before = f.store.getProjectCapacityUsage(f.project.id).usage;
  f.reopen({ totalRows: before.rows });
  assert.throws(f.begin, code('PROJECT_CAPACITY_EXCEEDED'));
  assert.equal(f.read('SELECT COUNT(*) n FROM material_update_requests').n, 0);
  assert.equal(f.read('SELECT COUNT(*) n FROM material_update_request_authorities').n, 0);
  assert.equal(f.read("SELECT COUNT(*) n FROM billing_requests WHERE json_extract(snapshot,'$.subject.kind')='creation-update'").n, 0);
  assert.equal(f.read('SELECT COUNT(*) n FROM capacity_material_update_channels').n, 0);
  assert.equal(f.store.getMaterialUpdateHistory(f.project.id, f.task.id).length, 1);
});
