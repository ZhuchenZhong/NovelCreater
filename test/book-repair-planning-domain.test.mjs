import test from 'node:test';
import assert from 'node:assert/strict';
import { Value } from 'typebox/value';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { closureIssueHash, CLOSURE_LEDGER_LIMITS } from '../dist/book-closure/ledger.js';
import { compileBookRepairTargetDocument, compileBookRepairTargetUniverse } from '../dist/book-closure/repair-target-domain.js';
import { BOOK_REPAIR_PLANNING_LIMITS, bookRepairPlanningScopeHash, validateBookRepairPlanningInput,
  verifyBookRepairPlanningSource, validateBookRepairPlanningSubmission, compileBookRepairTargetWorkPlan,
  bookRepairPlanningSubmissionSchema } from '../dist/book-closure/repair-planning-domain.js';
import { aggregateInput, currentIssue, storedConcern } from './helpers/book-aggregate-review-domain-fixture.mjs';

// Pure authoritative-source/sequence tests. No model call, actual delivery,
// billing or adoption is created; these passing tests cannot prove model reading.
const code = value => error => error?.code === value;
const INVALID = 'BOOK_REPAIR_PLANNING_INVALID';
const bind = scope => ({ scopeId: `repair-planning-${hash(scope)}`, scopeHash: hash(scope), scope });
const raw = (name = 'issue') => ({ requestId: `request-${name}`, outputId: `output-${name}`, outputHash: hash(`output-${name}`),
  toolCallId: `tool-${name}`, argumentsHash: hash(`original-arguments-${name}`) });
function fixture({ long = false, kind = 'issue', action = { kind: 'revision', startChapter: 2 }, chapterCount = 5 } = {}) {
  const aggregate = aggregateInput(), basis = { projectId: 'repair-project', taskId: aggregate.scope.taskId,
    runId: aggregate.scope.runId, basisHash: aggregate.scope.basisHash, ledgerHash: hash('current-ledger') };
  const issue = currentIssue(aggregate);
  if (long) { issue.question = '头部𠮷：' + '完整修订目标及证据。'.repeat(3000) + '：唯一尾部标记'; const { hash: _, ...body } = issue; issue.hash = closureIssueHash(body); }
  const source = kind === 'issue' ? { kind, issue, ledgerHash: basis.ledgerHash, raw: raw() }
    : { kind, scopeId: 'original-producer-scope', resultId: 'original-producer-result', requestId: 'request-concern', index: 0,
      concern: storedConcern(), raw: raw('concern') };
  const universe = compileBookRepairTargetUniverse(basis, [source]), document = compileBookRepairTargetDocument(basis, source);
  return { basis, source, document, scope: { version: 'book-repair-planning-scope-v1', purpose: 'book-repair-plan', taskId: basis.taskId, runId: basis.runId, basisHash: basis.basisHash,
    finalResultId: 'adopted-final-result', finalResultHash: hash('adopted-final-submission'), chapterCount, action,
    targetSet: universe.commitment, targetIndex: 0, targetIdentity: universe.targets[0].identity } };
}
const assignment = (startChapter = 2, endChapter = 5, extra = {}) => ({ startChapter, endChapter,
  instruction: '保留归信结果，补足人物主动交信的动机与后续影响。', criteria: ['新稿需有可核对的行动及后果。'], ...extra });
function inputAt(f, index = 0, previous = null) {
  return bind({ ...structuredClone(f.scope), document: { manifest: structuredClone(f.document.manifest), page: structuredClone(f.document.pages[index]) }, previous });
}
function submission(input, extra = {}) {
  const last = input.scope.document.page.index === input.scope.document.manifest.pageCount - 1;
  const action = input.scope.action, start = action.kind === 'revision' ? action.startChapter : input.scope.chapterCount + 1;
  const end = action.kind === 'revision' ? input.scope.chapterCount : input.scope.chapterCount + action.chapters;
  return { version: 'book-repair-planning-v1', scopeId: input.scopeId, scopeHash: input.scopeHash,
    status: 'assessed', summary: `第${input.scope.document.page.index + 1}页的有界处理要求，不能替代writer读取目标。`,
    actions: last ? [assignment(start, end)] : [], ...extra };
}
function sequence(f, unavailableAt = -1) {
  const result = [];
  for (let index = 0; index < f.document.pages.length; index++) {
    const previous = result.at(-1)?.submission, input = inputAt(f, index, previous ? { resultHash: hash(previous), summary: previous.summary, status: previous.status } : null);
    const unavailable = unavailableAt >= 0 && index >= unavailableAt;
    result.push({ input, submission: submission(input, unavailable ? { status: 'unavailable', actions: [] } : {}) });
  }
  return result;
}

