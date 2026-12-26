import { DomainError, invalid, record, keys, string, id, integer, array, hash, hashText, validateEvidence, validateCanonEntry, validateCandidateText } from './validation.js';
export { DomainError, hashText, validateCandidateText } from './validation.js';
import { isTemporalDelta, validateTemporalDelta } from '../temporal/domain.js';
import { isStoryStateDelta, unwrapStateDelta, validateStoryStateDelta } from '../network/domain.js';
import type { StateDelta } from '../temporal/types.js';
import type {
  Candidate, CanonDelta, CanonSnapshot, CheckReport, DependencyEdge, DependencyNode,
  GateDecision, QualityPolicy, SourceSpan,
} from './types.js';

const CHECK_KINDS = new Set(['continuity', 'state', 'style']);
const SEVERITIES = new Set(['critical', 'major', 'minor']);
const NODE_KINDS = new Set(['chapter', 'summary', 'state', 'plan', 'export']);

export function validatePolicy(policy: QualityPolicy): void {
  const code = 'INVALID_POLICY';
  record(policy, code, 'Policy');
  keys(policy, ['version', 'requiredChecks', 'blockingSeverities', 'maxRevisions'], [], code, 'Policy');
  string(policy.version, code, 'Policy version');
  array(policy.requiredChecks, code, 'Required checks');
  const checks = new Set<string>();
  for (const check of policy.requiredChecks) {
    if (typeof check !== 'string' || !CHECK_KINDS.has(check) || checks.has(check)) invalid(code, 'Required checks contain an unknown or duplicate kind');
    checks.add(check);
  }
  if (!checks.has('continuity') || !checks.has('state')) invalid(code, 'Continuity and state checks cannot be disabled');
  array(policy.blockingSeverities, code, 'Blocking severities');
  const severities = new Set<string>();
  for (const severity of policy.blockingSeverities) {
    if ((severity !== 'critical' && severity !== 'major') || severities.has(severity)) invalid(code, 'Blocking severities contain an unknown or duplicate severity');
    severities.add(severity);
  }
  if (!severities.has('critical')) invalid(code, 'Critical issues must block acceptance');
  integer(policy.maxRevisions, 0, code, 'Maximum revisions', 10);
}

/** Lists are semantic sets; their presentation order must not invalidate a review. */
export function hashPolicy(policy: QualityPolicy): string {
  validatePolicy(policy);
  return hashText(JSON.stringify({
    version: policy.version,
    requiredChecks: [...policy.requiredChecks].sort(),
    blockingSeverities: [...policy.blockingSeverities].sort(),
    maxRevisions: policy.maxRevisions,
  }));
}

/** Structural and provenance checks only; they do not establish literary truth. */
export function validateDelta(delta: StateDelta, resolveSpan: (span: SourceSpan) => boolean): void {
  if (isStoryStateDelta(delta)) { validateStoryStateDelta(delta, resolveSpan); return; }
  if (isTemporalDelta(delta)) { validateTemporalDelta(delta, resolveSpan); return; }
  const code = 'INVALID_DELTA';
  record(delta, code, 'Canon delta');
  keys(delta, ['upsert', 'remove'], [], code, 'Canon delta');
  array(delta.upsert, code, 'Canon upserts');
  array(delta.remove, code, 'Canon removals');
  const upsertIds = new Set<string>();
  for (const entry of delta.upsert) {
    validateCanonEntry(entry, resolveSpan);
    if (upsertIds.has(entry.id)) invalid(code, 'Canon upserts contain a duplicate ID');
    upsertIds.add(entry.id);
  }
  const removeIds = new Set<string>();
  for (const removal of delta.remove) {
    record(removal, code, 'Canon removal');
    keys(removal, ['id', 'reason', 'evidence'], [], code, 'Canon removal');
    id(removal.id, code, 'Removed canon ID');
    string(removal.reason, code, 'Canon removal reason');
    if (removeIds.has(removal.id)) invalid(code, 'Canon removals contain a duplicate ID');
    if (upsertIds.has(removal.id)) invalid(code, 'An entry cannot be upserted and removed in the same delta');
    removeIds.add(removal.id);
    validateEvidence(removal.evidence, resolveSpan);
  }
}

/** Validate targets against the same committed snapshot used by the review.
 * Shape and source validation remain validateDelta/evaluateGate's responsibility.
 */
export function validateDeltaTargets(canon: CanonSnapshot, delta: CanonDelta): void {
  const entries = new Map(canon.entries.map(entry => [entry.id, entry]));
  for (const removal of delta.remove) {
    if (!entries.has(removal.id)) invalid('UNKNOWN_CANON_ENTRY', 'Cannot remove an unknown story entry.');
  }
  for (const entry of delta.upsert) {
    const previous = entries.get(entry.id);
    if (previous && (previous.layer !== entry.layer || previous.subject !== entry.subject || previous.holder !== entry.holder)) {
      invalid('CANON_IDENTITY_CONFLICT', 'An existing entry cannot change its layer, subject or information holder through a normal state update.');
    }
  }
}

