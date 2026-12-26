import assert from 'node:assert/strict';
import nodeTest from 'node:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import sharp from 'sharp';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { CopilotHttpHandler } from '../dist/agent/copilot-request-handler.js';

const defer = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };
const test = (name,fn) => nodeTest(name,{timeout:20_000},fn);
const tick = () => new Promise(resolve => setImmediate(resolve));
const pixels=await sharp({create:{width:4,height:3,channels:3,background:'#567890'}}).png().toBuffer();
const spec={scopeId:'scope',readId:'read',toolCallId:'image-call',source:{materialId:'image',version:1,hash:'a'.repeat(64)},artifactHash:'b'.repeat(64),viewHash:createHash('sha256').update(pixels).digest('hex'),mimeType:'image/png',bytes:pixels.length};
const preparation={image:{scopeId:spec.scopeId,readId:spec.readId,viewHash:spec.viewHash}};
const textContext={messages:[{role:'user',content:'Return a short answer.',timestamp:1}]};
const imageContext={messages:[...textContext.messages,{role:'toolResult',toolCallId:'image-call',toolName:'read_material_image',content:[{type:'text',text:'reference metadata'},{type:'image',mimeType:'image/png',data:pixels.toString('base64')}],isError:false,timestamp:2}]};
function imageTransport(acknowledge) { return {prepare:context=>context===imageContext?[spec]:[],pending:()=>[spec],acknowledge}; }
async function fixture(t,protocol,{stall=false,billing=false}={}) {
  const received=defer(), requests=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));received.resolve();
    if(stall)return;
    res.writeHead(200,{'content-type':'text/event-stream',...(billing?{'x-generation-id':'gen-fixture'}:{})});
    const send=value=>res.write(`data: ${JSON.stringify(value)}\n\n`);
    if(protocol==='openai-completions'){
      const base={id:'reply',object:'chat.completion.chunk',created:1,model:'fixture'};
      send({...base,choices:[{index:0,delta:{role:'assistant',content:'完成'},finish_reason:null}]});
      send({...base,choices:[{index:0,delta:{},finish_reason:'stop'}]});
      send({...base,choices:[],usage:{prompt_tokens:20,completion_tokens:3,total_tokens:23,...(billing?{cost:0.000001}:{})}});
      res.write('data: [DONE]\n\n');
    }else{
      send({type:'response.created',response:{id:'reply',object:'response',status:'in_progress',output:[]}});
      send({type:'response.completed',response:{id:'reply',object:'response',status:'completed',output:[],usage:{input_tokens:20,output_tokens:3,total_tokens:23}}});
    }
    res.end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  return {requests,received:received.promise,baseUrl:`http://127.0.0.1:${server.address().port}/v1`};
}
const api=(server,protocol,hooks,extra={})=>createApiConnection({id:'fixture',protocol,baseUrl:server.baseUrl,modelId:'fixture',imageInput:true},'synthetic-key',{hooks,...extra});
async function result(connection,context=textContext,options={}) {
  const stream=await connection.streamFn(connection.model,context,options);
  for await(const event of stream){}
  return stream.result();
}

for(const protocol of ['openai-completions','openai-responses'])test(`${protocol}: close joins image acknowledgement before exposing the terminal response`,async t=>{
  const server=await fixture(t,protocol), entered=defer(), release=defer(), order=[];let terminal=false;
  const connection=api(server,protocol,{
    async beforeRequest(value){assert.deepEqual(value,preparation);order.push('reserve');return 'request';},
    async afterRequest(id,outcome){assert.equal(id,'request');assert.equal(outcome.status,'succeeded');assert.equal(outcome.usage.inputTokens,20);order.push('settle');},
    async closeRequestAccounting(id){assert.equal(id,'request');order.push('close');},
  },{imageTransport:imageTransport(async(id,images)=>{assert.deepEqual(images,[spec]);order.push('ack-start');entered.resolve();await release.promise;order.push('ack-end');})});
  const running=result(connection,imageContext).then(value=>{terminal=true;return value;});
  await entered.promise;await tick();assert.equal(terminal,false);assert.deepEqual(order,['reserve','settle','ack-start']);
  release.resolve();assert.equal((await running).stopReason,'stop');await connection.drain();
  assert.deepEqual(order,['reserve','settle','ack-start','ack-end','close']);assert.equal(server.requests.length,1);
});

