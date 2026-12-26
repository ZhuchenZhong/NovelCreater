import test from 'node:test';
import assert from 'node:assert/strict';
import { validateMaterialIntakeSubmission,validateMaterialIntakeReads,materialIntakeGuide } from '../dist/creation/intake.js';
import { validateCreationSubmission } from '../dist/creation/domain.js';
import { imageCreationFixture,imageRead,imageIntake,acknowledgeRead,requestHooks,succeeded,expected,sourceDesign } from './helpers/image-creation-fixtures.mjs';
const code=value=>error=>error?.code===value;

test('v4 mixed input pins image reference, organizes text first, and limits visual scope to its exact current image',async t=>{
  const f=await imageCreationFixture(t,{text:true});
  assert.equal(f.state().input.version,'creation-input-v4');assert.equal(f.state().intake.workItems.length,2);assert.equal(f.ctx.creation.workItem.kind,undefined);
  assert.equal(f.ctx.materialScope.version,'material-read-v2');assert.equal(f.ctx.materialScope.sources.length,1);
  const imageSource=f.state().input.sources.find(source=>source.kind==='image');assert.deepEqual(imageSource.reference,f.image.imageReference);assert.equal('textHash' in imageSource,false);
  assert.throws(()=>f.store.readCreationMaterial(f.lease,f.ctx.materialScope.id,'wrong-work',{kind:'image',source:imageSource.source}),code('MATERIAL_SOURCE_NOT_ALLOWED'));
  const span=f.ctx.creation.workItem.spans[0],read=f.store.readCreationMaterial(f.lease,f.ctx.materialScope.id,'text',{kind:'text',source:span.source,offset:span.start,limit:span.end-span.start});
  const text={workItemId:f.ctx.creation.workItem.id,disposition:'use',summary:'不可失忆。',reason:'用户要求。',facts:[{key:'memory',text:'不可失忆。',authority:'requirement'}],conflicts:[],sourceUses:[{readId:read.id,source:span.source,textHash:span.textHash,start:0,end:5,quote:'不可失忆。',path:'/facts/0/text'}]};
  f.store.submitMaterialIntake(f.lease,expected(f.state()),f.ctx.materialScope.id,text);f.begin();
  assert.equal(f.ctx.creation.workItem.kind,'image');assert.deepEqual(f.ctx.materialScope.sources,[imageSource.source]);
  assert.throws(()=>f.store.readCreationMaterial(f.lease,f.ctx.materialScope.id,'old-text',{kind:'text',source:span.source,offset:0,limit:1}),code('MATERIAL_SOURCE_NOT_ALLOWED'));
  const visual=imageRead(f);await acknowledgeRead(f,visual);const proposal=imageIntake(f);
  f.store.submitMaterialIntake(f.lease,expected(f.state()),f.ctx.materialScope.id,proposal);
  const context=f.store.getCreationContext(f.project.id,f.job.id);assert.deepEqual(context.creation.input.sources,f.state().input.sources);
  assert.equal(context.creation.intake[1].kind,'image');assert.equal('facts' in context.creation.intake[1],false);assert.deepEqual(context.creation.intake[1].uncertainties,proposal.uncertainties);
});

test('image observation cannot become a hard user requirement; exact description quotations can',async t=>{
  const f=await imageCreationFixture(t,{purpose:'requirement',description:'不可失忆。'}),read=imageRead(f);await acknowledgeRead(f,read);
  const value=imageIntake(f);value.requirements=[{key:'memory',text:'不可失忆。'}];
  const visual={...value.sourceUses[0],path:'/requirements/0/text'};value.sourceUses.push(visual);
  assert.throws(()=>validateMaterialIntakeSubmission(value,f.ctx),code('MATERIAL_AUTHORITY'));
  value.sourceUses[value.sourceUses.length-1]={...visual,basis:'user-description',start:0,end:5,quote:'不可失忆。'};
  validateMaterialIntakeReads(f.ctx,[read],value);
  const wrong=structuredClone(value);wrong.sourceUses.at(-1).quote='允许失忆。';assert.throws(()=>validateMaterialIntakeSubmission(wrong,f.ctx),code('INVALID_MATERIAL_EVIDENCE'));
  const idea=structuredClone(f.ctx);idea.creation.workItem.image.purpose='idea';assert.throws(()=>validateMaterialIntakeSubmission(value,idea),code('MATERIAL_AUTHORITY'));
  f.store.submitMaterialIntake(f.lease,expected(f.state()),f.ctx.materialScope.id,value);assert.equal(f.state().intake.completed.length,1);
});

test('missing required image intent persists a hard conflict across all stages and requires explicit user resolution',async t=>{
  const f=await imageCreationFixture(t,{purpose:'requirement',description:''}),read=imageRead(f);await acknowledgeRead(f,read);
  const value=imageIntake(f);assert.throws(()=>validateMaterialIntakeSubmission(value,f.ctx),code('MATERIAL_AUTHORITY'));
  value.conflicts=[{key:'intent',description:'缺少明确用户要求。',hard:true}];value.sourceUses.push({...value.sourceUses[0],path:'/conflicts/0/description'});
  f.store.submitMaterialIntake(f.lease,expected(f.state()),f.ctx.materialScope.id,value);
  const conflict=f.state().intake.conflicts[0];
  for(let i=0;i<3;i++){f.store.beginCreationAttempt(f.lease,expected(f.state()));f.store.submitCreation(f.lease,expected(f.state()),sourceDesign(f.store.getCreationContext(f.project.id,f.job.id)));assert.deepEqual(f.state().intake.conflicts,[conflict]);}
  f.store.beginCreationAttempt(f.lease,expected(f.state()));const ctx=f.store.getCreationContext(f.project.id,f.job.id);
  assert.throws(()=>validateCreationSubmission(sourceDesign(ctx),ctx),code('MATERIAL_CONFLICT_UNRESOLVED'));
  f.store.pauseJob(f.project.id,f.job.id);f.store.resolveMaterialConflict(f.project.id,expected(f.state()),{conflictId:conflict.id,decision:'仅按配色参考，不作为硬要求。',reason:'用户明确本图用途。'});
  assert.equal(f.state().intake.conflicts[0].resolution.decision,'仅按配色参考，不作为硬要求。');
});

test('read receipts alone and prior/same request cannot authorize visual organization; later successful delivery can',async t=>{
  const f=await imageCreationFixture(t),hooks=requestHooks(f),earlier=await hooks.beforeRequest();
  const read=imageRead(f);await hooks.afterRequest(earlier,succeeded);const before=f.state(),value=imageIntake(f);
  assert.throws(()=>f.store.recordMaterialImageDelivery(f.lease,f.ctx.materialScope.id,{readId:read.id,requestId:earlier,viewHash:read.result.view.hash,wireHash:read.result.view.hash}),code('MATERIAL_IMAGE_DELIVERY'));
  assert.throws(()=>f.store.submitMaterialIntake(f.lease,expected(f.state()),f.ctx.materialScope.id,value),code('MATERIAL_EVIDENCE'));
  assert.deepEqual(f.state(),before);assert.equal(f.store.getMaterialReadScope(f.project.id,f.ctx.materialScope.id).sealed,false);
  await acknowledgeRead(f,read);f.store.submitMaterialIntake(f.lease,expected(f.state()),f.ctx.materialScope.id,value);
  const result=f.store.getMaterialIntake(f.project.id,f.job.id).results[0];assert.equal(materialIntakeGuide(result).kind,'image');
});
