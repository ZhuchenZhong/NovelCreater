import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { getCurrentTools } from '@earendil-works/pi-ai';
import { NovelStore } from '../dist/core/store.js';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createLiteraryMaterialAccess } from '../dist/agent/material-tools.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { fixtureModel,scriptedStream,calls,call,results } from './helpers/pi-stream.mjs';

const expected=s=>({revision:s.revision,hash:s.hash});
function fixture(t) {
  const store=new NovelStore(':memory:');t.after(()=>store.close());
  const project=store.createProject({title:'来源工具',genres:['关系'],brief:'依据上传设定创作。'});
  store.saveMaterial(project.id,{filename:'设定.txt',title:'用户设定',sourceNote:'原创夹具',format:'txt',encoding:'utf-8',purpose:'requirement',selected:true,hidden:false,rawBase64:Buffer.from('RAW_PROVENANCE_CANARY_主人公不能失忆。').toString('base64')});
  const job=store.createJob(project.id,1),lease=store.claimJob(project.id,job.id,300000);
  const f={store,project,job,lease,ctx:null};
  f.state=()=>store.getJobCreation(project.id,job.id).state;
  store.beginMaterialIntake(lease,expected(f.state()));f.ctx=store.getMaterialIntakeContext(lease);
  f.access=createLiteraryMaterialAccess(store,lease);
  return f;
}
function intake(f) {
  const span=f.ctx.creation.workItem.spans[0],read=f.store.getMaterialReadManifest(f.project.id,f.ctx.materialScope.id).reads.findLast(x=>x.result.kind==='text');
  return {workItemId:f.ctx.creation.workItem.id,disposition:'use',summary:'人物不能失忆。',reason:'用户明确设定。',facts:[],conflicts:[],sourceUses:[{readId:read.id,source:span.source,textHash:span.textHash,start:span.start,end:span.start+1,quote:'R',path:'/summary'}]};
}
const readArgs=f=>{const s=f.ctx.creation.workItem.spans[0];return {source:s.source,offset:s.start,limit:s.end-s.start};};
function design(ctx) {
  const v=creationSubmission(ctx),path=v.stage==='direction'?'/content/selectionReason':v.stage==='foundation'?'/content/characters/0/role':v.stage==='architecture'?'/content/book/throughline':'/content/summary';
  v.sourceUses=ctx.creation.intake.map(x=>({intake:x.ref,path,rationale:'引用固定整理结果。'}));return v;
}
async function run(f,provider) {
  const signal=new AbortController().signal,value=await provider.organize(f.ctx,signal);
  f.store.submitMaterialIntake(f.lease,expected(f.state()),f.ctx.materialScope.id,value);
  for(let i=0;i<4;i++) {
    f.store.beginCreationAttempt(f.lease,expected(f.state()));const ctx=f.store.getCreationContext(f.project.id,f.job.id);
    f.store.submitCreation(f.lease,expected(f.state()),await provider.design(ctx,signal));
  }
  assert.equal(f.state().status,'ready');assert.equal(f.state().revision,10);
}

test('Pi actual tool loop reads sources, rejects partial coverage inside the same durable attempt, then completes source-backed design',async t=>{
  const f=fixture(t),script=[
    transcript=>{assert.deepEqual(getCurrentTools(transcript.messages).map(x=>x.name).sort(),['list_materials','read_context','read_material','search_materials','submit_material_intake']);return calls(call('context','read_context',{}));},
    calls(call('partial','read_material',{...readArgs(f),limit:1})),
    ()=>calls(call('invalid','submit_material_intake',intake(f))),
    transcript=>{assert.match(JSON.stringify(results(transcript)),/MATERIAL_COVERAGE/);assert.equal(f.state().intake.attempts[0].count,1);return calls(call('complete','read_material',readArgs(f)));},
    transcript=>{assert.match(JSON.stringify(results(transcript)),/RAW_PROVENANCE_CANARY_/);return calls(call('submit','submit_material_intake',intake(f)));},
  ];
  for(const stage of ['direction','foundation','architecture','review'])script.push(
    transcript=>{assert.equal(transcript.messages.some(x=>x.role==='toolResult'),false);assert.deepEqual(getCurrentTools(transcript.messages).map(x=>x.name).sort(),['read_context','submit_design']);return calls(call('context-'+stage,'read_context',{}));},
    transcript=>{const ctx=JSON.parse(results(transcript).at(-1).content[0].text).context;assert.equal(ctx.creation.stage,stage);assert.doesNotMatch(JSON.stringify(ctx),/RAW_PROVENANCE_CANARY_/);return calls(call('submit-'+stage,'submit_design',design(ctx)));},
  );
  const stream=scriptedStream(script),provider=new PiLiteraryProvider({model:fixtureModel,streamFn:stream.streamFn,materials:f.access});
  await run(f,provider);stream.verify();assert.equal(f.state().intake.attempts[0].count,1);
});

