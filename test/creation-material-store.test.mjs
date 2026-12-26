import assert from 'node:assert/strict';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { createIntakeWorkItems, validateMaterialIntakeReads, validateMaterialIntakeSubmission } from '../dist/creation/intake.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { validateMaterialInputCapacity } from '../dist/creation/intake.js';
import { validateCreationSubmission,createCreationMaterial } from '../dist/creation/domain.js';

const expected = state => ({revision:state.revision,hash:state.hash});
const code = value => error => error.code === value;
function setup(t, text = '女主不能失忆。𠮷站在旧渡口。', purpose = 'requirement', extra) {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({title:'材料开书',genres:['关系'],brief:'写一个关于归还的故事。'});
  const input = {filename:'设定.md',title:'原始设定',sourceNote:'用户提供',format:'md',encoding:'utf-8',purpose,selected:true,hidden:false,rawBase64:Buffer.from(text).toString('base64')};
  const material = store.saveMaterial(project.id,input);
  if(extra) store.saveMaterial(project.id,{...input,purpose:'style',filename:'风格.txt',...extra});
  const job = store.createJob(project.id,1), lease = store.claimJob(project.id,job.id,300000);
  return {store,project,input,material,job,lease,state(){return store.getJobCreation(project.id,this.job.id).state;}};
}
function begin(f) {
  f.store.beginMaterialIntake(f.lease,expected(f.state()));
  return f.store.getMaterialIntakeContext(f.lease);
}
function readSubmission(f,ctx,{limit,hard=false,authority='requirement'}={}) {
  const sourceUses = ctx.creation.workItem.spans.map((span,i) => {
    const read = f.store.readCreationMaterial(f.lease,ctx.materialScope.id,`read-${i}`,{kind:'text',source:span.source,offset:span.start,limit:limit ?? span.end-span.start});
    const quote = [...read.result.text][0];
    return {readId:read.id,source:span.source,textHash:span.textHash,start:span.start,end:span.start+1,quote,path:'/summary'};
  });
  const submission = {workItemId:ctx.creation.workItem.id,disposition:'use',summary:'保留用户设定。',reason:'供创作设计使用。',facts:[],conflicts:[],sourceUses};
  if (authority) { submission.facts.push({key:'a',text:'保留人物约束。',authority}); submission.sourceUses.push({...sourceUses[0],path:'/facts/0/text'}); }
  if (hard) { submission.conflicts.push({key:'conflict',description:'两项用户要求互相冲突。',hard:true}); submission.sourceUses.push({...sourceUses[0],path:'/conflicts/0/description'}); }
  return submission;
}
function submit(f,ctx,submission) { return f.store.submitMaterialIntake(f.lease,expected(f.state()),ctx.materialScope.id,submission); }
function design(f, extra={}) {
  const state = f.store.beginCreationAttempt(f.lease,expected(f.state())).state;
  const ctx = f.store.getCreationContext(f.project.id,f.job.id), value = creationSubmission(ctx);
  const path = value.stage === 'direction' ? '/content/selectionReason' : value.stage === 'foundation' ? '/content/characters/0/role' : value.stage === 'architecture' ? '/content/book/throughline' : '/content/summary';
  value.sourceUses = ctx.creation.intake.map(x => ({intake:x.ref,path,rationale:'依据实际整理的材料。'}));
  Object.assign(value,extra);
  return f.store.submitCreation(f.lease,expected(state),value);
}

