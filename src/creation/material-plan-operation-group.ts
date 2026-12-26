import { DomainError } from '../core/domain.js';
import { hash, integer, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue, validateNarrativePlan } from '../narrative/planning.js';
import { prepareReadSupportedPlanOperationGroup, prepareStructurePlanOperationGroup, validatePlanPatchOperationBounds } from '../narrative/plan-patch.js';
import type { PlanPatchAuthority } from '../narrative/plan-patch.js';
import type { FuturePlanPatch, PlanProtection } from '../narrative/future-planning-types.js';
import type { NarrativePlan, PlanNode } from '../narrative/types.js';
import { MATERIAL_UPDATE_PLAN_LIMITS, validateMaterialUpdatePlanRequest } from './material-update-plan.js';
import type { MaterialUpdatePlanBasis, MaterialUpdatePlanRequest } from './material-update-plan.js';
import type { ApprovedCreationDesign, UpdatedCreationDesignRef } from './types.js';

export const MATERIAL_PLAN_OPERATION_GROUP_LIMITS = Object.freeze({ maxBatches: 10000, maxCoverageChapters: 24,
  maxResponseCodePoints: 50000, maxResponseBytes: 200000 } as const);
export interface MaterialPlanOperationGroup {
  version: 'material-plan-operation-group-v1'; applicationHash: string; impactEvidenceHash: string;
  request: MaterialUpdatePlanRequest; hash: string;
}
export interface MaterialPlanOperationBatch {
  version: 'material-plan-operation-batch-v1'; groupHash: string; index: number; previousBatchHash: string;
  patch: FuturePlanPatch; hash: string;
}
export interface MaterialPlanOperationContext {
  design: ApprovedCreationDesign; sourcePlan: NarrativePlan | null; protection: PlanProtection[]; expectedBasis: MaterialUpdatePlanBasis;
}
export interface MaterialPlanOperationProposal {
  version: 'material-plan-operation-proposal-v1'; groupHash: string; batchSetHash: string; sourcePlanHash: string | null;
  projectId: string; creationRef: UpdatedCreationDesignRef; plan: Pick<NarrativePlan, 'nodes' | 'links'>;
  draftHash: string; affectedChapters: number[]; affectedSetHash: string; changed: boolean; hash: string;
}
/** This is the full canonical read object, not a receipt. A future host must
 * reconstruct readDocuments only from contiguous, actually delivered pages. */
export interface MaterialPlanAffectedChapterDocument {
  version: 'material-plan-affected-chapter-document-v1'; proposalHash: string; sourcePlanHash: string | null;
  chapter: number; text: string; hash: string;
}
export interface MaterialPlanChapterDisposition {
  chapter: number; documentHash: string; disposition: 'retain' | 'revise' | 'add' | 'remove'; rationale: string;
}
export interface MaterialPlanCoverageBatch {
  version: 'material-plan-coverage-batch-v1'; proposalHash: string; index: number; previousBatchHash: string;
  items: MaterialPlanChapterDisposition[]; hash: string;
}
export interface SealedMaterialPlanPrivateDraft {
  version: 'material-plan-private-draft-v1'; groupHash: string; proposalHash: string; coverageHash: string;
  creationRef: UpdatedCreationDesignRef; plan: Pick<NarrativePlan, 'nodes' | 'links'>; changed: boolean; hash: string;
}

