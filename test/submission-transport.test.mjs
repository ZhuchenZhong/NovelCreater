import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { CopilotHttpHandler } from '../dist/agent/copilot-request-handler.js';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { WritingSubmissionCapture, submissionBinding } from '../dist/agent/submission-capture.js';
import { hashText } from '../dist/core/domain.js';

const context = { messages: [{ role:'user', content:'本地测试', timestamp:1 }] };
const expected = [{ toolCallId:'call-submit', toolName:'submit_text', payload:{text:'完整结果𠮷，仍需审查。', extra:true} }];
const defer = () => { let resolve; const promise=new Promise(r=>resolve=r); return {promise,resolve}; };
async function fixture(t, protocol, {invalid=false, truncated=false, submit=true, missingId=false, contradictory=false, stallAfterTerminal=false, wrongChoice=false}={}) {
  const requests=[];
  const server=createServer(async(req,res)=>{
    for await(const chunk of req) {} requests.push(req.url);
    res.writeHead(200,{'content-type':'text/event-stream'});
    const send=value=>res.write(`data: ${JSON.stringify(value)}\n\n`);
    const args=invalid?' {"text":"unfinished"':JSON.stringify(expected[0].payload);
    if(protocol==='openai-completions') {
      const base={id:'reply',object:'chat.completion.chunk',created:1,model:'fixture'};
      if(submit)send({...base,choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,...(missingId?{}:{id:'call-submit'}),type:'function',function:{name:'submit_text',arguments:args}}]},finish_reason:null}]});
      else send({...base,choices:[{index:0,delta:{role:'assistant',content:'完成'},finish_reason:null}]});
      send({...base,choices:[{index:wrongChoice?1:0,delta:{},finish_reason:truncated?'length':submit?'tool_calls':'stop'}]});
      send({...base,choices:[],usage:{prompt_tokens:5,completion_tokens:7,total_tokens:12}});
      if(!stallAfterTerminal)res.write('data: [DONE]\n\n');
    } else {
      const item={id:'fc-submit',...(missingId?{}:{call_id:'call-submit'}),type:'function_call',namespace:'novel',name:'submit_text',arguments:'',status:'in_progress'};
      send({type:'response.created',response:{id:'reply',object:'response',status:'in_progress',output:[]}});
      if(submit){
        send({type:'response.output_item.added',output_index:0,item});
        send({type:'response.function_call_arguments.delta',item_id:item.id,output_index:0,delta:args});
        send({type:'response.function_call_arguments.done',item_id:item.id,output_index:0,arguments:args});
        send({type:'response.output_item.done',output_index:0,item:{...item,arguments:args,status:'completed'}});
      }
      send({type:truncated?'response.incomplete':'response.completed',response:{id:'reply',object:'response',status:truncated?'incomplete':'completed',output:submit&&!contradictory?[{...item,arguments:args,status:'completed'}]:[],usage:{input_tokens:5,output_tokens:7,total_tokens:12}}});
    }
    if(!stallAfterTerminal)res.end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  return {requests,baseUrl:`http://127.0.0.1:${server.address().port}/v1`};
}
const api=(server,protocol,hooks)=>createApiConnection({id:'fixture',protocol,baseUrl:server.baseUrl,modelId:'fixture'},'synthetic-key',{hooks});
async function result(connection,options={},onEvent) {
  const stream=await connection.streamFn(connection.model,context,options);
  for await(const event of stream)onEvent?.(event);
  return stream.result();
}

