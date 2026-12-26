import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import sharp from 'sharp';
import { validateImageWire } from '../dist/agent/image-wire.js';
import { createApiConnection, validateApiConnectionProfile } from '../dist/agent/api-connection.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { buildChatGptRequest } from '../dist/agent/chatgpt-request-policy.js';

const pixels = await sharp({create:{width:4,height:3,channels:3,background:'#567890'}}).png().toBuffer();
const spec = {scopeId:'scope',readId:'read',toolCallId:'image-call',source:{materialId:'image',version:1,hash:'a'.repeat(64)},artifactHash:'b'.repeat(64),viewHash:createHash('sha256').update(pixels).digest('hex'),mimeType:'image/png',bytes:pixels.length};
const imageUrl = `data:image/png;base64,${pixels.toString('base64')}`;
const content = [{type:'text',text:'image metadata'},{type:'image',mimeType:'image/png',data:pixels.toString('base64')}];
const transcript = {messages:[{role:'user',content:'Read this prepared reference.',timestamp:1},{role:'toolResult',toolCallId:'image-call',toolName:'read_material_image',content,isError:false,timestamp:2}]};
const wire = protocol => protocol === 'openai-responses' ? {model:'image-fixture',input:[{type:'function_call_output',call_id:'image-call',output:[{type:'input_image',image_url:imageUrl,detail:'auto'}]}]} : {model:'image-fixture',messages:[{role:'user',content:[{type:'image_url',image_url:{url:imageUrl}}]}]};

test('last-mile check rejects dropped, extra, altered, remote and non-canonical image bytes', () => {
  for (const protocol of ['openai-responses','openai-completions']) {
    assert.deepEqual(validateImageWire(wire(protocol),protocol,[spec]).images,[spec]);
    assert.throws(()=>validateImageWire(wire(protocol),protocol,[]));
    assert.throws(()=>validateImageWire(wire(protocol),protocol,[{...spec,viewHash:'0'.repeat(64)}]));
    const raw=JSON.stringify(wire(protocol));
    for(const replacement of ['https://example.invalid/image.png',imageUrl+'\n',imageUrl.replace('image/png','image/jpeg')])
      assert.throws(()=>validateImageWire(JSON.parse(raw.replace(imageUrl,replacement.replaceAll('\n','\\n'))),protocol,[spec]));
    const empty=protocol==='openai-responses'?{input:[]}:{messages:[]};
    assert.throws(()=>validateImageWire(empty,protocol,[spec]));
    const large=wire(protocol);large.unrelated={data:'x'.repeat(240001)};
    assert.ok(validateImageWire(large,protocol,[spec]).textChars>240000,'arbitrary data does not bypass text budget');
  }
});

test('ChatGPT policy accepts only bounded inline image shapes and keeps its tool namespace',()=>{
  const request=buildChatGptRequest(wire('openai-responses'),'image-fixture');
  assert.equal(request.input[0].output[0].image_url,imageUrl);
  for(const bad of [{type:'input_image',image_url:'https://example.invalid/x'}, {type:'input_file',file_id:'file-x'}, {type:'input_image',image_url:imageUrl,file_id:'file-x'}]){
    const value=wire('openai-responses');value.input[0].output=[bad];assert.throws(()=>buildChatGptRequest(value,'image-fixture'));
  }
  assert.equal(validateApiConnectionProfile({id:'x',protocol:'openai-responses',baseUrl:'https://example.invalid/v1',modelId:'x',imageInput:true}).imageInput,true);
  assert.throws(()=>validateApiConnectionProfile({id:'x',protocol:'openai-responses',baseUrl:'https://example.invalid/v1',modelId:'x',imageInput:'true'}));
});

async function fixture(t,protocol,{fail=false}={}) {
  const requests=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    if(fail){res.writeHead(500,{'content-type':'application/json'});res.end('{}');return;}
    res.writeHead(200,{'content-type':'text/event-stream'});
    const send=x=>res.write(`data: ${JSON.stringify(x)}\n\n`);
    if(protocol==='openai-completions'){
      const base={id:'reply',object:'chat.completion.chunk',created:1,model:'image-fixture'};
      send({...base,choices:[{index:0,delta:{role:'assistant',content:'已读取'},finish_reason:null}]});
      send({...base,choices:[{index:0,delta:{},finish_reason:'stop'}]});
      send({...base,choices:[],usage:{prompt_tokens:20,completion_tokens:3,total_tokens:23}});res.write('data: [DONE]\n\n');
    } else {
      send({type:'response.created',response:{id:'reply',object:'response',status:'in_progress',output:[]}});
      send({type:'response.completed',response:{id:'reply',object:'response',status:'completed',output:[],usage:{input_tokens:20,output_tokens:3,total_tokens:23}}});
    }
    res.end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  return {requests,baseUrl:`http://127.0.0.1:${server.address().port}/v1`};
}
async function run(connection){const stream=await connection.streamFn(connection.model,transcript,{});for await(const event of stream){}const result=await stream.result();await connection.drain();return result;}

