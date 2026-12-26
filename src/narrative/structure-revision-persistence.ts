import { randomUUID } from 'node:crypto';
import { reopenCompletedBookStructurePlan } from '../book-closure/repair-planning-persistence.js';
import type { BookCompletionStep, BookRepairContextV3 } from '../book-closure/completion-types.js';
import type { StructurePlanTask, StructurePlanCheckpoint } from './structure-plan-types.js';
import type { StructureRevisionPlanningOrigin } from './structure-revision-persistence-types.js';
import { validateCreationDesignRef, isUpdatedCreationDesignRef } from '../creation/design-ref.js';
import { validateMaterialApplicationHeader, validateMaterialApplicationSource } from '../creation/material-application-persistence.js';
import { openMaterialApplicationPlanCatalog } from '../creation/material-application-plan-catalog.js';
import { materialPlanStructureAuthority } from '../creation/material-application-plan-structure.js';
import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashPolicy, hashText } from '../core/domain.js';
import type { Candidate, CanonEntry, CanonSnapshot, QualityPolicy } from '../core/types.js';
import { stable } from '../canon/search.js';
import { hashNarrativeValue as hash } from './planning.js';
import { planningProtectionForPrefix } from './future-planning-protection.js';
import { prepareStructurePlanOperationGroup } from './plan-patch.js';
import { prepareStructureRevision, structureRevisionBasisHash, validateStructureRevision } from './structure-revision.js';
import type { NarrativePlan, PlanLink, PlanNode } from './types.js';
import type { StructureRevisionAuthority, StructureRevisionBasis, StructureRevisionLimits,
  StructureRevisionManifest, StructureRevisionProposal } from './structure-revision-types.js';
import { STRUCTURE_PREPARATION_MAX_BYTES, STRUCTURE_READ_MAX_CODE_POINTS, STRUCTURE_READ_MAX_RECEIPTS,
  type StructureRevisionDocument, type StructureRevisionFrozenBasis, type StructureRevisionHostRead,
  type StructureRevisionHostReadQuery, type StructureRevisionHostReadReceipt, type StructureRevisionPersistenceHost,
  type StructureRevisionPreparation, type StructureRevisionPreparationSummary, type StructureRevisionPublication,
  type StructureRevisionPublicationV2, type StructureRevisionWriter, type StructureRevisionWriterBinding,
  type StructureRevisionWriterOptions, type StructureRevisionMaterialOrigin, type StructureRevisionMaterialPreparationInput,
  type StructureRevisionCompletionOrigin, type StructureRevisionCompletionPreparationInput } from './structure-revision-persistence-types.js';

const LIMITS: StructureRevisionLimits = { maxChangedNodes: 200, maxChangedLinks: 400, maxAffectedChapters: 50,
  maxPatchBatches: 64, maxOutputChapters: 10000, maxSourceRanges: 10000,
  maxManifestCodePoints: 1000000, maxManifestBytes: 2 * 1024 * 1024 };