test('one exact canonical target page binds source identity, final result and complete target-set commitment', () => {
  for (const kind of ['issue', 'concern']) {
    const f = fixture({ kind }), input = inputAt(f), before = structuredClone(input);
    assert.equal(bookRepairPlanningScopeHash(input.scope), input.scopeHash);
    assert.doesNotThrow(() => validateBookRepairPlanningInput(input));
    assert.doesNotThrow(() => verifyBookRepairPlanningSource(input, f.basis, f.source));
    const output = submission(input);
    assert(Value.Check(bookRepairPlanningSubmissionSchema, output));
    assert.deepEqual(validateBookRepairPlanningSubmission(output, input), output);
    assert.deepEqual(input, before);
    assert.equal(input.scope.document.page.source.kind, kind);
    const document = JSON.parse(input.scope.document.page.text);
    assert.equal(document.representation, 'canonical-target-json'); assert.deepEqual(document.raw, f.source.raw);
    assert.deepEqual(document.identity, input.scope.targetIdentity);
  }
});

test('long target produces a plan only after every exact page and predecessor result has been replayed', t => {
  const f = fixture({ long: true }), pages = sequence(f); assert(pages.length >= 4);
  const original = f.document.pages.map(page => page.text).join(''); assert(original.includes('唯一尾部标记'));
  const plan = compileBookRepairTargetWorkPlan(f.basis, f.source, pages);
  assert.equal(plan.status, 'assessed'); assert.equal(plan.actions.length, 1);
  assert.deepEqual(plan.targetIdentity, f.scope.targetIdentity); assert.deepEqual(plan.targetSet, f.scope.targetSet);
  assert.deepEqual(plan.manifest, f.document.manifest);
  assert.equal(plan.resultSetHash, hash(pages.map(({ input, submission }) => ({ scopeId: input.scopeId, scopeHash: input.scopeHash, resultHash: hash(submission) }))));
  assert.deepEqual(compileBookRepairTargetWorkPlan(f.basis, f.source, pages), plan);
  for (const { input, submission: output } of pages) {
    assert([...JSON.stringify(input)].length <= 60000); assert(Buffer.byteLength(JSON.stringify(input)) <= 120000);
    assert([...JSON.stringify(output)].length <= 16000); assert(Buffer.byteLength(JSON.stringify(output)) <= 64000);
  }
  t.diagnostic(`pure planning chain: ${pages.length} pages, ${[...original].length} canonical target code points; no model delivery/billing/adoption evidence`);
});

test('non-final pages cannot allocate work and assessed final page must allocate at least one work item', () => {
  const f = fixture({ long: true }), first = inputAt(f), last = sequence(f).at(-1).input;
  assert.throws(() => validateBookRepairPlanningSubmission(submission(first, { actions: [assignment()] }), first), code('BOOK_REPAIR_PLANNING_ACTIONS_NOT_ALLOWED'));
  assert.throws(() => validateBookRepairPlanningSubmission(submission(last, { actions: [] }), last), code('BOOK_REPAIR_PLANNING_ACTIONS_REQUIRED'));
  assert.throws(() => validateBookRepairPlanningSubmission(submission(last, { status: 'unavailable' }), last), code('BOOK_REPAIR_PLANNING_ACTIONS_NOT_ALLOWED'));
  assert.equal(validateBookRepairPlanningSubmission(submission(last, { status: 'unavailable', actions: [] }), last).status, 'unavailable');
});

