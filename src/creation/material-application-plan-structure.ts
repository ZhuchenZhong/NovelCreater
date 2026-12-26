import { DomainError, hashText } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { structureRevisionBasisHash } from '../narrative/structure-revision.js';
import type { StructureRevisionAuthority, StructureRevisionBasis, StructureRevisionLimits } from '../narrative/structure-revision-types.js';
import type { StructureRevisionFrozenBasis } from '../narrative/structure-revision-persistence-types.js';
import { materialPlanReadAuthority } from './material-application-plan-catalog.js';
import type { MaterialApplicationPlanCatalog } from './material-application-plan-catalog.js';
import type { MaterialPlanStructureRead } from './material-application-plan-workflow-types.js';

export const MATERIAL_PLAN_STRUCTURE_LIMITS: StructureRevisionLimits = Object.freeze({ maxChangedNodes: 96, maxChangedLinks: 128,
  maxAffectedChapters: 24, maxPatchBatches: 10000, maxOutputChapters: 10000, maxSourceRanges: 10000,
  maxManifestCodePoints: 1000000, maxManifestBytes: 2 * 1024 * 1024 });
function need(value: unknown): asserts value {
  if (!value) throw new DomainError('MATERIAL_APPLICATION_PLAN_STRUCTURE_CHANGED', 'Structural material changes require their exact source and complete paid document reads.');
}
export function freezeMaterialPlanStructureBasis(basis: StructureRevisionBasis): StructureRevisionFrozenBasis {
  structureRevisionBasisHash(basis);
  const { plan, ...body } = structuredClone(basis);
  return { ...body, planRef: { id: plan.id, revision: plan.revision, hash: hash(plan) } };
}
/** The caller must reconstruct reads from the actual paid workflow. This
 * projection checks content, not request ownership, payment or delivery. */
export function materialPlanStructureAuthority(catalog: MaterialApplicationPlanCatalog, reads: readonly MaterialPlanStructureRead[]): {
  basis: StructureRevisionBasis; authority: StructureRevisionAuthority;
} {
  const basis = catalog.structureBasis, app = catalog.source.application;
  need(basis && catalog.originals && app.sourcePlan && app.scope.kind === 'rewrite-from');
  structureRevisionBasisHash(basis);
  need(hash(basis.plan) === hash(app.sourcePlan) && hash(basis.designRef) === hash(app.sourcePlan.creationRef ?? null));
  need(Array.isArray(reads)); const complete = new Set<string>();
  for (const read of reads) {
    need(read && typeof read === 'object' && Object.keys(read).sort().join() === 'hash,id' && !complete.has(read.id));
    const doc = catalog.documents.get(read.id); need(doc && doc.hash === read.hash && hashText(doc.text) === read.hash);
    complete.add(read.id);
  }
  const authority: StructureRevisionAuthority = { nodeNamespace: app.planRequest.nodeNamespace,
    limits: { ...MATERIAL_PLAN_STRUCTURE_LIMITS }, protection: structuredClone(app.protection),
    planReads: materialPlanReadAuthority(catalog.documents, complete), sourceReads: [], targetDesignRef: structuredClone(app.creationRef),
    resolveOriginal: id => { const original = catalog.originals!.get(id); return original ? structuredClone(original) : undefined; } };
  for (const doc of catalog.documents.values()) if (doc.category === 'manuscript' && complete.has(doc.id)) {
    const value = doc.value as { candidateId: string; textHash: string; text: string; chapter: number; canonRevision: number };
    const original = basis.originals.find(item => item.candidateId === value.candidateId), candidate = catalog.originals.get(value.candidateId);
    need(original && candidate && original.chapter === value.chapter && original.canonRevision === value.canonRevision
      && original.textHash === value.textHash && candidate.text === value.text && hashText(value.text) === value.textHash);
    // The complete JSON document contains these exact decoded source bytes.
    // JSON page offsets are never reinterpreted as manuscript code-point offsets.
    authority.sourceReads.push({ revisionId: value.candidateId, textHash: value.textHash, start: 0,
      end: original.codePoints, quote: value.text });
  }
  return { basis: structuredClone(basis), authority };
}