const INVALID = 'INVALID_MATERIAL_PLAN_OPERATION_GROUP', CHANGED = 'MATERIAL_PLAN_OPERATION_GROUP_CHANGED';
const COVERAGE = 'MATERIAL_PLAN_COVERAGE_INCOMPLETE', READ = 'MATERIAL_PLAN_CHAPTER_NOT_READ';
const digest = hashNarrativeValue;
const same = (a: unknown, b: unknown) => digest(a) === digest(b);
function need(value: unknown, code = INVALID): asserts value {
  if (!value) throw new DomainError(code, 'A private material plan requires exact operation history and complete affected-chapter reads and dispositions.');
}
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  record(value, INVALID, 'Material plan operation'); keys(value, fields, [], INVALID, 'Material plan operation');
}
function signed<T extends object>(body: T): T & { hash: string } { return { ...body, hash: digest(body) }; }
function signature(value: { hash: string }): void {
  hash(value.hash, INVALID, 'Operation hash'); const { hash: expected, ...body } = value; need(digest(body) === expected, CHANGED);
}
function responseBound(value: unknown): void {
  const text = JSON.stringify(value);
  need([...text].length <= MATERIAL_PLAN_OPERATION_GROUP_LIMITS.maxResponseCodePoints
    && Buffer.byteLength(text) <= MATERIAL_PLAN_OPERATION_GROUP_LIMITS.maxResponseBytes, 'FUTURE_PLAN_RESPONSE_BUDGET');
}
function requestShape(value: MaterialUpdatePlanRequest): void {
  exact(value, ['version', 'basis', 'creationRef', 'sourcePlan', 'protection', 'nodeNamespace', 'limits', 'hash']);
  need(value.version === 'material-update-plan-request-v1' && same(value.limits, MATERIAL_UPDATE_PLAN_LIMITS)); signature(value);
}
function groupShape(group: MaterialPlanOperationGroup): void {
  exact(group, ['version', 'applicationHash', 'impactEvidenceHash', 'request', 'hash']);
  need(group.version === 'material-plan-operation-group-v1');
  hash(group.applicationHash, INVALID, 'Application hash'); hash(group.impactEvidenceHash, INVALID, 'Impact evidence hash');
  requestShape(group.request); signature(group);
}
/** Only binds a host-supplied request; complete request/source validation occurs
 * when preparing and sealing. No current application, receipt or lease is made. */
export function makeMaterialPlanOperationGroup(applicationHash: string, impactEvidenceHash: string,
  request: MaterialUpdatePlanRequest): MaterialPlanOperationGroup {
  const group = signed({ version: 'material-plan-operation-group-v1' as const, applicationHash, impactEvidenceHash,
    request: structuredClone(request) }); groupShape(group); return group;
}
function operationHistory(group: MaterialPlanOperationGroup, batches: readonly MaterialPlanOperationBatch[]): void {
  groupShape(group); need(Array.isArray(batches) && batches.length <= MATERIAL_PLAN_OPERATION_GROUP_LIMITS.maxBatches);
  let previous = group.hash;
  const checked: readonly MaterialPlanOperationBatch[] = batches;
  for (const [index, batch] of checked.entries()) {
    exact(batch, ['version', 'groupHash', 'index', 'previousBatchHash', 'patch', 'hash']);
    need(batch.version === 'material-plan-operation-batch-v1' && batch.groupHash === group.hash
      && batch.index === index && batch.previousBatchHash === previous, CHANGED);
    validatePlanPatchOperationBounds(batch.patch, group.request.limits); signature(batch); responseBound(batch); previous = batch.hash;
  }
}
/** A saved fragment can be structurally incomplete (for example half a chapter
 * swap). Its expected hashes always refer to the original source, never an
 * intermediate graph. No next request or prospective graph is compiled here. */
export function appendMaterialPlanOperationBatch(group: MaterialPlanOperationGroup,
  previousBatches: readonly MaterialPlanOperationBatch[], patch: FuturePlanPatch): MaterialPlanOperationBatch {
  operationHistory(group, previousBatches); need(previousBatches.length < MATERIAL_PLAN_OPERATION_GROUP_LIMITS.maxBatches);
  validatePlanPatchOperationBounds(patch, group.request.limits);
  const batch = signed({ version: 'material-plan-operation-batch-v1' as const, groupHash: group.hash, index: previousBatches.length,
    previousBatchHash: previousBatches.at(-1)?.hash ?? group.hash, patch: structuredClone(patch) });
  responseBound(batch); return batch;
}
export function prepareMaterialPlanOperationProposal(group: MaterialPlanOperationGroup, batches: readonly MaterialPlanOperationBatch[],
  context: MaterialPlanOperationContext, authority: PlanPatchAuthority): MaterialPlanOperationProposal {
  return prepareProposal(group, batches, context, authority);
}
/** Only the v2 material workflow may pair this variable-length draft with its
 * separately validated source/output manifest and exact target assignments. */