test('revision and append assignments cannot expand the host-selected inclusive chapter range', () => {
  for (const [action, valid, invalid] of [
    [{ kind: 'revision', startChapter: 3 }, [[3, 3], [3, 5], [5, 5]], [[2, 3], [5, 6]]],
    [{ kind: 'append', chapters: 2 }, [[6, 6], [6, 7], [7, 7]], [[5, 6], [7, 8]]],
  ]) {
    const input = inputAt(fixture({ action }));
    for (const [start, end] of valid) assert.doesNotThrow(() => validateBookRepairPlanningSubmission(submission(input, { actions: [assignment(start, end)] }), input));
    for (const [start, end] of invalid) assert.throws(() => validateBookRepairPlanningSubmission(submission(input, { actions: [assignment(start, end)] }), input), code('BOOK_REPAIR_ACTION_INVALID'));
  }
  const input = inputAt(fixture());
  for (const [start, end] of [[4, 3], [0, 1], [1, CLOSURE_LEDGER_LIMITS.maxUnits + 1], [1.5, 3]])
    assert.throws(() => validateBookRepairPlanningSubmission(submission(input, { actions: [assignment(start, end)] }), input), code(INVALID));
  assert.throws(() => validateBookRepairPlanningInput(inputAt(fixture({ chapterCount: 10000, action: { kind: 'append', chapters: 1 } }))), code('BOOK_REPAIR_ACTION_INVALID'));
});

test('an unavailable earlier page remains unavailable and cannot be cleared by later summaries or assessed output', () => {
  const f = fixture({ long: true }), pages = sequence(f, 1), last = pages.at(-1);
  assert.equal(compileBookRepairTargetWorkPlan(f.basis, f.source, pages).status, 'unavailable');
  assert.deepEqual(compileBookRepairTargetWorkPlan(f.basis, f.source, pages).actions, []);
  assert.throws(() => validateBookRepairPlanningSubmission(submission(last.input), last.input), code('BOOK_REPAIR_PLANNING_UNAVAILABLE'));
  const forged = structuredClone(pages), old = forged.at(-1);
  old.input.scope.previous.status = 'assessed'; old.input = bind(old.input.scope); old.submission = submission(old.input);
  assert.doesNotThrow(() => validateBookRepairPlanningSubmission(old.submission, old.input), 'local shape alone is not predecessor authority');
  assert.throws(() => compileBookRepairTargetWorkPlan(f.basis, f.source, forged), code('BOOK_REPAIR_PLANNING_PREDECESSOR_CHANGED'));
});

test('missing, repeated, reordered or final-only pages never yield a complete target work plan', () => {
  const f = fixture({ long: true }), pages = sequence(f);
  for (const broken of [pages.slice(0, -1), pages.slice(1), [pages.at(-1)], [...pages, pages.at(-1)]])
    assert.throws(() => compileBookRepairTargetWorkPlan(f.basis, f.source, broken), code('BOOK_REPAIR_PLANNING_COVERAGE'));
  const repeated = structuredClone(pages); repeated[1] = structuredClone(repeated[0]);
  assert.throws(() => compileBookRepairTargetWorkPlan(f.basis, f.source, repeated), code('BOOK_REPAIR_PLANNING_COVERAGE'));
  const reordered = structuredClone(pages); [reordered[0], reordered[1]] = [reordered[1], reordered[0]];
  assert.throws(() => compileBookRepairTargetWorkPlan(f.basis, f.source, reordered), code('BOOK_REPAIR_PLANNING_COVERAGE'));
});

test('predecessor hash, exact summary, global action and final-result binding cannot change mid-target', () => {
  const f = fixture({ long: true });
  for (const [mutate, expected] of [
    [scope => { scope.previous.resultHash = hash('different result'); }, 'BOOK_REPAIR_PLANNING_PREDECESSOR_CHANGED'],
    [scope => { scope.previous.summary += '篡改'; }, 'BOOK_REPAIR_PLANNING_PREDECESSOR_CHANGED'],
    [scope => { scope.action.startChapter = 1; }, 'BOOK_REPAIR_PLANNING_SCOPE_CHANGED'],
    [scope => { scope.finalResultId = 'different-final'; }, 'BOOK_REPAIR_PLANNING_SCOPE_CHANGED'],
    [scope => { scope.targetSet.hash = hash('incomplete-target-set'); }, 'BOOK_REPAIR_PLANNING_SCOPE_CHANGED'],
  ]) {
    const pages = sequence(f); mutate(pages[1].input.scope); pages[1].input = bind(pages[1].input.scope);
    pages[1].submission = submission(pages[1].input);
    assert.throws(() => compileBookRepairTargetWorkPlan(f.basis, f.source, pages), code(expected));
  }
});