for(const protocol of ['openai-completions','openai-responses']) {
  test(`${protocol}: complete schema-invalid submissions persist before terminal delivery`,async t=>{
    const server=await fixture(t,protocol),order=[],entered=defer(),release=defer();let terminal=false;
    const connection=api(server,protocol,{async beforeRequest(){order.push('reserve');return 'request';},
      async receiveSubmission(id,calls){assert.equal(id,'request');assert.deepEqual(calls,expected);order.push('capture');entered.resolve();await release.promise;order.push('captured');},
      async afterRequest(){order.push('settle');},async closeRequestAccounting(){order.push('accounting-close');},async closeRequestOutput(){order.push('output-close');}});
    const running=result(connection).then(value=>{terminal=true;return value;});await entered.promise;assert.equal(terminal,false);assert.deepEqual(order,['reserve','capture']);
    release.resolve();assert.equal((await running).stopReason,'toolUse');await connection.drain();
    assert.deepEqual(order,['reserve','capture','captured','settle','accounting-close','output-close']);
  });
  for(const mode of ['invalid','truncated','no-submit','missing-id',...(protocol==='openai-responses'?['contradictory']:['wrong-choice'])])test(`${protocol}: ${mode} yields no complete submission receipt`,async t=>{
    const server=await fixture(t,protocol,{invalid:mode==='invalid',truncated:mode==='truncated',submit:mode!=='no-submit',missingId:mode==='missing-id',contradictory:mode==='contradictory',wrongChoice:mode==='wrong-choice'}),order=[];
    const connection=api(server,protocol,{async beforeRequest(){return 'request';},async receiveSubmission(){assert.fail('no complete submission');},async afterRequest(){order.push('settle');},async closeRequestOutput(){order.push('close');}});
    assert.equal((await result(connection)).stopReason,mode==='no-submit'?'stop':'error');await connection.drain();assert.deepEqual(order,['settle','close']);
  });
  test(`${protocol}: an ambiguous capture is never retried or released and fails drain`,async t=>{
    const server=await fixture(t,protocol),order=[];
    const connection=api(server,protocol,{async beforeRequest(){order.push('reserve');return 'request';},async receiveSubmission(){order.push('capture');throw new Error('uncertain durable write');},async afterRequest(){order.push('settle');},async closeRequestAccounting(){order.push('accounting-close');},async closeRequestOutput(){assert.fail('keep output reservation');}});
    assert.equal((await result(connection)).stopReason,'error');await assert.rejects(connection.drain(),{code:'PROVIDER_ERROR'});
    assert.equal((await result(connection)).stopReason,'error');assert.deepEqual(order,['reserve','capture','settle','accounting-close']);assert.equal(server.requests.length,1);
  });
  test(`${protocol}: cancellation after host receipt preserves output before closing`,async t=>{
    const server=await fixture(t,protocol),controller=new AbortController(),order=[];
    const connection=api(server,protocol,{async beforeRequest(){return 'request';},async receiveSubmission(id,calls){assert.deepEqual(calls,expected);order.push('capture');controller.abort();},async afterRequest(){order.push('settle');},async closeRequestOutput(){order.push('close');}});
    assert.equal((await result(connection,{signal:controller.signal})).stopReason,'aborted');await connection.drain();assert.deepEqual(order,['capture','settle','close']);
  });
  test(`${protocol}: complete raw terminal survives timeout while SDK awaits stream EOF`,async t=>{
    const server=await fixture(t,protocol,{stallAfterTerminal:true}),order=[];
    const connection=createApiConnection({id:'fixture',protocol,baseUrl:server.baseUrl,modelId:'fixture'},'synthetic-key',{timeoutMs:1000,
      hooks:{async beforeRequest(){return 'request';},async receiveSubmission(id,calls){assert.deepEqual(calls,expected);order.push('capture');},async afterRequest(id,outcome){assert.equal(outcome.errorCode,'TIMEOUT');order.push('settle');},async closeRequestOutput(){order.push('close');}}});
    assert.equal((await result(connection)).stopReason,'error');await connection.drain();assert.deepEqual(order,['capture','settle','close']);
  });
}

for(const mode of ['late-auth','capture-failure'])test(`ChatGPT: ${mode} retains outer ownership of capture and output close`,async t=>{
  const server=await fixture(t,'openai-responses'),order=[];
  const connection=createChatGptConnection({id:'plan',registrationId:'oaiapp_fixture',modelId:'fixture'},
    {async useAccessToken(id,operation){await operation('synthetic-key',new AbortController().signal);order.push('auth-return');throw Object.assign(new Error('fixture'),{code:'AUTH_REQUIRED'});}},
    {hooks:{async beforeRequest(){return 'request';},async receiveSubmission(id,calls){assert.deepEqual(calls,expected);order.push('capture');if(mode==='capture-failure')throw new Error('uncertain');},async afterRequest(){order.push('settle');},async closeRequestAccounting(){order.push('accounting-close');},async closeRequestOutput(){order.push('output-close');}},
      createTransport(profile,key,options){assert.equal(options.hooks.closeRequestOutput,undefined);return createApiConnection({...profile,baseUrl:server.baseUrl},key,options);}});
  assert.equal((await result(connection)).stopReason,'error');
  if(mode==='capture-failure'){await assert.rejects(connection.drain(),{code:'PROVIDER_ERROR'});assert.deepEqual(order,['capture','settle','accounting-close']);}
  else{await connection.drain();assert.deepEqual(order,['capture','auth-return','settle','accounting-close','output-close']);}
});

