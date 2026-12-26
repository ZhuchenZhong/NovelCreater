import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { withinCodePointLimit } from '../dist/core/validation.js';
import {
  DomainError, dependencyClosure, evaluateGate, hashPolicy, hashText,
  validateCandidateText, validateDelta, validatePolicy,
} from '../dist/core/domain.js';
import { DEFAULT_POLICY } from '../dist/core/types.js';

const text = '沈禾收起铜钥匙。🗝️陆川还不知道门已打开。';
const olderText = '铜钥匙原先在陆川手中。';

function span(revisionId = 'candidate-1', source = text, start = 0, end = 8) {
  return { revisionId, start, end, quote: [...source].slice(start, end).join('') };
}

function resolveSpan(value) {
  const source = new Map([['candidate-1', text], ['accepted-0', olderText]]).get(value.revisionId);
  return source !== undefined && [...source].slice(value.start, value.end).join('') === value.quote;
}

function entry(overrides = {}) {
  return {
    id: 'key-location', layer: 'fact', subject: '铜钥匙', value: '沈禾持有',
    evidence: [span()], ...overrides,
  };
}

function removal(overrides = {}) {
  return { id: 'obsolete-fact', reason: '当前章节给出了状态终止的依据。', evidence: [span()], ...overrides };
}

function setup() {
  const policy = structuredClone(DEFAULT_POLICY);
  const policyHash = hashPolicy(policy);
  const candidate = {
    id: 'candidate-1', projectId: 'novel-1', jobId: 'job-1', chapter: 1,
    parentId: null, attempt: 0, text, textHash: hashText(text),
    baseCanonRevision: 0, policyHash, createdAt: 1,
  };
  const common = {
    projectId: candidate.projectId, candidateId: candidate.id, status: 'pass',
    textHash: candidate.textHash, baseCanonRevision: 0, policyHash,
    issues: [], summary: '检查完成', createdAt: 2,
  };
  const reports = [
    { ...structuredClone(common), id: 'report-continuity', kind: 'continuity' },
    { ...structuredClone(common), id: 'report-state', kind: 'state', proposedDelta: { upsert: [entry()], remove: [] } },
  ];
  const input = { candidate, reports, policy, currentCanonRevision: 0, currentPolicyHash: policyHash, resolveSpan };
  input.gate = () => evaluateGate(input.candidate, input.reports, input.policy, input.currentCanonRevision, input.currentPolicyHash, input.resolveSpan);
  return input;
}

function rejectsCode(callback, code) {
  assert.throws(callback, error => error instanceof DomainError && error.code === code);
}

function blocked(input, reason) {
  const decision = input.gate();
  assert.equal(decision.allowed, false);
  assert.ok(decision.reasons.includes(reason), JSON.stringify(decision.reasons));
  assert.equal(Object.hasOwn(decision, 'delta'), false, 'A blocked decision must not expose a committable delta');
}

test('serialized budgets count Unicode points at both sides of the boundary', () => {
  for (const sample of ['', '标点，', '𠮷🗝', 'e\u0301', '甲𠮷🗝️乙', '𠮷'.repeat(12000), '尾'.repeat(12001)]) {
    const length = [...sample].length;
    for (const max of [0, 1, length - 1, length, length + 1, sample.length]) {
      assert.equal(withinCodePointLimit(sample, max), length <= max);
    }
    assert.equal(hashText(sample), createHash('sha256').update(sample, 'utf8').digest('hex'));
  }
});