test('a self-rehashed same-length replacement page remains structurally possible but fails canonical source replay', () => {
  const f = fixture({ long: true }), input = sequence(f)[1].input, page = input.scope.document.page;
  page.text = '伪' + [...page.text].slice(1).join(''); const { hash: _, ...body } = page; page.hash = hash(body);
  const forged = bind(input.scope);
  assert.doesNotThrow(() => validateBookRepairPlanningInput(forged));
  assert.throws(() => verifyBookRepairPlanningSource(forged, f.basis, f.source), code('BOOK_REPAIR_PLANNING_SOURCE_CHANGED'));
  const changedRaw = structuredClone(f.source); changedRaw.raw.argumentsHash = hash('changed-original-raw');
  assert.throws(() => verifyBookRepairPlanningSource(inputAt(f), f.basis, changedRaw), code('BOOK_REPAIR_PLANNING_SOURCE_CHANGED'));
});

test('binding rejects unknown fields, wrong issue epoch, mixed source identity and missing predecessor', () => {
  const f = fixture({ long: true });
  for (const mutate of [
    scope => { scope.extra = true; }, scope => { scope.previous = { resultHash: hash('x'), summary: '伪前页', status: 'assessed' }; },
    scope => { scope.targetIndex = scope.targetSet.count; }, scope => { scope.targetIdentity.ledgerHash = hash('old-ledger'); },
    scope => { scope.runId = 'foreign-run'; }, scope => { scope.document.page.source.projectId = 'foreign-project'; },
  ]) { const input = inputAt(f); mutate(input.scope); assert.throws(() => validateBookRepairPlanningInput(bind(input.scope))); }
  const later = inputAt(f, 1); assert.throws(() => validateBookRepairPlanningInput(later), code(INVALID));
  const input = inputAt(fixture());
  assert.throws(() => validateBookRepairPlanningSubmission(submission(input, { scopeHash: hash('wrong-scope') }), input), code('BOOK_REPAIR_PLANNING_SCOPE_CHANGED'));
  assert.throws(() => validateBookRepairPlanningSubmission(submission(input, { status: 'complete' }), input), code(INVALID));
});

test('work items require concrete criteria, unique actions and at most sixteen assignments', () => {
  const input = inputAt(fixture());
  const sixteen = Array.from({ length: 16 }, (_, index) => assignment(2, 2, { instruction: `落实目标的第${index + 1}个具体方面。` }));
  assert.equal(validateBookRepairPlanningSubmission(submission(input, { actions: sixteen }), input).actions.length, 16);
  for (const actions of [[assignment(2, 2, { criteria: [] })], [assignment(2, 2, { criteria: ['重复', '重复'] })],
    [assignment(2, 2, { instruction: '  ' })], [assignment(), assignment()], [...sixteen, assignment()]])
    assert.throws(() => validateBookRepairPlanningSubmission(submission(input, { actions }), input), code(INVALID));
});

test('complete serialized input/output budgets apply without truncation and reject unsafe JSON objects', () => {
  assert.equal(BOOK_REPAIR_PLANNING_LIMITS.inputCodePoints, 60000); assert.equal(BOOK_REPAIR_PLANNING_LIMITS.inputBytes, 120000);
  assert.equal(BOOK_REPAIR_PLANNING_LIMITS.outputCodePoints, 16000); assert.equal(BOOK_REPAIR_PLANNING_LIMITS.outputBytes, 64000);
  const input = inputAt(fixture()), output = submission(input, { actions: Array.from({ length: 4 }, (_, index) =>
    assignment(2, 2, { instruction: `${index}${'汉'.repeat(3999)}` })) });
  const before = structuredClone(output);
  assert.throws(() => validateBookRepairPlanningSubmission(output, input), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
  assert.deepEqual(output, before, 'capacity refusal never trims instructions or criteria');
  assert.throws(() => validateBookRepairPlanningInput({ ...input, overflow: '汉'.repeat(60001) }), code('BOOK_REVIEW_INPUT_LIMIT'));
  let getterRead = false; const getter = submission(input); Object.defineProperty(getter, 'extra', { enumerable: true, get() { getterRead = true; return 1; } });
  assert.throws(() => validateBookRepairPlanningSubmission(getter, input), code(INVALID)); assert.equal(getterRead, false);
  const hidden = submission(input); Object.defineProperty(hidden, 'extra', { value: true });
  assert.throws(() => validateBookRepairPlanningSubmission(hidden, input), code(INVALID));
  const sparse = submission(input); sparse.actions = new Array(1);
  assert.throws(() => validateBookRepairPlanningSubmission(sparse, input), code(INVALID));
  for (const text of ['\ud800', '\0', '']) assert.throws(() => validateBookRepairPlanningSubmission(submission(input, { summary: text }), input), code(INVALID));
});
