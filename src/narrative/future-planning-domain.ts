import type { ApprovedCreationDesign } from '../creation/types.js';
import { DomainError } from '../core/domain.js';
import { spanInWindows } from '../canon/types.js';
import type { NarrativePlan } from './types.js';
import { hashNarrativeValue } from './planning.js';
import { prepareReadSupportedPlanPatch } from './plan-patch.js';
import type { PlanPatchAuthority } from './plan-patch.js';
export { planNodeChapter } from './plan-patch.js';
import { makeAdaptivePlanningRequest, validatePlanningCoverageDecision } from './planning-coverage-domain.js';
import type { FuturePlanAmendmentRequest, FuturePlanAmendmentState, FuturePlanAmendmentSubmission, PlanProtection, PreparedFutureAmendment } from './future-planning-types.js';

function check(value: unknown, code = 'INVALID_FUTURE_PLAN_PATCH'): asserts value {
  if (!value) throw new DomainError(code, 'Future planning requires an exact, bounded and read-supported local amendment.');
}
const same = (a: unknown, b: unknown) => hashNarrativeValue(a) === hashNarrativeValue(b);
const identity = (item: { kind: string; key: string }) => `${item.kind}:${item.key}`;
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
function text(value: unknown, max = 1600): asserts value is string {
  check(typeof value === 'string' && value.trim() && [...value].length <= max && !/[\uD800-\uDFFF\u0000]/u.test(value));
}
function list(value: unknown, max: number): asserts value is unknown[] { check(Array.isArray(value) && value.length <= max); }
export function planProtectionHash(protection: PlanProtection[]): string {
  return hashNarrativeValue([...protection].sort((a, b) => a.nodeId.localeCompare(b.nodeId)).map(item => ({ ...item,
    reasons: [...item.reasons].sort((a, b) => a.chapter - b.chapter || a.candidateId.localeCompare(b.candidateId) || a.contextId.localeCompare(b.contextId)) })));
}
export function makeFuturePlanAmendmentRequest(state: FuturePlanAmendmentState, design: ApprovedCreationDesign, source: NarrativePlan,
  attempt = state.attemptsUsed + 1): FuturePlanAmendmentRequest {
  check(Number.isSafeInteger(attempt) && attempt >= 1 && attempt <= 2, 'FUTURE_PLAN_ATTEMPT_LIMIT');
  check(source.revision === state.coverage.basis.planRevision && hashNarrativeValue(source) === state.sourcePlanHash, 'FUTURE_PLAN_BASIS_CHANGED');
  let suffix = 0, nodeNamespace: string;
  do { nodeNamespace = `${hashNarrativeValue({ basis: state.coverage.basis, origin: state.originReceipt.id, attempt, suffix: suffix++ })}:`; }
  while (source.nodes.some(node => node.id.startsWith(nodeNamespace)));
  return structuredClone({ version: 1, coverage: makeAdaptivePlanningRequest(state.coverage, design, source), originReceiptId: state.originReceipt.id,
    sourcePlanHash: state.sourcePlanHash, protection: { hash: planProtectionHash(state.protection), nodeCount: state.protection.length },
    inheritedObservations: state.inheritedObservations, challengedObservationKeys: state.challengedObservationKeys, attempt, nodeNamespace,
    limits: { maxAttempts: 2, maxChangedNodes: 96, maxChangedLinks: 128, maxAffectedChapters: 24, maxResponseCodePoints: 50000, maxResponseBytes: 200000 } });
}
export function validateFuturePlanAmendmentRequest(request: FuturePlanAmendmentRequest, state: FuturePlanAmendmentState,
  design: ApprovedCreationDesign, source: NarrativePlan, attempt = request.attempt): void {
  check(same(request, makeFuturePlanAmendmentRequest(state, design, source, attempt)), 'FUTURE_PLAN_BASIS_CHANGED');
}
export type FuturePlanAuthority = PlanPatchAuthority;
/** Applies a local proposal. The full immutable result is host-built, never model-authorized. */
export function prepareFuturePlanAmendment(request: FuturePlanAmendmentRequest, submission: FuturePlanAmendmentSubmission,
  source: NarrativePlan, design: ApprovedCreationDesign, authority: FuturePlanAuthority, protection: PlanProtection[]): PreparedFutureAmendment {
  exact(submission, ['status', 'rationale', 'patch', 'coverage', 'observationRetractions']);
  check(submission.status === 'applied' || submission.status === 'unavailable'); text(submission.rationale);
  const encoded = JSON.stringify(submission);
  check([...encoded].length <= request.limits.maxResponseCodePoints && Buffer.byteLength(encoded) <= request.limits.maxResponseBytes, 'FUTURE_PLAN_RESPONSE_BUDGET');
  check(hashNarrativeValue(source) === request.sourcePlanHash && planProtectionHash(protection) === request.protection.hash
    && protection.length === request.protection.nodeCount, 'FUTURE_PLAN_BASIS_CHANGED');
  const patch = submission.patch;
  exact(patch, ['upsertNodes', 'removeNodes', 'addLinks', 'removeLinks']);
  for (const value of [patch.upsertNodes, patch.removeNodes]) list(value, request.limits.maxChangedNodes);
  for (const value of [patch.addLinks, patch.removeLinks]) list(value, request.limits.maxChangedLinks);
  check(patch.upsertNodes.length + patch.removeNodes.length <= request.limits.maxChangedNodes
    && patch.addLinks.length + patch.removeLinks.length <= request.limits.maxChangedLinks);
  list(submission.observationRetractions, 64);
  // Validate the structures used for remapping before dereferencing them.
  // The complete semantic validator runs against the host-built plan below.
  exact(submission.coverage, ['action', 'stopReason', 'rationale', 'phases', 'setups', 'observations', 'pending', 'review']);
  list(submission.coverage.observations, 64);
  for (const item of submission.coverage.observations) exact(item, ['kind', 'key', 'statement', 'evidence']);
  list(submission.coverage.phases, 16); list(submission.coverage.setups, 32);
  for (const group of [...submission.coverage.phases, ...submission.coverage.setups]) {
    check(group && typeof group === 'object' && !Array.isArray(group)); list(group.sceneIds, 96);
    for (const id of group.sceneIds) text(id, 256);
  }
  if (submission.status === 'unavailable') check(!patch.upsertNodes.length && !patch.removeNodes.length && !patch.addLinks.length && !patch.removeLinks.length
    && !submission.observationRetractions.length && submission.coverage.action === 'needs-replan');
  else check(submission.coverage.action === 'keep' && submission.coverage.stopReason !== 'needs-replan');
  const prepared = prepareReadSupportedPlanPatch(source, patch, authority, {
    projectId: source.projectId, chapter: request.coverage.basis.chapter, nodeNamespace: request.nodeNamespace, protection, limits: request.limits,
  });
  const result = { ...source, ...prepared.plan }, currentChapter = request.coverage.basis.chapter;
  const reference = (id: string): string => prepared.renamedNodes.get(id) ?? id;
  const prior = new Map(request.inheritedObservations.map(item => [identity(item), item])), retracted = new Set<string>();
  for (const item of submission.observationRetractions) {
    exact(item, ['kind', 'key', 'expectedHash', 'reason', 'evidence']); const key = identity(item);
    check(prior.has(key) && !retracted.has(key) && hashNarrativeValue(prior.get(key)) === item.expectedHash, 'FUTURE_PLAN_OBSERVATION_REQUIRED');
    text(item.reason); list(item.evidence, 4); check(item.evidence.length > 0);
    for (const span of item.evidence) {
      exact(span, ['revisionId', 'textHash', 'start', 'end', 'quote']);
      check(typeof span.textHash === 'string' && /^[a-f0-9]{64}$/u.test(span.textHash) && Number.isSafeInteger(span.start) && span.start >= 0
        && Number.isSafeInteger(span.end) && span.end > span.start && typeof span.quote === 'string' && [...span.quote].length <= 4000
        && spanInWindows(span, authority.windows.filter(window => window.textHash === span.textHash && window.chapter < currentChapter)), 'INVALID_PLANNING_EVIDENCE');
    }
    retracted.add(key);
  }
  const decision = structuredClone(submission.coverage);
  check(!decision.observations.some(item => retracted.has(identity(item))), 'FUTURE_PLAN_OBSERVATION_REQUIRED');
  for (const group of [...decision.phases, ...decision.setups]) group.sceneIds = group.sceneIds.map(reference);
  // Semantic assessment remains a model judgment; the host proves exact provenance and explicit reversals.
  const inherited = [...prior.values()].filter(item => !retracted.has(identity(item)));
  const coverageRequest = structuredClone(request.coverage);
  coverageRequest.previous = { id: request.originReceiptId, usable: true, decision: { ...decision, observations: inherited } };
  // Changed old IDs are still authorized by their exact source reads; validate the transformed references against their source version.
  validatePlanningCoverageDecision(decision, { design, plan: result, request: coverageRequest, windows: authority.windows,
    sourcePlan: source, providedPlanNodes: authority.nodes });
  return { plan: prepared.plan, decision, changed: prepared.changed };
}
