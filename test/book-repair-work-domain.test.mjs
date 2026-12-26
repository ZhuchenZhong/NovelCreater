import test from 'node:test';
import assert from 'node:assert/strict';
import { Value } from 'typebox/value';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { closureIssueHash } from '../dist/book-closure/ledger.js';
import { compileBookReviewDocument } from '../dist/book-closure/review-document-pages.js';
import { compileBookRepairTargetUniverse, compileBookRepairTargetDocument } from '../dist/book-closure/repair-target-domain.js';
import { BOOK_REPAIR_WORK_LIMITS, bookRepairWorkScopeHash, validateBookRepairWorkInput, validateBookRepairWorkSubmission,
  verifyBookRepairWorkSource, compileBookRepairWorkPass, bookRepairApplySubmissionSchema, bookRepairVerifySubmissionSchema,
  bookRepairVerifyVisualSubmissionSchema } from '../dist/book-closure/repair-work-domain.js';
import { aggregateInput, currentIssue, storedConcern } from './helpers/book-aggregate-review-domain-fixture.mjs';

// Pure host-contract fixtures, not paid delivery/adoption, actual writer
// execution, a created Candidate, literary-quality proof or completed repair.
const code = value => error => error?.code === value;
const bind = scope => ({ scopeId: `repair-work-scope-${hash(scope)}`, scopeHash: hash(scope), scope });
const raw = n => ({ requestId: `producer-${n}`, outputId: `producer-${n}`, outputHash: hash(`raw-${n}`),
  toolCallId: `tool-${n}`, argumentsHash: hash(`arguments-${n}`) });
