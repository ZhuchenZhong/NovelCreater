import test from 'node:test';
import assert from 'node:assert/strict';
import { hashText } from '../dist/core/domain.js';
import { evaluatePlanningCoverage, makeAdaptivePlanningRequest, validatePlanningCoverageDecision, validatePlanningCoverageRequest } from '../dist/narrative/planning-coverage-domain.js';
import { materials, review } from './helpers/creation-fixtures.mjs';

const design = { ref: { revision: 8, hash: 'a'.repeat(64), inputHash: 'b'.repeat(64) }, materials: materials(), review: review(materials()).content };
const copy = value => structuredClone(value);
function plan(lengths) {
  return { id: 'plan', projectId: 'p', revision: 1, createdAgainstCanonRevision: 0, creationRef: design.ref,
    nodes: [{ id: 'b', kind: 'book', parentId: null, order: 0, title: '书', intent: '信任的变化' },
      { id: 'v', kind: 'volume', parentId: 'b', order: 0, title: '等待', intent: '有作用的停顿' },
      ...lengths.flatMap((length, i) => [
        { id: `c${i + 1}`, kind: 'chapter', parentId: 'v', order: i, chapter: i + 1, targetCharacters: length, title: '门口', intent: '热好剩粥' },
        { id: `s${i + 1}`, kind: 'scene', parentId: `c${i + 1}`, order: 0, title: '等对方说完', intent: '不催促', storyTime: '当晚', actors: [], viewpoint: null, intendedChange: '愿意听完', requiredMemoryIds: [] },
      ])], links: [] };
}
function state(p = plan([6000, 6000, 6000, 6000])) {
  return { basis: { projectId: 'p', jobId: 'j', chapter: 1, creationRef: design.ref, canonRevision: 0, planRevision: p.revision, restorationGeneration: 0,
      accepted: { chapterCount: 0, hash: '0'.repeat(64), codePoints: 0, hanCharacters: 0 }, previousReceiptId: null },
    previous: null, previousUsable: false, plannedThroughChapter: p.nodes.filter(n => n.kind === 'chapter').length,
    appendFromChapter: p.nodes.filter(n => n.kind === 'chapter').length + 1, remainingPlannedCodePoints: 24000,
    acceptedCodePointsSinceReview: 0, recentLengthRatio: null };
}
function decision() {
  return { action: 'keep', stopReason: 'coverage-ready', rationale: '安静场景也能够改变关系。',
    phases: [{ phaseKey: 'waiting', coverage: 'partial', sceneIds: ['s1'], reason: '关系变化已安排，尚未在正文发生。' }],
    setups: [{ setupKey: 'setup-letter', disposition: 'pending', sceneIds: [], reason: '两封信的出现需继续安排。' }], observations: [],
    pending: [{ key: 'setup-letter', reason: '需要为两封信留出空间。', reviewWhen: '进入误认的后果前。' }],
    review: { afterAcceptedCodePoints: 12000, minRemainingPlannedCodePoints: 6000, conditions: ['误认已解除时复核。'] } };
}
function withPrevious(s, d = decision()) {
  s.previous = { version: 1, id: 'receipt', projectId: 'p', jobId: 'j', createdAt: 1, basis: copy(s.basis), scopeId: 'scope', resultPlanRevision: 1, triggers: ['initial'], decision: d };
  s.basis.previousReceiptId = 'receipt'; s.previousUsable = true; return s;
}

test('four long chapters and twelve short chapters have the same length-driven review threshold', () => {
  const long = plan(Array(4).fill(6000)), short = plan(Array(12).fill(2000));
  const cases = [[long, 3], [short, 7]].map(([p, chapter]) => {
    const s = withPrevious(state(p)); s.basis.chapter = chapter; s.basis.accepted = { chapterCount: chapter - 1, hash: '1'.repeat(64), codePoints: 12000, hanCharacters: 9800 };
    s.remainingPlannedCodePoints = 12000; s.acceptedCodePointsSinceReview = 12000;
    // No approaching phase deadline in this case, to isolate chapter-size effects.
    s.previous.decision.phases = [];
    return evaluatePlanningCoverage(s, design, p);
  });
  assert.deepEqual(cases[0], ['review-due']); assert.deepEqual(cases[1], cases[0]);
});

test('existing current plan can trigger early refill and restart cannot reset a completed assessment', () => {
  const p = plan([6000, 6000, 6000, 6000]), s = withPrevious(state(p));
  s.previous.decision.phases = [];
  s.remainingPlannedCodePoints = 4000;
  assert.deepEqual(evaluatePlanningCoverage(s, design, p), []);
  s.basis.chapter = 4; s.basis.accepted.hash = '1'.repeat(64); s.basis.accepted.chapterCount = 3; s.acceptedCodePointsSinceReview = 1000;
  assert.deepEqual(evaluatePlanningCoverage(s, design, p), ['coverage-low']);
  s.previousUsable = false;
  assert.deepEqual(evaluatePlanningCoverage(s, design, p), ['basis-changed']);
});