type Status = StructureRevisionPreparationSummary['status'];
type Loaded = { preparation: StructureRevisionPreparation; status: Status; createdAt: number; updatedAt: number };
type Document = StructureRevisionDocument & { value: PlanNode | PlanLink | null; text(): string; points?: string[] };
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const targetDesign = (p: StructureRevisionPreparation) => p.version === 'structure-revision-preparation-v4' ? p.targetDesignRef! : p.basis.designRef;
function need(value: unknown, code = 'STRUCTURE_REVISION_STORAGE_CHANGED'): asserts value {
  if (!value) throw new DomainError(code, 'Structural editing requires its exact host preparation, retained source pages and current official basis.');
}
function exact(value: unknown, fields: string[]): void {
  need(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)));
}
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  need(Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max);
}
function transaction(db: DatabaseSync): void { need(db.isTransaction, 'STRUCTURE_REVISION_TRANSACTION_REQUIRED'); }
function payload(value: unknown): string {
  const text = JSON.stringify(value); need(Buffer.byteLength(text) <= STRUCTURE_PREPARATION_MAX_BYTES, 'STRUCTURE_REVISION_LIMIT'); return text;
}
function candidate(db: DatabaseSync, basis: StructureRevisionBasis, candidateId: string): Candidate {
  const original = basis.originals.find(item => item.candidateId === candidateId); need(original);
  const row = db.prepare('SELECT payload FROM candidates WHERE project_id=? AND id=?').get(basis.projectId, candidateId);
  need(row); const value = parse<Candidate>(row.payload);
  need(value.id === candidateId && value.projectId === basis.projectId && value.chapter === original.chapter
    && value.baseCanonRevision === original.baseCanonRevision && value.textHash === original.textHash
    && hashText(value.text) === original.textHash && [...value.text].length === original.codePoints);
  return value;
}
function sourceBasis(db: DatabaseSync, frozen: StructureRevisionFrozenBasis): StructureRevisionBasis {
  exact(frozen, ['projectId', 'canonRevision', 'chapterCount', 'policyHash', 'designRef', 'publicationId',
    'restorationGeneration', 'originals', 'planRef']);
  exact(frozen.planRef, ['id', 'revision', 'hash']);
  const policy = db.prepare('SELECT payload FROM policy_versions WHERE project_id=? AND hash=?').get(frozen.projectId, frozen.policyHash);
  need(policy && hashPolicy(parse<QualityPolicy>(policy.payload)) === frozen.policyHash);
  const row = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(frozen.projectId, frozen.planRef.revision);
  need(row); const plan = parse<NarrativePlan>(row.payload);
  need(plan.id === frozen.planRef.id && plan.revision === frozen.planRef.revision && hash(plan) === frozen.planRef.hash);
  const { planRef: _planRef, ...rest } = frozen, basis = { ...rest, plan };
  structureRevisionBasisHash(basis);
  if (frozen.publicationId !== null) {
    const row = db.prepare('SELECT preparation_id FROM structure_revision_publications WHERE project_id=? AND id=?')
      .get(frozen.projectId, frozen.publicationId);
    need(row); const origin = published(db, frozen.projectId, String(row.preparation_id));
    need(origin && origin.id === frozen.publicationId && origin.planRef.id === plan.id && origin.planRef.revision <= plan.revision);
  }
  for (const original of basis.originals) {
    const version = db.prepare('SELECT chapter,canon_revision,published FROM chapter_versions WHERE project_id=? AND candidate_id=?')
      .get(basis.projectId, original.candidateId);
    need(version && Number(version.chapter) === original.chapter && Number(version.canon_revision) === original.canonRevision
      && Number(version.published) === 1);
    candidate(db, basis, original.candidateId);
    need(db.prepare('SELECT 1 FROM snapshots WHERE project_id=? AND revision=?').get(basis.projectId, original.canonRevision));
  }
  need(db.prepare('SELECT 1 FROM snapshots WHERE project_id=? AND revision=0').get(basis.projectId));
  return basis;
}
function load(db: DatabaseSync, projectId: string, id: string): Loaded {
  const row = db.prepare('SELECT * FROM structure_revision_preparations WHERE project_id=? AND id=?').get(projectId, id);
  need(row, 'STRUCTURE_REVISION_NOT_FOUND'); need(Buffer.byteLength(String(row.payload)) <= STRUCTURE_PREPARATION_MAX_BYTES);
  const p = parse<StructureRevisionPreparation>(row.payload);
  exact(p, ['version', 'authority', 'id', 'projectId', 'instruction', 'startChapter', 'basis', 'basisHash', 'nodeNamespace', 'reads', 'manifest',
    ...(p.version === 'structure-revision-preparation-v3' ? ['planningOrigin'] : []),
    ...(p.version === 'structure-revision-preparation-v4' ? ['materialOrigin', 'materialReads', 'targetDesignRef'] : []),
    ...(p.version === 'structure-revision-preparation-v5' ? ['completionOrigin', 'completionReads'] : [])]);
  need(['structure-revision-preparation-v1', 'structure-revision-preparation-v2', 'structure-revision-preparation-v3', 'structure-revision-preparation-v4', 'structure-revision-preparation-v5'].includes(p.version)
    && p.authority === 'host-editor-v1' && p.id === id && p.projectId === projectId
    && p.basis.projectId === projectId && hash(p) === row.hash && (['structure-revision-preparation-v4', 'structure-revision-preparation-v5'].includes(p.version) || p.nodeNamespace === `structure-${id}-`)
    && typeof p.instruction === 'string' && p.instruction.trim() && [...p.instruction].length <= 8000);
  integer(p.startChapter, 1, p.basis.chapterCount + 1); integer(row.generation, 0);
  need(p.basis.restorationGeneration === row.generation && Array.isArray(p.reads) && p.reads.length <= STRUCTURE_READ_MAX_RECEIPTS);
  integer(row.created_at, 0); integer(row.updated_at, Number(row.created_at));
  need(['open', 'sealed', 'published', 'cancelled'].includes(String(row.status)));
  const status = String(row.status) as Status;
  need(status !== 'open' || p.manifest === null); need(!['sealed', 'published'].includes(status) || p.manifest !== null);
  if (p.version === 'structure-revision-preparation-v3') {
    const origin = p.planningOrigin; need(origin); exact(origin, ['taskId','inputHash','finalWorkHash','checkpointHash']);
    const task = db.prepare('SELECT input,input_hash FROM structure_plan_tasks WHERE project_id=? AND id=?').get(projectId, origin.taskId);
    const work = db.prepare('SELECT result FROM structure_plan_work WHERE project_id=? AND task_id=? AND work_hash=?').get(projectId, origin.taskId, origin.finalWorkHash);
    need(task && task.input_hash === origin.inputHash && hash(parse(task.input)) === origin.inputHash && work
      && parse<{ submission: { action: string } }>(work.result).submission.action === 'finish');
  }
  if (p.version === 'structure-revision-preparation-v4') validateMaterialOrigin(db, p);
  if (p.version === 'structure-revision-preparation-v5') validateCompletionOrigin(db, p);
  return { preparation: p, status, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
}
/** Compact historical owner binding. Full paid work/checkpoint replay is
 * performed by material adoption; do not recurse through application.get(). */
function validateMaterialOrigin(db: DatabaseSync, p: StructureRevisionPreparation): void {
  const origin = p.materialOrigin; need(origin);
  exact(origin, ['applicationId','parentTaskId','headerHash','applicationHash','evidenceHash','checkpointHash','workHash','draftHash']);
  for (const key of ['headerHash','applicationHash','evidenceHash','checkpointHash','workHash','draftHash'] as const)
    need(typeof origin[key] === 'string' && /^[a-f0-9]{64}$/u.test(origin[key]));
  validateCreationDesignRef(p.targetDesignRef); need(isUpdatedCreationDesignRef(p.targetDesignRef)
    && p.targetDesignRef.taskId === origin.parentTaskId && p.reads.length === 0 && Array.isArray(p.materialReads));
  const row = db.prepare('SELECT header,source,parent_task_id FROM material_applications WHERE project_id=? AND id=?').get(p.projectId, origin.applicationId);
  const work = db.prepare('SELECT result FROM material_application_plan_work WHERE project_id=? AND application_id=? AND work_hash=?')
    .get(p.projectId, origin.applicationId, origin.workHash);
  need(row && work, 'MATERIAL_APPLICATION_HISTORY_MISSING');
  const header: unknown = parse(row.header), source: unknown = parse(row.source);
  validateMaterialApplicationHeader(header); validateMaterialApplicationSource(source);
  need(header.version === 'material-application-header-v2' && source.version === 'material-application-source-v2'
    && header.projectId === p.projectId && header.applicationId === origin.applicationId && header.taskId === origin.parentTaskId
    && row.parent_task_id === origin.parentTaskId && hash(header) === origin.headerHash
    && source.applicationHash === origin.applicationHash && header.applicationHash === origin.applicationHash
    && same(source.candidateRef, p.targetDesignRef) && same(source.parentRef, p.basis.designRef)
    && same(source.planRef, p.basis.planRef) && source.policyHash === p.basis.policyHash
    && source.canonRevision === p.basis.canonRevision && source.chapterCount === p.basis.chapterCount
    && source.publicationId === p.basis.publicationId && source.restorationGeneration === p.basis.restorationGeneration
    && source.scope.kind === 'rewrite-from' && source.scope.chapter === p.startChapter
    && parse<{ submission: { action: string } }>(work.result).submission.action === 'finish');
  const evidence = db.prepare('SELECT hash FROM material_application_evidence WHERE project_id=? AND application_id=?').get(p.projectId, origin.applicationId);
  need(evidence?.hash === origin.evidenceHash, 'MATERIAL_APPLICATION_HISTORY_MISSING');
}
/** Reopen only the originating review, never a descendant writer or completion history. */
function validateCompletionOrigin(db: DatabaseSync, p: StructureRevisionPreparation): void {
  const origin = p.completionOrigin; need(origin);
  exact(origin, ['completionTaskId','reviewStepId','reviewStepHash','settingsHash','reviewTaskId','runId','finalResultId','finalResultHash','planningHash','checkpointHash']);
  for (const key of ['reviewStepHash','settingsHash','finalResultHash','planningHash','checkpointHash'] as const)
    need(typeof origin[key] === 'string' && /^[a-f0-9]{64}$/u.test(origin[key]));
  for (const key of ['completionTaskId','reviewStepId','reviewTaskId','runId','finalResultId'] as const)
    need(typeof origin[key] === 'string' && origin[key].length > 0 && origin[key].length <= 200);
  need(p.reads.length === 0 && Array.isArray(p.completionReads));
  const row = db.prepare('SELECT * FROM book_completion_steps WHERE project_id=? AND id=?').get(p.projectId, origin.reviewStepId);
  const anchor = db.prepare('SELECT * FROM book_completion_anchors WHERE project_id=? AND id=?').get(p.projectId, origin.reviewStepId);
  need(row && anchor && same(row, anchor) && row.task_id === origin.completionTaskId && row.kind === 'review'
    && row.child_id === origin.reviewTaskId && row.hash === origin.reviewStepHash && hash(parse(row.payload)) === row.hash,
  'BOOK_COMPLETION_HISTORY_MISSING');
  const body = parse<{ settings: unknown }>(row.payload);
  need(hash(body.settings) === origin.settingsHash);
  const task = db.prepare('SELECT settings FROM book_completion_tasks WHERE project_id=? AND id=?').get(p.projectId, origin.completionTaskId);
  need(task && hash(parse(task.settings)) === origin.settingsHash, 'BOOK_COMPLETION_HISTORY_MISSING');
}
/** Historical execution proof only. Live publication confirmation is opt-in;
 * no completion traversal or lease is granted by this source loader. */
export function assertBookCompletionStructureExecution(db: DatabaseSync, projectId: string, repair: BookRepairContextV3,
  childId: string, kind: 'write' | 'publication', live = false): StructureRevisionPreparation {
  transaction(db);
  const loaded = load(db, projectId, repair.structure.preparationId), p = loaded.preparation;
  need(p.version === 'structure-revision-preparation-v5' && p.completionOrigin);
  const checked = replay(db, p), manifest = checked.manifest!, origin = p.completionOrigin;
  need(manifest && manifest.hash === repair.structure.manifestHash && manifest.outputs.length === repair.structure.outputCount
    && manifest.finalChapterCount === repair.structure.finalChapterCount && origin.completionTaskId === repair.completionTaskId
    && origin.reviewTaskId === repair.source.taskId && origin.runId === repair.source.runId
    && origin.finalResultId === repair.source.resultId && origin.finalResultHash === repair.source.resultHash
    && origin.planningHash === repair.planning.resultSetHash && origin.checkpointHash === repair.planning.checkpointHash
    && repair.planning.manifestHash === manifest.hash && repair.planning.structureBasisHash === p.basisHash
    && repair.plan.action.kind === 'structure' && repair.plan.action.startChapter === p.startChapter);
  if (kind === 'write') {
    const bound = writer(db, projectId, childId, { preparation: p, manifest });
    need(bound && bound.binding.preparationId === p.id && bound.binding.manifestHash === manifest.hash
      && repair.structure.execution === 'writer' && manifest.outputs.length > 0);
  } else {
    const publication = published(db, projectId, p.id);
    need(publication && publication.id === childId && publication.version === 'structure-revision-publication-v1'
      && loaded.status === 'published' && repair.structure.execution === 'direct-publication' && manifest.outputs.length === 0);
  }
  if (live) {
    const publication = published(db, projectId, p.id);
    const official = db.prepare('SELECT canon_revision,chapter_count FROM projects WHERE id=?').get(projectId);
    need(publication && latestPublication(db, projectId) === publication.id && loaded.status === 'published'
      && official?.canon_revision === publication.canonRevision && official.chapter_count === publication.chapterCount,
    'STRUCTURE_REVISION_BASIS_CHANGED');
  }
  return structuredClone(p);
}
function documents(basis: StructureRevisionBasis, db: DatabaseSync): Map<string, Document> {
  const result = new Map<string, Document>();
  for (const node of basis.plan.nodes) {
    const text = stable(node), id = `plan-node:${node.id}`;
    result.set(id, { id, kind: 'plan-node', label: node.title, hash: hashText(text), codePoints: [...text].length, value: node, text: () => text });
  }
  for (const link of basis.plan.links) {
    const text = stable(link), id = `plan-link:${hash(link)}`;
    result.set(id, { id, kind: 'plan-link', label: `${link.from} → ${link.to}`, hash: hashText(text), codePoints: [...text].length, value: link, text: () => text });
  }
  for (const original of basis.originals) {
    const id = `source:${original.candidateId}`;
    result.set(id, { id, kind: 'source', label: `第${original.chapter}章原文（编辑参考）`, hash: original.textHash,
      codePoints: original.codePoints, value: null, text: () => candidate(db, basis, original.candidateId).text });
  }
  return result;
}
function documentSummary(doc: Document): StructureRevisionDocument {
  return { id: doc.id, kind: doc.kind, label: doc.label, hash: doc.hash, codePoints: doc.codePoints };
}
function query(value: StructureRevisionHostReadQuery): void {
  exact(value, ['documentId', 'offset', 'limit']); need(typeof value.documentId === 'string' && value.documentId.length <= 1024);
  integer(value.offset, 0); integer(value.limit, 1, STRUCTURE_READ_MAX_CODE_POINTS);
}
function page(doc: Document, q: StructureRevisionHostReadQuery): { text: string; start: number; end: number } {
  query(q); need(doc.id === q.documentId && q.offset < doc.codePoints, 'STRUCTURE_REVISION_RANGE');
  // Documents belong to this one synchronous replay, never to a later request.
  const points = doc.points ?? [...doc.text()];
  if (!doc.points) { need(points.length === doc.codePoints && hashText(points.join('')) === doc.hash); doc.points = points; }
  const end = Math.min(q.offset + q.limit, points.length);
  return { text: points.slice(q.offset, end).join(''), start: q.offset, end };
}
function prefixCanon(p: StructureRevisionPreparation): number { return p.basis.originals[p.startChapter - 2]?.canonRevision ?? 0; }
type PreparationReplay = { basis: StructureRevisionBasis; authority: StructureRevisionAuthority; manifest: StructureRevisionManifest | null };
const replaySnapshots = new WeakMap<DatabaseSync, { changes: number; values: Map<string, PreparationReplay> }>();
const changes = (db: DatabaseSync) => Number(db.prepare('SELECT total_changes() AS value').get()!.value);
/** Host-owned synchronous transaction scope. Only historical source proofs are
 * reused; load, writer, current basis, lease and accounting checks still run.
 * A write invalidates every proof, including unrelated accounting mutations. */
export function withStructureRevisionReplay<T>(db: DatabaseSync, operation: () => T): T {
  transaction(db); need(!replaySnapshots.has(db), 'STRUCTURE_REVISION_REPLAY_SCOPE');
  replaySnapshots.set(db, { changes: changes(db), values: new Map() });
  try {
    const result = operation();
    need(!(result && typeof (result as { then?: unknown }).then === 'function'), 'STRUCTURE_REVISION_REPLAY_ASYNC');
    transaction(db); return result;
  } finally { replaySnapshots.delete(db); }
}
function copyReplay(value: PreparationReplay): PreparationReplay {
  const { resolveOriginal, ...authority } = value.authority;
  return { basis: structuredClone(value.basis), manifest: structuredClone(value.manifest),
    authority: { ...structuredClone(authority), resolveOriginal(id) {
      const original = resolveOriginal(id); return original ? structuredClone(original) : undefined;
    } } };
}
function replay(db: DatabaseSync, p: StructureRevisionPreparation): PreparationReplay {
  transaction(db);
  const snapshot = replaySnapshots.get(db);
  if (!snapshot) return replayUncached(db, p);
  const revision = changes(db);
  if (snapshot.changes !== revision) { snapshot.values.clear(); snapshot.changes = revision; }
  const key = JSON.stringify([p.projectId, p.id, hash(p)]), previous = snapshot.values.get(key);
  if (previous) return copyReplay(previous);
  const value = replayUncached(db, p);
  // Never retain a partial replay or a proof spanning a write.
  if (db.isTransaction && changes(db) === revision) snapshot.values.set(key, copyReplay(value));
  return value;
}
function replayUncached(db: DatabaseSync, p: StructureRevisionPreparation): PreparationReplay {
  const basis = sourceBasis(db, p.basis); need(structureRevisionBasisHash(basis) === p.basisHash);
  const docs = documents(basis, db), ranges = new Map<string, { start: number; end: number }[]>();
  if (p.version === 'structure-revision-preparation-v4') {
    validateMaterialOrigin(db, p);
    const catalog = openMaterialApplicationPlanCatalog(db, p.projectId, p.materialOrigin!.applicationId);
    const actual = materialPlanStructureAuthority(catalog, p.materialReads!);
    need(same(actual.basis, basis) && actual.authority.nodeNamespace === p.nodeNamespace
      && same(actual.authority.targetDesignRef, p.targetDesignRef));
    const manifest = p.manifest ? validateStructureRevision(p.manifest, basis, actual.authority) : null;
    need(manifest && manifest.proposal.startChapter === p.startChapter && same(manifest.targetDesignRef, p.targetDesignRef));
    return { basis, authority: actual.authority, manifest };
  }
  if (p.version === 'structure-revision-preparation-v5') {
    validateCompletionOrigin(db, p);
    const actual = reopenCompletedBookStructurePlan(db, p.projectId, p.completionOrigin!.runId);
    const o = p.completionOrigin!, d = actual.descriptor, c = actual.checkpoint;
    need(d.taskId === o.reviewTaskId && d.runId === o.runId && d.finalResultId === o.finalResultId
      && d.finalResultHash === o.finalResultHash && d.resultSetHash === o.planningHash && d.checkpointHash === o.checkpointHash
      && c.hash === o.checkpointHash && same(c.basis, p.basis) && c.basisHash === p.basisHash
      && c.nodeNamespace === p.nodeNamespace && same(c.reads, p.completionReads) && same(c.manifest, p.manifest)
      && same(actual.basis, basis) && actual.authority.nodeNamespace === p.nodeNamespace);
    const manifest = validateStructureRevision(c.manifest, basis, actual.authority);
    need(manifest.proposal.startChapter === p.startChapter && same(manifest.targetDesignRef, basis.designRef));
    return { basis, authority: actual.authority, manifest };
  }
  const sourceReads: StructureRevisionAuthority['sourceReads'] = [];
  for (const [index, read] of p.reads.entries()) {
    exact(read, ['ordinal', 'query', 'documentHash', 'start', 'end', 'resultHash']); query(read.query);
    const doc = docs.get(read.query.documentId); need(doc && read.ordinal === index && read.documentHash === doc.hash);
    const actual = page(doc, read.query);
    need(read.start === actual.start && read.end === actual.end && read.resultHash === hashText(actual.text));
    const list = ranges.get(doc.id) ?? []; list.push({ start: actual.start, end: actual.end }); ranges.set(doc.id, list);
    if (doc.kind === 'source') sourceReads.push({ revisionId: doc.id.slice('source:'.length), textHash: doc.hash,
      start: actual.start, end: actual.end, quote: actual.text });
  }
  const complete = (doc: Document): boolean => {
    let end = 0;
    for (const span of [...(ranges.get(doc.id) ?? [])].sort((a, b) => a.start - b.start)) {
      if (span.start > end) break; end = Math.max(end, span.end);
    }
    return end === doc.codePoints;
  };
  // Keep the resolver's source identity private. The loaded preparation and
  // returned basis may be handed to callers that mutate their own copies.
  const resolverBasis = structuredClone(basis);
  const authority: StructureRevisionAuthority = { nodeNamespace: p.nodeNamespace, limits: { ...LIMITS },
    protection: planningProtectionForPrefix(db, p.projectId, prefixCanon(p), basis.plan),
    planReads: { nodes: [...docs.values()].filter(doc => doc.kind === 'plan-node' && complete(doc)).map(doc => doc.value as PlanNode),
      links: [...docs.values()].filter(doc => doc.kind === 'plan-link' && complete(doc)).map(doc => doc.value as PlanLink),
      entries: [], assertions: [], networkRecords: [], windows: [] }, sourceReads,
    targetDesignRef: basis.designRef, resolveOriginal: id => candidate(db, resolverBasis, id) };
  const manifest = p.manifest ? validateStructureRevision(p.manifest, basis, authority) : null;
  if (manifest) need(manifest.proposal.startChapter === p.startChapter
    && (p.version !== 'structure-revision-preparation-v1' || manifest.outputs.length === 0), 'STRUCTURE_REVISION_OUTPUT_UNSUPPORTED');
  return { basis, authority, manifest };
}
function summary(loaded: Loaded): StructureRevisionPreparationSummary {
  const p = loaded.preparation;
  return { id: p.id, projectId: p.projectId, authority: p.authority, modelDelivery: false, status: loaded.status,
    instruction: p.instruction, startChapter: p.startChapter, basisHash: p.basisHash,
    sourceChapterCount: p.basis.chapterCount, sourceCanonRevision: p.basis.canonRevision, readCount: p.reads.length,
    manifestHash: p.manifest?.hash ?? null, finalChapterCount: p.manifest?.finalChapterCount ?? null,
    generation: p.basis.restorationGeneration };
}
function latestPublication(db: DatabaseSync, projectId: string): string | null {
  return (db.prepare('SELECT id FROM structure_revision_publications WHERE project_id=? ORDER BY sequence DESC LIMIT 1').get(projectId)?.id as string | undefined) ?? null;
}
function published(db: DatabaseSync, projectId: string, preparationId: string): StructureRevisionPublication | null {
  const row = db.prepare('SELECT * FROM structure_revision_publications WHERE project_id=? AND preparation_id=?').get(projectId, preparationId);
  if (!row) return null;
  const value = parse<StructureRevisionPublication>(row.payload);
  exact(value, ['version', 'authority', 'id', 'projectId', 'preparationId', 'sequence', 'previousPublicationId', 'basisHash',
    'manifestHash', 'startChapter', 'chapterCount', 'canonRevision', 'planRef', 'createdAt', 'hash',
    ...(value.version === 'structure-revision-publication-v2' ? ['writerJobId', 'initialPlanRef', 'outputs'] : [])]);
  exact(value.planRef, ['id', 'revision', 'hash']);
  const { hash: digest, ...body } = value;
  need(['structure-revision-publication-v1', 'structure-revision-publication-v2'].includes(value.version)
    && value.authority === 'host-editor-v1' && hash(body) === digest
    && digest === row.hash && value.projectId === projectId && value.preparationId === preparationId && value.id === row.id
    && value.sequence === row.sequence && value.createdAt === row.created_at);
  integer(value.sequence, 1); integer(value.createdAt, 0); return value;
}

/** Single-row metadata for job listings only. This is not source/read/adoption
 * authority; execution and archive paths must use the full replay below. */
export function readStructureRevisionWriterBinding(db: DatabaseSync, projectId: string, jobId: string): StructureRevisionWriterBinding | null {
  const row = db.prepare('SELECT * FROM structure_revision_writers WHERE project_id=? AND job_id=?').get(projectId, jobId);
  if (!row) return null;
  const initialPlanRef = parse<StructureRevisionWriterBinding['initialPlanRef']>(row.initial_plan_ref);
  exact(initialPlanRef, ['id', 'revision', 'hash']); integer(initialPlanRef.revision, 1); integer(row.created_at, 0);
  need(typeof initialPlanRef.id === 'string' && !!initialPlanRef.id && /^[a-f0-9]{64}$/u.test(initialPlanRef.hash)
    && typeof row.preparation_id === 'string' && !!row.preparation_id && /^[a-f0-9]{64}$/u.test(String(row.manifest_hash)));
  return { jobId, projectId, preparationId: row.preparation_id, manifestHash: String(row.manifest_hash), initialPlanRef, createdAt: Number(row.created_at) };
}
function writer(db: DatabaseSync, projectId: string, jobId: string, known?: { preparation: StructureRevisionPreparation; manifest: StructureRevisionManifest }): StructureRevisionWriter | null {
  const row = db.prepare('SELECT * FROM structure_revision_writers WHERE project_id=? AND job_id=?').get(projectId, jobId);
  if (!row) return null;
  const p = known?.preparation ?? load(db, projectId, String(row.preparation_id)).preparation;
  const manifest = known?.manifest ?? replay(db, p).manifest;
  need(p.id === row.preparation_id && p.projectId === projectId && p.version !== 'structure-revision-preparation-v1'
    && manifest && manifest.outputs.length > 0 && manifest.hash === row.manifest_hash);
  const initialPlanRef = parse<StructureRevisionWriterBinding['initialPlanRef']>(row.initial_plan_ref);
  exact(initialPlanRef, ['id', 'revision', 'hash']); integer(row.created_at, 0);
  const binding: StructureRevisionWriterBinding = { jobId, projectId, preparationId: p.id, manifestHash: manifest.hash,
    initialPlanRef, createdAt: Number(row.created_at) };
  const planRow = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, initialPlanRef.revision);
  need(planRow); const plan = parse<NarrativePlan>(planRow.payload);
  need(plan.id === initialPlanRef.id && hash(plan) === initialPlanRef.hash && plan.id === p.basis.planRef.id
    && plan.revision > p.basis.planRef.revision && plan.createdAgainstCanonRevision === prefixCanon(p)
    && same(plan.creationRef ?? null, targetDesign(p)) && hash({ nodes: plan.nodes, links: plan.links }) === manifest.planHash
    && same(plan.structureRevision, { preparationId: p.id, manifestHash: manifest.hash }));
  const job = db.prepare('SELECT * FROM jobs WHERE id=? AND project_id=?').get(jobId, projectId);
  const revision = db.prepare('SELECT * FROM revision_jobs WHERE job_id=? AND project_id=?').get(jobId, projectId);
  need(job && revision && job.start_chapter === p.startChapter && job.target_chapters === manifest.outputs.length
    && revision.target_chapter === p.startChapter && revision.original_chapter_count === p.basis.chapterCount
    && revision.expected_canon_revision === p.basis.canonRevision && revision.expected_policy_hash === p.basis.policyHash
    && revision.expected_plan_revision === p.basis.planRef.revision && revision.instruction === p.instruction && revision.replacement_text === null);
  const originals = db.prepare('SELECT chapter,candidate_id,canon_revision FROM revision_originals WHERE job_id=? AND project_id=? ORDER BY chapter').all(jobId, projectId);
  need(originals.length === p.basis.originals.length && originals.every((item, i) => item.chapter === p.basis.originals[i]!.chapter
    && item.candidate_id === p.basis.originals[i]!.candidateId && item.canon_revision === p.basis.originals[i]!.canonRevision));
  return { binding, preparation: p, manifest };
}
/** Historical binding only. Its returned host reads never confer a new lease,
 * restored execution right, or proof that a model received editorial sources. */