test('exact text hashes preserve whitespace and reject lossy Unicode encoding', () => {
  assert.equal(hashText('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.notEqual(hashText(text), hashText(`${text}\n`));
  assert.notEqual(hashText('é'), hashText('e\u0301'));
  assert.equal(typeof hashText('🗝️'), 'string');
  rejectsCode(() => hashText('\ud800'), 'INVALID_TEXT');
  rejectsCode(() => hashText('\udc00'), 'INVALID_TEXT');
  rejectsCode(() => hashText(42), 'INVALID_TEXT');
  for (const invalid of ['', ' \r\n', '正文\0', '\ud800']) {
    rejectsCode(() => validateCandidateText(invalid), 'INVALID_TEXT');
  }
});

test('policy identity ignores set order but changes with acceptance/revision rules', () => {
  const policy = structuredClone(DEFAULT_POLICY);
  assert.equal(hashPolicy(policy), hashPolicy({ ...policy, requiredChecks: [...policy.requiredChecks].reverse(), blockingSeverities: [...policy.blockingSeverities].reverse() }));
  assert.notEqual(hashPolicy(policy), hashPolicy({ ...policy, maxRevisions: 3 }));
  assert.notEqual(hashPolicy(policy), hashPolicy({ ...policy, blockingSeverities: ['critical'] }));
  validatePolicy({ ...policy, maxRevisions: 0 });
  validatePolicy({ ...policy, maxRevisions: 10 });
});

test('policy cannot silently disable state, continuity, critical issues, or use malformed controls', () => {
  for (const patch of [
    { requiredChecks: ['state'] }, { requiredChecks: ['continuity'] },
    { requiredChecks: ['continuity', 'state', 'unknown'] },
    { requiredChecks: ['continuity', 'state', 'state'] },
    { blockingSeverities: ['major'] }, { blockingSeverities: ['critical', 'critical'] },
    { blockingSeverities: ['critical', 'minor'] }, { maxRevisions: -1 },
    { maxRevisions: 1.5 }, { maxRevisions: 11 }, { maxRevisions: NaN },
    { version: '' }, { silentlyPass: true },
  ]) rejectsCode(() => validatePolicy({ ...DEFAULT_POLICY, ...patch }), 'INVALID_POLICY');
});

test('canon layers preserve fact, personal information, reader state and future plan separately', () => {
  const entries = ['fact', 'knowledge', 'belief', 'reader', 'plan', 'rule', 'promise'].map(layer => entry({
    id: `entry-${layer}`, layer,
    ...(['knowledge', 'belief'].includes(layer) ? { holder: '陆川' } : {}),
  }));
  validateDelta({ upsert: entries, remove: [removal()] }, resolveSpan);
  validateDelta({ upsert: [], remove: [] }, resolveSpan);
  for (const layer of ['knowledge', 'belief']) {
    rejectsCode(() => validateDelta({ upsert: [entry({ layer })], remove: [] }, resolveSpan), 'INVALID_DELTA');
    rejectsCode(() => validateDelta({ upsert: [entry({ layer, holder: '' })], remove: [] }, resolveSpan), 'INVALID_DELTA');
  }
  for (const layer of ['fact', 'reader', 'plan', 'rule', 'promise']) {
    rejectsCode(() => validateDelta({ upsert: [entry({ layer, holder: '陆川' })], remove: [] }, resolveSpan), 'INVALID_DELTA');
  }
});

test('delta IDs cannot collide, appear in both operations, or hide unknown fields', () => {
  for (const delta of [
    { upsert: [entry(), entry()], remove: [] },
    { upsert: [entry()], remove: [removal({ id: 'key-location' })] },
    { upsert: [], remove: [removal(), removal()] },
    { upsert: [entry({ layer: 'secret' })], remove: [] },
    { upsert: [entry({ subject: '' })], remove: [] },
    { upsert: [entry({ hiddenFact: true })], remove: [] },
    { upsert: [], remove: [], ignored: 'attack' },
    { upsert: [], remove: 'key-location' },
  ]) rejectsCode(() => validateDelta(delta, resolveSpan), 'INVALID_DELTA');
});

test('canon removals require a reason and verified evidence; legacy bare IDs are rejected', () => {
  for (const invalidRemoval of [
    'obsolete-fact', { id: 'obsolete-fact' }, removal({ reason: '' }),
    removal({ reason: ' \n' }), removal({ silentlyForget: true }), removal({ id: '' }),
  ]) rejectsCode(() => validateDelta({ upsert: [], remove: [invalidRemoval] }, resolveSpan), 'INVALID_DELTA');
  for (const evidence of [[], [span('other-project')], [{ ...span(), quote: '伪造的删除理由' }]]) {
    rejectsCode(() => validateDelta({ upsert: [], remove: [removal({ evidence })] }, resolveSpan), 'INVALID_EVIDENCE');
  }
  validateDelta({ upsert: [], remove: [removal()] }, resolveSpan);
});

test('source evidence uses Unicode code points and must resolve to exact authorized text', () => {
  const emojiIndex = [...text].indexOf('🗝');
  assert.ok(emojiIndex > 0);
  const emojiSpan = span('candidate-1', text, emojiIndex, emojiIndex + 2);
  validateDelta({ upsert: [entry({ evidence: [emojiSpan] })], remove: [] }, resolveSpan);
  for (const evidence of [
    [], [span('foreign-project-candidate')], [{ ...span(), quote: '这是假造证据。' }],
    [{ ...span(), start: -1 }], [{ ...span(), start: 0.5 }],
    [{ ...span(), end: 0 }], [{ ...emojiSpan, end: emojiSpan.end + 1 }],
    [span(), span()], [{ ...span(), hiddenSource: 'future' }],
  ]) rejectsCode(() => validateDelta({ upsert: [entry({ evidence })], remove: [] }, resolveSpan), 'INVALID_EVIDENCE');
  rejectsCode(() => validateDelta({ upsert: [entry()], remove: [] }, () => { throw new Error('file unavailable'); }), 'INVALID_EVIDENCE');
  rejectsCode(() => validateDelta({ upsert: [entry()], remove: [] }, () => 1), 'INVALID_EVIDENCE');
});

test('valid gate returns a detached delta only after required reports pass', () => {
  const input = setup();
  const result = input.gate();
  assert.deepEqual(result, { allowed: true, reasons: [], delta: input.reports[1].proposedDelta });
  input.reports[1].proposedDelta.upsert[0].value = '被外部改写';
  assert.equal(result.delta.upsert[0].value, '沈禾持有');
  const unchanged = setup();
  unchanged.reports[1].proposedDelta = { upsert: [], remove: [] };
  assert.equal(unchanged.gate().allowed, true, 'A chapter can make no canon changes');
});

test('gate rejects manuscript mutation, advanced canon, and changed policy', () => {
  const tampered = setup();
  tampered.candidate.text += '新的一句。';
  blocked(tampered, 'TEXT_HASH_MISMATCH');
  const staleCanon = setup();
  staleCanon.currentCanonRevision = 1;
  blocked(staleCanon, 'STALE_CANON');
  const stalePolicy = setup();
  stalePolicy.policy.maxRevisions = 3;
  stalePolicy.currentPolicyHash = hashPolicy(stalePolicy.policy);
  blocked(stalePolicy, 'STALE_POLICY');
  const lyingPolicy = setup();
  lyingPolicy.policy.maxRevisions = 3;
  blocked(lyingPolicy, 'POLICY_HASH_MISMATCH');
});

test('every report binds project, candidate, text, canon baseline and policy', () => {
  for (const [field, changed] of [
    ['projectId', 'another-novel'], ['candidateId', 'candidate-2'],
    ['textHash', hashText('另一个版本')], ['baseCanonRevision', 1],
    ['policyHash', hashText('另一个策略')],
  ]) {
    const input = setup();
    input.reports[0][field] = changed;
    blocked(input, 'REPORT_BINDING_MISMATCH:continuity');
  }
});

test('missing checks, ambiguous current reports, and reused report IDs block acceptance', () => {
  const missing = setup();
  missing.reports.pop();
  blocked(missing, 'MISSING_CHECK:state');
  const duplicate = setup();
  duplicate.reports.push({ ...duplicate.reports[0], id: 'another-report' });
  blocked(duplicate, 'DUPLICATE_CHECK:continuity');
  const idCollision = setup();
  idCollision.reports[1].id = idCollision.reports[0].id;
  blocked(idCollision, 'DUPLICATE_REPORT_ID');
  const requiredStyle = setup();
  requiredStyle.policy.requiredChecks.push('style');
  requiredStyle.currentPolicyHash = hashPolicy(requiredStyle.policy);
  requiredStyle.candidate.policyHash = requiredStyle.currentPolicyHash;
  requiredStyle.reports.forEach(report => { report.policyHash = requiredStyle.currentPolicyHash; });
  blocked(requiredStyle, 'MISSING_CHECK:style');
});

test('fail and unavailable cannot be presented as an issue-free pass', () => {
  for (const status of ['fail', 'unavailable']) {
    const input = setup();
    input.reports[0].status = status;
    blocked(input, `CHECK_${status.toUpperCase()}:continuity`);
    const optional = setup();
    optional.reports.push({ ...optional.reports[0], id: 'report-style', kind: 'style', status });
    blocked(optional, `CHECK_${status.toUpperCase()}:style`);
  }
});

test('pass status cannot override blocking evidence; explicit major policy opt-out is respected', () => {
  for (const severity of ['critical', 'major']) {
    const input = setup();
    input.reports[0].issues.push({ code: 'POV_LEAK', severity, message: '人物提前获知秘密', evidence: [span()] });
    blocked(input, 'BLOCKING_ISSUE:continuity');
  }
  const minor = setup();
  minor.reports[0].issues.push({ code: 'WORD_REPEAT', severity: 'minor', message: '局部重复', evidence: [span()] });
  assert.equal(minor.gate().allowed, true);
  const advisoryMajor = setup();
  advisoryMajor.policy.blockingSeverities = ['critical'];
  advisoryMajor.currentPolicyHash = hashPolicy(advisoryMajor.policy);
  advisoryMajor.candidate.policyHash = advisoryMajor.currentPolicyHash;
  advisoryMajor.reports.forEach(report => { report.policyHash = advisoryMajor.currentPolicyHash; });
  advisoryMajor.reports[0].issues.push({ code: 'STYLE', severity: 'major', message: '节奏偏慢', evidence: [span()] });
  assert.equal(advisoryMajor.gate().allowed, true);
});

test('state pass requires a structurally valid delta with current candidate evidence', () => {
  const missing = setup();
  delete missing.reports[1].proposedDelta;
  blocked(missing, 'MISSING_STATE_DELTA');
  const invalid = setup();
  invalid.reports[1].proposedDelta.upsert[0].holder = '旁观者';
  blocked(invalid, 'INVALID_DELTA');
  const irrelevantOldEvidence = setup();
  irrelevantOldEvidence.reports[1].proposedDelta.upsert[0].evidence = [span('accepted-0', olderText)];
  blocked(irrelevantOldEvidence, 'DELTA_MISSING_CANDIDATE_EVIDENCE');
  const cumulativeEvidence = setup();
  cumulativeEvidence.reports[1].proposedDelta.upsert[0].evidence.push(span('accepted-0', olderText));
  assert.equal(cumulativeEvidence.gate().allowed, true);
  const fabricated = setup();
  fabricated.reports[1].proposedDelta.upsert[0].evidence[0].revisionId = 'other-unaccepted-candidate';
  blocked(fabricated, 'INVALID_EVIDENCE');
});

test('non-state reports cannot smuggle a state mutation and issues require verifiable provenance', () => {
  const rogue = setup();
  rogue.reports[0].proposedDelta = { upsert: [], remove: [] };
  blocked(rogue, 'INVALID_REPORT');
  const unsupported = setup();
  unsupported.reports[0].issues.push({ code: 'POV', severity: 'minor', message: '无原文定位', evidence: [] });
  blocked(unsupported, 'INVALID_EVIDENCE');
});

test('gate requires current-candidate provenance for every removal, including removal-only deltas', () => {
  const noEvidence = setup();
  noEvidence.reports[1].proposedDelta = { upsert: [], remove: [removal({ evidence: [] })] };
  blocked(noEvidence, 'INVALID_EVIDENCE');
  const oldOnly = setup();
  oldOnly.reports[1].proposedDelta = { upsert: [], remove: [removal({ evidence: [span('accepted-0', olderText)] })] };
  blocked(oldOnly, 'DELTA_MISSING_CANDIDATE_EVIDENCE');
  const mixedChanges = setup();
  mixedChanges.reports[1].proposedDelta.remove = [removal({ evidence: [span('accepted-0', olderText)] })];
  blocked(mixedChanges, 'DELTA_MISSING_CANDIDATE_EVIDENCE');
  const valid = setup();
  valid.reports[1].proposedDelta = { upsert: [], remove: [removal({ evidence: [span('accepted-0', olderText), span()] })] };
  const result = valid.gate();
  assert.equal(result.allowed, true);
  assert.deepEqual(result.delta.remove, valid.reports[1].proposedDelta.remove);
  valid.reports[1].proposedDelta.remove[0].reason = '调用方试图事后改写';
  assert.equal(result.delta.remove[0].reason, '当前章节给出了状态终止的依据。');
});

test('runtime malformed data is rejected without exceptions escaping the gate', () => {
  const changes = [
    input => { input.candidate = null; },
    input => { input.candidate.chapter = 1.5; },
    input => { input.candidate.extra = 'silently ignored'; },
    input => { input.reports = null; },
    input => { input.reports[0].status = 'unknown'; },
    input => { input.reports[1].proposedDelta = undefined; },
    input => { input.currentCanonRevision = NaN; },
    input => { input.resolveSpan = () => { throw new Error('storage offline'); }; },
  ];
  for (const change of changes) {
    const input = setup();
    change(input);
    const result = input.gate();
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.length > 0);
    assert.equal(Object.hasOwn(result, 'delta'), false);
  }
});

function graph() {
  return {
    nodes: [
      ['chapter-1', 'chapter'], ['chapter-2', 'chapter'], ['state-1', 'state'],
      ['summary-1', 'summary'], ['plan-2', 'plan'], ['export-1', 'export'], ['independent', 'plan'],
    ].map(([id, kind]) => ({ id, kind, projectId: 'novel-1' })),
    edges: [
      ['chapter-1', 'state-1'], ['chapter-1', 'summary-1'], ['state-1', 'plan-2'],
      ['summary-1', 'plan-2'], ['plan-2', 'chapter-2'], ['chapter-2', 'export-1'],
    ].map(([from, to]) => ({ from, to })),
  };
}

test('dependency closure returns all strict downstream dependents once and excludes unrelated work', () => {
  const { nodes, edges } = graph();
  const before = JSON.stringify({ nodes, edges });
  assert.deepEqual(dependencyClosure(nodes, edges, ['chapter-1'], 'novel-1'), ['chapter-2', 'export-1', 'plan-2', 'state-1', 'summary-1']);
  assert.deepEqual(dependencyClosure(nodes, edges, ['chapter-1', 'plan-2', 'chapter-1'], 'novel-1'), ['chapter-2', 'export-1', 'state-1', 'summary-1']);
  assert.deepEqual(dependencyClosure(nodes, edges, ['export-1'], 'novel-1'), []);
  assert.deepEqual(dependencyClosure(nodes, edges, [], 'novel-1'), []);
  assert.equal(JSON.stringify({ nodes, edges }), before, 'Closure must not mutate its input graph');
});

test('dependency graph rejects cross-project data, dangling IDs, duplicates and cycles even outside changed descendants', () => {
  for (const mutate of [
    input => { input.nodes[6].projectId = 'novel-2'; },
    input => { input.edges.push({ from: 'missing', to: 'chapter-1' }); },
    input => { input.edges.push({ from: 'chapter-1', to: 'missing' }); },
    input => { input.nodes.push({ ...input.nodes[0] }); },
    input => { input.edges.push({ ...input.edges[0] }); },
    input => { input.edges.push({ from: 'export-1', to: 'chapter-1' }); },
    input => { input.edges.push({ from: 'independent', to: 'independent' }); },
    input => { input.nodes[0].kind = 'unknown'; },
  ]) {
    const input = graph();
    mutate(input);
    rejectsCode(() => dependencyClosure(input.nodes, input.edges, ['chapter-1'], 'novel-1'), 'INVALID_DEPENDENCY_GRAPH');
  }
  const input = graph();
  rejectsCode(() => dependencyClosure(input.nodes, input.edges, ['missing'], 'novel-1'), 'INVALID_DEPENDENCY_GRAPH');
});

test('dependency traversal handles deep novels without recursive stack growth', () => {
  const nodes = Array.from({ length: 12000 }, (_, index) => ({ id: `chapter-${index}`, projectId: 'novel-1', kind: 'chapter' }));
  const edges = nodes.slice(1).map((node, index) => ({ from: nodes[index].id, to: node.id }));
  const closure = dependencyClosure(nodes, edges, ['chapter-0'], 'novel-1');
  assert.equal(closure.length, 11999);
  assert.ok(closure.includes('chapter-11999'));
  assert.equal(closure.includes('chapter-0'), false);
});