function validateCandidate(candidate: Candidate): void {
  const code = 'INVALID_CANDIDATE';
  record(candidate, code, 'Candidate');
  keys(candidate, ['id', 'projectId', 'jobId', 'chapter', 'parentId', 'attempt', 'text', 'textHash', 'baseCanonRevision', 'policyHash', 'createdAt'], [], code, 'Candidate');
  id(candidate.id, code, 'Candidate ID');
  id(candidate.projectId, code, 'Candidate project ID');
  id(candidate.jobId, code, 'Candidate job ID');
  integer(candidate.chapter, 1, code, 'Chapter number');
  integer(candidate.attempt, 0, code, 'Candidate attempt');
  integer(candidate.baseCanonRevision, 0, code, 'Candidate canon revision');
  integer(candidate.createdAt, 0, code, 'Candidate creation time');
  if (candidate.parentId !== null) {
    id(candidate.parentId, code, 'Parent candidate ID');
    if (candidate.parentId === candidate.id) invalid(code, 'A candidate cannot be its own parent');
  }
  validateCandidateText(candidate.text);
  hash(candidate.textHash, code, 'Candidate text hash');
  hash(candidate.policyHash, code, 'Candidate policy hash');
}

export function validateReport(report: CheckReport, resolveSpan: (span: SourceSpan) => boolean): void {
  const code = 'INVALID_REPORT';
  record(report, code, 'Check report');
  keys(report, ['id', 'projectId', 'candidateId', 'kind', 'status', 'textHash', 'baseCanonRevision', 'policyHash', 'issues', 'summary', 'createdAt'], ['proposedDelta'], code, 'Check report');
  id(report.id, code, 'Report ID');
  id(report.projectId, code, 'Report project ID');
  id(report.candidateId, code, 'Report candidate ID');
  if (!CHECK_KINDS.has(report.kind)) invalid(code, 'Unknown check kind');
  if (!['pass', 'fail', 'unavailable'].includes(report.status)) invalid(code, 'Unknown check status');
  hash(report.textHash, code, 'Report text hash');
  hash(report.policyHash, code, 'Report policy hash');
  integer(report.baseCanonRevision, 0, code, 'Report canon revision');
  integer(report.createdAt, 0, code, 'Report creation time');
  string(report.summary, code, 'Report summary', true);
  array(report.issues, code, 'Report issues');
  for (const issue of report.issues) {
    record(issue, code, 'Check issue');
    keys(issue, ['code', 'severity', 'message', 'evidence'], [], code, 'Check issue');
    id(issue.code, code, 'Issue code');
    if (typeof issue.severity !== 'string' || !SEVERITIES.has(issue.severity)) invalid(code, 'Unknown issue severity');
    string(issue.message, code, 'Issue message');
    validateEvidence(issue.evidence, resolveSpan);
  }
  if (Object.hasOwn(report, 'proposedDelta')) {
    if (report.kind !== 'state') invalid(code, 'Only a state report may propose a canon delta');
    // Undefined is not a serialized delta and must not be treated as an empty one.
    validateDelta(report.proposedDelta as StateDelta, resolveSpan);
  }
}

