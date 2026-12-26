import test from 'node:test';
import assert from 'node:assert/strict';
import { Value } from 'typebox/value';
import { BOOK_INTENT_INSTRUCTIONS, bookIntentContextHash, bookIntentSubmissionSchema,
  validateBookIntentContext, validateBookIntentSubmission } from '../dist/book-closure/intent-domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { creationRunProjections } from '../dist/creation/domain.js';
import { materials, inputHash } from './helpers/creation-fixtures.mjs';
import { intentContext, intentSubmission, sealIntent } from './helpers/book-intent-fixture.mjs';
const code = expected => error => error?.code === expected;

test('intent permits writing, beginning independent review and unavailable, never a completion verdict', () => {
  const context = intentContext(); validateBookIntentContext(context);
  for (const action of ['continue-writing', 'begin-review', 'unavailable']) {
    const submission = intentSubmission(context, { action, chapters: action === 'continue-writing' ? 2 : null });
    assert(Value.Check(bookIntentSubmissionSchema, submission));
    assert.deepEqual(validateBookIntentSubmission(submission, context), submission);
  }
  assert.throws(() => validateBookIntentSubmission(intentSubmission(context, { action: 'complete', chapters: null }), context), code('BOOK_INTENT_INVALID'));
  assert.throws(() => validateBookIntentSubmission(intentSubmission(context, { complete: true }), context), code('BOOK_INTENT_INVALID'));
  assert.match(BOOK_INTENT_INSTRUCTIONS, /不表示全书已经完成/);
  assert.match(BOOK_INTENT_INSTRUCTIONS, /不能自动证明成书/);
});

test('continue uses the fixed host chapter cap and nonempty instruction; other actions cannot smuggle writing', () => {
  const context = intentContext(); context.intent.maxContinueChapters = 3; sealIntent(context);
  for (const chapters of [0, 4, 1.5, null]) assert.throws(() => validateBookIntentSubmission(intentSubmission(context, { chapters }), context), code('BOOK_INTENT_INVALID'));
  assert.throws(() => validateBookIntentSubmission(intentSubmission(context, { instruction: ' ' }), context), code('BOOK_INTENT_INVALID'));
  assert.throws(() => validateBookIntentSubmission(intentSubmission(context, { action: 'begin-review', chapters: 1 }), context), code('BOOK_INTENT_INVALID'));
  assert.equal(validateBookIntentSubmission(intentSubmission(context, { action: 'begin-review', chapters: null, instruction: '' }), context).action, 'begin-review');
});

test('Unicode codepoint evidence must quote an exact currently supplied window and text identity', () => {
  const context = intentContext(), valid = intentSubmission(context); assert.equal(valid.evidence[0].quote, '她𠮷把');
  assert.equal(validateBookIntentSubmission(valid, context).evidence[0].end, 3);
  for (const patch of [{ quote: '她𠮷改' }, { textHash: 'f'.repeat(64) }, { revisionId: 'other-published' }, { start: 1, end: 4 }]) {
    const value = structuredClone(valid); Object.assign(value.evidence[0], patch);
    assert.throws(() => validateBookIntentSubmission(value, context), code('BOOK_INTENT_EVIDENCE_INVALID'));
  }
  const utf16 = structuredClone(valid); utf16.evidence[0].end = 4;
  assert.throws(() => validateBookIntentSubmission(utf16, context), code('BOOK_INTENT_INVALID'));
  const duplicate = structuredClone(valid); duplicate.evidence.push(structuredClone(duplicate.evidence[0]));
  assert.throws(() => validateBookIntentSubmission(duplicate, context), code('BOOK_INTENT_INVALID'));
});

test('unavailable may lack evidence; continue and beginning review require current prose evidence', () => {
  const context = intentContext();
  for (const action of ['continue-writing', 'begin-review']) assert.throws(() => validateBookIntentSubmission(intentSubmission(context,
    { action, chapters: action === 'continue-writing' ? 1 : null, evidence: [] }), context), code('BOOK_INTENT_INVALID'));
  assert.equal(validateBookIntentSubmission(intentSubmission(context, { action: 'unavailable', chapters: null, evidence: [] }), context).action, 'unavailable');
});

test('scope hash binds full context and parent identity but excludes only its own two identity fields', () => {
  const context = intentContext(), original = context.intent.scopeHash;
  const renamed = structuredClone(context); renamed.intent.scopeId = 'renamed'; renamed.intent.scopeHash = 'f'.repeat(64);
  assert.equal(bookIntentContextHash(renamed), original);
  for (const mutate of [c => c.project.brief += '变', c => c.intent.batch++, c => c.intent.stepId += '-changed',
    c => c.intent.completionTaskId += '-changed', c => c.intent.basis.restorationGeneration++, c => c.intent.maxContinueChapters--,
    c => c.intent.basis.planRevision = 1]) {
    const altered = structuredClone(context); mutate(altered);
    assert.notEqual(bookIntentContextHash(altered), original);
    assert.throws(() => validateBookIntentContext(altered), code('BOOK_INTENT_SCOPE_CHANGED'));
  }
});

