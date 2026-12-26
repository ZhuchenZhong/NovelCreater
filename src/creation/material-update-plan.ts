import { DomainError } from '../core/domain.js';
import { array, hash, id, integer, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue, validateNarrativePlan } from '../narrative/planning.js';
import { planProtectionHash } from '../narrative/future-planning-domain.js';
import type { FuturePlanPatch, PlanProtection } from '../narrative/future-planning-types.js';
import { prepareReadSupportedPlanPatch } from '../narrative/plan-patch.js';
import type { PlanPatchAuthority } from '../narrative/plan-patch.js';
import type { NarrativePlan } from '../narrative/types.js';
import { isUpdatedCreationDesignRef, validateCreationDesignRef } from './design-ref.js';
import type { ApprovedCreationDesign, UpdatedCreationDesignRef } from './types.js';

export interface MaterialUpdatePlanBasis {
  projectId: string;
  taskId: string;
  mode: 'empty-book' | 'future-only' | 'rewrite-from';
  /** First editable chapter: 1, N + 1, or the explicitly selected K. */
  chapter: number;
  canonRevision: number;
  prefixCanonRevision: number;
  acceptedChapterCount: number;
  restorationGeneration: number;
  policyHash: string;
}
export const MATERIAL_UPDATE_PLAN_LIMITS = Object.freeze({ maxChangedNodes: 96, maxChangedLinks: 128,
  maxAffectedChapters: 24, maxResponseCodePoints: 50000, maxResponseBytes: 200000 } as const);
export interface MaterialUpdatePlanRequest {
  version: 'material-update-plan-request-v1';
  basis: MaterialUpdatePlanBasis;
  creationRef: UpdatedCreationDesignRef;
  sourcePlan: { id: string; revision: number; hash: string } | null;
  protection: { hash: string; nodeCount: number };
  nodeNamespace: string;
  limits: typeof MATERIAL_UPDATE_PLAN_LIMITS;
  hash: string;
}
export interface MaterialUpdatePlanSubmission {
  version: 'material-update-plan-submission-v1';
  requestHash: string;
  status: 'prepared' | 'unavailable';
  rationale: string;
  patch: FuturePlanPatch;
}
export interface PreparedMaterialUpdatePlan {
  requestHash: string;
  creationRef: UpdatedCreationDesignRef;
  status: MaterialUpdatePlanSubmission['status'];
  plan: Pick<NarrativePlan, 'nodes' | 'links'> | null;
  changed: boolean;
}

const INVALID = 'INVALID_MATERIAL_UPDATE_PLAN';
const CHANGED = 'MATERIAL_UPDATE_PLAN_CHANGED';
const same = (a: unknown, b: unknown) => hashNarrativeValue(a) === hashNarrativeValue(b);
function need(value: unknown, code = INVALID): asserts value {
  if (!value) throw new DomainError(code, 'Material-update planning requires the exact candidate, source plan and protected manuscript prefix.');
}
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  record(value, INVALID, 'Material update plan'); keys(value, fields, [], INVALID, 'Material update plan');
}
function validateBasis(value: unknown): asserts value is MaterialUpdatePlanBasis {
  exact(value, ['projectId', 'taskId', 'mode', 'chapter', 'canonRevision', 'prefixCanonRevision', 'acceptedChapterCount', 'restorationGeneration', 'policyHash']);
  id(value.projectId, INVALID, 'Project'); id(value.taskId, INVALID, 'Material update task'); hash(value.policyHash, INVALID, 'Policy hash');
  integer(value.chapter, 1, INVALID, 'Editable chapter'); integer(value.canonRevision, 0, INVALID, 'Official canon revision');
  integer(value.prefixCanonRevision, 0, INVALID, 'Protected prefix revision'); integer(value.acceptedChapterCount, 0, INVALID, 'Accepted chapter count');
  integer(value.restorationGeneration, 0, INVALID, 'Restoration generation');
  if (value.mode === 'empty-book') need(value.chapter === 1 && value.acceptedChapterCount === 0 && value.canonRevision === 0 && value.prefixCanonRevision === 0);
  else if (value.mode === 'future-only') need(value.acceptedChapterCount > 0 && value.chapter === value.acceptedChapterCount + 1
    && value.canonRevision > 0 && value.prefixCanonRevision === value.canonRevision);
  else if (value.mode === 'rewrite-from') need(value.chapter <= value.acceptedChapterCount && value.canonRevision > 0
    && (value.chapter === 1 ? value.prefixCanonRevision === 0 : value.prefixCanonRevision > 0 && value.prefixCanonRevision < value.canonRevision));
  else need(false);
}
function validateProtection(protection: PlanProtection[], basis: MaterialUpdatePlanBasis, source: NarrativePlan | null): void {
  array(protection, INVALID, 'Protected plan dependencies');
  const seen = new Set<string>();
  for (const item of protection) {
    exact(item, ['nodeId', 'reasons']); id(item.nodeId, INVALID, 'Protected plan node');
    need(!seen.has(item.nodeId) && source?.nodes.some(node => node.id === item.nodeId)); seen.add(item.nodeId);
    array(item.reasons, INVALID, 'Protected dependency reasons'); need(item.reasons.length > 0);
    const contexts = new Set<string>();
    for (const reason of item.reasons) {
      exact(reason, ['chapter', 'candidateId', 'contextId']); integer(reason.chapter, 1, INVALID, 'Protected chapter');
      id(reason.candidateId, INVALID, 'Protected candidate'); id(reason.contextId, INVALID, 'Protected context');
      need(reason.chapter < basis.chapter && !contexts.has(reason.contextId)); contexts.add(reason.contextId);
    }
  }
}

