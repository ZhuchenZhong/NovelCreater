import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { ChatGptConnectionStore } from '../dist/app/chatgpt-connections.js';
import { OpenRouterClient } from '../dist/agent/openrouter.js';
import { ConnectionStore } from '../dist/app/connection-store.js';

test('ChatGPT v1 preferences migrate without declaring legacy models vision-capable; explicit declaration persists',async t=>{
  const root=tmpdir(),directory=await mkdtemp(join(root,'novel-image-capabilities-')),file=join(directory,'connections.sqlite');
  t.after(async()=>{const child=relative(root,directory);assert.ok(child&&!child.startsWith('..')&&!isAbsolute(child));await rm(directory,{recursive:true,force:true});});
  const id='chatgpt-00000000-0000-4000-8000-000000000001',db=new DatabaseSync(file);
  db.exec('CREATE TABLE chatgpt_connections(id TEXT PRIMARY KEY,display_name TEXT NOT NULL,registration_id TEXT NOT NULL,model_id TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL) STRICT; CREATE TABLE chatgpt_welcome(registration_id TEXT PRIMARY KEY,acknowledged_at INTEGER NOT NULL) STRICT; PRAGMA user_version=1;');
  db.prepare('INSERT INTO chatgpt_connections VALUES(?,?,?,?,?,?)').run(id,'旧连接','oaiapp_fixture','old-model',1,2);db.close();
  let store=new ChatGptConnectionStore(file);
  assert.equal(Object.hasOwn(store.get(id).profile,'imageInput'),false);
  store.upsert({id,displayName:'读图',registrationId:'oaiapp_fixture',modelId:'image-model',imageInput:true});store.close();
  store=new ChatGptConnectionStore(file);assert.equal(store.get(id).profile.imageInput,true);
  store.upsert({id,displayName:'文本',registrationId:'oaiapp_fixture',modelId:'text-model'});assert.equal(store.get(id).profile.imageInput,undefined);
  assert.throws(()=>store.upsert({id,displayName:'错',registrationId:'oaiapp_fixture',modelId:'x',imageInput:'yes'}));store.close();
  const inspection=new DatabaseSync(file);assert.equal(inspection.prepare('PRAGMA user_version').get().user_version,2);inspection.close();
});

test('OpenRouter capability is derived again from the account catalog at save, not caller model-name guesses',async()=>{
  let vision=true;
  const client=new OpenRouterClient({fetch:async()=>Response.json({data:[{id:'fixture/model',name:'Same model ID',context_length:128000,architecture:{input_modalities:vision?['text','image']:['text'],output_modalities:['text']},supported_parameters:['tools'],top_provider:{max_completion_tokens:8192},pricing:{prompt:'0',completion:'0'}}]})});
  const store=new ConnectionStore(':memory:',{openrouter:client,vault:{protect:async()=> 'synthetic-ciphertext',unprotect:async()=> 'synthetic-key'}});
  try {
    assert.equal((await client.models('synthetic-key')).models[0].imageInput,true);
    const saved=await store.upsertOpenRouter({modelId:'fixture/model',apiKey:'synthetic-key'});assert.equal(saved.profile.imageInput,true);
    vision=false;assert.equal((await client.models('synthetic-key')).models[0].imageInput,false);
    assert.equal((await store.upsertOpenRouter({id:saved.id,modelId:'fixture/model'})).profile.imageInput,false);
    await assert.rejects(store.upsertOpenRouter({id:saved.id,modelId:'fixture/model',imageInput:true}),{code:'INVALID_CONNECTION'});
  } finally {store.close();}
});
