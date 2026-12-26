import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText } from '../core/domain.js';
import type { CanonEntry, Candidate } from '../core/types.js';
import { stable, terms } from '../canon/search.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import type { PlanPatchAuthority } from '../narrative/plan-patch.js';
import type { PlanNode, PlanLink } from '../narrative/types.js';
import { TemporalPersistence } from '../temporal/persistence.js';
import type { TemporalInterpretation } from '../temporal/types.js';
import { NetworkPersistence } from '../network/persistence.js';
import type { NetworkRecord } from '../network/types.js';
import { bookSourceReviewImage } from '../book-closure/source-review-image.js';
import { reopenMaterialApplicationPlanningSource } from './material-application-plan-source.js';
import type { MaterialApplicationPlanningSource } from './material-application-plan-source.js';
import type { MaterialPlanCatalogPage, MaterialPlanDocument, MaterialPlanDocumentCategory, MaterialPlanReadQuery } from './material-application-plan-workflow-types.js';
import { loadMaterialApplicationSource } from './material-application-persistence.js';
import type { StructureRevisionBasis } from '../narrative/structure-revision-types.js';

export interface MaterialApplicationPlanCatalog {
  source: MaterialApplicationPlanningSource; documents: Map<string, MaterialPlanDocument>; mandatory: string[]; targetIds: string[];
  structureBasis?: StructureRevisionBasis; originals?: Map<string, Candidate>;
}
export function materialPlanDocument(category: MaterialPlanDocumentCategory, label: string, value: unknown,
  visual?: MaterialPlanDocument['visual']): MaterialPlanDocument {
  const text = stable(value), digest = hash(value);
  return { id: `${category}:${digest}`, category, label: [...label].slice(0, 160).join(''), hash: hashText(text), text,
    value: structuredClone(value), ...(visual ? { visual: structuredClone(visual) } : {}) };
}
/** Host-only complete originals, opened in the same snapshot as sealed impact.
 * Prefix facts are isolated from old suffix prose, which is editorial reference. */
export function openMaterialApplicationPlanCatalog(db: DatabaseSync, projectId: string, applicationId: string): MaterialApplicationPlanCatalog {
  return buildMaterialApplicationPlanCatalog(db, reopenMaterialApplicationPlanningSource(db, projectId, applicationId));
}
/** One caller-owned transaction only. Both the receipt replay and its workflow
 * catalog consume the same fully reopened originals; no caller-supplied source
 * can substitute for that replay. Discard this reader at the transaction end. */
