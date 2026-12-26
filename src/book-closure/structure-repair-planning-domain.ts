import { DomainError, hashText } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { validatePlanPatchOperationBounds } from '../narrative/plan-patch.js';
import { validateBookRepairTargetCommitment } from './repair-target-domain.js';
import { validateBookSourceReviewImage } from './source-review-image.js';
import type { BookStructureRepairPlanningInput, BookStructureRepairPlanningSubmission, BookStructureRepairQuery } from './structure-repair-planning-types.js';

export const BOOK_STRUCTURE_REPAIR_LIMITS = Object.freeze({ pageCodePoints: 8000, catalogItems: 24, reads: 20000,
  targetOutputs: 10000, targetDeletedSources: 100000, targetAssignmentBytes: 2 * 1024 * 1024, totalAssignmentBytes: 16 * 1024 * 1024 });
export const BOOK_STRUCTURE_REVISION_LIMITS = Object.freeze({ maxChangedNodes: 96, maxChangedLinks: 128, maxAffectedChapters: 50, maxPatchBatches: 10000,
  maxOutputChapters: 10000, maxSourceRanges: 10000, maxManifestCodePoints: 1000000, maxManifestBytes: 2097152 });
export function structureRepairNeed(value: unknown, code = 'BOOK_REPAIR_PLANNING_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Structural repair requires its frozen source, actual adopted pages, complete target assignments and deletion verification.');
}
const need: typeof structureRepairNeed = structureRepairNeed;
export function structureRepairExact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  need(value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
  need(required.every(k => Object.hasOwn(value, k)) && Object.keys(value).every(k => required.includes(k) || optional.includes(k)));
}
export function structureRepairJson(value: unknown, active = new Set<object>()): void {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') { need(!/[\u0000\ud800-\udfff]/u.test(value)); return; }
  if (typeof value === 'number') { need(Number.isFinite(value) && !Object.is(value, -0)); return; }
  need(value && typeof value === 'object' && !active.has(value) && active.size < 24); active.add(value);
  const props = Object.getOwnPropertyDescriptors(value); need(Reflect.ownKeys(value).every(k => typeof k === 'string'));
  if (Array.isArray(value)) { need(Object.getPrototypeOf(value) === Array.prototype && Object.keys(props).length === value.length + 1);
    for (let i = 0; i < value.length; i++) { const p = props[String(i)]; need(p && p.enumerable && Object.hasOwn(p, 'value')); structureRepairJson(p.value, active); }
  } else { need([Object.prototype, null].includes(Object.getPrototypeOf(value))); for (const p of Object.values(props)) { need(p.enumerable && Object.hasOwn(p, 'value')); structureRepairJson(p.value, active); } }
  active.delete(value);
}
const exact: typeof structureRepairExact = structureRepairExact;
const number = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) => need(Number.isSafeInteger(v) && Number(v) >= min && Number(v) <= max);
const text = (v: unknown, max = 4000) => need(typeof v === 'string' && v.trim() && [...v].length <= max);
const digest = (v: unknown) => need(typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v));
const kinds = ['source', 'plan-node', 'plan-link', 'design', 'target', 'proposal', 'verification'];
function query(v: unknown): asserts v is BookStructureRepairQuery {
  need(v && typeof v === 'object'); const q = v as BookStructureRepairQuery;
  if (q.kind === 'catalog') { exact(q, ['kind', 'offset'], ['category']); number(q.offset); need(q.category === undefined || kinds.includes(q.category)); }
  else { exact(q, ['kind', 'id', 'start']); need(q.kind === 'document'); text(q.id, 1024); number(q.start); }
}
function document(v: unknown): void { exact(v, ['id','kind','label','hash','codePoints']); text(v.id,1024); text(v.label,2000); digest(v.hash); number(v.codePoints,1); need(kinds.includes(String(v.kind))); }
export function validateBookStructureRepairPlanningInput(value: unknown): asserts value is BookStructureRepairPlanningInput {
  structureRepairJson(value); const serialized = JSON.stringify(value); need([...serialized].length <= 60000 && Buffer.byteLength(serialized) <= 120000, 'BOOK_REVIEW_INPUT_LIMIT');
  exact(value, ['scopeId','scopeHash','scope']); text(value.scopeId,200); digest(value.scopeHash);
  const s = value.scope; exact(s, ['version','purpose','taskId','runId','basisHash','finalResultId','finalResultHash','chapterCount','action','targetSet','source','phase','page','catalog','targetIndex','verificationId','progress','previous'], ['visual']);
  need(s.version === 'book-repair-planning-scope-v2' && s.purpose === 'book-repair-plan');
  for (const k of ['taskId','runId','finalResultId']) text(s[k],200); digest(s.basisHash); digest(s.finalResultHash); number(s.chapterCount,1,100000);
  exact(s.action,['kind','startChapter']); need(s.action.kind === 'structure'); number(s.action.startChapter,1,Number(s.chapterCount));
  validateBookRepairTargetCommitment(s.targetSet); need(s.targetSet.basis.taskId === s.taskId && s.targetSet.basis.runId === s.runId && s.targetSet.basis.basisHash === s.basisHash);
  exact(s.source,['structureBasisHash','publicationId','restorationGeneration','nodeNamespace']); digest(s.source.structureBasisHash); number(s.source.restorationGeneration); text(s.source.nodeNamespace,100); if(s.source.publicationId !== null) text(s.source.publicationId,200);
  need(['proposal','targets','verification','finish'].includes(String(s.phase)));
  if(s.page !== null){ exact(s.page,['id','kind','label','hash','codePoints','start','end','text']); const {start,end,text:body,...metadata}=s.page; document(metadata);number(start);number(end,Number(start)+1,Number(metadata.codePoints));need(typeof body==='string'&&[...body].length===Number(end)-Number(start)&&[...body].length<=8000); }
  if(s.catalog !== null){exact(s.catalog,['query','items','total','nextOffset']);query(s.catalog.query);need(s.catalog.query.kind==='catalog');number(s.catalog.total);need(Array.isArray(s.catalog.items)&&s.catalog.items.length<=24);s.catalog.items.forEach(document);if(s.catalog.nextOffset!==null)number(s.catalog.nextOffset,1);need(s.page===null);}
  if(s.targetIndex!==null)number(s.targetIndex,0,s.targetSet.count-1);if(s.verificationId!==null)text(s.verificationId,200);
  exact(s.progress,['patches','outputs','deletedSources','readPages','assignedTargets','verified','targetOutputs','targetDeletedSources']);Object.values(s.progress).forEach(v=>number(v));
  number(s.progress.targetOutputs,0,BOOK_STRUCTURE_REPAIR_LIMITS.targetOutputs);number(s.progress.targetDeletedSources,0,BOOK_STRUCTURE_REPAIR_LIMITS.targetDeletedSources);
  if(s.previous!==null){exact(s.previous,['resultHash','summary']);digest(s.previous.resultHash);text(s.previous.summary);}
  if(s.visual!==undefined){validateBookSourceReviewImage(s.visual);need(s.page!==null&&['target','verification'].includes(String(s.page.kind)));}
  need(value.scopeHash===hash(s),'BOOK_REPAIR_PLANNING_SCOPE_CHANGED');
}
export function validateBookStructureRepairPlanningSubmission(value: unknown, input: BookStructureRepairPlanningInput): BookStructureRepairPlanningSubmission {
  validateBookStructureRepairPlanningInput(input); structureRepairJson(value); const serialized=JSON.stringify(value);need([...serialized].length<=16000&&Buffer.byteLength(serialized)<=64000,'BOOK_REVIEW_PAYLOAD_TOO_LARGE');
  need(value&&typeof value==='object');const v=value as BookStructureRepairPlanningSubmission;
  const fields:Record<string,string[]>={read:['query'],acknowledge:[],operations:['patch'],'map-output':['output'],'truncate-outputs':['count'],'delete-source':['revisionId'],prepare:[],amend:[],finish:[],'assign-target':['outputs','deletedSourceIds'],verify:['verificationId','documentHash','supported'],unavailable:['reason']};
  need(Object.hasOwn(fields,v.action));exact(v,['version','scopeId','scopeHash','summary','action',...fields[v.action]!],v.action==='operations'?['index']:v.action==='delete-source'?['deleted']:v.action==='assign-target'?['complete']:[]);
  need(v.version==='book-repair-planning-v2'&&v.scopeId===input.scopeId&&v.scopeHash===input.scopeHash,'BOOK_REPAIR_PLANNING_SCOPE_CHANGED');text(v.summary);
  if(v.action==='read')query(v.query);
  if(v.action==='operations'){validatePlanPatchOperationBounds(v.patch,BOOK_STRUCTURE_REVISION_LIMITS);if(v.index!==undefined)number(v.index,0,9999);}
  if(v.action==='map-output'){exact(v.output,['chapter','nodeId','seed','sources']);number(v.output.chapter,1);text(v.output.nodeId,256);need(['draft','reuse'].includes(v.output.seed)&&Array.isArray(v.output.sources));for(const r of v.output.sources){exact(r,['revisionId','textHash','start','end']);text(r.revisionId,256);digest(r.textHash);number(r.start);number(r.end,r.start+1);}}
  if(v.action==='truncate-outputs')number(v.count,0,10000);
  if(v.action==='delete-source'){text(v.revisionId,256);need(v.deleted===undefined||typeof v.deleted==='boolean');}
  if(v.action==='assign-target'){need(Array.isArray(v.outputs)&&v.outputs.length<=16&&Array.isArray(v.deletedSourceIds)&&v.deletedSourceIds.length<=10000);
    need(v.complete===undefined||typeof v.complete==='boolean');need(v.complete!==false||v.outputs.length+v.deletedSourceIds.length>0);
    for(const o of v.outputs){exact(o,['chapter','nodeId','outputHash','instruction','criteria']);number(o.chapter,1);text(o.nodeId,256);digest(o.outputHash);text(o.instruction);need(Array.isArray(o.criteria)&&o.criteria.length>=1&&o.criteria.length<=8);o.criteria.forEach(c=>text(c,1000));need(new Set(o.criteria).size===o.criteria.length);}v.deletedSourceIds.forEach(id=>text(id,256));}
  if(v.action==='verify'){text(v.verificationId,200);digest(v.documentHash);need(typeof v.supported==='boolean');}
  if(v.action==='unavailable')text(v.reason,1600);
  return structuredClone(v);
}
export const bookStructureRepairPageTextHash = hashText;
