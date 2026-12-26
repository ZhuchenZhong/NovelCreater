import { DomainError } from '../core/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { validateClosureInventoryAssessments } from './inventory-assessment.js';
import { validateBookRepairTargetCommitment } from './repair-target-domain.js';
import type {
  ClosureDagValidation, ClosureDisposition, ClosureEvidenceReference, ClosureGateAuthority, ClosureGateDecision,
  ClosureIssueAllocation, ClosureIssueEvidence, ClosureIssueVersion, ClosureLedger, ClosureLedgerAuthority,
  ClosureLedgerResult, ClosureLedgerRound, ClosureLedgerRoundReceipt, ClosureReviewAuthority, ClosureReviewGraph, ClosureReviewNode,
  ClosureReviewUnit, ClosureSourceGrant,
} from './ledger-types.js';

import { CLOSURE_MAX_GRANT_CODE_POINTS, CLOSURE_LEDGER_LIMITS } from './ledger-limits.js';
export { CLOSURE_MAX_GRANT_CODE_POINTS, CLOSURE_LEDGER_LIMITS } from './ledger-limits.js';

const dispositions: ClosureDisposition[] = ['open', 'resolved', 'deliberately-open', 'not-an-obligation', 'superseded', 'unavailable'];
const origins = ['author-explicit', 'approved-design', 'inferred-from-prose', 'agent-artistic-choice'];
const verdicts = ['complete', 'needs-writing', 'needs-revision', 'unavailable'];
const unitKinds = ['prose', 'inventory', 'reconcile'];
const INVALID = 'INVALID_CLOSURE_LEDGER';
function check(value: unknown, code = INVALID): asserts value {
  if (!value) throw new DomainError(code, 'Book closure requires an immutable, complete and evidence-bound review.');
}
function exact(value: unknown, required: string[], code = INVALID, optional: string[] = []): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), code);
  check((Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key)) && required.every(key => Object.hasOwn(value, key)), code);
}
function text(value: unknown, max = 2000, code = INVALID): asserts value is string {
  check(typeof value === 'string' && value.trim().length && [...value].length <= max && !/[\uD800-\uDFFF\u0000]/u.test(value), code);
}
function id(value: unknown, code = INVALID): asserts value is string { text(value, 256, code); }
function hash(value: unknown, code = INVALID): asserts value is string { check(typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value), code); }
function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER, code = INVALID): asserts value is number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max, code);
}
function list(value: unknown, max: number, code = INVALID): asserts value is unknown[] { check(Array.isArray(value) && value.length <= max, code); }
function ids(value: unknown, max: number, code = INVALID): asserts value is string[] {
  list(value, max, code); for (const item of value) id(item, code); check(new Set(value).size === value.length, code);
}
function compare(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0; }
function initialLedgerHash(basisHash: string): string {
  return hashNarrativeValue({ version: 1, basisHash, revision: 0, issues: [] });
}
function roundLedgerHash(basisHash: string, receipt: Omit<ClosureLedgerRoundReceipt, 'resultLedgerHash'>): string {
  return hashNarrativeValue({ version: 1, basisHash, ...receipt });
}
export function closureIssueHash(issue: Omit<ClosureIssueVersion, 'hash'>): string { return hashNarrativeValue(issue); }
export function closureReviewNodeHash(node: ClosureReviewNode): string { return hashNarrativeValue(node); }
function latest(state: ClosureLedger): Map<string, ClosureIssueVersion> {
  const result = new Map<string, ClosureIssueVersion>(); for (const issue of state.issues) result.set(issue.issueId, issue); return result;
}
/** Stable digest of ALL current issue identities and dispositions, including open/unavailable issues. */
export function closureDispositionsHash(state: ClosureLedger): string {
  validateClosureLedger(state);
  return hashNarrativeValue([...latest(state).values()].sort((a, b) => compare(a.issueId, b.issueId))
    .map(issue => ({ issueId: issue.issueId, version: issue.version, hash: issue.hash, disposition: issue.disposition })));
}
export function createClosureLedger(basisHash: string): ClosureLedger {
  hash(basisHash); const value = { version: 1 as const, basisHash, revision: 0, issues: [], rounds: [] };
  return { ...value, hash: initialLedgerHash(basisHash) };
}
function validateDisposition(issue: Pick<ClosureIssueVersion, 'disposition' | 'supersededBy' | 'mandatory' | 'evidence'>): void {
  check(dispositions.includes(issue.disposition));
  if (issue.disposition === 'superseded') id(issue.supersededBy); else check(issue.supersededBy === null);
  if (issue.mandatory) check(['open', 'resolved', 'unavailable'].includes(issue.disposition), 'CLOSURE_AUTHOR_REQUIREMENT');
  if (!['open', 'unavailable'].includes(issue.disposition)) check(issue.evidence.some(item => item.kind === 'prose'), 'CLOSURE_PROSE_EVIDENCE_REQUIRED');
}
export { validateDisposition as validateClosureIssueDisposition };
function validateSupersession(issues: Map<string, ClosureIssueVersion>): void {
  const done = new Set<string>();
  for (const issue of issues.values()) {
    const path = new Set<string>(); let item: ClosureIssueVersion | undefined = issue;
    while (item?.disposition === 'superseded' && !done.has(item.issueId)) {
      check(!path.has(item.issueId), 'CLOSURE_SUPERSESSION_CYCLE'); path.add(item.issueId);
      const next = issues.get(item.supersededBy!); check(next, 'CLOSURE_SUPERSESSION_MISSING'); item = next;
    }
    for (const key of path) done.add(key);
  }
}
function validateStoredEvidence(value: ClosureIssueEvidence): void {
  exact(value, ['grantId', 'sourceId', 'textHash', 'kind', 'start', 'end', 'quote']);
  id(value.grantId); id(value.sourceId); hash(value.textHash); check(['prose', 'author-explicit', 'approved-design', 'inventory'].includes(value.kind));
  integer(value.start); integer(value.end, value.start + 1); text(value.quote); check([...value.quote].length === value.end - value.start);
}
/** Validates host-restored state structure; source authority must be replayed from its host grants. */
export function validateClosureLedger(state: ClosureLedger): void {
  exact(state, ['version', 'basisHash', 'revision', 'issues', 'rounds', 'hash']);
  check(state.version === 1); hash(state.basisHash); hash(state.hash); integer(state.revision, 0, CLOSURE_LEDGER_LIMITS.maxRounds);
  list(state.issues, CLOSURE_LEDGER_LIMITS.maxVersions); list(state.rounds, CLOSURE_LEDGER_LIMITS.maxRounds);
  check(state.rounds.length === state.revision);
  const heads = new Map<string, ClosureIssueVersion>(), byRound = new Map<number, ClosureIssueVersion[]>();
  for (const issue of state.issues) {
    exact(issue, ['issueId', 'version', 'previousHash', 'roundRevision', 'origin', 'mandatory', 'inventoryItemIds', 'title', 'question', 'disposition', 'rationale', 'evidence', 'supersededBy', 'hash']);
    id(issue.issueId); integer(issue.version, 1); integer(issue.roundRevision, 1, state.revision); hash(issue.hash);
    check(origins.includes(issue.origin) && typeof issue.mandatory === 'boolean'); ids(issue.inventoryItemIds, CLOSURE_LEDGER_LIMITS.maxInventoryItems);
    text(issue.title, 300); text(issue.question, CLOSURE_LEDGER_LIMITS.maxQuestionCodePoints); text(issue.rationale); list(issue.evidence, CLOSURE_LEDGER_LIMITS.maxEvidence);
    check(issue.evidence.length > 0); for (const evidence of issue.evidence) validateStoredEvidence(evidence);
    validateDisposition(issue);
    const old = heads.get(issue.issueId), { hash: _hash, ...content } = issue;
    check(closureIssueHash(content) === issue.hash, 'CLOSURE_LEDGER_CHANGED');
    if (old) check(issue.version === old.version + 1 && issue.previousHash === old.hash && issue.roundRevision > old.roundRevision
      && issue.origin === old.origin && issue.mandatory === old.mandatory && issue.title === old.title && issue.question === old.question
      && hashNarrativeValue(issue.inventoryItemIds) === hashNarrativeValue(old.inventoryItemIds), 'CLOSURE_LEDGER_CHANGED');
    else check(issue.version === 1 && issue.previousHash === null, 'CLOSURE_LEDGER_CHANGED');
    heads.set(issue.issueId, issue); const inRound = byRound.get(issue.roundRevision) ?? []; inRound.push(issue); byRound.set(issue.roundRevision, inRound);
  }
  check(heads.size <= CLOSURE_LEDGER_LIMITS.maxIssues); validateSupersession(heads);
  let previous = createClosureLedger(state.basisHash).hash; const roundIds = new Set<string>();
  for (const [index, receipt] of state.rounds.entries()) {
    exact(receipt, ['roundId', 'requestHash', 'authorityHash', 'revision', 'beforeLedgerHash', 'resultLedgerHash', 'changed']);
    id(receipt.roundId); hash(receipt.requestHash); hash(receipt.authorityHash); hash(receipt.beforeLedgerHash); hash(receipt.resultLedgerHash);
    check(!roundIds.has(receipt.roundId) && receipt.revision === index + 1 && receipt.beforeLedgerHash === previous, 'CLOSURE_LEDGER_CHANGED');
    roundIds.add(receipt.roundId); list(receipt.changed, CLOSURE_LEDGER_LIMITS.maxOperations);
    const versions = byRound.get(receipt.revision) ?? [];
    check(versions.length === receipt.changed.length && versions.every((issue, i) => {
      const change = receipt.changed[i]; exact(change, ['issueId', 'version', 'hash']);
      return change.issueId === issue.issueId && change.version === issue.version && change.hash === issue.hash;
    }), 'CLOSURE_LEDGER_CHANGED');
    const { resultLedgerHash, ...commitment } = receipt;
    check(roundLedgerHash(state.basisHash, commitment) === resultLedgerHash, 'CLOSURE_LEDGER_CHANGED'); previous = resultLedgerHash;
  }
  check(previous === state.hash, 'CLOSURE_LEDGER_CHANGED');
}
function authorityGrants(authority: ClosureLedgerAuthority, basisHash: string): Map<string, ClosureSourceGrant> {
  exact(authority, ['basisHash', 'allocations', 'grants']); check(authority.basisHash === basisHash, 'CLOSURE_BASIS_CHANGED');
  list(authority.allocations, CLOSURE_LEDGER_LIMITS.maxOperations); list(authority.grants, CLOSURE_LEDGER_LIMITS.maxGrants);
  const result = new Map<string, ClosureSourceGrant>();
  for (const grant of authority.grants) {
    exact(grant, ['id', 'basisHash', 'kind', 'sourceId', 'textHash', 'start', 'end', 'text']);
    id(grant.id); id(grant.sourceId); hash(grant.textHash); integer(grant.start); integer(grant.end, grant.start + 1);
    text(grant.text, CLOSURE_MAX_GRANT_CODE_POINTS); check(grant.basisHash === basisHash, 'CLOSURE_BASIS_CHANGED');
    check(['prose', 'author-explicit', 'approved-design', 'inventory'].includes(grant.kind)
      && [...grant.text].length === grant.end - grant.start && !result.has(grant.id)); result.set(grant.id, grant);
  }
  return result;
}
function resolveEvidence(refs: ClosureEvidenceReference[], grants: Map<string, ClosureSourceGrant>): ClosureIssueEvidence[] {
  list(refs, CLOSURE_LEDGER_LIMITS.maxEvidence); check(refs.length > 0, 'CLOSURE_EVIDENCE_NOT_PROVIDED');
  const result: ClosureIssueEvidence[] = [], seen = new Set<string>();
  for (const ref of refs) {
    exact(ref, ['grantId', 'start', 'end', 'quote']); id(ref.grantId); integer(ref.start); integer(ref.end, ref.start + 1); text(ref.quote);
    const grant = grants.get(ref.grantId);
    check(grant && ref.start >= grant.start && ref.end <= grant.end
      && [...grant.text].slice(ref.start - grant.start, ref.end - grant.start).join('') === ref.quote, 'CLOSURE_EVIDENCE_NOT_PROVIDED');
    const key = hashNarrativeValue(ref); check(!seen.has(key)); seen.add(key);
    result.push({ ...ref, sourceId: grant.sourceId, textHash: grant.textHash, kind: grant.kind });
  }
  return result;
}
export function applyClosureLedgerRound(state: ClosureLedger, round: ClosureLedgerRound, authority: ClosureLedgerAuthority): ClosureLedgerResult {
  validateClosureLedger(state);
  return structuredClone(applyValidatedRound(state, round, authority));
}

