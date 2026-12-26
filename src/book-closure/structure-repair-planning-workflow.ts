import { hashText } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { prepareStructureRevision } from '../narrative/structure-revision.js';
import { prepareStructurePlanOperationGroup, validateStructurePlanOperationFragments } from '../narrative/plan-patch.js';
import type { FuturePlanPatch } from '../narrative/future-planning-types.js';
import type { StructureRevisionManifest, StructureRevisionOutput } from '../narrative/structure-revision-types.js';
import { BOOK_STRUCTURE_REPAIR_LIMITS as LIMIT, structureRepairNeed as need,
  validateBookStructureRepairPlanningInput, validateBookStructureRepairPlanningSubmission } from './structure-repair-planning-domain.js';
import { structureRepairDocument, structureRepairPage, structureRepairReadComplete } from './structure-repair-planning-catalog.js';
import type { BookStructureRepairCatalog, StructureRepairCatalogDocument } from './structure-repair-planning-catalog.js';
import type { BookStructureRepairPlanningInput, BookStructureRepairPlanningScope, BookStructureRepairPlanningSubmission,
  BookStructureRepairQuery, BookStructureRepairRead, BookStructureRepairTargetDisposition, BookStructureRepairVerification,
  BookStructureRepairCheckpoint } from './structure-repair-planning-types.js';

type Fixed = Pick<BookStructureRepairPlanningScope,'taskId'|'runId'|'basisHash'|'finalResultId'|'finalResultHash'>;
/** Small pure state machine. The persistence adapter admits delivery/raw/bill
 * proofs before calling accept. Pure JSON is never sufficient adoption proof. */