function fixture({ long = true, chapter = 2, append = false, visual = false } = {}) {
  const old = aggregateInput(), basis = { projectId: 'work-project', taskId: old.scope.taskId, runId: old.scope.runId,
    basisHash: old.scope.basisHash, ledgerHash: hash('ledger-work') };
  const issue = currentIssue(old);
  const requirementBody = { version: 'book-visual-requirement-v1', sourceId: 'visual-source', sourceHash: hash('visual-source'),
    image: { version: 'book-source-image-v1', source: { materialId: 'material', version: 1, hash: hash('material') }, artifactHash: hash('artifact'),
      view: { hash: hash('png'), bytes: 80, mimeType: 'image/png', width: 8, height: 8, colourSpace: 'srgb', bitDepth: 8 } },
    author: { purpose: 'requirement', reference: { target: 'character', description: '人物穿蓝衣。', focus: ['衣着'] } } };
  const requirement = { ...requirementBody, hash: hash(requirementBody) };
  if (visual) { issue.origin = 'author-explicit'; issue.mandatory = true; issue.inventoryItemIds = [...issue.inventoryItemIds, requirement.sourceId]; }
  if (long) issue.question = '目标开头𠮷' + '人物行动与前文约束需要完整逐项保留。'.repeat(1200) + '唯一尾部标记';
  const { hash: _hash, ...body } = issue; issue.hash = closureIssueHash(body);
  const sources = [{ kind: 'issue', issue, ledgerHash: basis.ledgerHash, raw: raw(0), ...(visual ? { visualRequirement: requirement } : {}) },
    { kind: 'concern', scopeId: 'concern-producer', resultId: 'concern-result', requestId: 'producer-1', index: 0, concern: storedConcern(), raw: raw(1) }];
  const universe = compileBookRepairTargetUniverse(basis, sources), documents = sources.map(source => compileBookRepairTargetDocument(basis, source));
  const globalAction = append ? { kind: 'append', chapters: 2 } : { kind: 'revision', startChapter: 2 };
  const start = append ? 4 : 2, last = append ? 5 : 3;
  const plans = sources.map((_, index) => ({ version: 'book-repair-target-work-plan-v1', finalResultId: 'final-result', finalResultHash: hash('final'),
    chapterCount: 3, action: globalAction, targetSet: universe.commitment, targetIndex: index, targetIdentity: universe.targets[index].identity,
    manifest: documents[index].manifest, resultSetHash: hash(`trusted-planning-root-${index}`), status: 'assessed', summary: '单目标完整规划摘要。',
    actions: [{ startChapter: start, endChapter: last, instruction: '保留人物自主选择并补足行动后果。', criteria: ['因果可从当前章直接核对。'] },
      ...(index === 0 ? [{ startChapter: last, endChapter: last, instruction: '后章回收这次选择。', criteria: ['后果承接正确。'] }] : [])] }));
  const parent = { version: 'book-completion-repair-v2', completionTaskId: 'completion-task', round: 1,
    source: { taskId: basis.taskId, runId: basis.runId, resultId: 'final-result', resultHash: hash('final'), basisHash: basis.basisHash },
    expectedCandidateId: append ? null : 'historical-original',
    plan: { version: 'book-repair-plan-v2', action: globalAction, reason: '修补人物因果。', instruction: '逐个目标处理，保持作者意图。', targets: universe.commitment, newConcernIndices: [] },
    targets: universe.commitment, planning: { version: 'book-repair-planning-completion-v1', taskId: basis.taskId, runId: basis.runId, basisHash: basis.basisHash,
      finalResultId: 'final-result', finalResultHash: hash('final'), targetSet: universe.commitment, resultSetHash: hash('all-real-planning-page-results'),
      workItemCount: plans.reduce((n, plan) => n + plan.actions.length, 0) }, problemFingerprint: hash('problem-fingerprint') };
  const chapterBinding = { projectId: basis.projectId, jobId: 'repair-job', chapter: append ? Math.max(chapter, start) : chapter,
    authorizedRange: { startChapter: start, endChapter: last }, baseCanonRevision: 3, canonHash: hash('canon'), policyHash: hash('policy'),
    planRevision: 2, planHash: hash('plan'), contextId: 'current-context', contextHash: hash('context'), revisionPass: 0, sourceCandidateId: null };
  return { basis, sources, documents, plans, parent, chapter: chapterBinding };
}
function sequence(f, { stage = 'apply', changed = true, failureAt = -1, failure = 'unavailable', text = '人物踏进雨巷，决定亲手送信。𠮷', retry } = {}) {
  const results = []; let scratch = text, previousStatus = null;
  for (const plan of f.plans) for (const [actionIndex, action] of plan.actions.entries()) {
    if (f.chapter.chapter < action.startChapter || f.chapter.chapter > action.endChapter) continue;
    for (const page of f.documents[plan.targetIndex].pages) {
      const previous = results.at(-1), input = bind({ version: retry ? 'book-repair-work-scope-v2' : 'book-repair-work-scope-v1',
        ...(retry ? { retry } : {}), ...structuredClone(f.chapter), parent: structuredClone(f.parent), stage,
        ...(f.sources[plan.targetIndex].visualRequirement ? { visualRequirement: f.sources[plan.targetIndex].visualRequirement } : {}),
        currentCandidateId: stage === 'apply' ? null : 'new-candidate', feedback: null,
        assignment: { targetIndex: plan.targetIndex, targetIdentity: plan.targetIdentity, targetPlanHash: hash(plan), targetResultSetHash: plan.resultSetHash,
          actionIndex, actionCount: plan.actions.length, action }, document: { manifest: plan.manifest, page }, scratch: { text: scratch, textHash: hashText(scratch) },
        previousWorkResultId: previous?.id ?? null, previousWorkResultHash: previous?.hash ?? null, previousStatus });
      const failed = failureAt >= 0 && results.length >= failureAt;
      const base = { version: 'book-repair-work-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, stage, summary: '只陈述本页与当前章的处理结果。' };
      const output = stage === 'apply' ? failed ? { ...base, status: 'unavailable' }
        : changed && results.length === 0 ? { ...base, status: 'changed', revisedText: scratch + '他先将信封交给守门人，并留下凭据。' }
          : { ...base, status: 'unchanged' }
        : { ...base, status: failed ? failure : 'satisfied', currentCandidateId: input.scope.currentCandidateId, textHash: input.scope.scratch.textHash,
          findings: failed ? ['这一处因果尚未得到当前稿证实。'] : [], ...(input.scope.visualRequirement ? { visualAssessment: {
            requirementHash: input.scope.visualRequirement.hash, observation: '据图片与当前正文比较作者明确要求。', relation: failed ? failure === 'unavailable' ? 'unclear' : 'conflicts' : 'matches' } } : {}) };
      results.push({ id: `${stage}-work-${results.length}`, hash: hash(output), input, submission: output });
      if (output.status === 'changed') scratch = output.revisedText;
      previousStatus = stage === 'apply' ? output.status === 'unavailable' ? 'unavailable' : 'ready' : output.status;
    }
  }
  return results;
}
function rebind(item, mutate) {
  const copy = structuredClone(item); mutate(copy.input.scope); copy.input = bind(copy.input.scope);
  copy.submission.scopeId = copy.input.scopeId; copy.submission.scopeHash = copy.input.scopeHash; copy.hash = hash(copy.submission); return copy;
}

test('visual repair keeps author identity, requires actual assessment and preserves sticky failures without inventing current conflicts', () => {
  const f = fixture({ visual: true }), apply = sequence(f), verify = sequence(f, { stage: 'verify' });
  for (const item of apply) {
    verifyBookRepairWorkSource(item.input, f.sources[item.input.scope.assignment.targetIndex], f.plans[item.input.scope.assignment.targetIndex]);
    validateBookRepairWorkSubmission(item.submission, item.input); assert(Value.Check(bookRepairApplySubmissionSchema, item.submission));
  }
  for (const item of verify) {
    verifyBookRepairWorkSource(item.input, f.sources[item.input.scope.assignment.targetIndex], f.plans[item.input.scope.assignment.targetIndex]);
    validateBookRepairWorkSubmission(item.submission, item.input);
    assert(Value.Check(item.input.scope.visualRequirement ? bookRepairVerifyVisualSubmissionSchema : bookRepairVerifySubmissionSchema, item.submission));
  }
  assert.equal(compileBookRepairWorkPass(f.parent, f.chapter, f.plans, verify).status, 'satisfied');
  const first = verify[0], missing = { ...first.submission }; delete missing.visualAssessment;
  assert.throws(() => validateBookRepairWorkSubmission(missing, first.input));
  assert.equal(Value.Check(bookRepairVerifySubmissionSchema, first.submission), false);
  const oldInput = rebind(first, scope => { delete scope.visualRequirement; });
  assert.throws(() => validateBookRepairWorkSubmission(oldInput.submission, oldInput.input));
  assert.throws(() => verifyBookRepairWorkSource(oldInput.input, f.sources[0], f.plans[0]), code('BOOK_REPAIR_WORK_SOURCE_CHANGED'));
  const second = rebind(verify[1], scope => { scope.previousStatus = 'unresolved'; });
  const matchesWithEarlierFailure = { ...second.submission, status: 'unresolved', findings: ['此前另一目标仍未解决；当前图片要求相符。'] };
  assert.equal(matchesWithEarlierFailure.visualAssessment.relation, 'matches');
  assert.deepEqual(validateBookRepairWorkSubmission(matchesWithEarlierFailure, second.input), matchesWithEarlierFailure);
  assert.throws(() => validateBookRepairWorkSubmission({ ...matchesWithEarlierFailure, status: 'satisfied', findings: [] }, second.input));
  const unavailable = rebind(verify[1], scope => { scope.previousStatus = 'unavailable'; });
  assert.doesNotThrow(() => validateBookRepairWorkSubmission({ ...unavailable.submission, status: 'unavailable', findings: ['先前无法核实。'] }, unavailable.input));
  for (const [relation, status] of [['conflicts', 'unresolved'], ['unclear', 'unavailable']])
    assert.doesNotThrow(() => validateBookRepairWorkSubmission({ ...first.submission, status, findings: ['当前要求尚未证实。'],
      visualAssessment: { ...first.submission.visualAssessment, relation } }, first.input));
  const dropped = structuredClone(verify); dropped[1] = rebind(dropped[1], scope => { delete scope.visualRequirement; });
  delete dropped[1].submission.visualAssessment; dropped[1].hash = hash(dropped[1].submission);
  assert.throws(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans, dropped), code('BOOK_REPAIR_WORK_SOURCE_CHANGED'));
});

