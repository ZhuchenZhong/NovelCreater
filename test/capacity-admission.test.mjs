import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { fork } from 'node:child_process';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createServer } from 'node:http';
import { canonicalSubmissionJson } from '../dist/submissions/domain.js';
import { DatabaseSync } from 'node:sqlite';

const metadata = { connectionId: 'fixture', modelId: 'fixture', protocol: 'openai-completions' };
const outcome = { status: 'failed', errorCode: 'INVALID_REQUEST', usage: { status: 'known', inputTokens: 1e9, outputTokens: 1e9, cachedInputTokens: 1e9, reasoningTokens: 1e9 } };
function fixture(t) {
  const root=resolve('.test-runs'); mkdirSync(root,{recursive:true}); const dir=mkdtempSync(join(root,'admission-')), path=join(dir,'novel.sqlite'), stores=[];
  const f={dir,path,now:10000}; f.open=limits=>{ const s=new NovelStore(path,{now:()=>f.now,capacityLimits:limits}); stores.push(s);return s; };
  f.store=f.open(); f.project=f.store.createProject({title:'项目容量边界',brief:'确定性离线测试。',genres:['机制']});
  f.job=f.store.createJob(f.project.id,1,{inceptionMode:'legacy',planningMode:'legacy'});
  f.store.setModelBudget(f.project.id,f.job.id,{maxRequests:100,unknownUsagePolicy:'allow-with-request-cap'});
  f.lease=f.store.claimJob(f.project.id,f.job.id,300000);
  f.tight=limits=>{f.store.close();f.store=f.open(limits);return f.store;};
  f.usage=()=>f.store.getProjectCapacityUsage(f.project.id); f.request=prep=>f.store.beginModelRequest(f.lease,metadata,prep);
  t.after(()=>{for(const s of stores)s.close();const p=relative(root,dir);assert(p&&!p.startsWith('..')&&!isAbsolute(p));rmSync(dir,{recursive:true,force:true});});return f;
}
const material=text=>({filename:'想法.txt',title:'想法',sourceNote:'',format:'txt',encoding:'utf-8',purpose:'research',selected:false,hidden:false,rawBase64:Buffer.from(text).toString('base64')});
const limitsFor=usage=>({compressedBytes:usage.frameBytes,expandedBytes:usage.logicalBytes,totalRows:usage.rows,stagePages:usage.stagePages,recordBytes:usage.maxRecordBytes});

test('ordinary material writes cannot consume reserved result space; all maximum legal responses still settle',t=>{
  const f=fixture(t),binding={operation:'draft',contextHash:hashText('basis'),chapter:1,canonRevision:0,policyHash:f.project.policyHash};
  const request=f.request({output:binding}),before=f.usage(); f.tight(limitsFor(before.usage));
  assert.throws(()=>f.store.saveMaterial(f.project.id,material('a new material')),{code:'PROJECT_CAPACITY_EXCEEDED'});
  assert.equal(f.store.listMaterials(f.project.id).total,0);assert.deepEqual(f.usage().usage,before.usage);
  const calls=[{toolCallId:'terminal',toolName:'submit_text',payload:{text:''}}];
  const overhead=[...canonicalSubmissionJson(calls)].length;
  // Valid high-entropy astral text reaches the 50,000-codepoint serialized bound.
  calls[0].payload.text=Array.from({length:50000-overhead},(_,n)=>String.fromCodePoint(0x20000+(n*7919)%40000)).join('');
  f.store.recordReceivedModelSubmission(f.lease,request.id,calls);
  f.store.finishModelRequest(f.lease,request.id,outcome);
  for(let n=0;n<128;n++) f.store.recordModelBillingObservation(f.lease,request.id,{source:'response-usage',actualModel:'𠮷'.repeat(199)+String.fromCodePoint(0x20000+n),upstreamProvider:'𠮷'.repeat(200),cachedWriteTokens:1e9,usage:outcome.usage});
  f.store.closeModelRequestAccounting(f.lease,request.id);f.store.closeModelRequestOutput(f.lease,request.id);
  assert.equal(f.store.getBillingRequest(request.id).observationCount,128);assert.equal(f.store.getReceivedModelSubmission(f.project.id,request.id).codePoints,50000);
  assert.equal(f.usage().reserved.rows,0);assert(f.usage().usage.frameBytes<=before.usage.frameBytes);
});