/** One synchronous replay owns its verified prefix. Nothing from a caller or
 * a returned receipt can mutate that prefix between rounds. Start a new replay
 * whenever a different producer has touched the ledger. */
export function createClosureLedgerReplay(initial: ClosureLedger) {
  validateClosureLedger(initial);
  let current = structuredClone(initial);
  return (round: ClosureLedgerRound, authority: ClosureLedgerAuthority): ClosureLedgerResult => {
    const applied = applyValidatedRound(current, round, authority);
    const snapshot = structuredClone(applied);
    current = applied.state;
    return snapshot;
  };
}

function applyValidatedRound(state: ClosureLedger, round: ClosureLedgerRound, authority: ClosureLedgerAuthority): ClosureLedgerResult {
  exact(round, ['roundId', 'basisHash', 'expectedLedgerHash', 'operations']); id(round.roundId); hash(round.expectedLedgerHash);
  check(round.basisHash === state.basisHash, 'CLOSURE_BASIS_CHANGED');
  list(round.operations, CLOSURE_LEDGER_LIMITS.maxOperations);
  let bytes: number; try { bytes = Buffer.byteLength(JSON.stringify(round)); } catch { throw new DomainError(INVALID, 'Invalid round serialization.'); }
  check(bytes <= CLOSURE_LEDGER_LIMITS.maxSubmissionBytes);
  const grants = authorityGrants(authority, state.basisHash), requestHash = hashNarrativeValue(round), authorityHash = hashNarrativeValue(authority);
  const replay = state.rounds.find(receipt => receipt.roundId === round.roundId);
  if (replay) {
    check(replay.requestHash === requestHash && replay.authorityHash === authorityHash, 'CLOSURE_ROUND_CONFLICT');
    return { state, receipt: replay, replayed: true };
  }
  check(round.expectedLedgerHash === state.hash, 'CLOSURE_LEDGER_CHANGED');
  check(state.revision < CLOSURE_LEDGER_LIMITS.maxRounds);
  const allocations = new Map<string, ClosureIssueAllocation>(), allocatedIds = new Set<string>(), heads = latest(state);
  for (const allocation of authority.allocations) {
    exact(allocation, ['localKey', 'issueId', 'origin', 'mandatory', 'inventoryItemIds', 'sourceGrantIds']);
    id(allocation.localKey); id(allocation.issueId); check(origins.includes(allocation.origin) && typeof allocation.mandatory === 'boolean');
    ids(allocation.inventoryItemIds, CLOSURE_LEDGER_LIMITS.maxInventoryItems); ids(allocation.sourceGrantIds, CLOSURE_LEDGER_LIMITS.maxEvidence);
    check(allocation.sourceGrantIds.length && allocation.sourceGrantIds.every(key => grants.has(key)));
    check(!allocations.has(allocation.localKey) && !allocatedIds.has(allocation.issueId) && !heads.has(allocation.issueId), 'CLOSURE_ISSUE_ID_CONFLICT');
    allocations.set(allocation.localKey, allocation); allocatedIds.add(allocation.issueId);
  }
  const changes: ClosureIssueVersion[] = [], touched = new Set<string>(), usedAllocations = new Set<string>();
  for (const operation of round.operations) {
    check(operation && typeof operation === 'object');
    exact(operation, operation.kind === 'add' ? ['kind', 'localKey', 'title', 'question', 'disposition', 'rationale', 'evidence', 'supersededBy']
      : ['kind', 'issueId', 'expectedVersion', 'expectedHash', 'disposition', 'rationale', 'evidence', 'supersededBy']);
    check(operation.kind === 'add' || operation.kind === 'update'); text(operation.rationale);
    const evidence = resolveEvidence(operation.evidence, grants);
    let identity: Pick<ClosureIssueVersion, 'issueId' | 'origin' | 'mandatory' | 'inventoryItemIds' | 'title' | 'question'>;
    let old: ClosureIssueVersion | undefined;
    if (operation.kind === 'add') {
      id(operation.localKey); text(operation.title, 300); text(operation.question, CLOSURE_LEDGER_LIMITS.maxQuestionCodePoints);
      const allocation = allocations.get(operation.localKey); check(allocation, 'CLOSURE_ISSUE_ID_NOT_ALLOCATED');
      const sourceKinds = allocation.origin === 'agent-artistic-choice' ? ['prose', 'approved-design', 'inventory']
        : allocation.origin === 'inferred-from-prose' ? ['prose', 'inventory'] : [allocation.origin];
      check(evidence.some(item => allocation.sourceGrantIds.includes(item.grantId) && sourceKinds.includes(item.kind)), 'CLOSURE_ORIGIN_NOT_PROVIDED');
      identity = { issueId: allocation.issueId, origin: allocation.origin, mandatory: allocation.mandatory,
        inventoryItemIds: [...allocation.inventoryItemIds].sort(compare), title: operation.title, question: operation.question };
      usedAllocations.add(operation.localKey);
    } else {
      id(operation.issueId); integer(operation.expectedVersion, 1); hash(operation.expectedHash);
      old = heads.get(operation.issueId); check(old && old.version === operation.expectedVersion && old.hash === operation.expectedHash, 'CLOSURE_ISSUE_CHANGED');
      identity = { issueId: old.issueId, origin: old.origin, mandatory: old.mandatory, inventoryItemIds: old.inventoryItemIds, title: old.title, question: old.question };
    }
    check(!touched.has(identity.issueId)); touched.add(identity.issueId);
    const content: Omit<ClosureIssueVersion, 'hash'> = { ...identity, version: (old?.version ?? 0) + 1, previousHash: old?.hash ?? null,
      roundRevision: state.revision + 1, disposition: operation.disposition, rationale: operation.rationale, evidence, supersededBy: operation.supersededBy };
    validateDisposition(content); const issue = { ...content, hash: closureIssueHash(content) }; changes.push(issue); heads.set(issue.issueId, issue);
  }
  check(usedAllocations.size === allocations.size, 'CLOSURE_UNUSED_ALLOCATION');
  check(heads.size <= CLOSURE_LEDGER_LIMITS.maxIssues && state.issues.length + changes.length <= CLOSURE_LEDGER_LIMITS.maxVersions);
  validateSupersession(heads);
  const content = { version: 1 as const, basisHash: state.basisHash, revision: state.revision + 1, issues: [...state.issues, ...changes] };
  const commitment = { roundId: round.roundId, requestHash, authorityHash, revision: content.revision,
    beforeLedgerHash: state.hash, changed: changes.map(issue => ({ issueId: issue.issueId, version: issue.version, hash: issue.hash })) };
  const resultLedgerHash = roundLedgerHash(state.basisHash, commitment), receipt = { ...commitment, resultLedgerHash };
  return { state: { ...content, rounds: [...state.rounds, receipt], hash: resultLedgerHash }, receipt, replayed: false };
}
/** The replay caller must reconstruct authority from host delivery records, never from submitted JSON. */
export function replayClosureLedger(basisHash: string, rounds: Array<{ round: ClosureLedgerRound; authority: ClosureLedgerAuthority }>): ClosureLedger {
  list(rounds, CLOSURE_LEDGER_LIMITS.maxRounds); let state = createClosureLedger(basisHash);
  for (const item of rounds) { exact(item, ['round', 'authority']); state = applyClosureLedgerRound(state, item.round, item.authority).state; }
  return state;
}