test('apply handles complete target pages and chapter scratch without creating or impersonating a Candidate', () => {
  const f = fixture(), results = sequence(f); assert(f.documents[0].pages.length > 1);
  for (const item of results) {
    assert.equal(bookRepairWorkScopeHash(item.input.scope), item.input.scopeHash);
    assert.doesNotThrow(() => validateBookRepairWorkInput(item.input));
    assert.doesNotThrow(() => verifyBookRepairWorkSource(item.input, f.sources[item.input.scope.assignment.targetIndex], f.plans[item.input.scope.assignment.targetIndex]));
    assert.deepEqual(validateBookRepairWorkSubmission(item.submission, item.input), item.submission);
    assert(Value.Check(bookRepairApplySubmissionSchema, item.submission));
  }
  const pass = compileBookRepairWorkPass(f.parent, f.chapter, f.plans, results);
  assert.equal(pass.status, 'ready'); assert.equal(pass.workCount, f.documents.reduce((n, d) => n + d.pages.length, 0));
  assert.notEqual(pass.finalScratchHash, pass.initialScratchHash); assert.equal(pass.currentCandidateId, null);
  assert.equal(pass.revisionPass, 0); assert.equal(Object.hasOwn(pass, 'attempt'), false); assert.equal(Object.hasOwn(pass, 'candidateId'), false);
  assert.throws(() => validateBookRepairWorkInput({ ...results[0].input, candidateId: 'pretend' }));
  assert.throws(() => validateBookRepairWorkSubmission({ ...results[0].submission, parentId: 'pretend' }, results[0].input));
});