for(const [key,dimension] of [['compressedBytes','frameBytes'],['expandedBytes','logicalBytes'],['totalRows','rows'],['stagePages','stagePages'],['recordBytes','maxRecordBytes']])
test(`admission checks ${key} and rolls back the entire denied model start`,t=>{
  const f=fixture(t),before=f.usage(); f.tight({[key]:before.usage[dimension]});
  assert.throws(()=>f.request(key==='recordBytes'?{output:{operation:'draft',contextHash:hashText('basis'),chapter:1,canonRevision:0,policyHash:f.project.policyHash}}:undefined),{code:'PROJECT_CAPACITY_EXCEEDED'});
  assert.equal(f.store.listModelRequests(f.project.id,f.job.id).length,0);assert.equal(f.store.listBillingRequests().summary.totalRequests,0);
  assert.deepEqual(f.usage().usage,before.usage);assert.equal(f.usage().reserved.rows,0);
});

test('per-table row cap includes future billing observations',t=>{
  const f=fixture(t);f.tight({tableRows:127});assert.throws(()=>f.request(),{code:'PROJECT_CAPACITY_EXCEEDED'});
  assert.equal(f.store.listBillingRequests().summary.totalRequests,0);
});

test('quota refusal reaches the production pre-request hook before any HTTP or unmatched settlement',async t=>{
  const f=fixture(t);f.tight({totalRows:f.usage().usage.rows});let http=0,settlements=0;
  const server=createServer((_q,r)=>{http++;r.end('{}');});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const connection=createApiConnection({id:'fixture',modelId:'fixture',protocol:'openai-completions',baseUrl:`http://127.0.0.1:${server.address().port}/v1`},'synthetic-fixture-key',{
    hooks:{beforeRequest:async()=>f.request().id,afterRequest:async()=>{settlements++;}},timeoutMs:1000});
  const stream=await connection.streamFn(connection.model,{messages:[{role:'user',content:'仅本地夹具',timestamp:1}]});
  for await(const _event of stream){} await connection.drain();assert.equal(http,0);assert.equal(settlements,0);assert.equal(f.store.listBillingRequests().summary.totalRequests,0);
});

test('two processes compete for one remaining request reservation; exactly one commits',async t=>{
  const f=fixture(t),before=f.usage().usage.rows,r=f.request(),delta=f.usage().usage.rows-before;
  f.store.finishModelRequest(f.lease,r.id,outcome);f.store.closeModelRequestAccounting(f.lease,r.id);
  const limit=f.usage().usage.rows+delta; f.store.close();
  const start=()=>{const child=fork(new URL('./helpers/capacity-admission-process.mjs',import.meta.url),[f.path,f.project.id,JSON.stringify(f.lease),String(limit)],{stdio:['ignore','ignore','pipe','ipc']});
    const ready=new Promise((resolve,reject)=>{child.once('message',resolve);child.once('error',reject);});return {child,ready};};
  const a=start(),b=start();await Promise.all([a.ready,b.ready]);
  const result=entry=>new Promise((resolve,reject)=>{entry.child.once('message',resolve);entry.child.once('error',reject);entry.child.send('go');});
  const values=await Promise.all([result(a),result(b)]);await Promise.all([a,b].map(({child})=>child.exitCode!==null?Promise.resolve():new Promise(resolve=>child.once('exit',resolve))));
  assert.equal(values.filter(v=>v.id).length,1);assert.equal(values.filter(v=>v.code==='PROJECT_CAPACITY_EXCEEDED').length,1);
  f.store=f.open({totalRows:limit});assert.equal(f.usage().usage.rows,limit);assert.equal(f.store.listModelRequests(f.project.id,f.job.id).length,2);
});

test('pre-existing over-limit projects remain readable; released obligations cannot authorize more growth',t=>{
  const f=fixture(t),r=f.request(),prior=f.usage();f.tight({totalRows:prior.actual.rows});
  assert.equal(f.store.getProject(f.project.id).title,'项目容量边界');
  assert.throws(()=>f.request(),{code:'PROJECT_CAPACITY_EXCEEDED'});
  f.store.finishModelRequest(f.lease,r.id,outcome);f.store.closeModelRequestAccounting(f.lease,r.id);
  assert(f.usage().usage.rows<prior.usage.rows);assert.throws(()=>f.request(),{code:'PROJECT_CAPACITY_EXCEEDED'});
});

test('host overrides cannot raise production capacities or supply unsupported dimensions',t=>{
  const f=fixture(t);f.store.close();for(const limits of [{totalRows:5000001},{stagePages:0},{other:1}]) assert.throws(()=>f.open(limits),{code:'INVALID_CAPACITY_LIMIT'});
});

test('missing admission triggers fail closed until reopen repairs the derived local state',t=>{
  const f=fixture(t),db=new DatabaseSync(f.path);
  try { db.exec('DROP TRIGGER capacity_admission_capacity_model_channels_i'); } finally { db.close(); }
  assert.throws(()=>f.request(),{code:'CAPACITY_PROFILE_CHANGED'});
  assert.equal(f.store.listModelRequests(f.project.id,f.job.id).length,0);
  f.tight();assert(f.request().id);assert.equal(f.store.listModelRequests(f.project.id,f.job.id).length,1);
});
