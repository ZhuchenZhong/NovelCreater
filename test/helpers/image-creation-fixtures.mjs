import assert from 'node:assert/strict';
import sharp from 'sharp';
import { NovelStore } from '../../dist/core/store.js';
import { prepareImageMaterial } from '../../dist/materials/image-admission.js';
import { createLiteraryMaterialAccess } from '../../dist/agent/material-tools.js';
import { creationSubmission } from './creation-fixtures.mjs';

export const expected = state => ({ revision:state.revision,hash:state.hash });
export const succeeded = {status:'succeeded',errorCode:null,usage:{status:'known',inputTokens:120,outputTokens:37,cachedInputTokens:41,reasoningTokens:9}};
export async function imageCreationFixture(t,{purpose='idea',description='参考配色，身份与剧情由创作设计决定。',text=false,target='character',width=4,height=3}={}) {
  const store=new NovelStore(':memory:');t.after(()=>store.close());
  const project=store.createProject({title:'图像参考开书',genres:['关系'],brief:'依据材料形成创作提案。'});
  const raw=await sharp({create:{width,height,channels:3,background:'#23587a'}}).png().toBuffer();
  const cap=await prepareImageMaterial(project.id,0,raw,'png');
  const image=store.savePreparedImageMaterial(project.id,{filename:'参考.png',title:'人物或场景参考',sourceNote:'原创机制夹具',format:'png',encoding:'binary',purpose,selected:true,hidden:false,rawBase64:raw.toString('base64'),imageReference:{target,description,focus:['配色']}},cap);
  if(text)store.saveMaterial(project.id,{filename:'设定.txt',title:'正文要求',sourceNote:'',format:'txt',encoding:'utf-8',purpose:'requirement',selected:true,hidden:false,rawBase64:Buffer.from('不可失忆。').toString('base64')});
  const job=store.createJob(project.id,1),lease=store.claimJob(project.id,job.id,300000);
  const f={store,project,image,job,lease,state:()=>store.getJobCreation(project.id,job.id).state};
  f.begin=()=>{store.beginMaterialIntake(lease,expected(f.state()));f.ctx=store.getMaterialIntakeContext(lease);return f.ctx;};
  f.access=createLiteraryMaterialAccess(store,lease);f.begin();return f;
}
export function imageIntake(f) {
  const read=f.store.getMaterialReadManifest(f.project.id,f.ctx.materialScope.id).reads.findLast(read=>read.result.kind==='image');assert.ok(read);
  const evidence=path=>({kind:'image',basis:'visual',readId:read.id,source:read.result.source,artifactHash:read.result.artifactHash,viewHash:read.result.view.hash,path});
  return {kind:'image',workItemId:f.ctx.creation.workItem.id,disposition:'use',summary:'蓝色参考，不绑定人物身份。',reason:'用于创意参考。',
    observations:[{key:'blue',text:'蓝色块面。',certainty:'clear'}],proposals:[{key:'coat',text:'可用于外套配色。',basedOn:['blue']}],requirements:[],uncertainties:[{key:'identity',text:'人物身份未知。'}],conflicts:[],
    sourceUses:['/observations/0/text','/proposals/0/text','/uncertainties/0/text'].map(evidence)};
}
export function imageRead(f,id='image-read') {return f.store.readCreationMaterial(f.lease,f.ctx.materialScope.id,id,{kind:'image',source:f.ctx.creation.workItem.image.source});}
export function requestHooks(f,source='custom-api',protocol='openai-completions') {
  return {async beforeRequest(preparation){return f.store.beginModelRequest(f.lease,{connectionId:'visual-fixture',modelId:'gpt-4.1',protocol,billing:{source,mode:source==='custom-api'?'api':'subscription',displayName:'本地图片机制',revision:null,activity:{operation:f.state().intake.completed.length<f.state().intake.workItems.length?'organize':'design',...(f.state().intake.completed.length===f.state().intake.workItems.length?{creationStage:f.state().stage}:{})}}},preparation).id;},
    async afterRequest(id,outcome){f.store.finishModelRequest(f.lease,id,outcome);},async closeRequestAccounting(id){f.store.closeModelRequestAccounting(f.lease,id);}};
}
export async function acknowledgeRead(f,read) {
  const hooks=requestHooks(f),id=await hooks.beforeRequest({image:{scopeId:f.ctx.materialScope.id,readId:read.id,viewHash:read.result.view.hash}});await hooks.afterRequest(id,succeeded);
  f.store.recordMaterialImageDelivery(f.lease,f.ctx.materialScope.id,{readId:read.id,requestId:id,viewHash:read.result.view.hash,wireHash:read.result.view.hash});return id;
}
export function sourceDesign(ctx) {
  const value=creationSubmission(ctx),path=value.stage==='direction'?'/content/selectionReason':value.stage==='foundation'?'/content/characters/0/role':value.stage==='architecture'?'/content/book/throughline':'/content/summary';
  value.sourceUses=ctx.creation.intake.map(guide=>({intake:guide.ref,path,rationale:'采用封存提案并保留不确定性。'}));return value;
}
export async function finishImageDesign(f,provider) {
  const value=await provider.organize(f.ctx,new AbortController().signal);
  f.store.submitMaterialIntake(f.lease,expected(f.state()),f.ctx.materialScope.id,value);
  for(let stage=0;stage<4;stage++) {
    f.store.beginCreationAttempt(f.lease,expected(f.state()));const ctx=f.store.getCreationContext(f.project.id,f.job.id);
    f.store.submitCreation(f.lease,expected(f.state()),await provider.design(ctx,new AbortController().signal));
  }
  assert.equal(f.state().status,'ready');assert.equal(f.store.listAccepted(f.project.id).length,0);
}