test('changed must change exact text; unchanged and unavailable cannot carry replacement prose', () => {
  const item = sequence(fixture({ long: false }))[0];
  assert.throws(() => validateBookRepairWorkSubmission({ ...item.submission, revisedText: item.input.scope.scratch.text }, item.input), code('BOOK_REPAIR_WORK_TEXT_CHANGED'));
  for (const status of ['unchanged', 'unavailable']) assert.throws(() => validateBookRepairWorkSubmission({ ...item.submission, status }, item.input));
  for (const revisedText of ['', '  \n', 'broken\ud800', 'NUL\0text'])
    assert.throws(() => validateBookRepairWorkSubmission({ ...item.submission, revisedText }, item.input));
  const revisedText = '完整非BMP字𠮷与emoji🙂保持不变，不进行规范化。\r\n';
  assert.equal(validateBookRepairWorkSubmission({ ...item.submission, revisedText }, item.input).revisedText, revisedText);
});

test('the current chapter must be covered by host range and the exact indexed planned action', () => {
  const f = fixture({ long: false, chapter: 3 }), results = sequence(f); assert.equal(results.length, 3);
  assert.doesNotThrow(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans, results));
  const item = results[0];
  for (const change of [scope => { scope.chapter = 1; }, scope => { scope.authorizedRange.endChapter = 2; },
    scope => { scope.assignment.action.startChapter = 4; }, scope => { scope.assignment.actionIndex = scope.assignment.actionCount; }]) {
    assert.throws(() => validateBookRepairWorkInput(rebind(item, change).input));
  }
  const changed = rebind(item, scope => { scope.assignment.action.instruction = '冒充真实规划的新指令。'; });
  assert.throws(() => verifyBookRepairWorkSource(changed.input, f.sources[0], f.plans[0]), code('BOOK_REPAIR_WORK_SOURCE_CHANGED'));
  const append = fixture({ long: false, append: true });
  assert.doesNotThrow(() => compileBookRepairWorkPass(append.parent, append.chapter, append.plans, sequence(append)));
});

