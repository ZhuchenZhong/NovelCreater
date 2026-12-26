import test from 'node:test';
import assert from 'node:assert/strict';
import {bindMaterialTools} from '../dist/agent/material-tools.js';
import {materialTranscriptTextUnits} from '../dist/agent/material-image-transport.js';
import {imageCreationFixture,requestHooks,succeeded} from './helpers/image-creation-fixtures.mjs';

test('host image registry rejects invented, omitted, cross-tool or modified pixels and preserves exact read metadata',async t=>{
  const f=await imageCreationFixture(t),bound=bindMaterialTools(f.access,f.ctx);
  assert.deepEqual(f.access.imageTransport.prepare({messages:[]}),[]);
  const result=await bound.execute('actual-image-call','read_material_image',{source:f.ctx.creation.workItem.image.source},new AbortController().signal);
  const message={role:'toolResult',toolCallId:'actual-image-call',toolName:'read_material_image',content:[{type:'text',text:result.text},result.image],isError:false,timestamp:1},transcript={messages:[message]};
  const specs=f.access.imageTransport.prepare(transcript);assert.equal(specs.length,1);assert.equal(specs[0].readId,JSON.parse(result.text).id);assert.equal(JSON.stringify(specs).includes(result.image.data),false);
  for(const mutate of [
    value=>{value.messages=[];},value=>{value.messages[0].content.pop();},value=>{value.messages[0].content[1].data=Buffer.from('changed').toString('base64');},
    value=>{value.messages[0].toolName='list_materials';},value=>{value.messages[0].toolCallId='not-host-call';},value=>{value.messages.push(structuredClone(value.messages[0]));},
    value=>{const receipt=JSON.parse(value.messages[0].content[0].text);receipt.result.reference.description='forged';value.messages[0].content[0].text=JSON.stringify(receipt);},
  ]){const copy=structuredClone(transcript);mutate(copy);assert.throws(()=>f.access.imageTransport.prepare(copy),error=>error.code==='MATERIAL_IMAGE_TRANSPORT');}
  const image=specs[0],hooks=requestHooks(f),request=await hooks.beforeRequest({image:{scopeId:image.scopeId,readId:image.readId,viewHash:image.viewHash}});await hooks.afterRequest(request,succeeded);f.access.imageTransport.acknowledge(request,specs);
  assert.equal(f.store.getMaterialReadManifest(f.project.id,f.ctx.materialScope.id).imageDeliveries.length,1);
  f.access.bind();assert.deepEqual(f.access.imageTransport.pending(),[]);assert.deepEqual(f.access.imageTransport.prepare({messages:[]}),[]);
  assert.throws(()=>f.access.imageTransport.prepare(transcript),error=>error.code==='MATERIAL_IMAGE_TRANSPORT','old operation pixels cannot leak into the next design operation');
});
test('image bytes have a separate bounded budget while arbitrary data fields still count as transcript text',async t=>{
  const f=await imageCreationFixture(t),bound=bindMaterialTools(f.access,f.ctx),result=await bound.execute('image','read_material_image',{source:f.ctx.creation.workItem.image.source},new AbortController().signal);
  const transcript={messages:[{role:'toolResult',toolCallId:'image',toolName:'read_material_image',content:[{type:'text',text:result.text},result.image],isError:false,timestamp:1}]};
  f.access.imageTransport.prepare(transcript);
  assert.equal(materialTranscriptTextUnits(transcript),[...JSON.stringify(transcript)].length-result.image.data.length);
  const extra=structuredClone(transcript);extra.messages[0].details={data:'A'.repeat(12000)};
  assert.equal(materialTranscriptTextUnits(extra)-materialTranscriptTextUnits(transcript),[...JSON.stringify(extra)].length-[...JSON.stringify(transcript)].length);
  const large=structuredClone(transcript);large.messages[0].content[1].data=Buffer.alloc(1048577).toString('base64');
  assert.throws(()=>materialTranscriptTextUnits(large),error=>error.code==='MATERIAL_IMAGE_TRANSPORT');
});