test('Pi rejects a fresh source read and submission in the same model round even when older evidence already exists',async t=>{
  const f=fixture(t),stream=scriptedStream([
    calls(call('context','read_context',{})),calls(call('source','read_material',readArgs(f))),
    ()=>calls(call('new-source','read_material',readArgs(f)),call('same-round','submit_material_intake',intake(f))),
    transcript=>{assert.ok(results(transcript).some(x=>x.toolName==='submit_material_intake'&&x.isError));return calls(call('next-round','submit_material_intake',intake(f)));},
  ]);
  const provider=new PiLiteraryProvider({model:fixtureModel,streamFn:stream.streamFn,materials:f.access});
  const value=await provider.organize(f.ctx,new AbortController().signal);stream.verify();
  f.store.submitMaterialIntake(f.lease,expected(f.state()),f.ctx.materialScope.id,value);assert.equal(f.state().intake.completed.length,1);
});

test('cancelled Pi material access cannot execute a late read or persist an intake result',async t=>{
  const f=fixture(t),stop=new AbortController();let called=0;
  const stream=scriptedStream([calls(call('context','read_context',{})),()=>{stop.abort();return calls(call('late','read_material',readArgs(f)));}]);
  const access={...f.access,async execute(...args){called++;return f.access.execute(...args);}};
  const provider=new PiLiteraryProvider({model:fixtureModel,streamFn:stream.streamFn,materials:access});
  await assert.rejects(provider.organize(f.ctx,stop.signal));stream.verify();assert.equal(called,0);
  assert.equal(f.store.getMaterialReadManifest(f.project.id,f.ctx.materialScope.id).reads.length,0);assert.equal(f.state().intake.completed.length,0);
});

function completion(name,args,batch=[{name,args}]) {
  return Response.json({id:'material-fixture',object:'chat.completion',created:1,model:'gpt-4.1',choices:[{index:0,message:{role:'assistant',content:null,tool_calls:batch.map((x,i)=>({id:`call-${i}-${x.name}`,type:'function',function:{name:x.name,arguments:JSON.stringify(x.args)}}))},finish_reason:'tool_calls'}],usage:{prompt_tokens:120,completion_tokens:37,total_tokens:157,prompt_tokens_details:{cached_tokens:41},completion_tokens_details:{reasoning_tokens:9}}});
}
function scriptedOperation(f,body,index,readPayload) {
  if(index===0)return ['read_context',{}];
  if(index===1)return ['read_material',readArgs(f)];
  if(index===2)return ['submit_material_intake',intake(f)];
  if((index-3)%2===0)return ['read_context',{}];
  return ['submit_design',design(readPayload(body).context)];
}
test('native Copilot carries exact material receipt through intake and all four design stages',async t=>{
  const f=fixture(t),requests=[],outcomes=[];
  const provider=new CopilotLiteraryProvider({modelId:'gpt-4.1',accountId:'offline-material-fixture',authorization:{async useAccessToken(_id,operation,signal){return operation('gho_synthetic_material_fixture',signal);}},experimental:true,timeoutMs:10000,materials:f.access,
    hooks:{async beforeRequest(){return `req-${requests.length}`;},async afterRequest(id,outcome){outcomes.push({id,outcome});}},
    testOnly:{provider:{type:'openai',wireApi:'completions',baseUrl:'http://127.0.0.1:9/v1',apiKey:'unused-fixture'},fetch:async(_url,init)=>{
      const body=JSON.parse(init.body),index=requests.length;requests.push(body);
      assert.ok(body.tools.some(x=>x.function.name===(index<3?'submit_material_intake':'submit_design')));
      if(index===2)assert.match(JSON.stringify(body.messages),/RAW_PROVENANCE_CANARY_/);
      const [name,args]=scriptedOperation(f,body,index,b=>JSON.parse(b.messages.findLast(x=>x.role==='tool').content));return completion(name,args);
    }}});
  try{await run(f,provider);}finally{await provider.drain();}
  assert.equal(requests.length,11);assert.equal(outcomes.length,11);assert.ok(outcomes.every(x=>x.outcome.status==='succeeded'&&x.outcome.usage.inputTokens===120));
});

