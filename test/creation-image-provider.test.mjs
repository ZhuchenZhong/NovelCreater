import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {createApiConnection} from '../dist/agent/api-connection.js';
import {createChatGptConnection} from '../dist/agent/chatgpt-connection.js';
import {PiLiteraryProvider} from '../dist/agent/pi-literary-provider.js';
import {CopilotLiteraryProvider} from '../dist/agent/copilot-literary-provider.js';
import {imageCreationFixture,imageIntake,requestHooks,finishImageDesign,sourceDesign} from './helpers/image-creation-fixtures.mjs';
import {fixtureModel} from './helpers/pi-stream.mjs';

function images(value,out=[]) {
  if(Array.isArray(value))for(const child of value)images(child,out);
  else if(value&&typeof value==='object') {
    if(value.type==='input_image')out.push(value.image_url);
    else if(value.type==='image_url')out.push(value.image_url.url);
    else for(const child of Object.values(value))images(child,out);
  }
  return out;
}
function latestContext(body) {
  for(const value of (body.messages??body.input).toReversed()) {
    const content=value.role==='tool'?value.content:value.type==='function_call_output'?value.output:undefined;
    if(typeof content==='string'){try{const parsed=JSON.parse(content);if(parsed.context)return parsed.context;}catch{}}
    if(Array.isArray(content))for(const block of content){if(typeof block.text==='string'){try{const parsed=JSON.parse(block.text);if(parsed.context)return parsed.context;}catch{}}}
  }
  throw Error('Missing context result');
}
function operation(f,body,index) {
  const picture=images(body);
  if(index===2){assert.equal(picture.length,1);const bytes=Buffer.from(picture[0].split(',')[1],'base64');assert.equal(createHash('sha256').update(bytes).digest('hex'),f.image.extraction.view.hash);assert.equal(bytes.length,f.image.extraction.view.bytes);}
  else assert.deepEqual(picture,[],'each operation must have fresh history without prior image pixels');
  if(index===0 || index>=3 && (index-3)%2===0){assert.equal((body.messages??body.input).some(item=>item.role==='tool'||item.type==='function_call_output'),false);return ['read_context',{}];}
  if(index===1)return ['read_material_image',{source:f.ctx.creation.workItem.image.source}];
  if(index===2)return ['submit_material_intake',imageIntake(f)];
  const ctx=latestContext(body);assert.equal(ctx.creation.input.version,'creation-input-v4');assert.equal(ctx.creation.intake[0].kind,'image');assert.ok(ctx.creation.intake[0].uncertainties.length);assert.equal('facts' in ctx.creation.intake[0],false);
  return ['submit_design',sourceDesign(ctx)];
}
function responsesTool(response,name,args,namespace) {
  response.writeHead(200,{'content-type':'text/event-stream'});const emit=value=>response.write(`data: ${JSON.stringify(value)}\n\n`);
  const item={id:`fc_${name}`,call_id:`call_${name}`,type:'function_call',name,arguments:'',status:'in_progress',...(namespace?{namespace:'novel'}:{})},done={...item,arguments:JSON.stringify(args),status:'completed'};
  emit({type:'response.created',response:{id:'response',object:'response',status:'in_progress',output:[]}});
  emit({type:'response.output_item.added',output_index:0,item});emit({type:'response.function_call_arguments.delta',output_index:0,item_id:item.id,delta:done.arguments});
  emit({type:'response.function_call_arguments.done',output_index:0,item_id:item.id,arguments:done.arguments});emit({type:'response.output_item.done',output_index:0,item:done});
  emit({type:'response.completed',response:{id:'response',object:'response',status:'completed',output:[done],usage:{input_tokens:120,output_tokens:37,total_tokens:157,input_tokens_details:{cached_tokens:41},output_tokens_details:{reasoning_tokens:9}}}});response.end();
}
function completionsTool(response,name,args) {
  response.writeHead(200,{'content-type':'text/event-stream'});const emit=value=>response.write(`data: ${JSON.stringify(value)}\n\n`),base={id:`completion-${name}`,object:'chat.completion.chunk',created:1,model:'gpt-4.1'};
  const batch=Array.isArray(name)?name:[[name,args]];
  emit({...base,choices:[{index:0,delta:{role:'assistant',tool_calls:batch.map(([name,args],index)=>({index,id:`call_${name}`,type:'function',function:{name,arguments:JSON.stringify(args)}}))},finish_reason:null}]});
  emit({...base,choices:[{index:0,delta:{},finish_reason:'tool_calls'}]});emit({...base,choices:[],usage:{prompt_tokens:120,completion_tokens:37,total_tokens:157,prompt_tokens_details:{cached_tokens:41},completion_tokens_details:{reasoning_tokens:9}}});response.end('data: [DONE]\n\n');
}
async function loopback(t,f,protocol,namespace=false,sameTurn=false) {
  const requests=[],failures=[];const server=createServer((request,response)=>{void(async()=>{try{
    const chunks=[];for await(const chunk of request)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString('utf8')),index=requests.length;requests.push(body);
    const [name,args]=operation(f,body,index);
    if(sameTurn&&index===1) {
      const source=f.ctx.creation.workItem.image;
      const early={kind:'image',workItemId:f.ctx.creation.workItem.id,disposition:'use',summary:'尚未实际看到。',reason:'伪造提前提交测试。',observations:[],proposals:[],requirements:[],uncertainties:[],conflicts:[],
        sourceUses:[{kind:'image',basis:'visual',readId:'not-yet-read',source:source.source,artifactHash:source.image.artifactHash,viewHash:source.image.view.hash,path:'/summary'}]};
      completionsTool(response,[[name,args],['submit_material_intake',early]]);
    } else {
      if(sameTurn&&index===2)assert.match(JSON.stringify(body),/下一模型轮/);
      (protocol==='openai-responses'?responsesTool:completionsTool)(response,name,args,namespace);
    }
  }catch(error){failures.push(error);response.writeHead(500);response.end();}})();});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  return {requests,baseUrl:`http://127.0.0.1:${server.address().port}/v1`,verify(){if(failures.length)throw failures[0];}};
}
function verifyLedger(f,source) {
  const requests=f.store.listModelRequests(f.project.id,f.job.id);assert.equal(requests.length,11);assert.ok(requests.every(request=>request.status==='settled'&&request.outcome.status==='succeeded'&&request.outcome.usage.inputTokens===120&&request.outcome.usage.outputTokens===37));
  const manifest=f.store.getMaterialReadManifest(f.project.id,f.ctx.materialScope.id);assert.equal(manifest.imageDeliveries.length,1);assert.equal(manifest.imageDeliveries[0].requestId,requests[2].id);assert.equal(manifest.scope.sealed,true);
  const billing=f.store.listBillingRequests({projectId:f.project.id});assert.equal(billing.rows.length,11);assert.ok(billing.rows.every(row=>row.source===source));
}
for(const protocol of ['openai-completions','openai-responses'])test(`Pi ${protocol} sends exact host image, seals its successful request, then completes four fresh design operations`,async t=>{
  const f=await imageCreationFixture(t),server=await loopback(t,f,protocol);
  const connection=createApiConnection({id:'visual-fixture',protocol,baseUrl:server.baseUrl,modelId:'gpt-4.1',imageInput:true},'synthetic-fixture-key',{hooks:requestHooks(f,'custom-api',protocol),imageTransport:f.access.imageTransport,timeoutMs:10000});
  try{await finishImageDesign(f,new PiLiteraryProvider({...connection,materials:f.access}));}finally{await connection.drain();server.verify();}
  verifyLedger(f,'custom-api');assert.equal(server.requests.length,11);
});
test('ChatGPT namespace route acknowledges an image only after the outer durable request settles and completes v4 design',async t=>{
  const f=await imageCreationFixture(t,{target:'scene'}),server=await loopback(t,f,'openai-responses',true);
  const connection=createChatGptConnection({id:'visual-fixture',registrationId:'oaiapp_visual_fixture',modelId:'gpt-4.1',imageInput:true},{async useAccessToken(_id,execute,signal){return execute('synthetic-access-fixture',signal);}},
    {hooks:requestHooks(f,'chatgpt','openai-responses'),imageTransport:f.access.imageTransport,timeoutMs:10000,createTransport(profile,key,options){return createApiConnection({...profile,baseUrl:server.baseUrl},key,options);}});
  try{await finishImageDesign(f,new PiLiteraryProvider({...connection,materials:f.access}));}finally{await connection.drain();server.verify();}
  verifyLedger(f,'chatgpt');assert.equal(server.requests.length,11);
});
test('native Copilot final SDK request retains exact prepared pixels and completes image-backed four-stage design',async t=>{
  const f=await imageCreationFixture(t),requests=[];
  const provider=new CopilotLiteraryProvider({modelId:'gpt-4.1',accountId:'offline-visual',supportsVision:true,experimental:true,timeoutMs:10000,materials:f.access,hooks:requestHooks(f,'copilot','copilot-sdk'),
    authorization:{async useAccessToken(_id,execute,signal){return execute('gho_synthetic_visual',signal);}},
    testOnly:{provider:{type:'openai',wireApi:'completions',baseUrl:'http://127.0.0.1:9/v1',apiKey:'unused-fixture'},fetch:async(_url,init)=>{
      const body=JSON.parse(init.body),index=requests.length;requests.push(body);const [name,args]=operation(f,body,index);
      return Response.json({id:'visual-fixture',object:'chat.completion',created:1,model:'gpt-4.1',choices:[{index:0,message:{role:'assistant',content:null,tool_calls:[{id:`call_${name}`,type:'function',function:{name,arguments:JSON.stringify(args)}}]},finish_reason:'tool_calls'}],usage:{prompt_tokens:120,completion_tokens:37,total_tokens:157,prompt_tokens_details:{cached_tokens:41},completion_tokens_details:{reasoning_tokens:9}}});
    }}});
  try{await finishImageDesign(f,provider);}finally{await provider.drain();}
  verifyLedger(f,'copilot');assert.equal(requests.length,11);
});
test('unverified image capability fails before either provider can create a model request',async t=>{
  const f=await imageCreationFixture(t);let calls=0;
  const pi=new PiLiteraryProvider({model:{...fixtureModel,input:['text']},streamFn:()=>{calls++;throw Error('Must not run');},materials:f.access});
  await assert.rejects(pi.organize(f.ctx,new AbortController().signal),error=>error.code==='MATERIAL_IMAGE_UNSUPPORTED');
  const copilot=new CopilotLiteraryProvider({modelId:'gpt-4.1',accountId:'offline-visual',experimental:true,materials:f.access,authorization:{async useAccessToken(){calls++;throw Error('Must not run');}},hooks:requestHooks(f)});
  await assert.rejects(copilot.organize(f.ctx,new AbortController().signal),error=>error.code==='MATERIAL_IMAGE_UNSUPPORTED');assert.equal(calls,0);assert.deepEqual(f.store.listModelRequests(f.project.id,f.job.id),[]);
});
test('native Copilot rejects SDK-resized image dimensions before any request or authorization',async t=>{
  const f=await imageCreationFixture(t,{width:2048,height:32});let calls=0;
  assert.equal(f.ctx.creation.workItem.image.image.view.width,2048);
  const copilot=new CopilotLiteraryProvider({modelId:'gpt-4.1',accountId:'offline-visual',supportsVision:true,experimental:true,materials:f.access,authorization:{async useAccessToken(){calls++;throw Error('Must not run');}},hooks:requestHooks(f)});
  await assert.rejects(copilot.organize(f.ctx,new AbortController().signal),error=>error.code==='MATERIAL_IMAGE_COPILOT_SIZE');assert.equal(calls,0);assert.deepEqual(f.store.listModelRequests(f.project.id,f.job.id),[]);
});
test('a same-round image read plus submission is rejected before the later acknowledged visual request',async t=>{
  const f=await imageCreationFixture(t),server=await loopback(t,f,'openai-completions',false,true);
  const connection=createApiConnection({id:'visual-fixture',protocol:'openai-completions',baseUrl:server.baseUrl,modelId:'gpt-4.1',imageInput:true},'synthetic-fixture-key',{hooks:requestHooks(f),imageTransport:f.access.imageTransport,timeoutMs:10000});
  try{await finishImageDesign(f,new PiLiteraryProvider({...connection,materials:f.access}));}finally{await connection.drain();server.verify();}
  verifyLedger(f,'custom-api');assert.equal(server.requests.length,11);assert.equal(f.state().intake.attempts[0].count,1);
});