for(const protocol of ['openai-responses','openai-completions'])test(`${protocol}: actual Pi serialized pixels are checked and ack follows durable settlement`,async t=>{
  const server=await fixture(t,protocol), order=[];
  const connection=createApiConnection({id:'wire',protocol,baseUrl:server.baseUrl,modelId:'image-fixture',imageInput:true},'synthetic-key',{
    hooks:{beforeRequest:async()=>{order.push('reserve');return 'request';},afterRequest:async(id,outcome)=>{assert.equal(outcome.status,'succeeded');order.push('settle');}},
    imageTransport:{prepare:()=>[spec],pending:()=>[spec],acknowledge:(id,specs)=>{assert.equal(id,'request');assert.deepEqual(specs,[spec]);order.push('ack');}}
  });
  assert.equal((await run(connection)).stopReason,'stop');assert.deepEqual(order,['reserve','settle','ack']);
  assert.equal(server.requests.length,1);assert.deepEqual(validateImageWire(server.requests[0],protocol,[spec]).images,[spec]);
});

test('image-disabled profile sends no request, failed HTTP and missing image never acknowledge',async t=>{
  for(const mode of ['disabled','http-failed','dropped']){
    const server=await fixture(t,'openai-responses',{fail:mode==='http-failed'});let acks=0;
    const connection=createApiConnection({id:'wire',protocol:'openai-responses',baseUrl:server.baseUrl,modelId:'image-fixture',imageInput:mode!=='disabled'},'synthetic-key',{
      hooks:{beforeRequest:async()=>'request',afterRequest:async()=>{}},imageTransport:{prepare:()=>mode==='dropped'?[]:[spec],pending:()=>[spec],acknowledge:()=>{acks++;}}
    });
    assert.equal((await run(connection)).stopReason,'error');assert.equal(acks,0);assert.equal(server.requests.length,mode==='http-failed'?1:0);
  }
});

test('raw images without a host adapter cannot be silently dropped by a text-only Pi descriptor',async t=>{
  const server=await fixture(t,'openai-responses');let reservations=0;
  const connection=createApiConnection({id:'wire',protocol:'openai-responses',baseUrl:server.baseUrl,modelId:'image-fixture'},'synthetic-key',{
    hooks:{beforeRequest:async()=>{reservations++;return 'request';},afterRequest:async()=>{}}
  });
  assert.equal((await run(connection)).stopReason,'error');assert.equal(reservations,0);assert.equal(server.requests.length,0);
});

test('ChatGPT image delivery waits for outer authorization and settlement; late auth failure leaves no ack',async t=>{
  for(const lateFailure of [false,true]){
    const server=await fixture(t,'openai-responses');const order=[];
    const authorization={useAccessToken:async(id,operation)=>{const value=await operation('synthetic-key',new AbortController().signal);order.push('authorization-return');if(lateFailure)throw Object.assign(new Error('late'),{code:'AUTH_REQUIRED'});return value;}};
    const connection=createChatGptConnection({id:'plan',registrationId:'oaiapp_fixture',modelId:'image-fixture',imageInput:true},authorization,{
      hooks:{beforeRequest:async()=>'request',afterRequest:async(id,outcome)=>order.push(`settle:${outcome.status}`)},
      imageTransport:{prepare:()=>[spec],pending:()=>[spec],acknowledge:()=>order.push('ack')},
      createTransport:(profile,key,options)=>createApiConnection({...profile,baseUrl:server.baseUrl},key,options),
    });
    assert.equal((await run(connection)).stopReason,lateFailure?'error':'stop');
    assert.deepEqual(order,lateFailure?['authorization-return','settle:failed']:['authorization-return','settle:succeeded','ack']);
  }
});

test('cancellation during successful settlement retains usage but suppresses new image ack and successful output',async t=>{
  for(const plan of [false,true]){
    const server=await fixture(t,'openai-responses'),stop=new AbortController();let settled,acks=0;
    const options={hooks:{beforeRequest:async()=>'request',afterRequest:async(id,outcome)=>{settled=outcome;stop.abort();}},
      imageTransport:{prepare:()=>[spec],pending:()=>[spec],acknowledge:()=>{acks++;}}};
    const connection=plan?createChatGptConnection({id:'plan',registrationId:'oaiapp_fixture',modelId:'image-fixture',imageInput:true},
      {useAccessToken:async(id,operation)=>operation('synthetic-key',stop.signal)},
      {...options,createTransport:(profile,key,config)=>createApiConnection({...profile,baseUrl:server.baseUrl},key,config)}):
      createApiConnection({id:'api',protocol:'openai-responses',baseUrl:server.baseUrl,modelId:'image-fixture',imageInput:true},'synthetic-key',options);
    const stream=await connection.streamFn(connection.model,transcript,{signal:stop.signal});for await(const event of stream){}
    assert.equal((await stream.result()).stopReason,'aborted');await connection.drain();
    assert.equal(settled.status,'succeeded');assert.equal(settled.usage.inputTokens,20);assert.equal(acks,0);
  }
});