export function prepareMaterialStructurePlanOperationProposal(group: MaterialPlanOperationGroup, batches: readonly MaterialPlanOperationBatch[],
  context: MaterialPlanOperationContext, authority: PlanPatchAuthority, finalChapterCount: number): MaterialPlanOperationProposal {
  need(context.sourcePlan && context.expectedBasis.mode === 'rewrite-from');
  integer(finalChapterCount, context.expectedBasis.chapter - 1, INVALID, 'Structural chapter count');
  return prepareProposal(group, batches, context, authority, finalChapterCount);
}
function prepareProposal(group: MaterialPlanOperationGroup, batches: readonly MaterialPlanOperationBatch[],
  context: MaterialPlanOperationContext, authority: PlanPatchAuthority, finalChapterCount?: number): MaterialPlanOperationProposal {
  operationHistory(group, batches); need(batches.length > 0);
  const { design, sourcePlan, protection, expectedBasis } = context, request = group.request;
  validateMaterialUpdatePlanRequest(request, expectedBasis, design, sourcePlan, protection);
  const options = {
    projectId: request.basis.projectId, chapter: request.basis.chapter, nodeNamespace: request.nodeNamespace,
    protection, limits: request.limits, allowBookChanges: request.basis.mode === 'empty-book',
    minimumPlannedChapters: finalChapterCount ?? Math.max(1, request.basis.acceptedChapterCount),
  };
  const prepared = finalChapterCount === undefined ? prepareReadSupportedPlanOperationGroup(sourcePlan, batches.map(batch => batch.patch), authority, options)
    : prepareStructurePlanOperationGroup(sourcePlan!, batches.map(batch => batch.patch), authority, options);
  const sourcePlanHash = sourcePlan ? digest(sourcePlan) : null, draftHash = digest(prepared.plan);
  const affectedChapters = prepared.affectedChapters;
  return signed({ version: 'material-plan-operation-proposal-v1' as const, groupHash: group.hash,
    batchSetHash: digest(batches.map(batch => batch.hash)), sourcePlanHash, projectId: request.basis.projectId,
    creationRef: structuredClone(request.creationRef), plan: prepared.plan, draftHash, affectedChapters,
    affectedSetHash: digest({ sourcePlanHash, draftHash, chapters: affectedChapters }),
    changed: prepared.changed || !same(sourcePlan?.creationRef ?? null, request.creationRef) });
}
function proposalShape(proposal: MaterialPlanOperationProposal): void {
  exact(proposal, ['version', 'groupHash', 'batchSetHash', 'sourcePlanHash', 'projectId', 'creationRef', 'plan', 'draftHash',
    'affectedChapters', 'affectedSetHash', 'changed', 'hash']);
  need(proposal.version === 'material-plan-operation-proposal-v1'); signature(proposal);
  for (const field of ['groupHash', 'batchSetHash', 'draftHash', 'affectedSetHash'] as const) hash(proposal[field], INVALID, field);
  if (proposal.sourcePlanHash !== null) hash(proposal.sourcePlanHash, INVALID, 'Source plan hash');
  exact(proposal.plan, ['nodes', 'links']); need(typeof proposal.changed === 'boolean');
  need(digest(proposal.plan) === proposal.draftHash && Array.isArray(proposal.affectedChapters), CHANGED);
  let previous = 0; for (const chapter of proposal.affectedChapters) {
    integer(chapter, 1, INVALID, 'Affected chapter'); need(chapter > previous); previous = chapter;
  }
  need(proposal.affectedSetHash === digest({ sourcePlanHash: proposal.sourcePlanHash, draftHash: proposal.draftHash,
    chapters: proposal.affectedChapters }), CHANGED);
  // Structural validation only: this temporary header is never a published plan.
  validateNarrativePlan({ id: 'private-operation-proposal', projectId: proposal.projectId, revision: 1,
    createdAgainstCanonRevision: 0, ...proposal.plan, creationRef: proposal.creationRef }, proposal.projectId);
}
function canonical(value: unknown): string {
  const ordered = (item: unknown): unknown => Array.isArray(item) ? item.map(ordered)
    : item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort()
      .map(key => [key, ordered((item as Record<string, unknown>)[key])])) : item;
  return JSON.stringify(ordered(value));
}
/** Entire affected chapter context, including the ancestors whose changed
 * intent affected it, and exact dependency endpoints. No summary substitutes
 * for a scene body, actor requirement, old link or original memory target. */