test('API: close waits for queued OpenRouter evidence; text request has no image preparation',async t=>{
  const server=await fixture(t,'openai-completions',{billing:true}), entered=defer(), release=defer(), order=[];let evidence=0;
  const connection=api(server,'openai-completions',{
    async beforeRequest(value){assert.equal(value,undefined);order.push('reserve');return 'request';},
    async observeBilling(id,observation){evidence++;order.push(`observation:${observation.source}`);if(evidence===1){entered.resolve();await release.promise;}order.push('observed');},
    async afterRequest(){assert.ok(evidence>=2);order.push('settle');},
    async closeRequestAccounting(){order.push('close');},
  },{testOnly:{openRouterBilling:true},imageTransport:imageTransport(()=>assert.fail('text request cannot acknowledge image'))});
  const running=result(connection);await entered.promise;await tick();assert.deepEqual(order,['reserve','observation:response-header']);
  release.resolve();assert.equal((await running).stopReason,'stop');await connection.drain();
  assert.deepEqual(order.slice(-2),['settle','close']);assert.equal(order.filter(x=>x==='close').length,1);
});

for(const failure of ['after','ack','close','observation'])test(`API: ${failure} rejection closes once, fails drain and prevents another HTTP request`,async t=>{
  const server=await fixture(t,'openai-completions',{billing:failure==='observation'}), order=[];
  const connection=api(server,'openai-completions',{
    async beforeRequest(){order.push('reserve');return 'request';},
    async observeBilling(){order.push('observe');if(failure==='observation')throw new Error('fixture failure');},
    async afterRequest(){order.push('settle');if(failure==='after')throw new Error('fixture failure');},
    async closeRequestAccounting(){order.push('close');if(failure==='close')throw new Error('fixture failure');},
  },{testOnly:{openRouterBilling:true},imageTransport:imageTransport(async()=>{order.push('ack');if(failure==='ack')throw new Error('fixture failure');})});
  assert.equal((await result(connection,imageContext)).stopReason,'error');await assert.rejects(connection.drain(),{code:'PROVIDER_ERROR'});
  assert.equal(order.filter(x=>x==='close').length,1);assert.equal(order.at(-1),'close');
  assert.equal((await result(connection,imageContext)).stopReason,'error');assert.equal(server.requests.length,1);assert.equal(order.filter(x=>x==='reserve').length,1);
});

for(const mode of ['cancel','timeout'])test(`API: ${mode} joins the worker and closes with unknown usage`,async t=>{
  const server=await fixture(t,'openai-completions',{stall:true}), controller=new AbortController(), order=[];let settled;
  const connection=api(server,'openai-completions',{
    async beforeRequest(){order.push('reserve');return 'request';},
    async afterRequest(id,outcome){settled=outcome;order.push('settle');},
    async closeRequestAccounting(){order.push('close');},
  },{timeoutMs:mode==='timeout'?1_000:10_000});
  const running=result(connection,textContext,{signal:controller.signal});if(mode==='cancel'){await server.received;controller.abort();}
  assert.equal((await running).stopReason,mode==='cancel'?'aborted':'error');await connection.drain();
  assert.deepEqual(order,['reserve','settle','close']);assert.equal(settled.errorCode,mode==='cancel'?'CANCELLED':'TIMEOUT');assert.deepEqual(settled.usage,{status:'unknown'});
  await tick();assert.equal(order.length,3);
});

test('API: reservation rejection and pre-cancel never close an uncreated request',async t=>{
  const server=await fixture(t,'openai-completions');let reserved=0;
  const connection=api(server,'openai-completions',{async beforeRequest(){reserved++;throw new Error('denied');},async afterRequest(){assert.fail('no request');},async closeRequestAccounting(){assert.fail('no request');}});
  assert.equal((await result(connection)).stopReason,'error');
  const controller=new AbortController();controller.abort();assert.equal((await result(connection,textContext,{signal:controller.signal})).stopReason,'aborted');
  await connection.drain();assert.equal(reserved,1);assert.equal(server.requests.length,0);
});

