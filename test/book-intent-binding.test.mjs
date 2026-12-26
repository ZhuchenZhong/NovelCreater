import assert from 'node:assert/strict';
import test from 'node:test';
import { hashText } from '../dist/core/domain.js';
import { submissionBinding, SubmissionWireCollector, sameWireSubmissions } from '../dist/agent/submission-capture.js';
import { normalizeReceivedCalls, validateSubmissionBinding } from '../dist/submissions/domain.js';
import { validateBillingSnapshotV1 } from '../dist/billing/domain.js';

// This fixture tests wire identity, not whether this context is sufficient for a decision.
const context = { project: { id: 'project', policyHash: hashText('policy') }, canon: { revision: 2 }, chapter: 3,
  intent: { scopeId: 'intent-scope-one', scopeHash: hashText('scope'), basis: { planRevision: 4 }, windows: [{ text: '𠮷她把“旧信”收好。' }],
    omitted: { chapters: 1, codePoints: 5000 } } };
const submission = { version: 'book-intent-submission-v1', scopeId: context.intent.scopeId,
  scopeHash: context.intent.scopeHash, action: 'begin-review', chapters: null, instruction: '',
  reason: '交由完整审读判断。', evidence: [], limitations: ['当前只见有限正文窗口。'] };

test('book intent binds the exact full host context and cannot borrow a draft, review or retrieval scope', () => {
  const binding = submissionBinding('book-intent', [context]);
  validateSubmissionBinding(binding);
  assert.equal(binding.contextHash, hashText(JSON.stringify({ operation: 'book-intent', context })));
  assert.equal(binding.intentScopeId, context.intent.scopeId);
  assert.equal(binding.planRevision, context.intent.basis.planRevision);
  const omitted = structuredClone(context); omitted.intent.omitted.codePoints--;
  assert.notEqual(submissionBinding('book-intent', [omitted]).contextHash, binding.contextHash);
  for (const patch of [{ intentScopeId: undefined }, { candidateId: 'candidate' }, { readScopeId: 'canon-read' },
    { materialScopeId: 'material-read' }, { operation: 'draft' }]) {
    assert.throws(() => validateSubmissionBinding({ ...binding, ...patch }), { code: 'INVALID_REQUEST_PREPARATION' });
  }
  const ordinary = submissionBinding('draft', [{ ...context, previousChapters: [] }]);
  assert.equal(ordinary.intentScopeId, undefined); validateSubmissionBinding(ordinary);
});

test('actual responses wire collector preserves intent arguments and rejects SDK repair differences', () => {
  const call = { toolCallId: 'intent-call', toolName: 'submit_book_intent', payload: submission };
  const collector = new SubmissionWireCollector('openai-responses');
  collector.observe({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'function_call',
    call_id: call.toolCallId, name: call.toolName, arguments: JSON.stringify(submission) }] } });
  assert.deepEqual(collector.calls(), [call]);
  assert.deepEqual(normalizeReceivedCalls([call]).calls, [call]);
  assert.equal(sameWireSubmissions([call], [{ name: call.toolName, arguments: submission }]), true);
  assert.equal(sameWireSubmissions([call], [{ name: call.toolName, arguments: { ...submission, action: 'continue-writing', chapters: 1 } }]), false);
  assert.equal(sameWireSubmissions([call], [{ name: 'submit_text', arguments: { text: '不能将意向伪装成正文。' } }]), false);
});

test('intent cost snapshot requires its own operation and phase while legacy writing remains valid', () => {
  const snapshot = { version: 'billing-request-v1', id: 'request', projectId: 'project', projectTitle: '意向机制', jobId: 'job',
    connectionId: 'api', modelId: 'fixture', protocol: 'openai-responses', chapter: 3, candidateId: null,
    phase: 'intent', createdAt: 1, billing: { source: 'custom-api', mode: 'api', displayName: '本机夹具', revision: 1,
      activity: { operation: 'book-intent' } } };
  validateBillingSnapshotV1(snapshot);
  for (const patch of [{ phase: 'draft' }, { candidateId: 'candidate' },
    { billing: { ...snapshot.billing, activity: { operation: 'draft' } } },
    { billing: { ...snapshot.billing, activity: undefined } }]) {
    assert.throws(() => validateBillingSnapshotV1({ ...snapshot, ...patch }));
  }
  validateBillingSnapshotV1({ ...snapshot, phase: 'draft', billing: { ...snapshot.billing, activity: undefined } });
});