export function materialPlanChapterBody(plan: Pick<NarrativePlan, 'nodes' | 'links'> | null, chapter: number) {
  if (!plan) return null;
  const root = plan.nodes.find(node => node.kind === 'chapter' && node.chapter === chapter); if (!root) return null;
  const byId = new Map(plan.nodes.map(node => [node.id, node])), selected = new Set<string>();
  const addPath = (node: PlanNode | undefined) => { while (node && !selected.has(node.id)) {
    selected.add(node.id); node = node.parentId === null ? undefined : byId.get(node.parentId);
  } };
  addPath(root);
  const scenes = new Set(plan.nodes.filter(node => node.kind === 'scene' && node.parentId === root.id).map(node => node.id));
  for (const id of scenes) addPath(byId.get(id));
  const links = plan.links.filter(link => scenes.has(link.from) || scenes.has(link.to));
  for (const link of links) { addPath(byId.get(link.from)); addPath(byId.get(link.to)); }
  return { chapterId: root.id, nodes: plan.nodes.filter(node => selected.has(node.id)), links };
}
export function compileMaterialPlanAffectedChapterDocument(proposal: MaterialPlanOperationProposal,
  sourcePlan: NarrativePlan | null, chapter: number): MaterialPlanAffectedChapterDocument {
  proposalShape(proposal); need((sourcePlan ? digest(sourcePlan) : null) === proposal.sourcePlanHash, CHANGED);
  if (sourcePlan) validateNarrativePlan(sourcePlan, proposal.projectId);
  need(proposal.affectedChapters.includes(chapter), COVERAGE);
  return chapterDocument(proposal, sourcePlan, chapter);
}
/** Called only after this invocation has validated or recompiled the proposal. */
function chapterDocument(proposal: MaterialPlanOperationProposal, sourcePlan: NarrativePlan | null,
  chapter: number): MaterialPlanAffectedChapterDocument {
  const before = materialPlanChapterBody(sourcePlan, chapter), after = materialPlanChapterBody(proposal.plan, chapter); need(before || after);
  const text = canonical({ version: 'material-plan-affected-chapter-body-v1', proposalHash: proposal.hash,
    sourcePlanHash: proposal.sourcePlanHash, draftHash: proposal.draftHash, chapter, before, after });
  return signed({ version: 'material-plan-affected-chapter-document-v1' as const, proposalHash: proposal.hash,
    sourcePlanHash: proposal.sourcePlanHash, chapter, text });
}
function readMap(proposal: MaterialPlanOperationProposal, documents: readonly MaterialPlanAffectedChapterDocument[]) {
  need(Array.isArray(documents)); const result = new Map<number, MaterialPlanAffectedChapterDocument>();
  const checked: readonly MaterialPlanAffectedChapterDocument[] = documents;
  for (const doc of checked) {
    exact(doc, ['version', 'proposalHash', 'sourcePlanHash', 'chapter', 'text', 'hash']);
    need(doc.version === 'material-plan-affected-chapter-document-v1' && doc.proposalHash === proposal.hash
      && doc.sourcePlanHash === proposal.sourcePlanHash && proposal.affectedChapters.includes(doc.chapter)
      && !result.has(doc.chapter), READ);
    string(doc.text, READ, 'Complete affected chapter'); signature(doc); result.set(doc.chapter, doc);
  }
  return result;
}
function coverageHistory(proposal: MaterialPlanOperationProposal, batches: readonly MaterialPlanCoverageBatch[],
  documents: readonly MaterialPlanAffectedChapterDocument[]): number {
  proposalShape(proposal); need(Array.isArray(batches) && batches.length <= MATERIAL_PLAN_OPERATION_GROUP_LIMITS.maxBatches);
  const reads = readMap(proposal, documents); let previous = proposal.hash, covered = 0;
  const checked: readonly MaterialPlanCoverageBatch[] = batches;
  for (const [index, batch] of checked.entries()) {
    exact(batch, ['version', 'proposalHash', 'index', 'previousBatchHash', 'items', 'hash']);
    need(batch.version === 'material-plan-coverage-batch-v1' && batch.proposalHash === proposal.hash
      && batch.index === index && batch.previousBatchHash === previous, CHANGED);
    need(Array.isArray(batch.items) && batch.items.length > 0 && batch.items.length <= MATERIAL_PLAN_OPERATION_GROUP_LIMITS.maxCoverageChapters, COVERAGE);
    const items: readonly MaterialPlanChapterDisposition[] = batch.items;
    for (const item of items) {
      exact(item, ['chapter', 'documentHash', 'disposition', 'rationale']);
      need(item.chapter === proposal.affectedChapters[covered++], COVERAGE);
      const doc = reads.get(item.chapter); need(doc && doc.hash === item.documentHash, READ);
      need(['retain', 'revise', 'add', 'remove'].includes(item.disposition));
      string(item.rationale, INVALID, 'Chapter disposition rationale'); need([...item.rationale].length <= 1600);
      // Exact source/draft content is checked again at seal; this local check
      // never turns a caller's hash or a generated document into read authority.
    }
    signature(batch); responseBound(batch); previous = batch.hash;
  }
  return covered;
}
export function appendMaterialPlanCoverageBatch(proposal: MaterialPlanOperationProposal,
  previousBatches: readonly MaterialPlanCoverageBatch[], items: readonly MaterialPlanChapterDisposition[],
  readDocuments: readonly MaterialPlanAffectedChapterDocument[]): MaterialPlanCoverageBatch {
  coverageHistory(proposal, previousBatches, readDocuments);
  need(previousBatches.length < MATERIAL_PLAN_OPERATION_GROUP_LIMITS.maxBatches);
  const batch = signed({ version: 'material-plan-coverage-batch-v1' as const, proposalHash: proposal.hash,
    index: previousBatches.length, previousBatchHash: previousBatches.at(-1)?.hash ?? proposal.hash, items: structuredClone([...items]) });
  coverageHistory(proposal, [...previousBatches, batch], readDocuments); return batch;
}
/** Reopens every original operation and complete affected read. readDocuments
 * must come from the host's actual delivery replay, not compileDocument calls
 * substituted for reads. This pure seal proves neither receipt authenticity,
 * issue resolution, official publication nor design activation. */