for(const mode of ['success','late-auth','after','ack','close','early-auth'])test(`ChatGPT: ${mode} closes only the outer accounting owner`,async t=>{
  const server=await fixture(t,'openai-responses'), order=[];let inners=0,settled;
  const connection=createChatGptConnection({id:'plan',registrationId:'oaiapp_fixture',modelId:'fixture',imageInput:true},{
    async useAccessToken(id,operation){if(mode==='early-auth')throw Object.assign(new Error('fixture'),{code:'AUTH_REQUIRED'});await operation('synthetic-key',new AbortController().signal);order.push('auth-return');if(mode==='late-auth')throw Object.assign(new Error('fixture'),{code:'AUTH_REQUIRED'});}
  },{
    hooks:{async beforeRequest(value){assert.deepEqual(value,preparation);order.push('reserve');return 'request';},async afterRequest(id,outcome){assert.equal(id,'request');settled=outcome;order.push('settle');if(mode==='after')throw new Error('fixture');},async closeRequestAccounting(id){assert.equal(id,'request');order.push('close');if(mode==='close')throw new Error('fixture');}},
    imageTransport:imageTransport(async()=>{order.push('ack');if(mode==='ack')throw new Error('fixture');}),
    createTransport:(profile,key,options)=>{inners++;assert.equal(options.hooks.closeRequestAccounting,undefined);return createApiConnection({...profile,baseUrl:server.baseUrl},key,options);},
  });
  assert.equal((await result(connection,imageContext)).stopReason,mode==='success'?'stop':'error');
  if(['after','ack','close'].includes(mode))await assert.rejects(connection.drain(),{code:'PROVIDER_ERROR'});else await connection.drain();
  assert.equal(order.filter(x=>x==='close').length,1);assert.equal(order.at(-1),'close');assert.equal(inners,mode==='early-auth'?0:1);
  assert.equal(settled.status,['late-auth','early-auth'].includes(mode)?'failed':'succeeded');
  assert.equal(order.includes('ack'),['success','ack','close'].includes(mode));
  assert.deepEqual(settled,{
    status:['late-auth','early-auth'].includes(mode)?'failed':'succeeded',
    errorCode:['late-auth','early-auth'].includes(mode)?'AUTH_REQUIRED':null,
    usage:{status:'known',inputTokens:mode==='early-auth'?0:20,outputTokens:mode==='early-auth'?0:3,cachedInputTokens:null,reasoningTokens:null},
  });
  assert.equal(server.requests.length,mode==='early-auth'?0:1);
  assert.equal(order.filter(x=>x==='settle').length,1);
  if(mode==='early-auth')assert.deepEqual(order,['reserve','settle','close']);
});

test('ChatGPT: an image preparation changed during authorization is rejected before model HTTP',async t=>{
  const server=await fixture(t,'openai-responses'),order=[];let prepares=0,settled;
  const connection=createChatGptConnection({id:'plan',registrationId:'oaiapp_fixture',modelId:'fixture',imageInput:true},
    {useAccessToken:async(id,operation)=>operation('synthetic-key',new AbortController().signal)},
    {hooks:{async beforeRequest(value){assert.deepEqual(value,preparation);order.push('reserve');return 'request';},async afterRequest(id,outcome){assert.equal(id,'request');settled=outcome;order.push('settle');},async closeRequestAccounting(id){assert.equal(id,'request');order.push('close');}},
      imageTransport:{prepare:()=>[++prepares===1?spec:{...spec,readId:'different-read'}],pending:()=>[spec],acknowledge:()=>order.push('unexpected-ack')},
      createTransport:(profile,key,options)=>createApiConnection({...profile,baseUrl:server.baseUrl},key,options)});
  const message=await result(connection,imageContext);await connection.drain();
  assert.equal(prepares,2);assert.equal(server.requests.length,0);assert.equal(message.stopReason,'error');assert.equal(message.errorMessage,'PROTOCOL_ERROR');assert.deepEqual(order,['reserve','settle','close']);
  assert.deepEqual(settled,{status:'failed',errorCode:'PROTOCOL_ERROR',usage:{status:'known',inputTokens:0,outputTokens:0,cachedInputTokens:null,reasoningTokens:null}});
});

const origin='http://127.0.0.1:65530';
const nativePayload=(image=false)=>({model:'fixture',messages:[{role:'user',content:image?[{type:'image_url',image_url:{url:`data:image/png;base64,${pixels.toString('base64')}`}}]:'Answer.'}]});
const nativeResponse=()=>new Response(JSON.stringify({choices:[{index:0,message:{content:'完成'},finish_reason:'stop'}],usage:{prompt_tokens:20,completion_tokens:3}}),{headers:{'content-type':'application/json'}});
function native(hooks,extra={}) {
  const controller=new AbortController(), failures=[];
  const handler=new CopilotHttpHandler({hooks,signal:controller.signal,sessionId:'session',modelId:'fixture',maxRequests:12,timeoutMs:10_000,beforeForward:async()=>{},inspectReply(){},fail:error=>failures.push(error),fixtureOrigin:origin,fetch:async()=>nativeResponse(),...extra});
  const send=(image=false)=>handler.sendRequest(new Request(`${origin}/chat/completions`,{method:'POST',body:JSON.stringify(nativePayload(image))}),{transport:'http',sessionId:'session',signal:controller.signal});
  return {controller,handler,send,failures};
}