export function createMaterialApplicationPlanCatalogReader(db: DatabaseSync) {
  const sources = new Map<string, MaterialApplicationPlanningSource>();
  const source = (projectId: string, applicationId: string): MaterialApplicationPlanningSource => {
    if (!db.isTransaction) throw new DomainError('MATERIAL_APPLICATION_TRANSACTION_REQUIRED', 'Historical source replay requires one caller-owned snapshot.');
    const key = JSON.stringify([projectId, applicationId]);
    let value = sources.get(key);
    if (!value) { value = reopenMaterialApplicationPlanningSource(db, projectId, applicationId); sources.set(key, value); }
    return value;
  };
  return { source, catalog: (projectId: string, applicationId: string) => buildMaterialApplicationPlanCatalog(db, source(projectId, applicationId)) };
}
function buildMaterialApplicationPlanCatalog(db: DatabaseSync, source: MaterialApplicationPlanningSource): MaterialApplicationPlanCatalog {
  const app = source.application, projectId = app.projectId;
  const documents = new Map<string, MaterialPlanDocument>();
  const add = (doc: MaterialPlanDocument) => { documents.set(doc.id, doc); return doc.id; };
  const mandatory = [
    add(materialPlanDocument('design', '作者原始变更请求与允许范围', { intent: app.intent, changeSet: app.changeSet, scope: app.scope, protection: app.protection })),
    add(materialPlanDocument('design', '完整新候选设计', app.design)),
    add(materialPlanDocument('design', '原完整设计', app.parentDesign)),
  ];
  for (const node of app.sourcePlan?.nodes ?? []) add(materialPlanDocument('plan-node', `${node.kind} ${node.title}`, node));
  for (const link of app.sourcePlan?.links ?? []) add(materialPlanDocument('plan-link', `${link.from} → ${link.to}`, link));
  for (const item of app.inventory.items) add(materialPlanDocument('material', item.label, item, bookSourceReviewImage(item)));
  const prefix = app.planRequest.basis.prefixCanonRevision;
  // load validates the actual prefix ancestry and active memory bindings first.
  const temporal = new TemporalPersistence(db).load(projectId, prefix);
  const row = db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(projectId, prefix);
  if (!row) throw new DomainError('MATERIAL_PLAN_PREFIX_MISSING', 'The fixed planning prefix is unavailable.');
  for (const entry of JSON.parse(String(row.entries)) as CanonEntry[]) add(materialPlanDocument('memory', `${entry.subject} ${entry.id}`, entry));
  const assertions = new Map(temporal.assertions.map(item => [item.interpretationHash, item]));
  for (const chapter of app.reading?.chapters ?? []) if (chapter.canonRevision <= prefix) {
    for (const row of db.prepare('SELECT payload FROM temporal_interpretations WHERE project_id=? AND canon_revision=? ORDER BY assertion_id').all(projectId, chapter.canonRevision)) {
      const item = JSON.parse(String(row.payload)) as TemporalInterpretation; assertions.set(item.interpretationHash, item);
    }
  }
  for (const item of assertions.values()) add(materialPlanDocument('assertion', `${item.assertionId} v${item.interpretationVersion}`, item));
  for (const record of new NetworkPersistence(db).load(projectId, prefix).records)
    add(materialPlanDocument('network', `${record.content.kind} ${record.id}`, record));
  const originals = new Map<string, Candidate>();
  for (const identity of app.reading?.chapters ?? []) {
    const row = db.prepare('SELECT payload FROM candidates WHERE project_id=? AND id=?').get(projectId, identity.candidateId);
    const value = row ? JSON.parse(String(row.payload)) as Candidate : null;
    if (!value || value.id !== identity.candidateId || value.projectId !== projectId || value.chapter !== identity.chapter
      || value.textHash !== identity.textHash || hashText(value.text) !== identity.textHash)
      throw new DomainError('MATERIAL_PLAN_PROSE_CHANGED', 'The exact source manuscript is unavailable.');
    originals.set(value.id, value);
    add(materialPlanDocument('manuscript', `第${identity.chapter}章${identity.canonRevision > prefix ? '（旧后缀编辑参考）' : '（固定前缀）'}`,
      { chapter: identity.chapter, candidateId: identity.candidateId, canonRevision: identity.canonRevision, textHash: identity.textHash,
        prefixFactAuthority: identity.canonRevision <= prefix, text: value.text }));
  }
  const targetIds = (source.targets?.targets ?? []).map(target => add(materialPlanDocument('target',
    target.identity.kind === 'issue' && target.value ? target.value.title : '待处置影响目标', target,
    'visualRequirement' in target ? target.visualRequirement?.image : undefined)));
  const binding = loadMaterialApplicationSource(db, projectId, source.evidence.applicationId);
  if (binding.version === 'material-application-source-v2' && binding.scope.kind === 'rewrite-from' && binding.chapterCount > 0) {
    if (!app.sourcePlan || !app.reading || binding.applicationHash !== app.hash)
      throw new DomainError('MATERIAL_PLAN_PROSE_CHANGED', 'Structural planning needs its exact frozen source.');
    const structureBasis: StructureRevisionBasis = { projectId, canonRevision: binding.canonRevision, chapterCount: binding.chapterCount,
      policyHash: binding.policyHash, designRef: app.sourcePlan.creationRef ?? null, publicationId: binding.publicationId,
      restorationGeneration: binding.restorationGeneration, plan: structuredClone(app.sourcePlan),
      originals: app.reading.chapters.map(identity => { const original = originals.get(identity.candidateId)!; return {
        chapter: identity.chapter, candidateId: identity.candidateId, canonRevision: identity.canonRevision,
        textHash: identity.textHash, baseCanonRevision: original.baseCanonRevision, codePoints: [...original.text].length }; }) };
    return { source, documents, mandatory, targetIds, structureBasis, originals };
  }
  return { source, documents, mandatory, targetIds };
}
export function materialPlanCatalogPage(documents: Map<string, MaterialPlanDocument>, query: Extract<MaterialPlanReadQuery, { kind: 'catalog' }>): MaterialPlanCatalogPage {
  const needles = query.text ? terms(query.text) : [];
  const matches = [...documents.values()].filter(doc => (!query.category || doc.category === query.category)
    && (!needles.length || needles.every(term => `${doc.label}\n${doc.text}`.toLowerCase().includes(term))))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const chosen = matches.slice(query.offset, query.offset + 12);
  return { query: structuredClone(query), total: matches.length, nextOffset: query.offset + chosen.length < matches.length ? query.offset + chosen.length : null,
    items: chosen.map(({ id, category, label, hash, text }) => ({ id, category, label, hash, codePoints: [...text].length })) };
}
/** Complete delivered documents only. IDs, search summaries and partial pages
 * cannot enter the authority passed to the existing patch validator. */
export function materialPlanReadAuthority(documents: Map<string, MaterialPlanDocument>, complete: Set<string>): PlanPatchAuthority {
  const read = [...documents.values()].filter(doc => complete.has(doc.id));
  return { nodes: read.filter(doc => doc.category === 'plan-node').map(doc => doc.value as PlanNode),
    links: read.filter(doc => doc.category === 'plan-link').map(doc => doc.value as PlanLink),
    entries: read.filter(doc => doc.category === 'memory').map(doc => doc.value as CanonEntry),
    assertions: read.filter(doc => doc.category === 'assertion').map(doc => doc.value as TemporalInterpretation),
    networkRecords: read.filter(doc => doc.category === 'network').map(doc => doc.value as NetworkRecord), windows: [] };
}
