import type { DatabaseSync } from 'node:sqlite';
import { hashText } from '../core/domain.js';
import type { Candidate, Project } from '../core/types.js';
import { stable } from '../canon/search.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { loadCreativeDesign } from '../creation/persistence.js';
import { isUpdatedCreationDesignRef } from '../creation/design-ref.js';
import { loadMaterialUpdateDesignEvidence } from '../creation/material-update-design.js';
import { planningProtectionForPrefix } from '../narrative/future-planning-protection.js';
import { loadStructureRevisionFrozenBasis, structureRevisionDocuments, readStructureRevisionPage } from '../narrative/structure-revision-persistence.js';
import { structureRevisionBasisHash } from '../narrative/structure-revision.js';
import type { StructureRevisionAuthority, StructureRevisionBasis } from '../narrative/structure-revision-types.js';
import type { StructureRevisionFrozenBasis } from '../narrative/structure-revision-persistence-types.js';
import type { PlanNode, PlanLink } from '../narrative/types.js';
import type { BookReviewBasis } from './task-types.js';
import type { BookReadingIdentity } from './reading-types.js';
import type { BookRepairTargetSource, CompiledBookRepairTargetUniverse } from './repair-target-types.js';
import { compileBookRepairTargetUniverse } from './repair-target-domain.js';
import { BOOK_STRUCTURE_REPAIR_LIMITS as LIMIT, BOOK_STRUCTURE_REVISION_LIMITS, structureRepairNeed as need, structureRepairExact as exact } from './structure-repair-planning-domain.js';
import type { BookStructureRepairDocument, BookStructureRepairPage, BookStructureRepairRead, BookStructureRepairPlanningScope } from './structure-repair-planning-types.js';
import type { BookSourceReviewImage } from './source-review-types.js';

const parse = <T>(v: unknown): T => JSON.parse(String(v)) as T;
export interface StructureRepairCatalogDocument extends BookStructureRepairDocument { text(): string; value?: unknown; visual?: BookSourceReviewImage }
export interface BookStructureRepairCatalog {
  basis: StructureRevisionBasis; frozen: StructureRevisionFrozenBasis; source: BookStructureRepairPlanningScope['source']; startChapter: number;
  documents: Map<string, StructureRepairCatalogDocument>; targets: CompiledBookRepairTargetUniverse; workSources: BookRepairTargetSource[];
  authority(reads: readonly BookStructureRepairRead[]): StructureRevisionAuthority;
}
export function structureRepairDocument(id: string, kind: BookStructureRepairDocument['kind'], label: string, value: unknown,
  visual?: BookSourceReviewImage): StructureRepairCatalogDocument {
  const text=stable(value);return {id,kind,label,hash:hashText(text),codePoints:[...text].length,text:()=>text,value,...(visual?{visual:structuredClone(visual)}:{})};
}
export function structureRepairPage(doc: StructureRepairCatalogDocument, start: number): BookStructureRepairPage {
  const page=readStructureRevisionPage(doc as Parameters<typeof readStructureRevisionPage>[0],{documentId:doc.id,offset:start,limit:LIMIT.pageCodePoints});
  const {id,kind,label,hash,codePoints}=doc;return {id,kind,label,hash,codePoints,...page};
}
export function structureRepairReadComplete(doc: BookStructureRepairDocument, reads: readonly BookStructureRepairRead[]): boolean {
  let end=0;for(const r of reads.filter(r=>r.id===doc.id&&r.hash===doc.hash).sort((a,b)=>a.start-b.start)){if(r.start>end)break;end=Math.max(end,r.end);}return end===doc.codePoints;
}
/** Source-only reconstruction. Never loads a completion child or its repair
 * adoption, so later publication cannot recursively become ancestor authority. */