/** Fail closed on malformed or stale input. The caller owns the resolver's project boundary. */
export function evaluateGate(
  candidate: Candidate,
  reports: CheckReport[],
  policy: QualityPolicy,
  currentCanonRevision: number,
  currentPolicyHash: string,
  resolveSpan: (span: SourceSpan) => boolean,
): GateDecision {
  const reasons: string[] = [];
  try {
    validatePolicy(policy);
    validateCandidate(candidate);
    integer(currentCanonRevision, 0, 'INVALID_CONTEXT', 'Current canon revision');
    hash(currentPolicyHash, 'INVALID_CONTEXT', 'Current policy hash');
    if (hashPolicy(policy) !== currentPolicyHash) reasons.push('POLICY_HASH_MISMATCH');
    if (candidate.policyHash !== currentPolicyHash) reasons.push('STALE_POLICY');
    if (candidate.baseCanonRevision !== currentCanonRevision) reasons.push('STALE_CANON');
    if (hashText(candidate.text) !== candidate.textHash) reasons.push('TEXT_HASH_MISMATCH');
    array(reports, 'INVALID_REPORTS', 'Check reports');
    const byKind = new Map<string, CheckReport>();
    const reportIds = new Set<string>();
    for (const report of reports) {
      validateReport(report, resolveSpan);
      if (byKind.has(report.kind)) reasons.push(`DUPLICATE_CHECK:${report.kind}`);
      if (reportIds.has(report.id)) reasons.push('DUPLICATE_REPORT_ID');
      byKind.set(report.kind, report);
      reportIds.add(report.id);
      if (report.projectId !== candidate.projectId || report.candidateId !== candidate.id
        || report.textHash !== candidate.textHash || report.baseCanonRevision !== candidate.baseCanonRevision
        || report.policyHash !== candidate.policyHash) reasons.push(`REPORT_BINDING_MISMATCH:${report.kind}`);
      if (report.status !== 'pass') reasons.push(`CHECK_${report.status.toUpperCase()}:${report.kind}`);
      if (report.issues.some(issue => issue.severity === 'critical'
        || (issue.severity === 'major' && policy.blockingSeverities.includes('major')))) {
        reasons.push(`BLOCKING_ISSUE:${report.kind}`);
      }
    }
    for (const kind of policy.requiredChecks) {
      if (!byKind.has(kind)) reasons.push(`MISSING_CHECK:${kind}`);
    }
    const state = byKind.get('state');
    if (state?.status === 'pass' && state.proposedDelta === undefined) reasons.push('MISSING_STATE_DELTA');
    const delta = state?.status === 'pass' ? state.proposedDelta : undefined;
    const stateDelta = delta ? unwrapStateDelta(delta) : undefined;
    const changes = stateDelta ? [...(isTemporalDelta(stateDelta) ? stateDelta.operations : [...stateDelta.upsert, ...stateDelta.remove]),
      ...(delta && isStoryStateDelta(delta) ? delta.network.operations : [])] : [];
    if (changes.some(change => !change.evidence.some(span => span.revisionId === candidate.id))) {
      reasons.push('DELTA_MISSING_CANDIDATE_EVIDENCE');
    }
    if (reasons.length > 0) return { allowed: false, reasons: [...new Set(reasons)] };
    if (delta === undefined) return { allowed: false, reasons: ['MISSING_STATE_DELTA'] };
    // A decision cannot change because its caller subsequently mutates a report.
    return { allowed: true, reasons: [], delta: structuredClone(delta) };
  } catch (error: unknown) {
    reasons.push(error instanceof DomainError ? error.code : 'INVALID_GATE_INPUT');
    return { allowed: false, reasons: [...new Set(reasons)] };
  }
}

/** Validate the whole DAG, then return sorted strict descendants of changed nodes. */
export function dependencyClosure(
  nodes: DependencyNode[], edges: DependencyEdge[], changedIds: string[], projectId: string,
): string[] {
  const code = 'INVALID_DEPENDENCY_GRAPH';
  id(projectId, code, 'Project ID');
  array(nodes, code, 'Dependency nodes');
  array(edges, code, 'Dependency edges');
  array(changedIds, code, 'Changed node IDs');
  const adjacency = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const node of nodes) {
    record(node, code, 'Dependency node');
    keys(node, ['id', 'projectId', 'kind'], [], code, 'Dependency node');
    id(node.id, code, 'Dependency node ID');
    if (node.projectId !== projectId) invalid(code, 'Dependency nodes cannot cross the project boundary');
    if (typeof node.kind !== 'string' || !NODE_KINDS.has(node.kind)) invalid(code, 'Unknown dependency node kind');
    if (adjacency.has(node.id)) invalid(code, 'Dependency node IDs must be unique');
    adjacency.set(node.id, []);
    indegree.set(node.id, 0);
  }
  const edgeKeys = new Set<string>();
  for (const edge of edges) {
    record(edge, code, 'Dependency edge');
    keys(edge, ['from', 'to'], [], code, 'Dependency edge');
    id(edge.from, code, 'Dependency source');
    id(edge.to, code, 'Dependency target');
    const successors = adjacency.get(edge.from);
    const targetIndegree = indegree.get(edge.to);
    if (successors === undefined || targetIndegree === undefined) invalid(code, 'Dependency edge refers to a missing node');
    const key = JSON.stringify([edge.from, edge.to]);
    if (edgeKeys.has(key)) invalid(code, 'Dependency edges must be unique');
    edgeKeys.add(key);
    successors.push(edge.to);
    indegree.set(edge.to, targetIndegree + 1);
  }
  const changed = new Set<string>();
  for (const changedId of changedIds) {
    id(changedId, code, 'Changed node ID');
    if (!adjacency.has(changedId)) invalid(code, 'Changed node does not exist');
    changed.add(changedId);
  }
  const topologicalQueue = [...indegree].filter(([, count]) => count === 0).map(([nodeId]) => nodeId);
  for (let index = 0; index < topologicalQueue.length; index += 1) {
    const nodeId = topologicalQueue[index]!;
    for (const successor of adjacency.get(nodeId)!) {
      const nextCount = indegree.get(successor)! - 1;
      indegree.set(successor, nextCount);
      if (nextCount === 0) topologicalQueue.push(successor);
    }
  }
  if (topologicalQueue.length !== nodes.length) invalid(code, 'Dependency graph contains a cycle');
  const visited = new Set(changed);
  const queue = [...changed];
  for (let index = 0; index < queue.length; index += 1) {
    for (const successor of adjacency.get(queue[index]!)!) {
      if (!visited.has(successor)) {
        visited.add(successor);
        queue.push(successor);
      }
    }
  }
  return [...visited].filter(nodeId => !changed.has(nodeId)).sort();
}
