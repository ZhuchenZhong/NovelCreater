import { hashNarrativeValue as hash } from '../../dist/narrative/planning.js';
import { bookAggregateConcernHash, collectBookAggregateConcerns } from '../../dist/book-closure/aggregate-review-domain.js';
import { closureIssueHash } from '../../dist/book-closure/ledger.js';

export { hash };
export function bind(scope) { return { scopeId: `aggregate-${hash(scope)}`, scopeHash: hash(scope), scope }; }
export function proseDependency(index = 0) {
  const unit = { id: `prose-${index}`, kind: 'prose', hash: hash(`prose-${index}`) };
  const assessment = { version: 'book-review-leaf-v1', unitId: unit.id, unitHash: unit.hash, view: 'reader-sequential',
    status: 'assessed', summary: `第${index + 1}段已实际审读的完整观察。`, findings: [], sourceAssessments: [] };
  return { nodeId: `node-${index}`, nodeHash: hash(`node-${index}`), unit, order: { start: index, end: index + 1 },
    summary: assessment.summary, verdict: 'assessed', findings: [], concerns: [], assessment };
}
export function aggregateInput(purpose = 'book-reduce') {
  const basisHash = hash('aggregate-domain-basis');
  const scope = { version: 'book-aggregate-review-scope-v1', taskId: 'aggregate-domain-task', basisHash, runId: 'run', inputLedgerHash: hash('ledger'), purpose,
    sequence: purpose === 'book-reconcile' ? null : { start: 0, end: 2, total: 2 }, dependencies: purpose === 'book-reconcile' ? [] : [proseDependency(0), proseDependency(1)],
    grants: [{ id: 'exact-prose', basisHash, kind: 'prose', sourceId: 'original-chapter', textHash: hash('whole original chapter'), start: 10, end: 16, text: '𠮷她交还旧信' }],
    issueHeads: [], sourceAssessments: [], page: purpose === 'book-reconcile' ? { index: 0, total: 1, issueOffset: 0, issueTotal: 0, sourceOffset: 0, sourceTotal: 0 } : null,
    dispositionsHash: purpose === 'book-reduce' ? null : hash('dispositions'), sourceAssessmentsHash: purpose === 'book-reduce' ? null : hash('sources'),
    hostChecks: { sourceCoverageValid: true, reasons: [] } };
  return bind(scope);
}
export function concernProposal() {
  return { title: '人物转变缺少铺垫', detail: '前段的抗拒与后段的主动交信之间缺少可感知的转变，需结合两个既有审读观察修订。', repair: 'revise',
    evidence: [{ grantId: 'exact-prose', start: 10, end: 12, quote: '𠮷她' }] };
}
export function aggregateSubmission(input, extra = {}) {
  return { version: 'book-aggregate-review-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, purpose: input.scope.purpose,
    verdict: 'needs-revision', summary: '按原顺序比较实际审读结果后发现人物转变问题。', existingFindings: [], concerns: [concernProposal()], ...extra };
}
export function nextAggregate(input, submission, purpose = 'book-final') {
  const result = aggregateInput(purpose), concerns = collectBookAggregateConcerns(input, submission);
  result.scope.dependencies = [{ nodeId: 'reduction-node', nodeHash: hash(submission), unit: null, order: { start: 0, end: 2 },
    summary: submission.summary, verdict: submission.verdict, findings: [], concerns, assessment: submission }];
  return bind(result.scope);
}
export function currentIssue(input, disposition = 'open') {
  const grant = input.scope.grants[0], evidence = [{ grantId: grant.id, start: 10, end: 12, quote: '𠮷她', sourceId: grant.sourceId, textHash: grant.textHash, kind: grant.kind }];
  const body = { issueId: 'current-issue', version: 1, previousHash: null, roundRevision: 1, origin: 'author-explicit', mandatory: true,
    inventoryItemIds: ['author-requirement'], title: '归还旧信', question: '是否归还旧信？', disposition, rationale: '固定当前义务。', evidence, supersededBy: null };
  return { ...body, hash: closureIssueHash(body) };
}
export function storedConcern(proposal = { title: '整体问题', detail: '来自实际既有评审的整体问题。', repair: 'revise', evidence: [] }) {
  return { ...proposal, hash: bookAggregateConcernHash(proposal) };
}
export function withRepairContext(input = aggregateInput('book-final')) {
  const scope = structuredClone(input.scope);
  scope.repairContext = { version: 'book-repair-context-v1', chapterCount: 3,
    issues: scope.issueHeads.filter(head => ['open', 'unavailable'].includes(head.disposition)).map(({ issueId, version, hash }) => ({ issueId, version, hash })), maxAppendChapters: 100 };
  return bind(scope);
}
export function repairPlanFor(input, output, action = { kind: 'revision', startChapter: 1 }) {
  return { version: 'book-repair-plan-v1', action: structuredClone(action), reason: '缺少铺垫需要回到前文修改，而非追加无关章节。',
    instruction: '保留作者规定的归信结果，从人物最早回避旧信的场景补足动机与因果，逐项复核全部已绑定问题。',
    issues: structuredClone(input.scope.repairContext.issues),
    concernHashes: [...new Set(input.scope.dependencies.flatMap(dependency => dependency.concerns.map(concern => concern.hash)))],
    newConcernIndices: output.concerns.map((_concern, index) => index) };
}