function validateUnit(unit: ClosureReviewUnit): void {
  exact(unit, ['id', 'kind', 'hash'], 'INVALID_CLOSURE_REVIEW'); id(unit.id, 'INVALID_CLOSURE_REVIEW'); hash(unit.hash, 'INVALID_CLOSURE_REVIEW');
  check(unitKinds.includes(unit.kind), 'INVALID_CLOSURE_REVIEW');
}
/** Validate a bounded reduction DAG against the host's full unit universe and admitted review receipts. */
export function validateClosureReviewDag(graph: ClosureReviewGraph, authority: ClosureReviewAuthority): ClosureDagValidation {
  const code = 'INVALID_CLOSURE_REVIEW';
  exact(graph, ['basisHash', 'rootId', 'nodes'], code);
  exact(authority, ['basisHash', 'ledger', 'sourceAssessmentsHash', 'requiredUnits', 'receipts'], code);
  hash(authority.sourceAssessmentsHash, code);
  validateClosureLedger(authority.ledger); hash(authority.basisHash, code);
  check(authority.ledger.basisHash === authority.basisHash, 'CLOSURE_BASIS_CHANGED');
  const ledger = authority.ledger, ledgerHash = ledger.hash, dispositionsHash = closureDispositionsHash(ledger);
  const ledgerRevisions = new Map<string, number>([[createClosureLedger(ledger.basisHash).hash, 0], ...ledger.rounds.map(round => [round.resultLedgerHash, round.revision] as const)]);
  const ledgerRounds = new Map(ledger.rounds.map(round => [round.resultLedgerHash, round]));
  const issueHistory = new Map<string, ClosureIssueVersion[]>();
  for (const issue of ledger.issues) { const versions = issueHistory.get(issue.issueId) ?? []; versions.push(issue); issueHistory.set(issue.issueId, versions); }
  check(graph.basisHash === authority.basisHash, 'CLOSURE_BASIS_CHANGED'); id(graph.rootId, code);
  list(authority.requiredUnits, CLOSURE_LEDGER_LIMITS.maxUnits, code);
  const required = new Map<string, ClosureReviewUnit>();
  for (const unit of authority.requiredUnits) { validateUnit(unit); check(!required.has(unit.id), code); required.set(unit.id, unit); }
  check(unitKinds.every(kind => authority.requiredUnits.some(unit => unit.kind === kind)), 'CLOSURE_COVERAGE_INCOMPLETE');
  list(authority.receipts, CLOSURE_LEDGER_LIMITS.maxReviewNodes, code);
  const proofs = new Map<string, (typeof authority.receipts)[number]>();
  for (const proof of authority.receipts) {
    exact(proof, ['id', 'basisHash', 'kind', 'status', 'nodeHash'], code); id(proof.id, code); hash(proof.nodeHash, code); hash(proof.basisHash, code);
    check(['assessment', 'read'].includes(proof.kind) && ['valid', 'unavailable', 'revoked'].includes(proof.status) && !proofs.has(proof.id), code); proofs.set(proof.id, proof);
  }
  list(graph.nodes, CLOSURE_LEDGER_LIMITS.maxReviewNodes, code);
  const nodes = new Map<string, ClosureReviewNode>(), hashes = new Map<string, string>(), usedReceipts = new Set<string>();
  const unresolvedIssueCount = [...latest(ledger).values()].filter(issue => ['open', 'unavailable'].includes(issue.disposition)).length;
  let targetBasisHash: string | undefined;
  for (const node of graph.nodes) {
    exact(node, ['id', 'kind', 'basisHash', 'inputLedgerHash', 'outputLedgerHash', 'findings', 'receiptId', 'unit', 'dependencies', 'verdict', 'dispositionsHash', 'sourceAssessmentsHash'], code, ['concernHashes', 'targets']);
    id(node.id, code); id(node.receiptId, code); check(!nodes.has(node.id) && ['leaf', 'reduce', 'final'].includes(node.kind)
      && (verdicts.includes(node.verdict) || node.verdict === 'assessed'), code);
    if (node.concernHashes !== undefined) {
      list(node.concernHashes, 16, code); for (const concern of node.concernHashes) hash(concern, code);
      check(new Set(node.concernHashes).size === node.concernHashes.length, code);
      check(!node.concernHashes.length || node.kind !== 'leaf' || node.unit?.kind === 'reconcile', code);
    }
    if (node.targets !== undefined) {
      validateBookRepairTargetCommitment(node.targets);
      const basis = node.targets.basis, currentTargetBasis = hashNarrativeValue(basis);
      check(node.kind !== 'leaf' || node.unit?.kind === 'reconcile', 'CLOSURE_REVIEW_TARGETS_CHANGED');
      check(node.inputLedgerHash === ledgerHash && basis.ledgerHash === ledgerHash && basis.basisHash === authority.basisHash
        && node.targets.issueCount === unresolvedIssueCount && (targetBasisHash === undefined || targetBasisHash === currentTargetBasis),
      'CLOSURE_REVIEW_TARGETS_CHANGED');
      targetBasisHash = currentTargetBasis;
    }
    check(node.basisHash === authority.basisHash, 'CLOSURE_BASIS_CHANGED');
    const inputRevision = ledgerRevisions.get(node.inputLedgerHash); check(inputRevision !== undefined, 'CLOSURE_LEDGER_CHANGED');
    if (node.outputLedgerHash !== null) {
      hash(node.outputLedgerHash, code); const outputRevision = ledgerRevisions.get(node.outputLedgerHash);
      check(outputRevision !== undefined && outputRevision > inputRevision, 'CLOSURE_LEDGER_CHANGED');
    }
    list(node.findings, CLOSURE_LEDGER_LIMITS.maxFindings, code); const findingIds = new Set<string>();
    for (const finding of node.findings) {
      exact(finding, ['issueId', 'version', 'hash', 'ledgerHash'], code); id(finding.issueId, code); integer(finding.version, 1); hash(finding.hash, code); hash(finding.ledgerHash, code);
      check(!findingIds.has(finding.issueId), code); findingIds.add(finding.issueId);
      const versions = issueHistory.get(finding.issueId) ?? [], issue = versions.find(item => item.version === finding.version && item.hash === finding.hash);
      check(issue && ['open', 'unavailable'].includes(issue.disposition), 'CLOSURE_REVIEW_FINDING_CHANGED');
      if (finding.ledgerHash === node.inputLedgerHash) {
        check(versions.findLast(item => item.roundRevision <= inputRevision)?.hash === finding.hash, 'CLOSURE_REVIEW_FINDING_CHANGED');
      } else {
        check(finding.ledgerHash === node.outputLedgerHash && ledgerRounds.get(finding.ledgerHash)?.changed.some(item => item.issueId === finding.issueId
          && item.version === finding.version && item.hash === finding.hash), 'CLOSURE_REVIEW_FINDING_CHANGED');
      }
    }
    list(node.dependencies, CLOSURE_LEDGER_LIMITS.maxDependencies, code); const seen = new Set<string>();
    for (const dependency of node.dependencies) {
      exact(dependency, ['nodeId', 'hash'], code); id(dependency.nodeId, code); hash(dependency.hash, code);
      check(!seen.has(dependency.nodeId), code); seen.add(dependency.nodeId);
    }
    if (node.kind === 'leaf') {
      check(node.dependencies.length === 0 && node.unit !== null, code); validateUnit(node.unit);
      check(hashNarrativeValue(required.get(node.unit.id) ?? null) === hashNarrativeValue(node.unit), 'CLOSURE_UNIT_CHANGED');
    } else check(node.dependencies.length > 0 && node.unit === null, code);
    if (node.verdict === 'assessed') check(node.kind === 'leaf' && node.unit?.kind !== 'reconcile', 'CLOSURE_OBSERVATION_NOT_VERDICT');
    if (node.kind === 'final' || node.unit?.kind === 'reconcile') {
      check(node.inputLedgerHash === ledgerHash && node.dispositionsHash === dispositionsHash && node.outputLedgerHash === null, 'CLOSURE_RECONCILIATION_STALE');
      check(node.sourceAssessmentsHash === authority.sourceAssessmentsHash, 'CLOSURE_SOURCE_ASSESSMENTS_STALE');
    } else check(node.dispositionsHash === null && node.sourceAssessmentsHash === null, code);
    const nodeHash = closureReviewNodeHash(node), proof = proofs.get(node.receiptId);
    check(proof && proof.kind === 'assessment' && proof.status === 'valid' && proof.basisHash === authority.basisHash && proof.nodeHash === nodeHash,
      'CLOSURE_REVIEW_RECEIPT_REQUIRED');
    check(!usedReceipts.has(node.receiptId), code); usedReceipts.add(node.receiptId); nodes.set(node.id, node); hashes.set(node.id, nodeHash);
  }
  const root = nodes.get(graph.rootId); check(root?.kind === 'final' && root.verdict !== 'assessed', 'CLOSURE_FINAL_REVIEW_REQUIRED');
  check(graph.nodes.filter(node => node.kind === 'final').length === 1, code);
  for (const node of graph.nodes) for (const dependency of node.dependencies)
    check(nodes.has(dependency.nodeId), 'CLOSURE_REVIEW_DEPENDENCY_CHANGED');
  const active = new Set<string>(), visited = new Map<string, number>(), covered = new Set<string>(), inheritedConcerns = new Map<string, Set<string>>();
  function visit(node: ClosureReviewNode, pathDepth: number): number {
    check(pathDepth <= CLOSURE_LEDGER_LIMITS.maxDepth, 'CLOSURE_REVIEW_DEPTH');
    check(!active.has(node.id), 'CLOSURE_REVIEW_CYCLE'); const known = visited.get(node.id); if (known !== undefined) return known;
    active.add(node.id); let depth = 1;
    if (node.unit) { check(!covered.has(node.unit.id), 'CLOSURE_REVIEW_DUPLICATE_UNIT'); covered.add(node.unit.id); }
    for (const dependency of node.dependencies) depth = Math.max(depth, 1 + visit(nodes.get(dependency.nodeId)!, pathDepth + 1));
    // Producer identity matters: two independent assessments may report the
    // same concern text. Count each actual producer once, even in a shared DAG.
    const concernProducers = new Set(node.dependencies.flatMap(dependency => [...inheritedConcerns.get(dependency.nodeId)!]));
    if (node.targets !== undefined) check(node.targets.concernCount === concernProducers.size, 'CLOSURE_REVIEW_TARGETS_CHANGED');
    for (const concern of node.concernHashes ?? []) concernProducers.add(`${node.id}:${concern}`);
    inheritedConcerns.set(node.id, concernProducers);
    if (node.kind !== 'final' && ['needs-writing', 'needs-revision'].includes(node.verdict))
      check(node.findings.length > 0 || concernProducers.size > 0 || (node.targets?.count ?? 0) > 0, 'CLOSURE_REVIEW_FINDINGS_REQUIRED');
    check(depth <= CLOSURE_LEDGER_LIMITS.maxDepth, 'CLOSURE_REVIEW_DEPTH'); active.delete(node.id); visited.set(node.id, depth); return depth;
  }
  const depth = visit(root, 1);
  for (const node of graph.nodes) for (const dependency of node.dependencies)
    check(hashes.get(dependency.nodeId) === dependency.hash, 'CLOSURE_REVIEW_DEPENDENCY_CHANGED');
  check(visited.size === nodes.size, 'CLOSURE_REVIEW_DISCONNECTED');
  check(covered.size === required.size && [...required.keys()].every(key => covered.has(key)), 'CLOSURE_COVERAGE_INCOMPLETE');
  return { rootHash: hashes.get(root.id)!, verdict: root.verdict, nodeCount: nodes.size, depth, coveredUnitIds: [...covered].sort(compare) };
}
/** Only host evidence can establish coverage; model text cannot grant review or completion authority. */
export function evaluateClosureGate(state: ClosureLedger, graph: ClosureReviewGraph, authority: ClosureGateAuthority): ClosureGateDecision {
  validateClosureLedger(state); exact(authority, ['basisHash', 'inventoryItemIds', 'sourceAssessments', 'requiredUnits', 'receipts']);
  check(authority.basisHash === state.basisHash, 'CLOSURE_BASIS_CHANGED'); ids(authority.inventoryItemIds, CLOSURE_LEDGER_LIMITS.maxInventoryItems);
  const heads = latest(state), coveredInventory = new Set<string>(), reasons: string[] = [];
  const counts: Record<ClosureDisposition, number> = { open: 0, resolved: 0, 'deliberately-open': 0, 'not-an-obligation': 0, superseded: 0, unavailable: 0 };
  for (const issue of heads.values()) { counts[issue.disposition]++; for (const item of issue.inventoryItemIds) coveredInventory.add(item); }
  const inventory = new Set(authority.inventoryItemIds);
  if ([...coveredInventory].some(key => !inventory.has(key))) reasons.push('CLOSURE_INVENTORY_CHANGED');
  let sourceAssessmentsHash: string | null = null;
  try {
    const coverage = validateClosureInventoryAssessments(authority.sourceAssessments, state.basisHash, heads);
    sourceAssessmentsHash = coverage.assessmentsHash;
    const assessed = new Set(coverage.itemIds);
    if (authority.inventoryItemIds.some(key => !assessed.has(key))) reasons.push('CLOSURE_INVENTORY_INCOMPLETE');
    if (coverage.itemIds.some(key => !inventory.has(key))) reasons.push('CLOSURE_INVENTORY_CHANGED');
  } catch (error) { if (!(error instanceof DomainError)) throw error; reasons.push(error.code); }
  if (counts.open) reasons.push('CLOSURE_ISSUES_OPEN'); if (counts.unavailable) reasons.push('CLOSURE_ISSUES_UNAVAILABLE');
  let rootHash: string | null = null;
  if (sourceAssessmentsHash !== null) {
    try {
      const result = validateClosureReviewDag(graph, { basisHash: state.basisHash, ledger: state,
        sourceAssessmentsHash, requiredUnits: authority.requiredUnits, receipts: authority.receipts });
      rootHash = result.rootHash;
      if (graph.nodes.some(node => (node.concernHashes?.length ?? 0) > 0)) reasons.push('CLOSURE_REVIEW_CONCERNS_UNRESOLVED');
      if (graph.nodes.some(node => node.kind !== 'final' && node.verdict === 'unavailable')) reasons.push('CLOSURE_REVIEW_UNAVAILABLE');
      if (graph.nodes.some(node => node.findings.some(finding => {
        const issue = heads.get(finding.issueId);
        return !issue || issue.version <= finding.version || ['open', 'unavailable'].includes(issue.disposition);
      }))) reasons.push('CLOSURE_REVIEW_FINDINGS_UNRESOLVED');
      if (result.verdict !== 'complete') reasons.push(`CLOSURE_${result.verdict.toUpperCase().replaceAll('-', '_')}`);
    } catch (error) { if (!(error instanceof DomainError)) throw error; reasons.push(error.code); }
  }
  return { allowed: reasons.length === 0, reasons, ledgerHash: state.hash, rootHash, counts };
}