test('no target, action, page, predecessor or scratch transition may be omitted or reordered', () => {
  const f = fixture(), results = sequence(f);
  for (const bad of [results.slice(1), results.slice(0, -1), [results[1], results[0], ...results.slice(2)], [...results, results.at(-1)]])
    assert.throws(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans, bad));
  assert.throws(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans.slice(0, 1), results), code('BOOK_REPAIR_WORK_INCOMPLETE'));
  for (const change of [scope => { scope.previousWorkResultId = 'other-result'; }, scope => { scope.previousWorkResultHash = hash('other'); },
    scope => { scope.scratch.text += '偷改'; scope.scratch.textHash = hashText(scope.scratch.text); },
    scope => { scope.policyHash = hash('new-policy'); }, scope => { scope.canonHash = hash('new-canon'); },
    scope => { scope.contextHash = hash('new-context'); }, scope => { scope.planRevision++; }]) {
    const changed = [...results]; changed[1] = rebind(changed[1], change);
    assert.throws(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans, changed));
  }
});

test('unavailable apply remains unavailable through every later target and cannot complete a pass', () => {
  const f = fixture(), results = sequence(f, { failureAt: 0 });
  assert.equal(compileBookRepairWorkPass(f.parent, f.chapter, f.plans, results).status, 'unavailable');
  const later = results[1];
  assert.throws(() => validateBookRepairWorkSubmission({ ...later.submission, status: 'unchanged' }, later.input), code('BOOK_REPAIR_WORK_PREDECESSOR_CHANGED'));
});

test('verify fixes current candidate and full text for every target, retaining unresolved/unavailable status', () => {
  const f = fixture(), all = sequence(f, { stage: 'verify' });
  for (const item of all) assert(Value.Check(bookRepairVerifySubmissionSchema, item.submission));
  const pass = compileBookRepairWorkPass(f.parent, f.chapter, f.plans, all);
  assert.equal(pass.status, 'satisfied'); assert.equal(pass.finalScratchHash, pass.initialScratchHash);
  assert.equal(pass.currentCandidateId, 'new-candidate');
  for (const failure of ['unresolved', 'unavailable']) {
    const results = sequence(f, { stage: 'verify', failureAt: 0, failure });
    assert.equal(compileBookRepairWorkPass(f.parent, f.chapter, f.plans, results).status, failure);
    const later = results[1];
    assert.throws(() => validateBookRepairWorkSubmission({ ...later.submission, status: 'satisfied', findings: [] }, later.input), code('BOOK_REPAIR_WORK_PREDECESSOR_CHANGED'));
  }
  for (const change of [{ currentCandidateId: 'other-candidate' }, { textHash: hash('different-text') }, { revisedText: '无权改稿' }, { findings: ['有问题却声称通过'] }])
    assert.throws(() => validateBookRepairWorkSubmission({ ...all[0].submission, ...change }, all[0].input));
});

test('a single-character change invalidates all earlier verification and requires a fresh full pass', () => {
  const f = fixture(), old = sequence(f, { stage: 'verify', text: '原稿全文。' }), fresh = sequence(f, { stage: 'verify', text: '新稿全文。' });
  assert.doesNotThrow(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans, fresh));
  assert.throws(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans, [old[0], ...fresh.slice(1)]), code('BOOK_REPAIR_WORK_TEXT_CHANGED'));
  assert.throws(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans, fresh.slice(1)));
  const item = fresh[0]; assert.throws(() => validateBookRepairWorkSubmission(old[0].submission, item.input), code('BOOK_REPAIR_WORK_SCOPE_CHANGED'));
});