export function loadStructureRevisionWriter(db: DatabaseSync, projectId: string, jobId: string): StructureRevisionWriter | null {
  transaction(db); return writer(db, projectId, jobId);
}
export function loadStructureRevisionPreparation(db: DatabaseSync, projectId: string, id: string): StructureRevisionPreparation {
  transaction(db); const p = load(db, projectId, id).preparation; replay(db, p); return p;
}
export function loadStructureRevisionPublication(db: DatabaseSync, projectId: string, preparationId: string): StructureRevisionPublication | null {
  transaction(db); return published(db, projectId, preparationId);
}
function writerOutputs(db: DatabaseSync, value: StructureRevisionWriter): StructureRevisionPublicationV2['outputs'] {
  const { binding, preparation: p, manifest } = value;
  const rows = db.prepare('SELECT s.chapter,s.candidate_id,s.canon_revision,c.payload,v.published,v.chapter AS version_chapter,v.canon_revision AS version_canon FROM revision_staged s JOIN candidates c ON c.id=s.candidate_id AND c.project_id=s.project_id JOIN chapter_versions v ON v.candidate_id=s.candidate_id AND v.project_id=s.project_id WHERE s.job_id=? AND s.project_id=? ORDER BY s.chapter')
    .all(binding.jobId, binding.projectId);
  need(rows.length === manifest.outputs.length);
  let previous = prefixCanon(p);
  return rows.map((row, index) => {
    const c = parse<Candidate>(row.payload), chapter = manifest.outputs[index]!.chapter;
    need(row.chapter === chapter && c.chapter === chapter && c.id === row.candidate_id && c.jobId === binding.jobId
      && c.projectId === binding.projectId && c.baseCanonRevision === previous && c.policyHash === p.basis.policyHash && hashText(c.text) === c.textHash
      && row.published === 1 && row.version_chapter === chapter && row.version_canon === row.canon_revision && Number(row.canon_revision) > previous);
    previous = Number(row.canon_revision);
    return { chapter, candidateId: c.id, canonRevision: previous, textHash: c.textHash };
  });
}
function topology(plan: NarrativePlan) {
  return { nodes: plan.nodes.map(node => ({ id: node.id, kind: node.kind, parentId: node.parentId, order: node.order,
    ...(node.kind === 'chapter' ? { chapter: node.chapter } : {}) })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0), links: plan.links };
}