const origin='http://127.0.0.1:65530';
for(const mode of ['schema-invalid','cancel','capture-failure','truncated','invalid-json','oversize','missing-id'])test(`native Copilot: ${mode} honors complete capture and failure boundaries`,async()=>{
  const controller=new AbortController(),order=[];let failure;
  const response={choices:[{index:0,message:{tool_calls:[{...(mode==='missing-id'?{}:{id:'call-submit'}),type:'function',function:{name:'submit_text',arguments:mode==='invalid-json'?'{"text":':JSON.stringify(mode==='oversize'?{text:'字'.repeat(50_001)}:expected[0].payload)}}]},finish_reason:mode==='truncated'?'length':'tool_calls'}],usage:{prompt_tokens:5,completion_tokens:7}};
  const handler=new CopilotHttpHandler({hooks:{async beforeRequest(){order.push('reserve');return 'request';},async receiveSubmission(id,calls){assert.deepEqual(calls,expected);order.push('capture');if(mode==='capture-failure')throw new Error('uncertain');if(mode==='cancel')controller.abort();},async afterRequest(){order.push('settle');},async closeRequestAccounting(){order.push('accounting-close');},async closeRequestOutput(){order.push('output-close');}},
    signal:controller.signal,sessionId:'session',modelId:'fixture',maxRequests:6,timeoutMs:1000,beforeForward:async()=>{},inspectReply(){order.push('inspect');if(mode==='schema-invalid')throw Object.assign(new Error('schema'),{code:'PROTOCOL_ERROR'});},fail:error=>failure=error,
    fixtureOrigin:origin,fetch:async()=>new Response(JSON.stringify(response),{headers:{'content-type':'application/json'}})});
  const request=()=>new Request(`${origin}/chat/completions`,{method:'POST',body:JSON.stringify({model:'fixture',messages:[]})});
  await assert.rejects(handler.sendRequest(request(),{transport:'http',sessionId:'session',signal:controller.signal}));await handler.drain();assert.ok(failure);
  assert.deepEqual(order,mode==='capture-failure'?['reserve','capture','settle','accounting-close']
    : ['truncated','invalid-json','oversize','missing-id'].includes(mode)?['reserve','settle','accounting-close','output-close']
    : ['reserve','capture','inspect','settle','accounting-close','output-close']);
  await assert.rejects(handler.sendRequest(request(),{transport:'http',sessionId:'session',signal:new AbortController().signal}));assert.equal(order.filter(value=>value==='reserve').length,1);
});

test('per-request binding survives operation changes and captures the detached host input',async()=>{
  const ctx={project:{id:'project',policyHash:'a'.repeat(64)},canon:{revision:3},chapter:7,previousChapters:[],retrieval:{scopeId:'read',planRevision:4},creative:{ref:{revision:2,hash:'b'.repeat(64),inputHash:'c'.repeat(64)}}};
  const original=structuredClone(ctx),calls=[],reservations=[];
  const capture=new WritingSubmissionCapture({beginModelRequest(lease,metadata,preparation){reservations.push(preparation);return{id:'request'};},recordReceivedModelSubmission(lease,id,payload){calls.push(payload);},closeModelRequestOutput(){}},{projectId:'project',jobId:'job',token:'token',fence:1});
  capture.bind('draft',[ctx,new AbortController().signal]);ctx.chapter=99;
  capture.begin({connectionId:'fixture',modelId:'fixture',protocol:'openai-completions'});capture.clear();capture.bind('plan',[{...original,chapter:8}]);
  await capture.receive('request',[...expected,{toolCallId:'wrong',toolName:'submit_plan',payload:{nodes:[]}}]);await capture.close('request');
  assert.deepEqual(calls,[expected]);assert.equal(reservations[0].output.chapter,7);assert.equal(reservations[0].output.contextHash,hashText(JSON.stringify({operation:'draft',context:original})));
  assert.deepEqual(submissionBinding('draft',[original]),{operation:'draft',contextHash:hashText(JSON.stringify({operation:'draft',context:original})),chapter:7,policyHash:'a'.repeat(64),canonRevision:3,readScopeId:'read',planRevision:4,creationRevision:2,creationHash:'b'.repeat(64)});
});