test('partial published windows declare both wholly omitted chapters and unprovided codepoints', () => {
  const context = intentContext(); context.project.acceptedChapterCount = 3; context.chapter = 4;
  context.intent.basis.accepted.chapterCount = 3; context.intent.basis.accepted.codePoints += 200;
  context.intent.omitted = { chapters: 2, codePoints: 200 }; sealIntent(context); validateBookIntentContext(context);
  for (const key of ['chapters', 'codePoints']) {
    const bad = structuredClone(context); bad.intent.omitted[key]--; sealIntent(bad);
    assert.throws(() => validateBookIntentContext(bad), code('BOOK_INTENT_INVALID'));
  }
  const window = context.intent.windows[0]; window.text = [...window.text].slice(3).join(''); window.start = 3;
  context.intent.omitted.codePoints += 3; sealIntent(context); validateBookIntentContext(context);
  const old = intentSubmission(intentContext()); old.scopeHash = context.intent.scopeHash;
  assert.throws(() => validateBookIntentSubmission(old, context), code('BOOK_INTENT_EVIDENCE_INVALID'));
});

test('overlap and conflicting source identities cannot inflate supplied coverage', () => {
  for (const patch of [{}, { revisionId: 'another' }, { textHash: 'f'.repeat(64) }]) {
    const context = intentContext(); context.intent.windows.push({ ...context.intent.windows[0], ...patch }); sealIntent(context);
    assert.throws(() => validateBookIntentContext(context), code('BOOK_INTENT_INVALID'));
  }
});

test('previous result is context only; a newly published identity invalidates historical evidence', () => {
  const old = intentContext(), submission = intentSubmission(old), context = structuredClone(old);
  context.intent.previous = { id: 'prior-result', hash: hashNarrativeValue(submission), submission };
  context.intent.windows[0].revisionId = 'published-replacement'; context.intent.batch++; sealIntent(context); validateBookIntentContext(context);
  assert.throws(() => validateBookIntentSubmission(submission, context), code('BOOK_INTENT_SCOPE_CHANGED'));
  const copied = { ...submission, scopeHash: context.intent.scopeHash };
  assert.throws(() => validateBookIntentSubmission(copied, context), code('BOOK_INTENT_EVIDENCE_INVALID'));
  validateBookIntentSubmission(intentSubmission(context), context);
});

test('complete serialized input and output exceed limits explicitly without truncation', () => {
  const context = intentContext(); context.project.brief = '文'.repeat(49000); sealIntent(context);
  assert.throws(() => validateBookIntentContext(context), code('BOOK_INTENT_INPUT_LIMIT'));
  const valid = intentContext(), submission = intentSubmission(valid);
  submission.reason = '文'.repeat(4000); submission.instruction = '文'.repeat(4000);
  submission.limitations = Array.from({ length: 16 }, () => '文'.repeat(1600));
  submission.evidence = Array.from({ length: 32 }, (_, i) => ({ ...submission.evidence[0], start: i, end: i + 1000, quote: '文'.repeat(1000) }));
  assert.throws(() => validateBookIntentSubmission(submission, valid), code('BOOK_INTENT_OUTPUT_LIMIT'));
});

test('JSON hidden, accessor, undefined, cyclic, sparse and malformed Unicode values cannot disappear before hashing', () => {
  for (const mutate of [c => c.intent.extra = undefined, c => Object.defineProperty(c.intent, 'hidden', { value: 1 }),
    c => Object.defineProperty(c.intent, 'extra', { enumerable: true, get() { throw new Error('Accessor executed'); } }),
    c => c.intent.previous = c, c => delete c.intent.windows[0], c => c.project.brief = '\ud800']) {
    const context = intentContext(); mutate(context);
    assert.throws(() => validateBookIntentContext(context), code('BOOK_INTENT_INVALID'));
  }
});

test('actual design projections are included in scope as author intent, with fixed ref and full schema', () => {
  const context = intentContext(), projections = creationRunProjections(materials(), inputHash);
  const ref = { revision: 1, inputHash, hash: hashNarrativeValue(projections) };
  context.intent.basis.creationRef = ref; context.creative = { ref, ...projections }; sealIntent(context); validateBookIntentContext(context);
  const altered = structuredClone(context); altered.creative.author.guide.architecture.book.endingDirection += '变';
  assert.throws(() => validateBookIntentContext(altered), code('BOOK_INTENT_SCOPE_CHANGED'));
  const missing = structuredClone(context); delete missing.creative.author; sealIntent(missing);
  assert.throws(() => validateBookIntentContext(missing), code('BOOK_INTENT_INVALID'));
});

test('historical coverage remains author assessment and cannot replace current evidence', () => {
  const context = intentContext(); context.intent.coverage = { currentChapter: 2, accepted: structuredClone(context.intent.basis.accepted),
    target: { unit: 'unicode-codepoints', min: 1000, max: 10000 }, plannedThroughChapter: 8, remainingPlannedCodePoints: 7000,
    latest: null, usable: false, due: ['initial'], phaseLabels: [{ key: 'arrival', title: '归来' }], setupLabels: [{ key: 'key', seed: '归还钥匙' }] };
  sealIntent(context); validateBookIntentContext(context);
  const altered = structuredClone(context); altered.intent.coverage.phaseLabels[0].title = '离开';
  assert.throws(() => validateBookIntentContext(altered), code('BOOK_INTENT_SCOPE_CHANGED'));
  const submission = intentSubmission(context); submission.evidence[0] = { ...submission.evidence[0], revisionId: 'planned-scene' };
  assert.throws(() => validateBookIntentSubmission(submission, context), code('BOOK_INTENT_EVIDENCE_INVALID'));
});
