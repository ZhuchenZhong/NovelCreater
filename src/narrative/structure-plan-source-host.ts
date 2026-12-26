import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText } from '../core/domain.js';
import type { Candidate, Project } from '../core/types.js';
import type { NarrativePlan } from './types.js';
import { hashNarrativeValue as hash } from './planning.js';
import { loadCreativeDesign } from '../creation/design-storage.js';
import { stable } from '../canon/search.js';
import { loadStructureRevisionFrozenBasis, structureRevisionDocuments, readStructureRevisionPage,
  replayStructureRevisionPreparation, STRUCTURE_REVISION_LIMITS } from './structure-revision-persistence.js';
import { structureRevisionBasisHash, prepareStructureRevision } from './structure-revision.js';
import { validatePlanPatchOperationBounds, validateStructurePlanOperationFragments, prepareStructurePlanOperationGroup } from './plan-patch.js';
import type { StructureRevisionBasis, StructureRevisionProposal } from './structure-revision-types.js';
import type { StructureRevisionHostReadReceipt, StructureRevisionPreparation } from './structure-revision-persistence-types.js';
import { STRUCTURE_PLAN_LIMITS as LIMIT } from './structure-plan-types.js';
import type { StructurePlanHost, StructurePlanTask, StructurePlanInput, StructurePlanScope, StructurePlanSubmission,
  StructurePlanAdoptedWork, StructurePlanWorkInput, StructurePlanReadQuery, StructurePlanCheckpoint } from './structure-plan-types.js';