test('native Copilot also rejects same-request source-plus-submit and settles every consumed request',async t=>{
  const f=fixture(t),outcomes=[],requests=[];
  const provider=new CopilotLiteraryProvider({modelId:'gpt-4.1',accountId:'offline-material-fixture',authorization:{async useAccessToken(_id,operation,signal){return operation('gho_synthetic_material_fixture',signal);}},experimental:true,timeoutMs:10000,materials:f.access,
    hooks:{async beforeRequest(){return `req-${requests.length}`;},async afterRequest(id,outcome){outcomes.push({id,outcome});}},
    testOnly:{provider:{type:'openai',wireApi:'completions',baseUrl:'http://127.0.0.1:9/v1',apiKey:'unused-fixture'},fetch:async(_url,init)=>{
      const body=JSON.parse(init.body),index=requests.length;requests.push(body);
      if(index===0)return completion('read_context',{});
      if(index===1)return completion('read_material',readArgs(f));
      if(index===2)return completion('',{},[{name:'read_material',args:readArgs(f)},{name:'submit_material_intake',args:intake(f)}]);
      assert.equal(index,3);assert.match(JSON.stringify(body.messages),/later model request/);return completion('submit_material_intake',intake(f));
    }}});
  try{const value=await provider.organize(f.ctx,new AbortController().signal);f.store.submitMaterialIntake(f.lease,expected(f.state()),f.ctx.materialScope.id,value);}finally{await provider.drain();}
  assert.equal(requests.length,4);assert.equal(outcomes.length,4);assert.ok(outcomes.every(x=>x.outcome.status==='succeeded'&&x.outcome.usage.inputTokens===120));
});

function responseTool(response,name,args) {
  response.writeHead(200,{'content-type':'text/event-stream'});
  const emit=value=>response.write(`data: ${JSON.stringify(value)}\n\n`),id='fc_'+name,item={type:'function_call',id,call_id:'call_'+name,namespace:'novel',name,arguments:'',status:'in_progress'},finished={...item,arguments:JSON.stringify(args),status:'completed'};
  emit({type:'response.created',response:{id:'response',status:'in_progress',output:[]}});
  emit({type:'response.output_item.added',output_index:0,item});
  emit({type:'response.function_call_arguments.delta',output_index:0,item_id:id,delta:finished.arguments});
  emit({type:'response.function_call_arguments.done',output_index:0,item_id:id,arguments:finished.arguments});
  emit({type:'response.output_item.done',output_index:0,item:finished});
  emit({type:'response.completed',response:{id:'response',status:'completed',output:[finished],usage:{input_tokens:120,output_tokens:37,total_tokens:157}}});response.end();
}
test('ChatGPT namespace allowlist and real loopback HTTP support material tools before source-backed design',async t=>{
  const f=fixture(t),requests=[],outcomes=[],failures=[];
  const server=createServer((request,response)=>{void(async()=>{try{
    const chunks=[];for await(const chunk of request)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString('utf8')),index=requests.length;requests.push(body);
    assert.equal(body.tools[0].type,'namespace');assert.equal(body.tools[0].name,'novel');
    assert.ok(body.tools[0].tools.some(x=>x.name===(index<3?'submit_material_intake':'submit_design')));
    if(index===2)assert.match(JSON.stringify(body.input),/RAW_PROVENANCE_CANARY_/);
    const [name,args]=scriptedOperation(f,body,index,b=>JSON.parse(b.input.findLast(x=>x.type==='function_call_output').output));responseTool(response,name,args);
  }catch(error){failures.push(error);response.writeHead(500);response.end();}})();});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const connection=createChatGptConnection({id:'chatgpt-material',registrationId:'oaiapp_material_fixture',modelId:'fixture-model'},{async useAccessToken(_id,operation,signal){return operation('synthetic-access-fixture',signal);}},
    {timeoutMs:10000,hooks:{async beforeRequest(){return `req-${requests.length}`;},async afterRequest(id,outcome){outcomes.push({id,outcome});}},
    createTransport(profile,key,options){return createApiConnection({...profile,baseUrl:`http://127.0.0.1:${server.address().port}/v1`},key,options);}});
  try{await run(f,new PiLiteraryProvider({...connection,materials:f.access}));}finally{await connection.drain();}
  if(failures.length)throw failures[0];assert.equal(requests.length,11);assert.equal(outcomes.length,11);assert.ok(outcomes.every(x=>x.outcome.status==='succeeded'&&x.outcome.usage.inputTokens===120));
});