/** Internal host editor only. These synchronous calls must never be registered
 * as model tools: a returned host page cannot establish paid/model delivery. */
export class StructureRevisionPersistence {
  constructor(private readonly db: DatabaseSync, private readonly host: StructureRevisionPersistenceHost) {}
  /** Paid whole-book planning is adopted under its original completion owner. */
  adoptCompletionPlanned(input: StructureRevisionCompletionPreparationInput): StructureRevisionPreparationSummary {
    transaction(this.db);
    const p: StructureRevisionPreparation = { version: 'structure-revision-preparation-v5', authority: 'host-editor-v1',
      id: input.preparationId, projectId: input.projectId, instruction: input.instruction,
      startChapter: input.manifest.proposal.startChapter, basis: structuredClone(input.basis), basisHash: input.basisHash,
      nodeNamespace: input.nodeNamespace, reads: [], completionReads: structuredClone(input.completionReads),
      completionOrigin: structuredClone(input.completionOrigin), manifest: structuredClone(input.manifest) };
    validateCompletionOrigin(this.db, p);
    const prior = this.db.prepare('SELECT payload FROM structure_revision_preparations WHERE project_id=? AND id=?').get(p.projectId, p.id);
    if (prior) { need(same(parse(prior.payload), p)); return this.get(p.projectId, p.id); }
    this.current(p); replay(this.db, p); const now = this.host.now();
    this.db.prepare("INSERT INTO structure_revision_preparations VALUES (?,?,'sealed',?,?,?,?,?)")
      .run(p.id, p.projectId, p.basis.restorationGeneration, now, now, payload(p), hash(p));
    return this.get(p.projectId, p.id);
  }
  /** The material owner admits its paid checkpoint in the same transaction as
   * adoption. JSON catalog reads stay distinct from host raw-prose receipts. */
  adoptMaterialPlanned(input: StructureRevisionMaterialPreparationInput): StructureRevisionPreparationSummary {
    transaction(this.db);
    const p: StructureRevisionPreparation = { version: 'structure-revision-preparation-v4', authority: 'host-editor-v1',
      id: input.preparationId, projectId: input.projectId, instruction: input.instruction,
      startChapter: input.manifest.proposal.startChapter, basis: structuredClone(input.basis), basisHash: input.basisHash,
      nodeNamespace: input.nodeNamespace, reads: [], materialReads: structuredClone(input.materialReads),
      targetDesignRef: structuredClone(input.targetDesignRef), materialOrigin: structuredClone(input.materialOrigin),
      manifest: structuredClone(input.manifest) };
    validateMaterialOrigin(this.db, p);
    const prior = this.db.prepare('SELECT payload FROM structure_revision_preparations WHERE project_id=? AND id=?').get(p.projectId, p.id);
    if (prior) { need(same(parse(prior.payload), p)); return this.get(p.projectId, p.id); }
    this.current(p); replay(this.db, p);
    const now = this.host.now();
    this.db.prepare("INSERT INTO structure_revision_preparations VALUES (?,?,'sealed',?,?,?,?,?)")
      .run(p.id, p.projectId, p.basis.restorationGeneration, now, now, payload(p), hash(p));
    return this.get(p.projectId, p.id);
  }
  /** Admit only the parent's complete paid checkpoint, preserving host-only journal semantics. */
  adoptPlanned(task: StructurePlanTask, checkpoint: StructurePlanCheckpoint, origin: StructureRevisionPlanningOrigin): StructureRevisionPreparationSummary {
    transaction(this.db);
    need(checkpoint.status === 'prepared' && checkpoint.proposal && checkpoint.manifest && checkpoint.hash === origin.checkpointHash
      && task.id === origin.taskId && task.inputHash === origin.inputHash && checkpoint.taskId === task.id && checkpoint.inputHash === task.inputHash);
    const p: StructureRevisionPreparation = { version: 'structure-revision-preparation-v3', authority: 'host-editor-v1', id: task.id,
      projectId: task.projectId, instruction: task.input.instruction, startChapter: checkpoint.proposal.startChapter,
      basis: structuredClone(task.input.basis), basisHash: task.input.basisHash, nodeNamespace: task.input.nodeNamespace,
      reads: structuredClone(checkpoint.reads), manifest: structuredClone(checkpoint.manifest), planningOrigin: structuredClone(origin) };
    need(p.startChapter >= task.input.minimumStartChapter); this.current(p);
    const checked = replay(this.db, p); need(checked.manifest && same(checked.manifest, checkpoint.manifest));
    const prior = this.db.prepare('SELECT payload FROM structure_revision_preparations WHERE project_id=? AND id=?').get(task.projectId, task.id);
    if (prior) { need(same(parse(prior.payload), p)); return this.get(task.projectId, task.id); }
    const now = this.host.now();
    this.db.prepare("INSERT INTO structure_revision_preparations VALUES (?,?,'sealed',?,?,?,?,?)")
      .run(p.id, p.projectId, p.basis.restorationGeneration, now, now, payload(p), hash(p));
    return this.get(p.projectId, p.id);
  }
  private save(p: StructureRevisionPreparation, status: Status): void {
    this.db.prepare('UPDATE structure_revision_preparations SET status=?,updated_at=?,payload=?,hash=? WHERE project_id=? AND id=?')
      .run(status, this.host.now(), payload(p), hash(p), p.projectId, p.id);
  }
  private current(p: StructureRevisionPreparation, execution = true): void {
    if (execution) {
      this.host.assertAvailable(p.projectId);
      if (p.version === 'structure-revision-preparation-v3') {
        // A restored, adopted planner checkpoint keeps its original frozen hash.
        // Fresh execution comes from the current parent, not rewritten source data.
        const owner = this.db.prepare('SELECT input_hash,generation,status FROM structure_plan_tasks WHERE project_id=? AND id=?')
          .get(p.projectId, p.planningOrigin!.taskId);
        need(owner && owner.input_hash === p.planningOrigin!.inputHash && owner.status === 'ready'
          && Number(owner.generation) === this.host.generation(p.projectId), 'STRUCTURE_REVISION_RESTORED');
      } else if (p.version === 'structure-revision-preparation-v4') {
        const owner = this.db.prepare('SELECT header,generation,status FROM material_applications WHERE project_id=? AND id=?')
          .get(p.projectId, p.materialOrigin!.applicationId);
        need(owner && hash(parse(owner.header)) === p.materialOrigin!.headerHash && owner.status === 'running'
          && Number(owner.generation) === this.host.generation(p.projectId), 'STRUCTURE_REVISION_RESTORED');
      } else if (p.version === 'structure-revision-preparation-v5') {
        const owner = this.db.prepare('SELECT settings,generation,status FROM book_completion_tasks WHERE project_id=? AND id=?')
          .get(p.projectId, p.completionOrigin!.completionTaskId);
        need(owner && hash(parse(owner.settings)) === p.completionOrigin!.settingsHash && owner.status === 'running'
          && Number(owner.generation) === this.host.generation(p.projectId), 'STRUCTURE_REVISION_RESTORED');
      } else need(this.host.generation(p.projectId) === p.basis.restorationGeneration, 'STRUCTURE_REVISION_RESTORED');
    }
    const official = this.host.project(p.projectId), plan = this.host.activePlan(p.projectId);
    need(official.canonRevision === p.basis.canonRevision && official.acceptedChapterCount === p.basis.chapterCount
      && official.policyHash === p.basis.policyHash && plan && hash(plan) === p.basis.planRef.hash
      && latestPublication(this.db, p.projectId) === p.basis.publicationId, 'STRUCTURE_REVISION_BASIS_CHANGED');
    const actual = this.db.prepare('SELECT chapter,candidate_id,canon_revision FROM accepted WHERE project_id=? ORDER BY chapter').all(p.projectId);
    need(actual.length === p.basis.originals.length && actual.every((row, index) => row.chapter === p.basis.originals[index]!.chapter
      && row.candidate_id === p.basis.originals[index]!.candidateId && row.canon_revision === p.basis.originals[index]!.canonRevision),
    'STRUCTURE_REVISION_BASIS_CHANGED');
  }
  create(projectId: string, input: { instruction: string; startChapter: number; version?: 'structure-revision-preparation-v2' }): StructureRevisionPreparationSummary {
    transaction(this.db); exact(input, ['instruction', 'startChapter', ...(input.version === undefined ? [] : ['version'])]);
    need(input.version === undefined || input.version === 'structure-revision-preparation-v2'); this.host.assertAvailable(projectId);
    const project = this.host.project(projectId), plan = this.host.activePlan(projectId);
    need(plan, 'STRUCTURE_REVISION_PLAN_REQUIRED');
    need(typeof input.instruction === 'string' && input.instruction.trim() && [...input.instruction].length <= 8000);
    integer(input.startChapter, 1, project.acceptedChapterCount + 1);
    const originals = this.db.prepare('SELECT a.chapter,a.candidate_id,a.canon_revision,c.payload FROM accepted a JOIN candidates c ON c.id=a.candidate_id AND c.project_id=a.project_id WHERE a.project_id=? ORDER BY a.chapter')
      .all(projectId).map(row => { const value = parse<Candidate>(row.payload); return { chapter: Number(row.chapter), candidateId: String(row.candidate_id),
        textHash: value.textHash, canonRevision: Number(row.canon_revision), baseCanonRevision: value.baseCanonRevision, codePoints: [...value.text].length }; });
    const basis: StructureRevisionBasis = { projectId, canonRevision: project.canonRevision, chapterCount: project.acceptedChapterCount,
      policyHash: project.policyHash, designRef: plan.creationRef ?? null, publicationId: latestPublication(this.db, projectId),
      restorationGeneration: this.host.generation(projectId), plan, originals };
    const { plan: _plan, ...frozen } = basis, id = randomUUID(), now = this.host.now();
    const p: StructureRevisionPreparation = { version: input.version ?? 'structure-revision-preparation-v1', authority: 'host-editor-v1', id, projectId,
      instruction: input.instruction, startChapter: input.startChapter,
      basis: { ...frozen, planRef: { id: plan.id, revision: plan.revision, hash: hash(plan) } },
      basisHash: structureRevisionBasisHash(basis), nodeNamespace: `structure-${id}-`, reads: [], manifest: null };
    sourceBasis(this.db, p.basis);
    this.db.prepare('INSERT INTO structure_revision_preparations VALUES (?,?,\'open\',?,?,?,?,?)')
      .run(id, projectId, basis.restorationGeneration, now, now, payload(p), hash(p));
    return this.get(projectId, id);
  }
  get(projectId: string, id: string): StructureRevisionPreparationSummary {
    transaction(this.db); return summary(load(this.db, projectId, id));
  }
  documents(projectId: string, id: string, options: { offset: number; limit: number }) {
    transaction(this.db); exact(options, ['offset', 'limit']); integer(options.offset, 0); integer(options.limit, 1, 100);
    const { preparation: p } = load(this.db, projectId, id), docs = [...documents(sourceBasis(this.db, p.basis), this.db).values()];
    return { authority: 'host-editor-v1' as const, modelDelivery: false as const, preparationId: id,
      total: docs.length, nextOffset: options.offset + options.limit < docs.length ? options.offset + options.limit : null,
      items: docs.slice(options.offset, options.offset + options.limit).map(documentSummary) };
  }
  read(projectId: string, id: string, input: StructureRevisionHostReadQuery): StructureRevisionHostRead {
    transaction(this.db); const { preparation: p, status } = load(this.db, projectId, id); this.current(p);
    need(p.version !== 'structure-revision-preparation-v3' && p.version !== 'structure-revision-preparation-v4' && p.version !== 'structure-revision-preparation-v5', 'STRUCTURE_PLAN_OWNED');
    need(status === 'open', 'STRUCTURE_REVISION_NOT_OPEN'); need(p.reads.length < STRUCTURE_READ_MAX_RECEIPTS, 'STRUCTURE_REVISION_LIMIT');
    query(input); const basis = sourceBasis(this.db, p.basis), doc = documents(basis, this.db).get(input.documentId);
    need(doc, 'STRUCTURE_REVISION_DOCUMENT_NOT_FOUND'); const actual = page(doc, input);
    const receipt: StructureRevisionHostReadReceipt = { ordinal: p.reads.length, query: structuredClone(input), documentHash: doc.hash,
      start: actual.start, end: actual.end, resultHash: hashText(actual.text) };
    p.reads.push(receipt); this.save(p, 'open');
    return { authority: 'host-editor-v1', modelDelivery: false, preparationId: id, receipt, document: documentSummary(doc),
      text: actual.text, nextOffset: actual.end < doc.codePoints ? actual.end : null };
  }
  seal(projectId: string, id: string, proposal: StructureRevisionProposal): StructureRevisionManifest {
    transaction(this.db); const { preparation: p, status } = load(this.db, projectId, id); this.current(p);
    need(p.version !== 'structure-revision-preparation-v3' && p.version !== 'structure-revision-preparation-v4' && p.version !== 'structure-revision-preparation-v5', 'STRUCTURE_PLAN_OWNED');
    need(status === 'open' || status === 'sealed', 'STRUCTURE_REVISION_NOT_OPEN');
    need(!this.db.prepare('SELECT 1 FROM structure_revision_writers WHERE preparation_id=?').get(id), 'STRUCTURE_REVISION_WRITER_EXISTS');
    need(proposal && proposal.startChapter === p.startChapter && Array.isArray(proposal.outputs)
      && (p.version === 'structure-revision-preparation-v2' || proposal.outputs.length === 0), 'STRUCTURE_REVISION_OUTPUT_UNSUPPORTED');
    const checked = replay(this.db, p), manifest = prepareStructureRevision(checked.basis, proposal, checked.authority);
    if (p.manifest) need(same(p.manifest, manifest), 'STRUCTURE_REVISION_CHANGED');
    p.manifest = manifest; this.save(p, 'sealed'); return structuredClone(manifest);
  }
  cancel(projectId: string, id: string): StructureRevisionPreparationSummary {
    transaction(this.db); const loaded = load(this.db, projectId, id);
    need(loaded.preparation.version !== 'structure-revision-preparation-v3' && loaded.preparation.version !== 'structure-revision-preparation-v4' && loaded.preparation.version !== 'structure-revision-preparation-v5', 'STRUCTURE_PLAN_OWNED');
    need(loaded.status !== 'published', 'STRUCTURE_REVISION_ALREADY_PUBLISHED');
    need(!this.db.prepare('SELECT 1 FROM structure_revision_writers WHERE project_id=? AND preparation_id=?').get(projectId, id), 'STRUCTURE_REVISION_WRITER_EXISTS');
    // Cancellation only stops this host request; it grants no restored execution.
    if (loaded.status !== 'cancelled') this.db.prepare("UPDATE structure_revision_preparations SET status='cancelled',updated_at=? WHERE project_id=? AND id=?")
      .run(this.host.now(), projectId, id);
    return this.get(projectId, id);
  }
  startWriter(projectId: string, id: string, manifestHash: string, options: StructureRevisionWriterOptions = {}): { binding: StructureRevisionWriterBinding; replayed: boolean } {
    return this.startWriterInternal(projectId, id, manifestHash, options);
  }
  startPlannedWriter(projectId: string, id: string, manifestHash: string, origin: StructureRevisionPlanningOrigin, options: StructureRevisionWriterOptions = {}) {
    return this.startWriterInternal(projectId, id, manifestHash, options, origin);
  }
  startMaterialWriter(projectId: string, id: string, manifestHash: string, origin: StructureRevisionMaterialOrigin, options: StructureRevisionWriterOptions = {}) {
    return this.startWriterInternal(projectId, id, manifestHash, options, origin);
  }
  startCompletionWriter(projectId: string, id: string, manifestHash: string, origin: StructureRevisionCompletionOrigin, options: StructureRevisionWriterOptions = {}) {
    return this.startWriterInternal(projectId, id, manifestHash, options, origin);
  }
  private startWriterInternal(projectId: string, id: string, manifestHash: string, options: StructureRevisionWriterOptions, origin?: StructureRevisionPlanningOrigin | StructureRevisionMaterialOrigin | StructureRevisionCompletionOrigin): { binding: StructureRevisionWriterBinding; replayed: boolean } {
    transaction(this.db); const loaded = load(this.db, projectId, id), p = loaded.preparation;
    const owner = p.planningOrigin ?? p.materialOrigin ?? p.completionOrigin;
    need(owner ? origin && same(origin, owner) : origin === undefined, 'STRUCTURE_PLAN_OWNED');
    const row = this.db.prepare('SELECT job_id FROM structure_revision_writers WHERE project_id=? AND preparation_id=?').get(projectId, id);
    if (row) {
      const existing = writer(this.db, projectId, String(row.job_id))!; need(existing.binding.manifestHash === manifestHash);
      return { binding: existing.binding, replayed: true };
    }
    need(loaded.status === 'sealed' && p.version !== 'structure-revision-preparation-v1' && p.manifest?.hash === manifestHash, 'STRUCTURE_REVISION_NOT_SEALED');
    this.current(p); const checked = replay(this.db, p), manifest = checked.manifest!;
    need(manifest.outputs.length > 0, 'STRUCTURE_REVISION_OUTPUT_UNSUPPORTED');
    const prepared = prepareStructurePlanOperationGroup(checked.basis.plan, manifest.proposal.patches, checked.authority.planReads,
      { projectId, chapter: p.startChapter, nodeNamespace: p.nodeNamespace, protection: checked.authority.protection,
        limits: checked.authority.limits, minimumPlannedChapters: manifest.finalChapterCount });
    need(hash(prepared.plan) === manifest.planHash);
    const created = this.host.createWriter(projectId, { preparationId: id, manifestHash, instruction: p.instruction, basis: checked.basis,
      startChapter: p.startChapter, prefixCanonRevision: prefixCanon(p), outputCount: manifest.outputs.length, draft: prepared.plan,
      ...(p.version === 'structure-revision-preparation-v4' ? { targetDesignRef: p.targetDesignRef! } : {}) }, options);
    const ref = { id: created.plan.id, revision: created.plan.revision, hash: hash(created.plan) };
    this.db.prepare('INSERT INTO structure_revision_writers VALUES (?,?,?,?,?,?)')
      .run(created.jobId, projectId, id, manifestHash, JSON.stringify(ref), this.host.now());
    const bound = writer(this.db, projectId, created.jobId, { preparation: p, manifest })!;
    return { binding: bound.binding, replayed: false };
  }
  getWriter(projectId: string, jobId: string): StructureRevisionWriter | null {
    transaction(this.db); return writer(this.db, projectId, jobId);
  }
  assertWriterBasis(projectId: string, jobId: string): void {
    transaction(this.db); const bound = writer(this.db, projectId, jobId); need(bound);
    need(load(this.db, projectId, bound.binding.preparationId).status === 'sealed');
    // The Store has already established this writer's current lease and resume
    // rights; its adopted source is allowed to predate restoration.
    this.current(bound.preparation, false);
  }
  markWriterCancelled(projectId: string, jobId: string): void {
    transaction(this.db); const bound = writer(this.db, projectId, jobId); if (!bound) return;
    const job = this.db.prepare('SELECT status FROM jobs WHERE id=? AND project_id=?').get(jobId, projectId);
    const revision = this.db.prepare('SELECT status FROM revision_jobs WHERE job_id=? AND project_id=?').get(jobId, projectId);
    need(job?.status === 'cancelled' && revision?.status === 'discarded');
    this.save(bound.preparation, 'cancelled');
  }
  recordWriterPublication(projectId: string, jobId: string): StructureRevisionPublicationV2 {
    transaction(this.db); const bound = writer(this.db, projectId, jobId); need(bound);
    const { binding, preparation: p, manifest } = bound, prior = published(this.db, projectId, p.id);
    if (prior) { need(prior.version === 'structure-revision-publication-v2' && prior.writerJobId === jobId); return prior; }
    need(load(this.db, projectId, p.id).status === 'sealed' && latestPublication(this.db, projectId) === p.basis.publicationId);
    const revision = this.db.prepare('SELECT status,working_canon_revision FROM revision_jobs WHERE project_id=? AND job_id=?').get(projectId, jobId);
    need(revision?.status === 'published');
    const outputs = writerOutputs(this.db, bound), final = outputs.at(-1)!;
    const project = this.host.project(projectId), plan = this.host.activePlan(projectId);
    need(project.acceptedChapterCount === manifest.finalChapterCount && project.canonRevision === final.canonRevision
      && project.policyHash === p.basis.policyHash && revision.working_canon_revision === final.canonRevision && plan);
    const initial = parse<NarrativePlan>(this.db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, binding.initialPlanRef.revision)!.payload);
    need(plan.id === initial.id && plan.revision >= initial.revision && same(topology(plan), topology(initial))
      && same(plan.creationRef ?? null, targetDesign(p)));
    const runPlan = this.db.prepare('SELECT plan_id,plan_revision FROM narrative_jobs WHERE project_id=? AND job_id=?').get(projectId, jobId);
    need(runPlan?.plan_id === plan.id && runPlan.plan_revision === plan.revision);
    const expected = [...p.basis.originals.filter(item => item.chapter < p.startChapter), ...outputs];
    const accepted = this.db.prepare('SELECT chapter,candidate_id,canon_revision FROM accepted WHERE project_id=? ORDER BY chapter').all(projectId);
    need(accepted.length === expected.length && accepted.every((item, index) => item.chapter === expected[index]!.chapter
      && item.candidate_id === expected[index]!.candidateId && item.canon_revision === expected[index]!.canonRevision));
    const sequence = Number(this.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM structure_revision_publications WHERE project_id=?').get(projectId)!.n);
    const body = { version: 'structure-revision-publication-v2' as const, authority: 'host-editor-v1' as const,
      id: randomUUID(), projectId, preparationId: p.id, sequence, previousPublicationId: p.basis.publicationId,
      basisHash: p.basisHash, manifestHash: manifest.hash, startChapter: p.startChapter, chapterCount: manifest.finalChapterCount,
      canonRevision: final.canonRevision, planRef: { id: plan.id, revision: plan.revision, hash: hash(plan) },
      writerJobId: jobId, initialPlanRef: binding.initialPlanRef, outputs, createdAt: this.host.now() };
    const result: StructureRevisionPublicationV2 = { ...body, hash: hash(body) };
    this.db.prepare('INSERT INTO structure_revision_publications VALUES (?,?,?,?,?,?,?)')
      .run(result.id, projectId, p.id, sequence, payload(result), result.hash, result.createdAt);
    this.save(p, 'published'); return result;
  }
  publishZero(projectId: string, id: string, manifestHash: string): { publication: StructureRevisionPublication; replayed: boolean } {
    return this.publishZeroInternal(projectId, id, manifestHash);
  }
  publishPlannedZero(projectId: string, id: string, manifestHash: string, origin: StructureRevisionPlanningOrigin) {
    return this.publishZeroInternal(projectId, id, manifestHash, origin);
  }
  publishMaterialZero(projectId: string, id: string, manifestHash: string, origin: StructureRevisionMaterialOrigin) {
    return this.publishZeroInternal(projectId, id, manifestHash, origin);
  }
  publishCompletionZero(projectId: string, id: string, manifestHash: string, origin: StructureRevisionCompletionOrigin) {
    return this.publishZeroInternal(projectId, id, manifestHash, origin);
  }
  private publishZeroInternal(projectId: string, id: string, manifestHash: string, origin?: StructureRevisionPlanningOrigin | StructureRevisionMaterialOrigin | StructureRevisionCompletionOrigin): { publication: StructureRevisionPublication; replayed: boolean } {
    transaction(this.db); const loaded = load(this.db, projectId, id), p = loaded.preparation;
    const owner = p.planningOrigin ?? p.materialOrigin ?? p.completionOrigin;
    need(owner ? origin && same(origin, owner) : origin === undefined, 'STRUCTURE_PLAN_OWNED');
    const prior = published(this.db, projectId, id);
    if (prior) { need(loaded.status === 'published' && prior.manifestHash === manifestHash && p.manifest?.hash === manifestHash); return { publication: prior, replayed: true }; }
    need(loaded.status === 'sealed' && p.manifest?.hash === manifestHash, 'STRUCTURE_REVISION_NOT_SEALED'); this.current(p);
    need(!this.db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND status NOT IN ('completed','cancelled')").get(projectId), 'JOB_EXISTS');
    const checked = replay(this.db, p), manifest = checked.manifest!;
    need(manifest.outputs.length === 0, 'STRUCTURE_REVISION_OUTPUT_UNSUPPORTED');
    const prepared = prepareStructurePlanOperationGroup(checked.basis.plan, manifest.proposal.patches, checked.authority.planReads,
      { projectId, chapter: p.startChapter, nodeNamespace: p.nodeNamespace, protection: checked.authority.protection,
        limits: checked.authority.limits, minimumPlannedChapters: manifest.finalChapterCount });
    need(hash(prepared.plan) === manifest.planHash);
    const canonRevision = prefixCanon(p), snapshot = this.db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(projectId, canonRevision);
    need(snapshot); const canon: CanonSnapshot = { revision: canonRevision, entries: parse<CanonEntry[]>(snapshot.entries) };
    // Publication remains in the caller's single transaction. Historical
    // candidates, snapshots, reports, jobs and bills are never rewritten.
    this.db.prepare('DELETE FROM accepted WHERE project_id=? AND chapter>=?').run(projectId, p.startChapter);
    this.db.prepare('UPDATE projects SET chapter_count=?,canon_revision=? WHERE id=?').run(manifest.finalChapterCount, canonRevision, projectId);
    const plan = this.host.publishPlan(projectId, checked.basis.plan, prepared.plan, p.startChapter, canonRevision,
      { preparationId: id, manifestHash }, p.version === 'structure-revision-preparation-v4' ? p.targetDesignRef : undefined);
    this.host.rebuildMemory(projectId, canon);
    const sequence = Number(this.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM structure_revision_publications WHERE project_id=?').get(projectId)!.n);
    const body = { version: 'structure-revision-publication-v1' as const, authority: 'host-editor-v1' as const,
      id: randomUUID(), projectId, preparationId: id, sequence, previousPublicationId: p.basis.publicationId,
      basisHash: p.basisHash, manifestHash, startChapter: p.startChapter, chapterCount: manifest.finalChapterCount,
      canonRevision, planRef: { id: plan.id, revision: plan.revision, hash: hash(plan) }, createdAt: this.host.now() };
    const result: StructureRevisionPublication = { ...body, hash: hash(body) };
    this.db.prepare('INSERT INTO structure_revision_publications VALUES (?,?,?,?,?,?,?)')
      .run(result.id, projectId, id, sequence, payload(result), result.hash, result.createdAt);
    this.save(p, 'published'); return { publication: structuredClone(result), replayed: false };
  }
}

/** Read-only archive replay. Historical source identity/read pages are checked
 * without granting current generation, publication or model execution rights. */
export function validateStructureRevisionArchive(db: DatabaseSync, projectId: string): void {
  transaction(db);
  const ids = db.prepare('SELECT id FROM structure_revision_preparations WHERE project_id=? ORDER BY created_at,id').all(projectId);
  // A paid completion preparation and its execution step are committed in the
  // same transaction. Checking steps -> preparations alone would let a backup
  // retain an orphan writer/publication after deleting the owning transition.
  const completionOwners = (table: 'book_completion_steps' | 'book_completion_anchors') => {
    const result = new Map<string, { row: Record<string, unknown>; payload: BookCompletionStep['payload'] }[]>();
    for (const row of db.prepare(`SELECT * FROM ${table} WHERE project_id=? AND json_extract(payload,'$.repair.version')='book-completion-repair-v3'`).all(projectId)) {
      const body = parse<BookCompletionStep['payload']>(row.payload);
      need(body.repair?.version === 'book-completion-repair-v3');
      const id = body.repair.structure.preparationId, owners = result.get(id) ?? [];
      owners.push({ row, payload: body }); result.set(id, owners);
    }
    return result;
  };
  const completionSteps = completionOwners('book_completion_steps'), completionAnchors = completionOwners('book_completion_anchors');
  // Keep compact commitments only. Full reconstructed pages belong to one
  // preparation replay and must not accumulate across long editing histories.
  const valid = new Map<string, { loaded: Loaded; manifest: StructureRevisionManifest | null }>();
  for (const row of ids) {
    const loaded = load(db, projectId, String(row.id)), checked = replay(db, loaded.preparation);
    valid.set(loaded.preparation.id, { loaded, manifest: checked.manifest });
    const result = published(db, projectId, loaded.preparation.id);
    need((loaded.status === 'published') === (result !== null));
    if (loaded.preparation.version === 'structure-revision-preparation-v5') {
      const p = loaded.preparation, origin = p.completionOrigin!;
      const steps = completionSteps.get(p.id), anchors = completionAnchors.get(p.id);
      need(steps?.length === 1 && anchors?.length === 1, 'BOOK_COMPLETION_HISTORY_MISSING');
      const { row: owner, payload: body } = steps[0]!, anchor = anchors[0]!.row;
      const review = db.prepare('SELECT ordinal FROM book_completion_steps WHERE project_id=? AND id=?').get(projectId, origin.reviewStepId);
      need(same(owner, anchor) && owner.task_id === origin.completionTaskId && review
        && owner.ordinal === Number(review.ordinal) + 1 && owner.id === `${origin.completionTaskId}:${owner.ordinal}`
        && Number(owner.created_at) >= loaded.createdAt && hash(body) === owner.hash
        && body.version === 'book-completion-step-v3' && hash(body.settings) === origin.settingsHash
        && body.repair?.version === 'book-completion-repair-v3'
        && (owner.kind === 'write' || owner.kind === 'publication'), 'BOOK_COMPLETION_HISTORY_MISSING');
      assertBookCompletionStructureExecution(db, projectId, body.repair, String(owner.child_id), owner.kind);
    }
  }
  const writers = new Map<string, StructureRevisionWriter>();
  for (const row of db.prepare('SELECT job_id,preparation_id FROM structure_revision_writers WHERE project_id=?').all(projectId)) {
    const entry = valid.get(String(row.preparation_id)); need(entry?.manifest);
    const bound = writer(db, projectId, String(row.job_id), { preparation: entry.loaded.preparation, manifest: entry.manifest });
    need(bound && bound.binding.createdAt >= entry.loaded.createdAt && entry.loaded.status !== 'open');
    const job = db.prepare('SELECT status FROM jobs WHERE id=? AND project_id=?').get(bound.binding.jobId, projectId);
    const revision = db.prepare('SELECT status FROM revision_jobs WHERE job_id=? AND project_id=?').get(bound.binding.jobId, projectId);
    if (entry.loaded.status === 'cancelled') need(job?.status === 'cancelled' && revision?.status === 'discarded');
    if (entry.loaded.status === 'published') need(job?.status === 'completed' && revision?.status === 'published');
    if (entry.loaded.status === 'sealed') need(job?.status !== 'completed' && job?.status !== 'cancelled' && revision?.status === 'staging');
    writers.set(bound.preparation.id, bound);
  }
  let previous: string | null = null, sequence = 0;
  for (const row of db.prepare('SELECT preparation_id FROM structure_revision_publications WHERE project_id=? ORDER BY sequence').all(projectId)) {
    const result = published(db, projectId, String(row.preparation_id))!, entry = valid.get(result.preparationId);
    need(entry); const { loaded: { preparation: p, createdAt }, manifest } = entry;
    need(manifest && result.sequence === ++sequence && result.previousPublicationId === previous
      && p.basis.publicationId === previous && result.basisHash === p.basisHash && result.manifestHash === manifest.hash
      && result.startChapter === p.startChapter && result.chapterCount === manifest.finalChapterCount && result.createdAt >= createdAt
      && result.planRef.revision > p.basis.planRef.revision);
    const planRow = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, result.planRef.revision);
    need(planRow); const plan = parse<NarrativePlan>(planRow.payload);
    need(plan.id === result.planRef.id && hash(plan) === result.planRef.hash && same(plan.creationRef ?? null, targetDesign(p)));
    if (result.version === 'structure-revision-publication-v1') {
      need(manifest.outputs.length === 0 && !writers.has(p.id) && result.canonRevision === prefixCanon(p)
        && plan.createdAgainstCanonRevision === result.canonRevision && hash({ nodes: plan.nodes, links: plan.links }) === manifest.planHash
        && same(plan.structureRevision, { preparationId: p.id, manifestHash: manifest.hash }));
    } else {
      const bound = writers.get(p.id); need(bound && result.writerJobId === bound.binding.jobId
        && same(result.initialPlanRef, bound.binding.initialPlanRef) && result.createdAt >= bound.binding.createdAt);
      const outputs = writerOutputs(db, bound);
      need(same(result.outputs, outputs) && result.canonRevision === outputs.at(-1)!.canonRevision);
      const initial = parse<NarrativePlan>(db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?')
        .get(projectId, bound.binding.initialPlanRef.revision)!.payload);
      need(plan.id === initial.id && plan.revision >= initial.revision && same(topology(plan), topology(initial))
        && plan.createdAgainstCanonRevision >= prefixCanon(p) && plan.createdAgainstCanonRevision <= result.canonRevision);
      const run = db.prepare('SELECT plan_id,plan_revision FROM narrative_jobs WHERE project_id=? AND job_id=?').get(projectId, result.writerJobId);
      const revision = db.prepare('SELECT working_canon_revision FROM revision_jobs WHERE project_id=? AND job_id=?').get(projectId, result.writerJobId);
      need(run?.plan_id === plan.id && run.plan_revision === plan.revision && revision?.working_canon_revision === result.canonRevision);
    }
    previous = result.id;
  }
  // Optional host origin labels may be retained by later plans. A label alone
  // is not successor authority; the exact initial plan was verified above.
  for (const row of db.prepare('SELECT payload FROM narrative_plans WHERE project_id=?').all(projectId)) {
    const plan = parse<NarrativePlan>(row.payload); if (!plan.structureRevision) continue;
    const ref = plan.structureRevision, entry = valid.get(ref.preparationId);
    const origin = writers.get(ref.preparationId)?.binding.initialPlanRef
      ?? (entry ? published(db, projectId, ref.preparationId)?.planRef : null);
    need(entry && origin && entry.loaded.status !== 'open' && entry.manifest?.hash === ref.manifestHash
      && plan.id === origin.id && plan.revision >= origin.revision);
  }
}
export { sourceBasis as loadStructureRevisionFrozenBasis, documents as structureRevisionDocuments,
  page as readStructureRevisionPage, replay as replayStructureRevisionPreparation,
  LIMITS as STRUCTURE_REVISION_LIMITS };