test('host canonical source comparison rejects a fully rehashed forged target page', () => {
  const f = fixture({ long: false }), item = sequence(f)[0];
  const original = f.documents[0].pages.map(page => page.text).join(''), forged = compileBookReviewDocument(f.documents[0].manifest.source, original.replace('question', 'questioN'));
  const plan = { ...structuredClone(f.plans[0]), manifest: forged.manifest };
  const changed = rebind(item, scope => { scope.document = { manifest: forged.manifest, page: forged.pages[0] }; scope.assignment.targetPlanHash = hash(plan); });
  assert.doesNotThrow(() => validateBookRepairWorkInput(changed.input));
  assert.throws(() => verifyBookRepairWorkSource(changed.input, f.sources[0], plan), code('BOOK_REPAIR_WORK_SOURCE_CHANGED'));
});

test('initial and revision passes bind parent identity and source candidate without spending a revision per page', () => {
  const f = fixture(); f.chapter.revisionPass = 2; f.chapter.sourceCandidateId = 'candidate-attempt-1';
  const results = sequence(f), pass = compileBookRepairWorkPass(f.parent, f.chapter, f.plans, results);
  assert.equal(pass.revisionPass, 2); assert.equal(pass.sourceCandidateId, 'candidate-attempt-1'); assert(results.length > 2);
  for (const change of [scope => { scope.sourceCandidateId = null; }, scope => { scope.revisionPass = 0; },
    scope => { scope.parent.source.resultHash = hash('other-final'); }, scope => { scope.parent.planning.targetSet = { ...scope.parent.planning.targetSet, hash: hash('other-targets') }; },
    scope => { scope.projectId = 'other-project'; }]) assert.throws(() => validateBookRepairWorkInput(rebind(results[0], change).input));
  const alternate = rebind(results[1], scope => { scope.parent.completionTaskId = 'other-parent'; });
  assert.throws(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans, [results[0], alternate, ...results.slice(2)]), code('BOOK_REPAIR_WORK_SCOPE_CHANGED'));
});

test('revision feedback carries one bounded prior verification result only for its exact source candidate', () => {
  const f = fixture({ long: false }); f.chapter.revisionPass = 1; f.chapter.sourceCandidateId = 'prior-candidate';
  const result = sequence(f)[0], feedback = { candidateId: 'prior-candidate', textHash: hashText('前稿全文'), resultId: 'prior-verify-result',
    resultHash: hash('paid-prior-verify'), status: 'unresolved', summary: '前稿未能说明人物选择。', findings: ['应交代人物承担旧信后果的行动。'] };
  const input = rebind(result, scope => { scope.feedback = feedback; }).input;
  assert.doesNotThrow(() => validateBookRepairWorkInput(input));
  for (const change of [scope => { scope.feedback.candidateId = 'other-candidate'; }, scope => { scope.feedback.findings = []; },
    scope => { scope.feedback.status = 'satisfied'; }, scope => { scope.feedback.findings = ['文'.repeat(2001)]; },
    scope => { scope.feedback.summary = '文'.repeat(4001); }, scope => { scope.feedback.resultHash = 'not-a-hash'; },
    scope => { scope.feedback.extra = 'hidden-authority'; }, scope => { scope.feedback.findings = Array.from({ length: 17 }, (_, i) => `问题${i}`); }]) {
    const bad = structuredClone(input.scope); change(bad); assert.throws(() => validateBookRepairWorkInput(bind(bad)));
  }
  const verified = sequence(f, { stage: 'verify' })[0];
  assert.throws(() => validateBookRepairWorkInput(rebind(verified, scope => { scope.feedback = feedback; }).input), code('BOOK_REPAIR_WORK_FEEDBACK_CHANGED'));
  const initial = sequence(fixture({ long: false }))[0];
  assert.throws(() => validateBookRepairWorkInput(rebind(initial, scope => { scope.feedback = feedback; }).input), code('BOOK_REPAIR_WORK_FEEDBACK_CHANGED'));
});