const parse = <T>(v: unknown): T => JSON.parse(String(v)) as T;
function need(value: unknown, code = 'STRUCTURE_PLAN_INVALID'): asserts value { if (!value) throw new DomainError(code, 'Structural planning requires its fixed source, paid input pages and unchanged prefix.'); }
const same = (a: unknown,b: unknown) => hash(a) === hash(b);
function exact(value: unknown, fields: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  need(value && typeof value === 'object' && !Array.isArray(value) && fields.every(k => Object.hasOwn(value,k)) && Object.keys(value).every(k => fields.includes(k)||optional.includes(k)));
}
function project(db: DatabaseSync, id: string): Project {
  const r = db.prepare('SELECT * FROM projects WHERE id=?').get(id); need(r);
  return {id, title:String(r.title),genres:parse(r.genres),brief:String(r.brief),canonRevision:Number(r.canon_revision),acceptedChapterCount:Number(r.chapter_count),policy:parse(r.policy),policyHash:String(r.policy_hash)};
}
export function captureStructurePlanningBasis(db: DatabaseSync, p: Project, plan: NarrativePlan, generation: number): StructureRevisionBasis {
  need(db.isTransaction);
  const originals = db.prepare('SELECT a.chapter,a.candidate_id,a.canon_revision,c.payload FROM accepted a JOIN candidates c ON c.id=a.candidate_id WHERE a.project_id=? ORDER BY a.chapter').all(p.id)
    .map(row => { const c = parse<Candidate>(row.payload); return {chapter:Number(row.chapter),candidateId:String(row.candidate_id),canonRevision:Number(row.canon_revision),baseCanonRevision:c.baseCanonRevision,textHash:c.textHash,codePoints:[...c.text].length}; });
  const basis: StructureRevisionBasis = {projectId:p.id,canonRevision:p.canonRevision,chapterCount:p.acceptedChapterCount,policyHash:p.policyHash,designRef:plan.creationRef??null,
    publicationId:(db.prepare('SELECT id FROM structure_revision_publications WHERE project_id=? ORDER BY sequence DESC LIMIT 1').get(p.id)?.id as string|undefined)??null,
    restorationGeneration:generation,plan,originals};
  structureRevisionBasisHash(basis); const {plan:_,...frozen}=basis;
  loadStructureRevisionFrozenBasis(db,{...frozen,planRef:{id:plan.id,revision:plan.revision,hash:hash(plan)}}); return basis;
}
interface State { start: number|null; notes:string; reads:StructureRevisionHostReadReceipt[]; patches:StructureRevisionProposal['patches']; outputs:StructureRevisionProposal['outputs']; deleted:string[]; pending:StructurePlanReadQuery|null; checkpoint:StructurePlanCheckpoint|null }
class Workflow {
  private readonly basis: StructureRevisionBasis;
  private readonly docs: ReturnType<typeof structureRevisionDocuments>;
  private design: {text:string;hash:string}|null = null;
  private cached: {hash:string;count:number;state:State}|undefined;
  constructor(private readonly db:DatabaseSync, private readonly task:StructurePlanTask) {
    this.basis=loadStructureRevisionFrozenBasis(db,task.input.basis); need(structureRevisionBasisHash(this.basis)===task.input.basisHash);
    this.docs=structureRevisionDocuments(this.basis,db);
    if(this.basis.designRef){const text=stable(loadCreativeDesign(db,project(db,task.projectId),this.basis.designRef));this.design={text,hash:hashText(text)};}
  }
  private proposalDocuments(s:State){
    const values=new Map<string,{text:string;hash:string;label:string}>();
    const add=(id:string,value:unknown,label:string)=>{const text=stable(value);values.set(id,{text,hash:hashText(text),label});};
    s.patches.forEach((patch,index)=>add(`proposal:patch:${index}`,{index,patch},`当前提案第${index+1}批规划改动`));
    s.outputs.forEach(output=>add(`proposal:output:${output.chapter}`,output,`当前提案第${output.chapter}章来源映射`));
    if(s.deleted.length)add('proposal:deleted',s.deleted,'当前提案删除的旧稿');return values;
  }
  private input(s:State):StructurePlanWorkInput|null {
    if(s.checkpoint)return null;
    const query=s.pending,proposals=this.proposalDocuments(s); let page:StructurePlanWorkInput['page']=null,catalog:StructurePlanWorkInput['catalog']=null;
    if(query?.kind==='document'){
      const proposal=proposals.get(query.id);
      if(proposal){const points=[...proposal.text];need(query.start<points.length);const end=Math.min(points.length,query.start+LIMIT.pageCodePoints);page={id:query.id,kind:'proposal',label:proposal.label,hash:proposal.hash,start:query.start,end,total:points.length,text:points.slice(query.start,end).join('')};}
      else if(query.id==='design'&&this.design){const points=[...this.design.text];need(query.start<points.length);const end=Math.min(points.length,query.start+LIMIT.pageCodePoints);page={id:'design',kind:'design',label:'冻结的完整作者设计',hash:this.design.hash,start:query.start,end,total:points.length,text:points.slice(query.start,end).join('')};}
      else{const doc=this.docs.get(query.id);need(doc);const value=readStructureRevisionPage(doc,{documentId:doc.id,offset:query.start,limit:LIMIT.pageCodePoints});page={id:doc.id,kind:doc.kind,label:doc.label,hash:doc.hash,start:value.start,end:value.end,total:doc.codePoints,text:value.text};}
    }else{
      const q=query??{kind:'catalog' as const,offset:0};need(q.kind==='catalog');
      const all=[...this.docs.values()].map(d=>({id:d.id,kind:d.kind,label:d.label,hash:d.hash,codePoints:d.codePoints}));
      const values:NonNullable<StructurePlanWorkInput['catalog']>['items']=all;
      if(this.design)values.unshift({id:'design',kind:'design',label:'冻结的完整作者设计',hash:this.design.hash,codePoints:[...this.design.text].length});
      for(const [id,doc] of proposals)values.push({id,kind:'proposal',label:doc.label,hash:doc.hash,codePoints:[...doc.text].length});
      const chosen=values.filter(d=>(!q.category||d.kind===q.category)&&(!q.text||`${d.id}\n${d.label}`.toLowerCase().includes(q.text.toLowerCase())));
      catalog={query:structuredClone(q),total:chosen.length,nextOffset:q.offset+LIMIT.catalogItems<chosen.length?q.offset+LIMIT.catalogItems:null,items:chosen.slice(q.offset,q.offset+LIMIT.catalogItems)};
    }
    return {version:this.task.input.version==='structure-plan-input-v1'?'structure-plan-work-input-v1':'structure-plan-work-input-v2',instruction:this.task.input.instruction,basisHash:this.task.input.basisHash,minimumStartChapter:this.task.input.minimumStartChapter,
      sourceChapterCount:this.basis.chapterCount,startChapter:s.start,nodeNamespace:this.task.input.nodeNamespace,page,catalog,notes:s.notes,
      progress:{patches:s.patches.length,outputs:s.outputs.length,deletedSources:s.deleted.length,readPages:s.reads.length}};
  }
  private accept(s:State,scope:StructurePlanScope,value:unknown){
    const fields:Record<string,string[]>={scope:['startChapter'],read:['query'],operations:['patch'],'map-output':['output'],'truncate-outputs':['count'],'delete-source':['revisionId'],finish:[],unavailable:['reason']};
    need(value&&typeof value==='object'&&!Array.isArray(value));const raw=value as Record<string,unknown>;need(typeof raw.action==='string'&&Object.hasOwn(fields,raw.action));
    exact(value,['version','scopeHash','action','notes',...fields[raw.action]!],raw.action==='delete-source'?['deleted']:raw.action==='operations'?['index']:[]);const v=value as StructurePlanSubmission;
    need(v.version==='structure-plan-submission-v1'&&v.scopeHash===scope.hash&&typeof v.notes==='string'&&[...v.notes].length<=LIMIT.notesCodePoints);
    need(Buffer.byteLength(JSON.stringify(v))<=200000&&[...JSON.stringify(v)].length<=50000,'STRUCTURE_PLAN_OUTPUT_LIMIT');
    const input=this.input(s);need(input&&same(input,scope.input));
    if(input.page&&input.page.kind!=='design'&&input.page.kind!=='proposal'){
      const p=input.page;need(s.reads.length<8192,'STRUCTURE_PLAN_LIMIT');s.reads.push({ordinal:s.reads.length,query:{documentId:p.id,offset:p.start,limit:LIMIT.pageCodePoints},documentHash:p.hash,start:p.start,end:p.end,resultHash:hashText(p.text)});
    }
    s.pending=null;s.notes=v.notes;
    if(v.action==='unavailable'){need(typeof v.reason==='string'&&v.reason.trim()&&[...v.reason].length<=1600);this.finish(s,null,v.reason);return;}
    if(v.action==='scope'){need(s.start===null&&Number.isSafeInteger(v.startChapter)&&v.startChapter>=this.task.input.minimumStartChapter&&v.startChapter<=this.basis.chapterCount+1);s.start=v.startChapter;return;}
    if(v.action==='read'){
      const q=v.query;exact(q,q?.kind==='catalog'?['kind','offset']:['kind','id','start'],q?.kind==='catalog'?['category','text']:[]);
      if(q.kind==='catalog')need(Number.isSafeInteger(q.offset)&&q.offset>=0&&(q.category===undefined||['source','plan-node','plan-link','design','proposal'].includes(q.category))&&(q.text===undefined||typeof q.text==='string'&&[...q.text].length<=512));
      else {const proposal=this.proposalDocuments(s).get(q.id);need(q.kind==='document'&&typeof q.id==='string'&&Number.isSafeInteger(q.start)&&q.start>=0&&q.start<(proposal?[...proposal.text].length:q.id==='design'&&this.design?[...this.design.text].length:this.docs.get(q.id)?.codePoints??0));}
      s.pending=structuredClone(q);return;
    }
    need(s.start!==null,'STRUCTURE_PLAN_SCOPE_REQUIRED');
    if(v.action==='truncate-outputs'){need(Number.isSafeInteger(v.count)&&v.count>=0&&v.count<=s.outputs.length);s.outputs=s.outputs.slice(0,v.count);return;}
    if(v.action==='operations'){
      const index=v.index??s.patches.length;need(Number.isSafeInteger(index)&&index>=0&&index<=s.patches.length&&index<STRUCTURE_REVISION_LIMITS.maxPatchBatches);
      validatePlanPatchOperationBounds(v.patch,STRUCTURE_REVISION_LIMITS);s.patches[index]=structuredClone(v.patch);
      // Frozen v1 histories retain their original per-step graph semantics.
      // A v2 fragment grants no complete plan, output mapping or writer authority.
      if(this.task.input.version==='structure-plan-input-v1')this.plan(s);
      else{
        const authority=this.authority(s);
        validateStructurePlanOperationFragments(this.basis.plan,s.patches,authority.planReads,{projectId:this.task.projectId,chapter:s.start,
          nodeNamespace:this.task.input.nodeNamespace,protection:authority.protection,limits:authority.limits,minimumPlannedChapters:s.start-1});
      }
      return;
    }
    if(v.action==='map-output'){
      exact(v.output,['chapter','nodeId','seed','sources']);const at=v.output.chapter-s.start;
      need(Number.isSafeInteger(at)&&at>=0&&at<=s.outputs.length&&at<STRUCTURE_REVISION_LIMITS.maxOutputChapters);
      s.outputs[at]=structuredClone(v.output);this.outputs(s);return;
    }
    if(v.action==='delete-source'){
      need(typeof v.revisionId==='string'&&(v.deleted===undefined||typeof v.deleted==='boolean')&&this.basis.originals.some(o=>o.candidateId===v.revisionId&&o.chapter>=s.start!));
      if(v.deleted===false){s.deleted=s.deleted.filter(id=>id!==v.revisionId);return;}
      need(!s.outputs.some(o=>o.sources.some(r=>r.revisionId===v.revisionId)),'STRUCTURE_REVISION_SOURCE');
      const original=this.basis.originals.find(o=>o.candidateId===v.revisionId)!;this.covered(s,v.revisionId,0,original.codePoints);
      if(!s.deleted.includes(v.revisionId))s.deleted.push(v.revisionId);return;
    }
    need(v.action==='finish');
    const proposal:StructureRevisionProposal={version:'structure-revision-proposal-v1',basisHash:this.task.input.basisHash,startChapter:s.start,patches:s.patches,outputs:s.outputs,deletedSourceIds:s.deleted};
    const preparation:StructureRevisionPreparation={version:'structure-revision-preparation-v2',authority:'host-editor-v1',id:this.task.id,projectId:this.task.projectId,instruction:this.task.input.instruction,startChapter:s.start,
      basis:this.task.input.basis,basisHash:this.task.input.basisHash,nodeNamespace:this.task.input.nodeNamespace,reads:s.reads,manifest:null};
    const checked=replayStructureRevisionPreparation(this.db,preparation),manifest=prepareStructureRevision(checked.basis,proposal,checked.authority);this.finish(s,{proposal,manifest},null);
  }
  private authority(s:State){
    need(s.start!==null);return replayStructureRevisionPreparation(this.db,{version:'structure-revision-preparation-v2',authority:'host-editor-v1',id:this.task.id,projectId:this.task.projectId,
      instruction:this.task.input.instruction,startChapter:s.start,basis:this.task.input.basis,basisHash:this.task.input.basisHash,nodeNamespace:this.task.input.nodeNamespace,reads:s.reads,manifest:null}).authority;
  }
  private plan(s:State){
    need(s.start!==null&&s.patches.length>0,'STRUCTURE_PLAN_OPERATIONS_REQUIRED');const authority=this.authority(s);
    return prepareStructurePlanOperationGroup(this.basis.plan,s.patches,authority.planReads,{projectId:this.task.projectId,chapter:s.start,nodeNamespace:this.task.input.nodeNamespace,
      protection:authority.protection,limits:authority.limits,minimumPlannedChapters:s.start-1});
  }
  private covered(s:State,id:string,start:number,end:number){
    let cursor=start;for(const r of s.reads.filter(r=>r.query.documentId===`source:${id}`).sort((a,b)=>a.start-b.start)){if(r.start>cursor)break;cursor=Math.max(cursor,r.end);}
    need(cursor>=end,'STRUCTURE_REVISION_NOT_READ');
  }
  private outputs(s:State){
    const prepared=this.plan(s),used=new Map<string,{start:number;end:number}[]>();let count=0;
    for(const [index,o] of s.outputs.entries()){
      exact(o,['chapter','nodeId','seed','sources']);need(o.chapter===s.start!+index&&typeof o.nodeId==='string'&&(o.seed==='draft'||o.seed==='reuse')&&Array.isArray(o.sources));
      const nodeId=prepared.renamedNodes.get(o.nodeId)??o.nodeId;need(prepared.plan.nodes.some(n=>n.id===nodeId&&n.kind==='chapter'&&n.chapter===o.chapter));
      count+=o.sources.length;need(count<=STRUCTURE_REVISION_LIMITS.maxSourceRanges,'STRUCTURE_PLAN_LIMIT');
      for(const r of o.sources){exact(r,['revisionId','textHash','start','end']);const original=this.basis.originals.find(x=>x.candidateId===r.revisionId);
        need(original&&original.chapter>=s.start!&&original.textHash===r.textHash&&!s.deleted.includes(r.revisionId),'STRUCTURE_REVISION_SOURCE');
        need(Number.isSafeInteger(r.start)&&r.start>=0&&Number.isSafeInteger(r.end)&&r.end>r.start&&r.end<=original.codePoints);this.covered(s,r.revisionId,r.start,r.end);
        const ranges=used.get(r.revisionId)??[];need(!ranges.some(x=>r.start<x.end&&r.end>x.start),'STRUCTURE_REVISION_OVERLAP');ranges.push(r);used.set(r.revisionId,ranges);
      }
      if(o.seed==='reuse'){const r=o.sources[0];need(o.sources.length===1&&r&&r.start===0&&r.end===this.basis.originals.find(x=>x.candidateId===r.revisionId)?.codePoints,'STRUCTURE_REVISION_REUSE');}
    }
  }
  private finish(s:State,value:{proposal:StructureRevisionProposal;manifest:NonNullable<StructurePlanCheckpoint['manifest']>}|null,reason:string|null){
    const body={version:'structure-plan-checkpoint-v1' as const,taskId:this.task.id,inputHash:this.task.inputHash,status:value?'prepared' as const:'unavailable' as const,
      proposal:value?.proposal??null,manifest:value?.manifest??null,reads:structuredClone(s.reads),reason};s.checkpoint={...body,hash:hash(body)};
  }
  private replay(prior:readonly StructurePlanAdoptedWork[]):State{
    let s:State={start:null,notes:'',reads:[],patches:[],outputs:[],deleted:[],pending:null,checkpoint:null},at=0;
    if(this.cached&&this.cached.count<=prior.length&&(this.cached.count===0||prior[this.cached.count-1]?.workHash===this.cached.hash)){s=structuredClone(this.cached.state);at=this.cached.count;}
    for(;at<prior.length;at++){const w=prior[at]!;need(w.scope.ordinal===at&&same(w.scope.input,this.input(s)));this.accept(s,w.scope,w.result.submission);}
    this.cached={count:prior.length,hash:prior.at(-1)?.workHash??'',state:structuredClone(s)};return s;
  }
  next(prior:readonly StructurePlanAdoptedWork[]){const input=this.input(this.replay(prior));return input?{input}:null;}
  validate(scope:StructurePlanScope,value:unknown,prior:readonly StructurePlanAdoptedWork[]){need(scope.ordinal===prior.length);this.accept(this.replay(prior),scope,value);return structuredClone(value);}
  checkpoint(prior:readonly StructurePlanAdoptedWork[]){return this.replay(prior).checkpoint;}
}
/** One synchronous Store transaction only; no caches survive the returned host. */
export function createStructurePlanSourceHost(db:DatabaseSync):Pick<StructurePlanHost,'capture'|'isCurrent'|'nextWork'|'validateSubmission'|'checkpoint'>{
  const workflows=new Map<string,Workflow>();const workflow=(t:StructurePlanTask)=>{need(db.isTransaction);let w=workflows.get(t.id);if(!w){w=new Workflow(db,t);workflows.set(t.id,w);}return w;};
  return {
    capture(id){need(db.isTransaction);const row=db.prepare('SELECT p.payload FROM narrative_heads h JOIN narrative_plans p ON p.project_id=h.project_id AND p.revision=h.revision WHERE h.project_id=?').get(id);need(row,'STRUCTURE_REVISION_PLAN_REQUIRED');
      const generation=Number(db.prepare('SELECT generation FROM backup_project_state WHERE project_id=?').get(id)?.generation??0);return captureStructurePlanningBasis(db,project(db,id),parse(row.payload),generation);},
    isCurrent(id,input){const p=project(db,id),head=db.prepare('SELECT p.payload FROM narrative_heads h JOIN narrative_plans p ON p.project_id=h.project_id AND p.revision=h.revision WHERE h.project_id=?').get(id);
      const publication=(db.prepare('SELECT id FROM structure_revision_publications WHERE project_id=? ORDER BY sequence DESC LIMIT 1').get(id)?.id??null);
      const actual=db.prepare('SELECT chapter,candidate_id,canon_revision FROM accepted WHERE project_id=? ORDER BY chapter').all(id);
      return !!head&&p.canonRevision===input.basis.canonRevision&&p.acceptedChapterCount===input.basis.chapterCount&&p.policyHash===input.basis.policyHash&&hash(parse(head.payload))===input.basis.planRef.hash&&publication===input.basis.publicationId
        &&actual.length===input.basis.originals.length&&actual.every((r,i)=>r.chapter===input.basis.originals[i]!.chapter&&r.candidate_id===input.basis.originals[i]!.candidateId&&r.canon_revision===input.basis.originals[i]!.canonRevision);},
    nextWork:(t,p)=>workflow(t).next(p),validateSubmission:(t,s,v,p)=>workflow(t).validate(s,v,p),checkpoint:(t,p)=>workflow(t).checkpoint(p),
  };
}
