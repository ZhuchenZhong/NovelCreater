import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import type { Project } from '../core/types.js';
import { hashNarrativeValue as hash, validateNarrativePlan } from '../narrative/planning.js';
import { planningProtectionForPrefix } from '../narrative/future-planning-protection.js';
import type { NarrativePlan } from '../narrative/types.js';
import { buildHistoricalClosureInventory } from '../book-closure/inventory-source.js';
import { closureInventoryCanonicalText, validateClosureInventoryStructure } from '../book-closure/inventory.js';
import { closureIntentFromInventory } from '../book-closure/inventory-fragments.js';
import type { ClosureInventory, ClosureInventoryIntent, ClosureInventoryItem } from '../book-closure/inventory-types.js';
import { verifyBookReadingManifest } from '../book-closure/reading-source.js';
import type { BookReadingManifest } from '../book-closure/reading-types.js';
import type { BookClosureSourceSnapshot } from '../book-closure/source-snapshot.js';
import type { BookMaterialImpactSource, BookReviewBasisV3 } from '../book-closure/task-types.js';
import { loadMaterialUpdateDesignEvidence } from './material-update-design.js';
import { loadCreativeDesign } from './design-storage.js';
import { isUpdatedCreationDesignRef, validateCreationDesignRef } from './design-ref.js';
import { currentMaterialUpdateBasis, createMaterialUpdateReadHost } from './material-update-store-host.js';
import { MaterialUpdateTaskPersistence } from './material-update-task-persistence.js';
import { makeMaterialUpdatePlanRequest } from './material-update-plan.js';
import type { MaterialUpdateApplicationInput } from './material-update-application.js';
import type { ApprovedCreationDesign, CreationDesignRef } from './types.js';

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
function need(value: unknown, code = 'MATERIAL_IMPACT_SOURCE_CHANGED'): asserts value {
  if (!value) throw new DomainError(code, 'Material impact evidence requires the exact candidate, author change request and original official sources.');
}
function project(db: DatabaseSync, projectId: string, policyHash?: string): Project {
  const row = db.prepare('SELECT * FROM projects WHERE id=?').get(projectId); need(row);
  const policy = policyHash ? db.prepare('SELECT payload FROM policy_versions WHERE project_id=? AND hash=?').get(projectId, policyHash)?.payload : row.policy;
  need(policy);
  return { id: projectId, title: String(row.title), genres: parse(row.genres), brief: String(row.brief),
    canonRevision: Number(row.canon_revision), acceptedChapterCount: Number(row.chapter_count), policy: parse(policy), policyHash: policyHash ?? String(row.policy_hash) };
}
function resolveDesign(db: DatabaseSync, p: Project, ref: CreationDesignRef): ApprovedCreationDesign {
  return isUpdatedCreationDesignRef(ref) ? loadMaterialUpdateDesignEvidence(db, p, ref).design : loadCreativeDesign(db, p, ref);
}
export function materialImpactSourceFor(applicationId: string, application: MaterialUpdateApplicationInput): BookMaterialImpactSource {
  need(typeof applicationId === 'string' && applicationId.length > 0 && applicationId.length <= 256 && !/[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(applicationId));
  const { hash: expected, ...body } = application;
  need(application.version === 'material-update-application-input-v1' && hash(body) === expected);
  return { version: 'material-impact-source-v1', applicationId, applicationHash: application.hash,
    taskId: application.taskId, inputHash: application.creationRef.inputHash,
    candidateRef: structuredClone(application.creationRef), parentRef: structuredClone(application.parentRef),
    scope: structuredClone(application.scope), sourceBasis: structuredClone(application.sourceBasis), restorationGeneration: application.restorationGeneration };
}

/** Rebuild the original application without consulting current heads or asking
 * that its historical owner still has a lease. Every candidate/intake proof and
 * source byte is reopened; stored child inventory is only a comparison target. */
function reopenApplication(db: DatabaseSync, impact: BookMaterialImpactSource, policyHash: string,
  planRef: BookClosureSourceSnapshot['planRef'], reading: BookReadingManifest, intent: ClosureInventoryIntent): MaterialUpdateApplicationInput {
  need(db.isTransaction && impact.version === 'material-impact-source-v1');
  validateCreationDesignRef(impact.candidateRef); validateCreationDesignRef(impact.parentRef);
  need(isUpdatedCreationDesignRef(impact.candidateRef) && impact.taskId === impact.candidateRef.taskId
    && impact.inputHash === impact.candidateRef.inputHash && Number.isSafeInteger(impact.restorationGeneration) && impact.restorationGeneration >= 0);
  const p = project(db, reading.projectId, policyHash);
  need(intent.projectId === p.id);
  p.title = intent.title; p.genres = [...intent.genres]; p.brief = intent.brief;
  p.canonRevision = reading.canonRevision; p.acceptedChapterCount = reading.chapterCount;
  verifyBookReadingManifest(db, p, reading, false);
  const task = new MaterialUpdateTaskPersistence(db, createMaterialUpdateReadHost(db, { historical: true,
    resolveDesign: (context, ref) => resolveDesign(db, context, ref) })).get(p.id, impact.taskId);
  need(task.input.inputHash === impact.inputHash && same(task.input.parent, impact.parentRef)
    && same(task.input.scope, impact.scope) && same(task.input.changeSet.basis, impact.sourceBasis));
  const design = loadMaterialUpdateDesignEvidence(db, p, impact.candidateRef).design;
  const parentDesign = resolveDesign(db, p, impact.parentRef);
  const storedPlan = planRef ? db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(p.id, planRef.revision) : null;
  need(!planRef || storedPlan);
  const sourcePlan = storedPlan ? parse<NarrativePlan>(storedPlan.payload) : null;
  if (sourcePlan) {
    validateNarrativePlan(sourcePlan, p.id);
    need(same({ id: sourcePlan.id, revision: sourcePlan.revision, hash: hash(sourcePlan) }, planRef)
      && (!sourcePlan.creationRef || same(sourcePlan.creationRef, impact.parentRef)));
  }
  need(sourcePlan, 'MATERIAL_UPDATE_PLAN_REQUIRED');
  const canon = db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(p.id, reading.canonRevision); need(canon);
  const sourceBasis = { projectId: p.id, designHash: parentDesign.ref.hash, inputHash: parentDesign.ref.inputHash,
    canonHash: hash({ revision: reading.canonRevision, entries: parse(canon.entries) }),
    manuscriptHash: hash({ version: 'material-update-manuscript-v1', projectId: p.id,
      chapters: reading.chapters.map(item => ({ chapter: item.chapter, candidateId: item.candidateId, canonRevision: item.canonRevision, textHash: item.textHash })) }),
    planHash: hash(sourcePlan) };
  need(same(sourceBasis, impact.sourceBasis));
  const chapter = impact.scope.kind === 'rewrite-from' ? impact.scope.chapter : p.acceptedChapterCount + 1;
  need(Number.isSafeInteger(chapter) && chapter >= 1 && (impact.scope.kind !== 'rewrite-from' || chapter <= p.acceptedChapterCount));
  const prefixCanonRevision = chapter === 1 ? 0 : reading.chapters[chapter - 2]?.canonRevision;
  need(prefixCanonRevision !== undefined);
  const protection = planningProtectionForPrefix(db, p.id, prefixCanonRevision, sourcePlan);
  const planRequest = makeMaterialUpdatePlanRequest({ projectId: p.id, taskId: impact.taskId, mode: impact.scope.kind,
    chapter, canonRevision: p.canonRevision, prefixCanonRevision, acceptedChapterCount: p.acceptedChapterCount,
    restorationGeneration: impact.restorationGeneration, policyHash }, design, sourcePlan, protection);
  const inventory = buildHistoricalClosureInventory(db, intent,
    design, p.canonRevision, p.acceptedChapterCount);
  const body = { version: 'material-update-application-input-v1' as const, projectId: p.id, taskId: impact.taskId,
    creationRef: structuredClone(impact.candidateRef), parentRef: structuredClone(impact.parentRef), scope: structuredClone(impact.scope),
    intent: task.input.intent, changeSet: structuredClone(task.input.changeSet), parentDesign,
    policyHash, restorationGeneration: impact.restorationGeneration, sourceBasis, sourcePlan, design,
    reading, inventory, planRequest, protection };
  need(hash(body) === impact.applicationHash);
  return { ...body, hash: hash(body) };
}

function item(application: MaterialUpdateApplicationInput, key: string, origin: ClosureInventoryItem['origin'], content: unknown): ClosureInventoryItem {
  const source = { projectId: application.projectId, domain: 'design' as const, key: `/material-impact/${key}`, version: application.hash };
  const retained = JSON.parse(closureInventoryCanonicalText(content)) as unknown;
  return { id: `closure-source-${hash(source)}`, source, sourceHash: application.hash, origin,
    kind: `material-impact-${key}`, status: 'declared', label: key === 'request' ? '作者材料变更请求与范围' : key === 'parent-design' ? '变更前完整设计' : '待应用的完整候选设计',
    content: retained, contentHash: hash(retained), candidateId: null, canonRevision: null, chapter: null,
    evidence: [], previousId: null, supersededBy: null };
}
/** The standard exact-fragment compiler will page these complete records.
 * Old author-material records keep their native header/fragments/image shape,
 * so old pictures still require actual pixels, not their JSON description.
 * Identical immutable materials shared by both designs occur exactly once. */
function impactInventory(db: DatabaseSync, application: MaterialUpdateApplicationInput): ClosureInventory {
  need(application.reading);
  const intent = closureIntentFromInventory(application.inventory);
  const parent = buildHistoricalClosureInventory(db, intent, application.parentDesign, application.reading.canonRevision, application.reading.chapterCount);
  const extra = [item(application, 'request', 'author-explicit', { version: 'material-impact-author-request-v1',
    intent: application.intent, changeSet: application.changeSet, scope: application.scope, parentRef: application.parentRef,
    candidateRef: application.creationRef, role: 'proposed-change-not-published' }),
  item(application, 'parent-design', 'approved-design', { role: 'previous-design-reference', design: application.parentDesign }),
  item(application, 'candidate-design', 'approved-design', { role: 'unactivated-candidate', design: application.design })];
  const items = [...extra, ...application.inventory.items.map(value => structuredClone(value))], byId = new Map(items.map(value => [value.id, value]));
  for (const original of parent.items.filter(value => value.source.domain === 'author-material')) {
    const existing = byId.get(original.id);
    if (existing) { need(same(existing, original)); continue; }
    // The material bytes and actual source identity remain unchanged. This
    // lifecycle flag distinguishes a no-longer-effective previous source.
    const previous = { ...structuredClone(original), status: 'removed' as const };
    items.push(previous); byId.set(previous.id, previous);
  }
  const { hash: _hash, items: _items, ...head } = application.inventory;
  const body = { ...head, items }, result = { ...body, hash: hash(body) };
  validateClosureInventoryStructure(result); return result;
}
function snapshot(db: DatabaseSync, application: MaterialUpdateApplicationInput): { snapshot: BookClosureSourceSnapshot; intent: ClosureInventoryIntent } {
  need(application.reading, 'MATERIAL_IMPACT_REQUIRES_MANUSCRIPT');
  const inventory = impactInventory(db, application), reading = application.reading;
  const planRef = application.sourcePlan ? { id: application.sourcePlan.id, revision: application.sourcePlan.revision, hash: hash(application.sourcePlan) } : null;
  const basis = { version: 'material-impact-book-sources-v1', projectId: application.projectId, applicationHash: application.hash,
    canonRevision: reading.canonRevision, policyHash: application.policyHash, planRef, readingHash: reading.hash, inventoryHash: inventory.hash };
  return { snapshot: { version: 'book-closure-sources-v1', projectId: application.projectId, canonRevision: reading.canonRevision,
    policyHash: application.policyHash, restorationGeneration: application.restorationGeneration, planRef, reading, inventory, basisHash: hash(basis) },
  intent: closureIntentFromInventory(application.inventory) };
}
export function compileMaterialImpactSources(db: DatabaseSync, applicationId: string, application: MaterialUpdateApplicationInput) {
  need(db.isTransaction); need(application.reading, 'MATERIAL_IMPACT_REQUIRES_MANUSCRIPT');
  const materialImpact = materialImpactSourceFor(applicationId, application);
  const planRef = application.sourcePlan ? { id: application.sourcePlan.id, revision: application.sourcePlan.revision, hash: hash(application.sourcePlan) } : null;
  const reopened = reopenApplication(db, materialImpact, application.policyHash, planRef, application.reading, closureIntentFromInventory(application.inventory));
  need(same(reopened, application));
  return { ...snapshot(db, reopened), materialImpact };
}
/** Historical full application source only. This grants neither current-owner
 * authority nor evidence that a later planning model has read these originals. */
export function reopenMaterialImpactApplication(db: DatabaseSync, basis: BookReviewBasisV3,
  reading: BookReadingManifest, intent: ClosureInventoryIntent): MaterialUpdateApplicationInput {
  need(reading.projectId === basis.projectId && reading.canonRevision === basis.canonRevision && reading.chapterCount === basis.sourceCount);
  need(basis.intent.version === 'closure-intent-ref-v1' && hash({ ...intent, explicitExpectations: [...(intent.explicitExpectations ?? [])]
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) }) === basis.intent.hash);
  const application = reopenApplication(db, basis.materialImpact, basis.policyHash, basis.planRef, reading, intent);
  need(same(application.creationRef, basis.designRef));
  return application;
}
export function rebuildMaterialImpactSources(db: DatabaseSync, basis: BookReviewBasisV3, reading: BookReadingManifest, intent: ClosureInventoryIntent) {
  const application = reopenMaterialImpactApplication(db, basis, reading, intent);
  return { ...snapshot(db, application), materialImpact: materialImpactSourceFor(basis.materialImpact.applicationId, application) };
}
/** Cheap current-pointer checks. Full immutable candidate, original and paid
 * history verification happens in source compilation/rebuild, as for ordinary
 * book review. Restored owner generations are checked by the owner, never by
 * changing this historical source identity. */