test('v2 pins complete source ranges and seals actual reads before four source-linked design stages', t => {
  const f = setup(t); assert.equal(f.state().input.version,'creation-input-v2');
  assert.throws(()=>f.store.beginCreationAttempt(f.lease,expected(f.state())),code('MATERIAL_INTAKE_REQUIRED'));
  const ctx = begin(f), value = readSubmission(f,ctx);
  validateMaterialIntakeReads(ctx,f.store.getMaterialReadManifest(f.project.id,ctx.materialScope.id).reads,value);
  submit(f,ctx,value);
  assert.equal(f.store.getMaterialReadScope(f.project.id,ctx.materialScope.id).sealed,true);
  for(let i=0;i<4;i++) design(f);
  assert.equal(f.state().status,'ready'); assert.equal(f.state().revision,10);
  assert.equal(f.state().intake.completed.length,1);
  assert.equal(f.store.getCanon(f.project.id).revision,0);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('search, partial reads and forged receipt IDs cannot satisfy intake; failed submit stays atomic', t => {
  const f=setup(t),ctx=begin(f),value=readSubmission(f,ctx,{limit:1}),before=f.state();
  assert.throws(()=>validateMaterialIntakeReads(ctx,f.store.getMaterialReadManifest(f.project.id,ctx.materialScope.id).reads,value),code('MATERIAL_COVERAGE'));
  assert.throws(()=>submit(f,ctx,value),code('MATERIAL_COVERAGE')); assert.deepEqual(f.state(),before);
  const span=ctx.creation.workItem.spans[0];
  f.store.readCreationMaterial(f.lease,ctx.materialScope.id,'full',{kind:'text',source:span.source,offset:span.start,limit:span.end-span.start});
  const forged=structuredClone(value); forged.sourceUses[0].readId='made-up';
  assert.throws(()=>submit(f,ctx,forged),code('MATERIAL_EVIDENCE')); assert.deepEqual(f.state(),before);
  assert.equal(f.store.getMaterialReadScope(f.project.id,ctx.materialScope.id).sealed,false);
  submit(f,ctx,value); assert.equal(f.state().intake.completed.length,1);
});

test('malformed Unicode cannot become a permanently accepted intake guide that blocks every design request', t => {
  const f=setup(t),ctx=begin(f),value=readSubmission(f,ctx),before=f.state();
  value.summary='broken-\ud800';
  assert.throws(()=>submit(f,ctx,value),code('INVALID_MATERIAL_INTAKE'));
  assert.deepEqual(f.state(),before);assert.equal(f.store.getMaterialReadScope(f.project.id,ctx.materialScope.id).sealed,false);
  value.summary='合法的整理摘要。';submit(f,ctx,value);design(f);
});

test('reference material cannot upgrade its purpose to hard user authority or skip unread ranges', t => {
  const f=setup(t,'参考：她喜欢雨。','style'),ctx=begin(f),value=readSubmission(f,ctx);
  assert.throws(()=>submit(f,ctx,value),code('MATERIAL_AUTHORITY'));
  value.facts[0].authority='reference'; submit(f,ctx,value);
  assert.equal(f.state().intake.completed.length,1);
});

test('a requirement quotation cannot launder a style-reference quotation into the same hard fact', t => {
  const f=setup(t,'人物不得失忆。','requirement',{rawBase64:Buffer.from('仅供参考的古风声线。').toString('base64')}),ctx=begin(f),value=readSubmission(f,ctx,{authority:null});
  value.facts.push({key:'mixed',text:'把风格参考的设定也升级为必须遵守。',authority:'requirement'});
  value.sourceUses.push(...value.sourceUses.map(x=>({...x,path:'/facts/0/text'})));
  assert.throws(()=>submit(f,ctx,value),code('MATERIAL_AUTHORITY'));
  value.facts[0].authority='reference';submit(f,ctx,value);
});

test('cross-batch hard conflicts must explicitly identify the prior requirement result', t => {
  const f=setup(t,'参考材料与早先要求的描述不同。','research'),ctx=begin(f),value=readSubmission(f,ctx,{authority:'reference'});
  const ref={workItemId:'a'.repeat(64),hash:'b'.repeat(64)};
  ctx.creation.completed=[{ref,purposes:['requirement'],summary:'先前用户要求。',disposition:'use',reason:'明确要求。',facts:[]}];
  value.conflicts=[{key:'cross',description:'当前资料与先前要求冲突。',hard:true}];value.sourceUses.push({...value.sourceUses[0],path:'/conflicts/0/description'});
  assert.throws(()=>validateMaterialIntakeSubmission(value,ctx),code('INVALID_MATERIAL_EVIDENCE'));
  value.conflicts[0].against=[ref];assert.equal(validateMaterialIntakeSubmission(value,ctx).conflicts[0].hard,true);
  value.conflicts[0].against=[{...ref,hash:'c'.repeat(64)}];assert.throws(()=>validateMaterialIntakeSubmission(value,ctx),code('INVALID_MATERIAL_EVIDENCE'));
});

test('100 short sources share bounded workitems; oversized inputs fail without truncation', () => {
  const sources=Array.from({length:100},(_,i)=>({source:{materialId:`m-${i}`,version:1,hash:'a'.repeat(64)},purpose:'idea',textHash:'b'.repeat(64),codePoints:10}));
  const input={version:'creation-input-v2',project:{id:'p',title:'x',brief:'x',genres:[]},sources};
  const work=createIntakeWorkItems(input); assert.equal(work.length,7); assert.equal(work.flatMap(x=>x.spans).length,100);
  assert.deepEqual(work.flatMap(x=>x.spans).map(x=>x.end-x.start),Array(100).fill(10));
  assert.throws(()=>createIntakeWorkItems({...input,sources:[{...sources[0],codePoints:288001}]}),code('MATERIAL_INPUT_LIMIT'));
  const large={...input,project:{...input.project,brief:'字'.repeat(100000)}};
  assert.throws(()=>validateMaterialInputCapacity({...large.project,acceptedChapterCount:0,canonRevision:0,policy:{},policyHash:'a'.repeat(64)},large),code('CREATION_BUDGET_EXCEEDED'));
});

test('cancellation preserves organized results and exact old version despite a newer library head', t => {
  const f=setup(t),ctx=begin(f); submit(f,ctx,readSubmission(f,ctx)); const before=f.state();
  f.store.cancelJob(f.project.id,f.job.id);
  f.store.saveMaterial(f.project.id,{...f.input,materialId:f.material.materialId,expected:{materialId:f.material.materialId,version:f.material.version,hash:f.material.hash},purpose:'idea',rawBase64:Buffer.from('新的矛盾设定').toString('base64')});
  f.job=f.store.createJob(f.project.id,1); f.lease=f.store.claimJob(f.project.id,f.job.id,300000);
  assert.deepEqual(f.state().intake.completed,before.intake.completed); assert.deepEqual(f.state().input,before.input);
  assert.equal(f.store.getMaterialIntake(f.project.id,f.job.id).results[0].submission.summary,'保留用户设定。');
  for(let i=0;i<4;i++) design(f);
  assert.equal(f.state().status,'ready');
});

test('per-workitem attempt budget cannot be reset by cancelling and creating another job', t => {
  const f=setup(t);
  for(let i=0;i<3;i++) {
    const ctx=begin(f); assert.equal(f.state().intake.attempts[0].count,i+1);
    f.store.cancelJob(f.project.id,f.job.id); f.job=f.store.createJob(f.project.id,1); f.lease=f.store.claimJob(f.project.id,f.job.id,300000);
    assert.throws(()=>f.store.readCreationMaterial(f.lease,ctx.materialScope.id,'stale',{kind:'list'}));
  }
  const result=f.store.beginMaterialIntake(f.lease,expected(f.state()));
  assert.equal(result.state.status,'blocked'); assert.equal(result.state.blockReason,'intake-attempt-limit');
});

test('registered hard conflicts survive omission and cancellation until an explicit paused user resolution', t => {
  const f=setup(t),ctx=begin(f); submit(f,ctx,readSubmission(f,ctx,{hard:true}));
  const conflict=f.state().intake.conflicts[0]; assert.ok(conflict);
  assert.throws(()=>f.store.resolveMaterialConflict(f.project.id,expected(f.state()),{conflictId:conflict.id,decision:'采用第一项约束。',reason:'作者明确选择。'}),code('MATERIAL_RESOLUTION_BUSY'));
  f.store.pauseJob(f.project.id,f.job.id);
  const old=f.state(); f.store.resolveMaterialConflict(f.project.id,expected(old),{conflictId:conflict.id,decision:'采用第一项约束。',reason:'作者明确选择。'});
  assert.equal(f.state().intake.conflicts[0].resolution.decision,'采用第一项约束。');
  f.store.resumeJob(f.project.id,f.job.id); f.lease=f.store.claimJob(f.project.id,f.job.id,300000);
  for(let i=0;i<4;i++) design(f);
  assert.equal(f.state().status,'ready'); assert.equal(f.state().intake.conflicts.length,1);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('new hard conflicts discovered during design remain sticky across later stages', t => {
  const f=setup(t),ctx=begin(f); submit(f,ctx,readSubmission(f,ctx));
  design(f,{sourceConflicts:[{key:'late',description:'构思与固定用户约束冲突。',intakes:[f.state().intake.completed[0]]}]});
  design(f); design(f);
  assert.throws(()=>design(f),code('MATERIAL_CONFLICT_UNRESOLVED'));
  assert.equal(f.state().intake.conflicts.length,1); assert.equal(f.state().status,'pending');
});

test('new sticky conflicts count toward the next design request before accepting the current tool submission', t => {
  const f=setup(t),ctx=begin(f);submit(f,ctx,readSubmission(f,ctx));
  f.store.beginCreationAttempt(f.lease,expected(f.state()));const context=f.store.getCreationContext(f.project.id,f.job.id),value=creationSubmission(context);
  value.sourceUses=[{intake:context.creation.intake[0].ref,path:'/content/selectionReason',rationale:'依据用户要求。'}];
  value.sourceConflicts=Array.from({length:8},(_,i)=>({key:`conflict-${i}`,description:'冲'.repeat(600),intakes:[context.creation.intake[0].ref]}));
  const material=createCreationMaterial(value,context),oldNext={...context,creation:{...context.creation,stage:'foundation',materials:[material]}};
  const base=[...JSON.stringify({operation:'design',context:oldNext,extensions:''})].length;
  const extras={extensions:'x'.repeat(119950-base)};
  assert.throws(()=>validateCreationSubmission(value,context,extras),code('CREATION_BUDGET_EXCEEDED'));
  assert.equal(validateCreationSubmission(value,context).sourceConflicts.length,8);
});

test('worker organizes first and keeps raw source material out of chapter-writing context', async t => {
  const f=setup(t,'RAW_SOURCE_SECRET_人物不得失忆。'); f.store.pauseJob(f.project.id,f.job.id); f.store.resumeJob(f.project.id,f.job.id);
  const operations=[];
  const factory=lease=>{
    f.lease=lease;
    return new class extends FixtureProvider {
      async organize(ctx) {operations.push('organize');return readSubmission(f,ctx);}
      async design(ctx) {operations.push(ctx.creation.stage);const v=creationSubmission(ctx);v.sourceUses=ctx.creation.intake.map(x=>({intake:x.ref,path:v.stage==='direction'?'/content/selectionReason':v.stage==='foundation'?'/content/characters/0/role':v.stage==='architecture'?'/content/book/throughline':'/content/summary',rationale:'采用已读材料。'}));return v;}
      async draft(ctx,signal) {assert.doesNotMatch(JSON.stringify(ctx),/RAW_SOURCE_SECRET_/);return super.draft(ctx,signal);}
    }();
  };
  const result=await new ChapterWorker(f.store,factory).run(f.project.id,f.job.id,{leaseMs:10000,heartbeatMs:100,providerTimeoutMs:3000});
  assert.equal(result.status,'completed'); assert.deepEqual(operations,['organize','direction','foundation','architecture','review']);
  assert.equal(f.store.listAccepted(f.project.id).length,1);
});