test('updated design capture keeps its complete identity without inventing a C0 revision',async()=>{
  const ref={version:'creation-updated-design-ref-v1',taskId:'material-task',hash:'b'.repeat(64),inputHash:'c'.repeat(64)};
  const context={project:{id:'project',policyHash:'a'.repeat(64)},canon:{revision:3},chapter:7,previousChapters:[],
    retrieval:{scopeId:'read',planRevision:4},creative:{ref:structuredClone(ref)}};
  const {validateSubmissionBinding}=await import('../dist/submissions/domain.js');
  for(const operation of ['plan','replan','draft','review','revise','book-intent']){
    const candidate={id:'candidate'};
    const input=operation==='book-intent'?{...context,retrieval:undefined,intent:{scopeId:'intent',basis:{planRevision:4}}}:context;
    const binding=submissionBinding(operation,[input,candidate,operation==='review'?'style':[]]);
    validateSubmissionBinding(binding);assert.deepEqual(binding.creationRef,ref);
    assert.equal(Object.hasOwn(binding,'creationRevision'),false);assert.equal(Object.hasOwn(binding,'creationHash'),false);
  }
  const binding=submissionBinding('replan',[context]);context.creative.ref.taskId='mutated';assert.deepEqual(binding.creationRef,ref);
  for(const changed of [
    {...binding,creationRevision:1},{...binding,creationHash:'b'.repeat(64)},{...binding,materialScopeId:'material'},
    {...binding,operation:'organize'},{...binding,operation:'design'},
    {...binding,creationRef:{revision:1,hash:ref.hash,inputHash:ref.inputHash}},
    {...binding,creationRef:{...ref,inputHash:'bad'}},{...binding,creationRef:{...ref,extra:true}},
  ])assert.throws(()=>validateSubmissionBinding(changed),{code:'INVALID_REQUEST_PREPARATION'});
});

for(const mode of ['complete-json','complete-sse','partial-sse'])test(`native Copilot: ${mode} timeout retains only a complete terminal body`,async()=>{
  const order=[],outcomes=[];
  const args=mode==='partial-sse'?'{"text":"cut':JSON.stringify(expected[0].payload);
  const body=mode==='complete-json'?JSON.stringify({choices:[{index:0,message:{tool_calls:[{id:'call-submit',type:'function',function:{name:'submit_text',arguments:args}}]},finish_reason:'tool_calls'}],usage:{prompt_tokens:5,completion_tokens:7}})
    :`data: ${JSON.stringify({choices:[{index:0,delta:{tool_calls:[{index:0,id:'call-submit',type:'function',function:{name:'submit_text',arguments:args}}]},finish_reason:null}]})}\n\n`+
      `data: ${JSON.stringify({choices:[{index:0,delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:5,completion_tokens:7}})}\n\n`;
  const handler=new CopilotHttpHandler({hooks:{async beforeRequest(){return 'request';},async receiveSubmission(id,calls){assert.deepEqual(calls,expected);order.push('capture');},async afterRequest(id,outcome){outcomes.push({id,outcome:structuredClone(outcome)});order.push('settle');},async closeRequestOutput(){order.push('close');}},
    signal:new AbortController().signal,sessionId:'session',modelId:'fixture',maxRequests:6,timeoutMs:100,beforeForward:async()=>{},inspectReply(){assert.fail('cancelled result cannot reach runtime');},fail(){},fixtureOrigin:origin,
    fetch:async()=>new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode(body));}}),{headers:{'content-type':mode==='complete-json'?'application/json':'text/event-stream'}})});
  await assert.rejects(handler.sendRequest(new Request(`${origin}/chat/completions`,{method:'POST',body:JSON.stringify({model:'fixture',messages:[]})}),{transport:'http',sessionId:'session',signal:new AbortController().signal}),{code:'TIMEOUT'});
  await handler.drain();assert.deepEqual(order,mode==='partial-sse'?['settle','close']:['capture','settle','close']);
  // Complete provider usage survives malformed tool JSON. Assert outside the
  // durable sink so an assertion cannot masquerade as accounting failure.
  assert.deepEqual(outcomes,[{id:'request',outcome:{status:'failed',errorCode:'TIMEOUT',usage:{status:'known',inputTokens:5,outputTokens:7,cachedInputTokens:null,reasoningTokens:null}}}]);
});

test('both provider constructors reject an output override beyond the durable receipt cap',()=>{
  const model={id:'fixture',api:'openai-completions',provider:'fixture'};
  assert.throws(()=>new PiLiteraryProvider({model,streamFn(){},maxOutputChars:50_001}),{code:'INVALID_INPUT'});
  assert.throws(()=>new CopilotLiteraryProvider({modelId:'fixture',accountId:'account',authorization:{useAccessToken(){}},experimental:true,hooks:{beforeRequest(){},afterRequest(){}},maxOutputChars:50_001}),{code:'INVALID_REQUEST'});
});