export function sealMaterialPlanOperationGroup(group: MaterialPlanOperationGroup,
  operationBatches: readonly MaterialPlanOperationBatch[], coverageBatches: readonly MaterialPlanCoverageBatch[],
  context: MaterialPlanOperationContext, authority: PlanPatchAuthority,
  readDocuments: readonly MaterialPlanAffectedChapterDocument[]): SealedMaterialPlanPrivateDraft {
  const proposal = prepareMaterialPlanOperationProposal(group, operationBatches, context, authority);
  return sealProposal(group, proposal, coverageBatches, context, readDocuments);
}
export function sealMaterialStructurePlanOperationGroup(group: MaterialPlanOperationGroup,
  operationBatches: readonly MaterialPlanOperationBatch[], coverageBatches: readonly MaterialPlanCoverageBatch[],
  context: MaterialPlanOperationContext, authority: PlanPatchAuthority,
  readDocuments: readonly MaterialPlanAffectedChapterDocument[], finalChapterCount: number): SealedMaterialPlanPrivateDraft {
  const proposal = prepareMaterialStructurePlanOperationProposal(group, operationBatches, context, authority, finalChapterCount);
  return sealProposal(group, proposal, coverageBatches, context, readDocuments);
}
function sealProposal(group: MaterialPlanOperationGroup, proposal: MaterialPlanOperationProposal,
  coverageBatches: readonly MaterialPlanCoverageBatch[], context: MaterialPlanOperationContext,
  readDocuments: readonly MaterialPlanAffectedChapterDocument[]): SealedMaterialPlanPrivateDraft {
  const covered = coverageHistory(proposal, coverageBatches, readDocuments);
  need(covered === proposal.affectedChapters.length, COVERAGE);
  const reads = readMap(proposal, readDocuments);
  for (const batch of coverageBatches) for (const item of batch.items) {
    const expected = chapterDocument(proposal, context.sourcePlan, item.chapter);
    need(same(reads.get(item.chapter), expected), READ);
    const before = materialPlanChapterBody(context.sourcePlan, item.chapter), after = materialPlanChapterBody(proposal.plan, item.chapter);
    if (!before) need(item.disposition === 'add', COVERAGE);
    else if (!after) need(item.disposition === 'remove', COVERAGE);
    else need(item.disposition === 'retain' || item.disposition === 'revise', COVERAGE);
  }
  return signed({ version: 'material-plan-private-draft-v1' as const, groupHash: group.hash, proposalHash: proposal.hash,
    coverageHash: digest(coverageBatches.map(batch => batch.hash)), creationRef: structuredClone(proposal.creationRef),
    plan: structuredClone(proposal.plan), changed: proposal.changed });
}