export class BookStructureRepairWorkflow {
  private patches:FuturePlanPatch[]=[]; private outputs:StructureRevisionOutput[]=[]; private deleted:string[]=[];
  private reads:BookStructureRepairRead[]=[]; private frozenReads:BookStructureRepairRead[]=[];
  private manifest:StructureRevisionManifest|null=null; private targets:BookStructureRepairTargetDisposition[]=[];
  private pendingTarget:BookStructureRepairTargetDisposition|null=null;
  private verifications:BookStructureRepairVerification[]=[]; private offset=0;
  private pending:BookStructureRepairQuery|null=null; private previous:BookStructureRepairPlanningScope['previous']=null;
  private phase:BookStructureRepairPlanningScope['phase']='proposal'; private finished=false; private reason:string|null=null;
  constructor(readonly catalog:BookStructureRepairCatalog,readonly fixed:Fixed){}
  private documents():Map<string,StructureRepairCatalogDocument>{
    const docs=new Map(this.catalog.documents);
    this.patches.forEach((patch,index)=>docs.set(`proposal:patch:${index}`,structureRepairDocument(`proposal:patch:${index}`,'proposal',`提案补丁 ${index+1}`,{index,patch})));
    // New plan nodes receive host names only when the proposal is prepared.
    // Publish the exact adopted output identity and its digest for the model to
    // copy into target assignments; neither a document hash nor the earlier
    // proposal node ID is an output identity.
    (this.manifest?.outputs??this.outputs).forEach(output=>docs.set(`proposal:output:${output.chapter}`,
      structureRepairDocument(`proposal:output:${output.chapter}`,'proposal',`第${output.chapter}章输出映射`,{
        output,outputHash:hash(output),manifestHash:this.manifest?.hash??null})));
    docs.set('proposal:deleted',structureRepairDocument('proposal:deleted','proposal','删除的旧稿',this.deleted));
    for(const disposition of this.targets)docs.set(`proposal:target:${disposition.targetIndex}`,
      structureRepairDocument(`proposal:target:${disposition.targetIndex}`,'proposal',`目标${disposition.targetIndex+1}的已封存处置`,{disposition,complete:true}));
    if(this.pendingTarget)docs.set(`proposal:target:${this.pendingTarget.targetIndex}`,
      structureRepairDocument(`proposal:target:${this.pendingTarget.targetIndex}`,'proposal',`目标${this.pendingTarget.targetIndex+1}的分批处置`,{disposition:this.pendingTarget,complete:false}));
    if(this.manifest){
      const design=this.catalog.documents.get('design');
      docs.set('verify:manifest',structureRepairDocument('verify:manifest','verification','整份结构方案与作者意图核验',{
        manifest:this.manifest,targets:this.targets,targetSet:this.catalog.targets.commitment,
        design:design?{id:design.id,hash:design.hash}:null,sourceCanonRevision:this.catalog.basis.canonRevision,
        retainedPrefix:{endChapter:this.catalog.startChapter-1,originals:this.catalog.basis.originals.filter(o=>o.chapter<this.catalog.startChapter)},
        instruction:'确认当前全部作者要求、完整目标与保留前缀均能成立；删除不能隐去仍须解决的问题。'}));
      for(const target of this.targets.filter(t=>t.deletedSourceIds.length)){
        const id=hash(target.targetIdentity),original=this.catalog.targets.targets[target.targetIndex]!;
        docs.set(`verify:${id}`,structureRepairDocument(`verify:${id}`,'verification',`删除目标 ${target.targetIndex+1} 核验`,{
          target:original,disposition:target,manifestHash:this.manifest.hash,deletedSources:target.deletedSourceIds.map(id=>this.catalog.basis.originals.find(o=>o.candidateId===id)),
          instruction:'删除旧稿必须真正消除该完整问题；若仍需新增正文、保留前缀调整或未解决作者要求，必须 unsupported。'},'visualRequirement' in original?original.visualRequirement?.image:undefined));
      }
    }
    return docs;
  }
  private verificationIds():string[]{return ['manifest',...this.targets.filter(t=>t.deletedSourceIds.length).map(t=>hash(t.targetIdentity))];}
  private requiredId():string|null{return this.phase==='targets'?`target:${this.targets.length}`:this.phase==='verification'?`verify:${this.verificationIds()[this.verifications.length]}`:null;}
  input():BookStructureRepairPlanningInput|null{
    if(this.finished||this.reason)return null;
    const docs=this.documents(),required=this.requiredId();
    const q=this.pending??(required?{kind:'document' as const,id:required,start:this.offset}:this.phase==='proposal'?{kind:'catalog' as const,offset:0}:null);
    let page:BookStructureRepairPlanningScope['page']=null,catalog:BookStructureRepairPlanningScope['catalog']=null,visual:BookStructureRepairPlanningScope['visual'];
    if(q?.kind==='document'){const doc=docs.get(q.id);need(doc);page=structureRepairPage(doc,q.start);visual=doc.visual;}
    if(q?.kind==='catalog'){const all=[...docs.values()].filter(d=>!q.category||d.kind===q.category);const items=all.slice(q.offset,q.offset+LIMIT.catalogItems).map(({id,kind,label,hash,codePoints})=>({id,kind,label,hash,codePoints}));
      catalog={query:structuredClone(q),items,total:all.length,nextOffset:q.offset+items.length<all.length?q.offset+items.length:null};}
    const scope:BookStructureRepairPlanningScope={version:'book-repair-planning-scope-v2',purpose:'book-repair-plan',...this.fixed,chapterCount:this.catalog.basis.chapterCount,
      action:{kind:'structure',startChapter:this.catalog.startChapter},targetSet:structuredClone(this.catalog.targets.commitment),source:structuredClone(this.catalog.source),phase:this.phase,page,catalog,
      targetIndex:this.phase==='targets'?this.targets.length:null,verificationId:this.phase==='verification'?this.verificationIds()[this.verifications.length]!:null,
      progress:{patches:this.patches.length,outputs:this.outputs.length,deletedSources:this.deleted.length,readPages:this.reads.length,assignedTargets:this.targets.length,verified:this.verifications.length,
        targetOutputs:this.pendingTarget?.outputs.length??0,targetDeletedSources:this.pendingTarget?.deletedSourceIds.length??0},previous:structuredClone(this.previous),...(visual?{visual:structuredClone(visual)}:{})};
    const scopeHash=hash(scope),input={scopeId:`repair-planning-scope-${scopeHash}`,scopeHash,scope};validateBookStructureRepairPlanningInput(input);return input;
  }
  private authority(){return this.catalog.authority(this.reads);}
  private plan(){const a=this.authority();return prepareStructurePlanOperationGroup(this.catalog.basis.plan,this.patches,a.planReads,{projectId:this.catalog.basis.projectId,chapter:this.catalog.startChapter,
    nodeNamespace:a.nodeNamespace,protection:a.protection,limits:a.limits,minimumPlannedChapters:this.catalog.startChapter-1});}
  private checkOutputs(){
    const p=this.plan(),used=new Map<string,{start:number;end:number}[]>();let count=0;
    for(const [index,o] of this.outputs.entries()){
      need(o.chapter===this.catalog.startChapter+index&&p.plan.nodes.some(n=>n.kind==='chapter'&&n.chapter===o.chapter&&n.id===(p.renamedNodes.get(o.nodeId)??o.nodeId)),'BOOK_REPAIR_ACTION_INVALID');
      count+=o.sources.length;need(count<=10000);
      for(const r of o.sources){const original=this.catalog.basis.originals.find(x=>x.candidateId===r.revisionId);need(original&&original.chapter>=this.catalog.startChapter&&original.textHash===r.textHash&&r.end<=original.codePoints&&!this.deleted.includes(r.revisionId));
        let end=r.start;for(const read of this.reads.filter(read=>read.id===`source:${r.revisionId}`&&read.hash===r.textHash).sort((a,b)=>a.start-b.start)){if(read.start>end)break;if(read.end>end)end=read.end;}need(end>=r.end,'STRUCTURE_REVISION_NOT_READ');
        const spans=used.get(r.revisionId)??[];need(!spans.some(s=>r.start<s.end&&r.end>s.start),'STRUCTURE_REVISION_OVERLAP');spans.push(r);used.set(r.revisionId,spans);}
      if(o.seed==='reuse'){const r=o.sources[0];need(o.sources.length===1&&r&&r.start===0&&r.end===this.catalog.basis.originals.find(x=>x.candidateId===r.revisionId)?.codePoints);}
    }
  }
  private nextTarget(input:BookStructureRepairPlanningInput,v:Extract<BookStructureRepairPlanningSubmission,{action:'assign-target'}>,
    reads:readonly BookStructureRepairRead[]):BookStructureRepairTargetDisposition {
    const page=input.scope.page,required=this.requiredId();
    need(this.phase==='targets'&&page&&page.id===required&&page.start===this.offset&&page.end===page.codePoints);
    need(structureRepairReadComplete(this.catalog.documents.get(required!)!,reads));need(this.manifest);
    const outputs=new Map((this.pendingTarget?.outputs??[]).map(output=>[output.nodeId,output]));
    for(const work of v.outputs){
      const output=this.manifest.outputs.find(o=>o.chapter===work.chapter),prior=outputs.get(work.nodeId);
      need(output&&output.nodeId===work.nodeId&&hash(output)===work.outputHash&&(!prior||hash(prior)===hash(work)),'BOOK_REPAIR_ACTION_INVALID');
      if(!prior)outputs.set(work.nodeId,structuredClone(work));
    }
    const deleted=new Set(this.pendingTarget?.deletedSourceIds??[]);
    for(const id of v.deletedSourceIds){need(this.manifest.proposal.deletedSourceIds.includes(id),'BOOK_REPAIR_ACTION_INVALID');deleted.add(id);}
    need(outputs.size+deleted.size>0);need(outputs.size<=LIMIT.targetOutputs&&deleted.size<=LIMIT.targetDeletedSources,'BOOK_REPAIR_PLANNING_LIMIT');
    const disposition={targetIndex:this.targets.length,targetIdentity:structuredClone(this.catalog.targets.targets[this.targets.length]!.identity),
      outputs:[...outputs.values()],deletedSourceIds:[...deleted],summary:v.summary};
    // This planning ledger is reconstructed from paid bounded steps. It does
    // not share the separate preparation-row limit, which stores no targets.
    need(Buffer.byteLength(JSON.stringify(disposition))<=LIMIT.targetAssignmentBytes
      &&Buffer.byteLength(JSON.stringify([...this.targets,disposition]))<=LIMIT.totalAssignmentBytes,'BOOK_REPAIR_PLANNING_LIMIT');
    return disposition;
  }
  accept(input:BookStructureRepairPlanningInput,raw:unknown):void{
    need(hash(this.input())===hash(input),'BOOK_REPAIR_PLANNING_SCOPE_CHANGED');const v=validateBookStructureRepairPlanningSubmission(raw,input),page=input.scope.page;
    const read=page&&this.catalog.documents.has(page.id)?{id:page.id,hash:page.hash,start:page.start,end:page.end,textHash:hashText(page.text)}:null;
    if(read)need(this.reads.length<LIMIT.reads);
    // A rejected batch must leave the previously adopted partial assignment,
    // next input and read cursor untouched.
    const assignment=v.action==='assign-target'?this.nextTarget(input,v,read?[...this.reads,read]:this.reads):null;
    if(read)this.reads.push(read);
    const required=this.requiredId(),main=!!page&&page.id===required&&page.start===this.offset;
    this.pending=null;this.previous={resultHash:hash(v),summary:v.summary};
    if(v.action==='unavailable'){this.reason=v.reason;return;}
    if(v.action==='read'){const q=v.query;if(q.kind==='document'){const doc=this.documents().get(q.id);need(doc&&q.start<doc.codePoints);}this.pending=structuredClone(q);return;}
    if(v.action==='amend'){need(this.manifest);this.manifest=null;this.frozenReads=[];this.targets=[];this.pendingTarget=null;this.verifications=[];this.offset=0;this.phase='proposal';return;}
    if(v.action==='acknowledge'){
      need(page);if(main){need(page.end<page.codePoints,'BOOK_REPAIR_PLANNING_ACTIONS_REQUIRED');this.offset=page.end;}
      else if(page.end<page.codePoints)this.pending={kind:'document',id:page.id,start:page.end};return;
    }
    if(this.phase==='proposal'){
      if(v.action==='operations'){const at=v.index??this.patches.length;need(at<=this.patches.length&&at<10000);this.patches[at]=structuredClone(v.patch);const a=this.authority();
        validateStructurePlanOperationFragments(this.catalog.basis.plan,this.patches,a.planReads,{projectId:this.catalog.basis.projectId,chapter:this.catalog.startChapter,nodeNamespace:a.nodeNamespace,protection:a.protection,limits:a.limits,minimumPlannedChapters:this.catalog.startChapter-1});return;}
      if(v.action==='map-output'){const at=v.output.chapter-this.catalog.startChapter;need(at>=0&&at<=this.outputs.length&&at<10000);this.outputs[at]=structuredClone(v.output);this.checkOutputs();return;}
      if(v.action==='truncate-outputs'){need(v.count<=this.outputs.length);this.outputs=this.outputs.slice(0,v.count);return;}
      if(v.action==='delete-source'){const original=this.catalog.basis.originals.find(x=>x.candidateId===v.revisionId);need(original&&original.chapter>=this.catalog.startChapter);if(v.deleted===false){this.deleted=this.deleted.filter(id=>id!==v.revisionId);return;}
        need(!this.outputs.some(o=>o.sources.some(r=>r.revisionId===v.revisionId)));need(structureRepairReadComplete(this.catalog.documents.get(`source:${v.revisionId}`)!,this.reads),'STRUCTURE_REVISION_NOT_READ');if(!this.deleted.includes(v.revisionId))this.deleted.push(v.revisionId);return;}
      need(v.action==='prepare');const design=this.catalog.documents.get('design');need(!design||structureRepairReadComplete(design,this.reads),'STRUCTURE_REVISION_NOT_READ');
      this.manifest=prepareStructureRevision(this.catalog.basis,{version:'structure-revision-proposal-v1',basisHash:this.catalog.source.structureBasisHash,startChapter:this.catalog.startChapter,patches:this.patches,outputs:this.outputs,deletedSourceIds:this.deleted},this.authority());
      if(this.manifest.outputs.length===0)for(const original of this.catalog.basis.originals)need(structureRepairReadComplete(this.catalog.documents.get(`source:${original.candidateId}`)!,this.reads),'STRUCTURE_REVISION_NOT_READ');
      this.frozenReads=structuredClone(this.reads);this.phase=this.catalog.targets.targets.length?'targets':'verification';this.offset=0;return;
    }
    if(this.phase==='targets'){
      need(v.action==='assign-target'&&assignment);
      if(v.complete===false){this.pendingTarget=assignment;return;}
      this.targets.push(assignment);this.pendingTarget=null;
      this.offset=0;if(this.targets.length===this.catalog.targets.targets.length)this.phase='verification';return;
    }
    if(this.phase==='verification'){
      need(v.action==='verify'&&main&&page&&page.end===page.codePoints&&v.verificationId===input.scope.verificationId&&v.documentHash===page.hash);
      if(!v.supported){this.reason=v.summary;return;}
      this.verifications.push({verificationId:v.verificationId,documentHash:v.documentHash,summary:v.summary,supported:true});this.offset=0;
      if(this.verifications.length===this.verificationIds().length)this.phase='finish';return;
    }
    need(this.phase==='finish'&&v.action==='finish'&&this.manifest);this.finished=true;
  }
  status(){return {ready:this.finished,unavailable:this.reason!==null,plannedTargets:this.targets.length,reason:this.reason};}
  projection(){return {targets:structuredClone(this.targets),pendingTarget:structuredClone(this.pendingTarget),verifications:structuredClone(this.verifications),manifestHash:this.manifest?.hash??null,finalChapterCount:this.manifest?.finalChapterCount??null};}
  checkpoint():BookStructureRepairCheckpoint|null{
    if(!this.finished||!this.manifest)return null;
    const body={version:'book-structure-repair-checkpoint-v1' as const,basis:structuredClone(this.catalog.frozen),basisHash:this.catalog.source.structureBasisHash,nodeNamespace:this.catalog.source.nodeNamespace,
      reads:structuredClone(this.frozenReads),manifest:structuredClone(this.manifest),targetSet:structuredClone(this.catalog.targets.commitment),targets:structuredClone(this.targets),verifications:structuredClone(this.verifications)};
    return {...body,hash:hash(body)};
  }
}