/** The host must reopen the candidate and derive basis/protection from the
 * selected official ancestry in one read snapshot. These arguments are not
 * model claims. A request and prepared plan are neither activation permission
 * nor an assertion that the new design is consistent with existing prose. */
export function makeMaterialUpdatePlanRequest(basis: MaterialUpdatePlanBasis, design: ApprovedCreationDesign,
  sourcePlan: NarrativePlan | null, protection: PlanProtection[]): MaterialUpdatePlanRequest {
  validateBasis(basis); validateCreationDesignRef(design.ref, INVALID);
  need(isUpdatedCreationDesignRef(design.ref) && design.ref.taskId === basis.taskId
    && design.input.project.id === basis.projectId && design.review.status === 'ready');
  if (sourcePlan) {
    validateNarrativePlan(sourcePlan, basis.projectId);
    need(sourcePlan.createdAgainstCanonRevision <= basis.canonRevision);
  } else need(basis.mode === 'empty-book');
  validateProtection(protection, basis, sourcePlan);
  const fixed = { version: 'material-update-plan-request-v1' as const, basis: structuredClone(basis), creationRef: structuredClone(design.ref),
    sourcePlan: sourcePlan ? { id: sourcePlan.id, revision: sourcePlan.revision, hash: hashNarrativeValue(sourcePlan) } : null,
    protection: { hash: planProtectionHash(protection), nodeCount: protection.length } };
  let suffix = 0, nodeNamespace: string;
  do { nodeNamespace = `${hashNarrativeValue({ ...fixed, suffix: suffix++ })}:`; }
  while (sourcePlan?.nodes.some(node => node.id.startsWith(nodeNamespace)));
  const body = { ...fixed, nodeNamespace, limits: { ...MATERIAL_UPDATE_PLAN_LIMITS } };
  return { ...body, hash: hashNarrativeValue(body) };
}
export function validateMaterialUpdatePlanRequest(request: MaterialUpdatePlanRequest, expectedBasis: MaterialUpdatePlanBasis,
  design: ApprovedCreationDesign, sourcePlan: NarrativePlan | null, protection: PlanProtection[]): void {
  need(same(request, makeMaterialUpdatePlanRequest(expectedBasis, design, sourcePlan, protection)), CHANGED);
}

/** A fresh material-update request deliberately has no old needs-replan receipt
 * or inherited coverage claim. The subsequent activation workflow must separately
 * assess impact and atomically bind the resulting plan/design. Actual node,
 * relation, actor and memory read authority is supplied by the host. */
export function prepareMaterialUpdatePlan(request: MaterialUpdatePlanRequest, submission: MaterialUpdatePlanSubmission,
  design: ApprovedCreationDesign, sourcePlan: NarrativePlan | null, authority: PlanPatchAuthority,
  protection: PlanProtection[], expectedBasis: MaterialUpdatePlanBasis): PreparedMaterialUpdatePlan {
  validateMaterialUpdatePlanRequest(request, expectedBasis, design, sourcePlan, protection);
  exact(submission, ['version', 'requestHash', 'status', 'rationale', 'patch']);
  need(submission.version === 'material-update-plan-submission-v1' && submission.requestHash === request.hash, CHANGED);
  need(submission.status === 'prepared' || submission.status === 'unavailable');
  string(submission.rationale, INVALID, 'Plan rationale'); need([...submission.rationale].length <= 1600);
  const encoded = JSON.stringify(submission);
  need([...encoded].length <= request.limits.maxResponseCodePoints && Buffer.byteLength(encoded) <= request.limits.maxResponseBytes, 'FUTURE_PLAN_RESPONSE_BUDGET');
  if (submission.status === 'unavailable') {
    exact(submission.patch, ['upsertNodes', 'removeNodes', 'addLinks', 'removeLinks']);
    for (const values of Object.values(submission.patch)) { array(values, INVALID, 'Unavailable patch'); need(values.length === 0); }
    return { requestHash: request.hash, creationRef: structuredClone(request.creationRef), status: 'unavailable', plan: null, changed: false };
  }
  const prepared = prepareReadSupportedPlanPatch(sourcePlan, submission.patch, authority, {
    projectId: request.basis.projectId, chapter: request.basis.chapter, nodeNamespace: request.nodeNamespace, protection, limits: request.limits,
    allowBookChanges: request.basis.mode === 'empty-book',
    minimumPlannedChapters: Math.max(1, request.basis.acceptedChapterCount),
  });
  // Existing revision jobs rewrite every already-published chapter in K..N.
  // This proposal cannot silently shorten that required manuscript suffix.
  const chapters = prepared.plan.nodes.filter(node => node.kind === 'chapter');
  need(chapters.length >= request.basis.acceptedChapterCount, 'FUTURE_PLAN_CHAPTER_GAP');
  return { requestHash: request.hash, creationRef: structuredClone(request.creationRef), status: 'prepared', plan: prepared.plan,
    changed: prepared.changed || !same(sourcePlan?.creationRef ?? null, request.creationRef) };
}