export function openBookStructureRepairCatalog(db: DatabaseSync, projectId: string, taskId: string, runId: string,
  targets: CompiledBookRepairTargetUniverse, workSources: BookRepairTargetSource[], startChapter: number,
  anchor?: BookStructureRepairPlanningScope['source']): BookStructureRepairCatalog {
  const task=db.prepare('SELECT * FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId,taskId);need(task);
  const review=parse<BookReviewBasis>(task.basis);need(review.version!=='book-review-basis-v3'&&review.planRef&&review.projectId===projectId&&review.basisHash===task.basis_hash);
  need(hash(compileBookRepairTargetUniverse(targets.commitment.basis,workSources))===hash(targets));
  const sourceRows=db.prepare('SELECT * FROM book_review_sources WHERE task_id=? ORDER BY ordinal').all(taskId);
  const originals=sourceRows.map((row,index)=>{const s=parse<BookReadingIdentity>(row.payload);need(row.project_id===projectId&&row.ordinal===index&&row.hash===hash(s)&&row.candidate_id===s.candidateId&&s.chapter===index+1);
    const c=db.prepare('SELECT payload FROM candidates WHERE id=? AND project_id=?').get(s.candidateId,projectId);need(c);const candidate=parse<Candidate>(c.payload);
    need(candidate.id===s.candidateId&&candidate.textHash===s.textHash&&hashText(candidate.text)===s.textHash&&[...candidate.text].length===s.codePoints);
    return {chapter:s.chapter,candidateId:s.candidateId,textHash:s.textHash,canonRevision:s.canonRevision,baseCanonRevision:candidate.baseCanonRevision,codePoints:s.codePoints};});
  need(originals.length===review.sourceCount&&hash(originals.map(({chapter,candidateId,canonRevision,textHash})=>({chapter,candidateId,canonRevision,textHash})))===review.reading.identityHash);
  // Publication timestamps can coincide with the review, especially after a
  // restore. Frozen monotonically versioned plan/canon identities determine
  // the ancestor; a later publication must never rewrite this old source.
  const lastPublication=db.prepare("SELECT id FROM structure_revision_publications WHERE project_id=? AND json_extract(payload,'$.planRef.revision')<=? AND json_extract(payload,'$.canonRevision')<=? ORDER BY sequence DESC LIMIT 1")
    .get(projectId,review.planRef.revision,review.canonRevision);
  const publicationId=lastPublication?String(lastPublication.id):null;
  const frozen:StructureRevisionFrozenBasis={projectId,canonRevision:review.canonRevision,chapterCount:review.sourceCount,policyHash:review.policyHash,designRef:review.designRef,
    publicationId,restorationGeneration:anchor?.restorationGeneration??Number(task.generation),planRef:review.planRef,originals};
  const basis=loadStructureRevisionFrozenBasis(db,frozen),nodeNamespace=`book-repair-${hash({projectId,runId}).slice(0,24)}-`;
  const source={structureBasisHash:structureRevisionBasisHash(basis),publicationId,restorationGeneration:frozen.restorationGeneration,nodeNamespace};
  if(anchor)need(hash(anchor)===hash(source),'BOOK_REPAIR_PLANNING_SOURCE_CHANGED');
  const documents:Map<string,StructureRepairCatalogDocument>=new Map([...structureRevisionDocuments(basis,db)].map(([id,doc])=>[id,doc]));
  const p=db.prepare('SELECT * FROM projects WHERE id=?').get(projectId),policy=db.prepare('SELECT payload FROM policy_versions WHERE project_id=? AND hash=?').get(projectId,basis.policyHash);need(p&&policy);
  const project:Project={id:projectId,title:String(p.title),brief:String(p.brief),genres:parse(p.genres),canonRevision:basis.canonRevision,acceptedChapterCount:basis.chapterCount,policy:parse(policy.payload),policyHash:basis.policyHash};
  if(basis.designRef)documents.set('design',structureRepairDocument('design','design','冻结作者设计',isUpdatedCreationDesignRef(basis.designRef)
    ?loadMaterialUpdateDesignEvidence(db,project,basis.designRef).design:loadCreativeDesign(db,project,basis.designRef)));
  targets.targets.forEach((target,index)=>documents.set(`target:${index}`,structureRepairDocument(`target:${index}`,'target',`完整修复目标 ${index+1}`,target,'visualRequirement' in target?target.visualRequirement?.image:undefined)));
  const protection=planningProtectionForPrefix(db,projectId,originals[startChapter-2]?.canonRevision??0,basis.plan);
  const authority=(reads:readonly BookStructureRepairRead[]):StructureRevisionAuthority=>{
    need(Array.isArray(reads)&&reads.length<=LIMIT.reads);const sourceReads:StructureRevisionAuthority['sourceReads']=[];
    for(const read of reads){exact(read,['id','hash','start','end','textHash']);const r=read as unknown as BookStructureRepairRead;const doc=documents.get(r.id);need(doc&&r.hash===doc.hash);const page=structureRepairPage(doc,r.start);need(page.end===r.end&&hashText(page.text)===r.textHash);
      if(doc.kind==='source')sourceReads.push({revisionId:doc.id.slice(7),textHash:doc.hash,start:r.start,end:r.end,quote:page.text});}
    const complete=[...documents.values()].filter(d=>structureRepairReadComplete(d,reads));
    return {nodeNamespace,limits:{...BOOK_STRUCTURE_REVISION_LIMITS},protection:structuredClone(protection),planReads:{nodes:complete.filter(d=>d.kind==='plan-node').map(d=>structuredClone(d.value) as PlanNode),links:complete.filter(d=>d.kind==='plan-link').map(d=>structuredClone(d.value) as PlanLink),entries:[],assertions:[],networkRecords:[],windows:[]},sourceReads,targetDesignRef:structuredClone(basis.designRef),
      resolveOriginal:id=>{const o=originals.find(x=>x.candidateId===id);if(!o)return undefined;const row=db.prepare('SELECT payload FROM candidates WHERE id=? AND project_id=?').get(id,projectId);need(row);const c=parse<Candidate>(row.payload);need(c.id===id&&c.projectId===projectId&&c.chapter===o.chapter&&c.baseCanonRevision===o.baseCanonRevision&&c.textHash===o.textHash&&hashText(c.text)===o.textHash);return c;}};
  };
  return {basis,frozen,source,startChapter,documents,targets,workSources,authority};
}