test('input and output keep independent code-point and byte budgets, without truncating chapters', () => {
  const f = fixture({ long: false }), item = sequence(f)[0];
  const scope = structuredClone(item.input.scope); scope.scratch = { text: 'x', textHash: hashText('x') };
  const padding = BOOK_REPAIR_WORK_LIMITS.inputCodePoints - [...JSON.stringify(bind(scope))].length - 20;
  scope.scratch = { text: 'x'.repeat(padding), textHash: hashText('x'.repeat(padding)) };
  assert.doesNotThrow(() => validateBookRepairWorkInput(bind(scope)));
  scope.scratch = { text: '雨'.repeat(padding), textHash: hashText('雨'.repeat(padding)) };
  assert([...JSON.stringify(bind(scope))].length < BOOK_REPAIR_WORK_LIMITS.inputCodePoints);
  assert.throws(() => validateBookRepairWorkInput(bind(scope)), code('BOOK_REPAIR_WORK_INPUT_LIMIT'));
  assert.throws(() => validateBookRepairWorkSubmission({ ...item.submission, revisedText: 'x'.repeat(50000) }, item.input), code('BOOK_REPAIR_WORK_OUTPUT_LIMIT'));
  const accepted = '完整𠮷🙂'.repeat(4000);
  assert.equal(validateBookRepairWorkSubmission({ ...item.submission, revisedText: accepted }, item.input).revisedText, accepted);
});

test('hidden fields, accessors, sparse arrays and malformed Unicode cannot hide within work contracts', () => {
  const item = sequence(fixture({ long: false }))[0];
  const hidden = structuredClone(item.input); Object.defineProperty(hidden.scope, 'hidden', { value: 'hidden' });
  assert.throws(() => validateBookRepairWorkInput(hidden));
  const accessor = structuredClone(item.input); let invoked = false; Object.defineProperty(accessor.scope.scratch, 'text', { enumerable: true, get() { invoked = true; return 'text'; } });
  assert.throws(() => validateBookRepairWorkInput(accessor)); assert.equal(invoked, false);
  const sparse = structuredClone(item.input); delete sparse.scope.assignment.action.criteria[0]; assert.throws(() => validateBookRepairWorkInput(sparse));
  const broken = structuredClone(item.submission); broken.summary = 'bad\ud800'; assert.throws(() => validateBookRepairWorkSubmission(broken, item.input));
});

test('explicit verification retry binds one attempt and rereads all pages while retaining the V1 output', () => {
  const f = fixture(), retry = { attempt: 1, previousPassId: 'previous-verify-pass', previousPassHash: hash('previous-pass'),
    previousResultSetHash: hash('previous-complete-unavailable') };
  const results = sequence(f, { stage: 'verify', retry });
  assert(results.length > 2); assert.equal(results[0].input.scope.previousStatus, null);
  assert.equal(compileBookRepairWorkPass(f.parent, f.chapter, f.plans, results).status, 'satisfied');
  for (const item of results) { assert(Value.Check(bookRepairVerifySubmissionSchema, item.submission)); assert.equal(item.submission.version, 'book-repair-work-v1'); }
  assert.throws(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans, results.slice(1)));
  for (const attempt of [0, 3]) assert.throws(() => validateBookRepairWorkInput(rebind(results[0], scope => { scope.retry.attempt = attempt; }).input));
  assert.throws(() => validateBookRepairWorkInput(rebind(results[0], scope => { scope.stage = 'apply'; scope.currentCandidateId = null; }).input));
  assert.throws(() => validateBookRepairWorkInput(rebind(results[0], scope => { delete scope.retry; }).input));
  assert.throws(() => validateBookRepairWorkInput(rebind(results[0], scope => { scope.retry.extra = 'authority'; }).input));
  const changed = [...results]; changed[1] = rebind(results[1], scope => { scope.retry.attempt = 2; });
  assert.throws(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans, changed));
  const mixed = [...results]; mixed[0] = sequence(f, { stage: 'verify' })[0];
  assert.throws(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans, mixed));
  assert.equal(compileBookRepairWorkPass(f.parent, f.chapter, f.plans, sequence(f, { stage: 'verify', retry, failureAt: 0 })).status, 'unavailable');
});