test('response budget keeps pending work reviewable at the same accepted prefix', () => {
  const p = plan([6000]), s = withPrevious(state(p));
  s.previous.decision.stopReason = 'response-budget';
  const request = makeAdaptivePlanningRequest(s, design, p);
  assert.ok(request.triggers.includes('pending-coverage'));
  assert.equal(request.append.targetUnit, 'unicode-codepoints');
  assert.equal(request.append.fromChapter, 2);
  assert.equal(request.previous.decision.pending[0].key, 'setup-letter');
  validatePlanningCoverageRequest(request, s, design, p);
  const forged = copy(request); forged.append.maxAddedChapters = 100;
  assert.throws(() => validatePlanningCoverageRequest(forged, s, design, p), { code: 'INVALID_PLANNING_COVERAGE' });
});

test('planning coverage references only new or actually read scenes and does not prove a phase occurred', () => {
  const p = plan([6000, 6000]), s = state(p), request = makeAdaptivePlanningRequest(s, design, p), d = decision();
  const options = { design, plan: p, sourcePlan: p, request, windows: [], providedPlanNodes: [] };
  assert.throws(() => validatePlanningCoverageDecision(d, options), { code: 'INVALID_PLANNING_COVERAGE' });
  options.providedPlanNodes = [p.nodes.find(n => n.id === 's1')];
  validatePlanningCoverageDecision(d, options);
  const actual = copy(d); actual.observations = [{ kind: 'phase-exited', key: 'waiting', statement: '两人已相认。', evidence: [] }];
  assert.throws(() => validatePlanningCoverageDecision(actual, options), { code: 'INVALID_PLANNING_COVERAGE' });
  assert.equal(d.phases[0].coverage, 'partial'); assert.equal(d.observations.length, 0);
});

test('exact accepted evidence supports an author observation; old hashes and unread quotes do not', () => {
  const p = plan([6000, 6000]), s = state(p); s.basis.chapter = 2;
  const text = '她把两封信放在门边。', textHash = hashText(text), request = makeAdaptivePlanningRequest(s, design, p), d = decision();
  d.observations = [{ kind: 'setup-observed', key: 'setup-letter', statement: '信已经在正文出现。', evidence: [{ revisionId: 'accepted', textHash, start: 0, end: [...text].length, quote: text }] }];
  const options = { design, plan: p, sourcePlan: p, request, windows: [{ revisionId: 'accepted', chapter: 1, textHash, start: 0, end: [...text].length, text }] };
  validatePlanningCoverageDecision(d, options);
  for (const mutate of [v => v.observations[0].evidence[0].textHash = 'e'.repeat(64), v => v.observations[0].evidence[0].quote = '她拆了信。']) {
    const changed = copy(d); mutate(changed); assert.throws(() => validatePlanningCoverageDecision(changed, options), { code: 'INVALID_PLANNING_COVERAGE' });
  }
  const inherited = withPrevious(s, d), next = makeAdaptivePlanningRequest(inherited, design, p);
  validatePlanningCoverageDecision(d, { ...options, request: next, windows: [] });
  const changed = copy(d); changed.observations[0].statement = '两人已经互相信任。';
  assert.throws(() => validatePlanningCoverageDecision(changed, { ...options, request: next, windows: [] }), { code: 'INVALID_PLANNING_COVERAGE' });
  const forgotten = copy(d); forgotten.observations = [];
  assert.throws(() => validatePlanningCoverageDecision(forgotten, { ...options, request: next, windows: [] }), { code: 'INVALID_PLANNING_COVERAGE' });
  forgotten.action = 'needs-replan'; forgotten.stopReason = 'needs-replan';
  validatePlanningCoverageDecision(forgotten, { ...options, request: next, windows: [] });
});

test('budget and unavailable branches cannot drop unfinished required work or postpone review indefinitely', () => {
  const p = plan([6000]), s = state(p), request = makeAdaptivePlanningRequest(s, design, p), options = { design, plan: p, request, windows: [] };
  const d = decision(); validatePlanningCoverageDecision(d, options);
  for (const mutate of [v => { v.stopReason = 'response-budget'; v.pending = []; }, v => v.review.afterAcceptedCodePoints = 20001,
    v => { v.phases = []; v.pending = []; }, v => { v.action = 'needs-replan'; v.stopReason = 'coverage-ready'; }]) {
    const changed = copy(d); mutate(changed); assert.throws(() => validatePlanningCoverageDecision(changed, options), { code: 'INVALID_PLANNING_COVERAGE' });
  }
});

test('initial coverage follows the approved current arc instead of assuming the first listed phase', () => {
  const changed = copy(design), architecture = changed.materials.find(item => item.stage === 'architecture').content;
  architecture.phases.unshift({ ...copy(architecture.phases[0]), key: 'backstory', title: '开篇前的旧事' });
  const p = plan([6000]), s = state(p), request = makeAdaptivePlanningRequest(s, changed, p);
  assert.deepEqual(request.requirements.phaseKeys, ['waiting']);
});