for(const image of [false,true])test(`native: exact final ${image?'image':'text'} body prepares reservation and closes after acknowledgement`,async()=>{
  const order=[],entered=defer(),release=defer();
  const runtime=native({async beforeRequest(value){assert.deepEqual(value,image?preparation:undefined);order.push('reserve');return 'request';},async afterRequest(id,outcome){assert.equal(outcome.status,'succeeded');order.push('settle');},async closeRequestAccounting(){order.push('close');}},
    {imageTransport:{pending:()=>image?[spec]:[],prepare:()=>[],async acknowledge(){order.push('ack-start');entered.resolve();await release.promise;order.push('ack-end');}}});
  const running=runtime.send(image);if(image){await entered.promise;assert.deepEqual(order,['reserve','settle','ack-start']);release.resolve();}
  assert.equal((await running).status,200);await runtime.handler.drain();assert.deepEqual(order,image?['reserve','settle','ack-start','ack-end','close']:['reserve','settle','close']);
});

for(const mode of ['cancel-fetch','timeout-fetch','cancel-read'])test(`native: ${mode} closes its local channel without waiting for a losing network promise`,async()=>{
  const network=defer(),entered=defer(),order=[];let settled;
  const runtime=native({async beforeRequest(){order.push('reserve');return 'request';},async afterRequest(id,outcome){settled=outcome;order.push('settle');},async closeRequestAccounting(){order.push('close');}},
    {timeoutMs:mode==='timeout-fetch'?30:10_000,fetch:async()=>{entered.resolve();if(mode==='cancel-read')return new Response(new ReadableStream({pull:()=>network.promise,cancel(){return Promise.resolve();}}),{headers:{'content-type':'application/json'}});return network.promise;}});
  const running=runtime.send();await entered.promise;await tick();if(mode!=='timeout-fetch')runtime.controller.abort();
  await assert.rejects(running,{code:mode==='timeout-fetch'?'TIMEOUT':'CANCELLED'});await runtime.handler.drain();
  assert.deepEqual(order,['reserve','settle','close']);assert.deepEqual(settled.usage,{status:'unknown'});
  network.resolve(mode==='cancel-read'?undefined:nativeResponse());await tick();await tick();assert.deepEqual(order,['reserve','settle','close']);
});

for(const mode of ['before','after','ack','close'])test(`native: ${mode} rejection has no retry or late writer`,async()=>{
  const order=[];let fetches=0;
  const runtime=native({async beforeRequest(){order.push('reserve');if(mode==='before')throw new Error('fixture');return 'request';},async afterRequest(){order.push('settle');if(mode==='after')throw new Error('fixture');},async closeRequestAccounting(){order.push('close');if(mode==='close')throw new Error('fixture');}},
    {fetch:async()=>{fetches++;return nativeResponse();},imageTransport:{pending:()=>[spec],prepare:()=>[],async acknowledge(){order.push('ack');if(mode==='ack')throw new Error('fixture');}}});
  await assert.rejects(runtime.send(true),{code:'PROVIDER_ERROR'});await runtime.handler.drain();
  assert.equal(order.filter(x=>x==='close').length,mode==='before'?0:1);if(mode!=='before')assert.equal(order.at(-1),'close');
  await assert.rejects(runtime.send(true),{code:'PROVIDER_ERROR'});assert.equal(fetches,mode==='before'?0:1);assert.equal(order.filter(x=>x==='reserve').length,1);
});

for(const mode of ['api','chatgpt','native'])test(`${mode}: cancellation during close joins the local hook and keeps known settled usage`,async t=>{
  const entered=defer(),release=defer(),order=[],controller=new AbortController();let settled,terminal=false;
  const hooks={async beforeRequest(){return 'request';},async afterRequest(id,outcome){settled=outcome;order.push('settle');},async closeRequestAccounting(){order.push('close-start');entered.resolve();await release.promise;order.push('close-end');}};
  let running,drain;
  if(mode==='native'){
    const runtime=native(hooks,{signal:controller.signal});
    running=runtime.send().then(()=>assert.fail('cancelled'),error=>{assert.equal(error.code,'CANCELLED');terminal=true;});
    drain=()=>runtime.handler.drain();
  }else{
    const server=await fixture(t,'openai-responses');
    const connection=mode==='api'?api(server,'openai-responses',hooks):createChatGptConnection({id:'plan',registrationId:'oaiapp_fixture',modelId:'fixture'},
      {useAccessToken:async(id,operation)=>operation('synthetic-key',controller.signal)},
      {hooks,createTransport:(profile,key,options)=>createApiConnection({...profile,baseUrl:server.baseUrl},key,options)});
    running=result(connection,textContext,{signal:controller.signal}).then(message=>{assert.equal(message.stopReason,'aborted');terminal=true;});
    drain=()=>connection.drain();
  }
  await entered.promise;controller.abort();await tick();assert.equal(terminal,false);assert.deepEqual(order,['settle','close-start']);
  release.resolve();await running;await drain();assert.equal(settled.status,'succeeded');assert.equal(settled.usage.inputTokens,20);assert.deepEqual(order,['settle','close-start','close-end']);
});