export function materialImpactBasisCurrent(db: DatabaseSync, basis: BookReviewBasisV3): boolean {
  try {
    const p = project(db, basis.projectId), impact = basis.materialImpact;
    if (p.canonRevision !== basis.canonRevision || p.acceptedChapterCount !== basis.sourceCount || p.policyHash !== basis.policyHash) return false;
    const parent = db.prepare('SELECT input,input_hash,status FROM material_update_tasks WHERE project_id=? AND id=?').get(basis.projectId, impact.taskId);
    if (!parent || ['cancelled', 'stale'].includes(String(parent.status)) || parent.input_hash !== impact.inputHash) return false;
    const input = parse<import('./material-update-types.js').CreationMaterialUpdateInput>(parent.input);
    const intent = { projectId: p.id, title: p.title, genres: p.genres, brief: p.brief, explicitExpectations: [] };
    return basis.intent.version === 'closure-intent-ref-v1' && hash(intent) === basis.intent.hash
      && same(input.parent, impact.parentRef) && same(input.scope, impact.scope) && same(input.changeSet.basis, impact.sourceBasis)
      && same(basis.designRef, impact.candidateRef) && same(currentMaterialUpdateBasis(db, basis.projectId, (p, ref) => loadCreativeDesign(db, p, ref)), impact.sourceBasis);
  } catch (error) { if (error instanceof DomainError) return false; throw error; }
}
