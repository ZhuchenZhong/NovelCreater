import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { normalizeReceivedCalls, canonicalSubmissionJson } from '../dist/submissions/domain.js';
import { SUBMISSION_LIMITS } from '../dist/submissions/types.js';
import { omitImageTables } from './helpers/backup-schema.mjs';

const metadata={connectionId:'offline',modelId:'fixture',protocol:'openai-completions'};
const outcome={status:'succeeded',usage:{status:'unknown'},errorCode:null};
const calls=(text='桥下的雨停了。')=>[{toolCallId:'call-1',toolName:'submit_text',payload:{text}}];
const stable=value=>Array.isArray(value)?`[${value.map(stable).join(',')}]`:value&&typeof value==='object'?`{${Object.keys(value).sort().map(k=>`${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`:JSON.stringify(value);
function resign(archive){const{hash,...body}=archive;return JSON.stringify({...body,hash:hashText(stable(body))});}
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'NovelCreater-submission-')),stores=[],dbs=[],f={dir,now:10000};
  f.open=(name='novels.sqlite')=>{const s=new NovelStore(join(dir,name),{now:()=>f.now});stores.push(s);return s;};
  f.db=()=>{const db=new DatabaseSync(join(dir,'novels.sqlite'));dbs.push(db);return db;};
  f.store=f.open();f.project=f.store.createProject({title:'收到的创作结果',genres:['机制'],brief:'只检查离线持久化，不调用任何模型。'});
  f.job=f.store.createJob(f.project.id,1,{planningMode:'legacy',inceptionMode:'legacy'});
  f.store.setModelBudget(f.project.id,f.job.id,{maxRequests:100,unknownUsagePolicy:'allow-with-request-cap'});
  f.lease=f.store.claimJob(f.project.id,f.job.id,1000);
  f.binding={operation:'draft',contextHash:hashText('immutable operation input'),chapter:1,canonRevision:0,policyHash:f.project.policyHash};
  f.request=(binding=f.binding)=>f.store.beginModelRequest(f.lease,metadata,{output:binding});
  t.after(()=>{for(const s of stores)s.close();for(const db of dbs)if(db.isOpen)db.close();const child=relative(tmpdir(),dir);assert(child&&!child.startsWith('..')&&!isAbsolute(child));rmSync(dir,{recursive:true,force:true});});return f;
}

test('response batch durably precedes adoption and output reservation is independent of billing close',t=>{
  const f=fixture(t),request=f.request(),before=f.store.getRunSnapshot(f.project.id,f.job.id);
  const reserved=f.store.getProjectCapacityReservations(f.project.id);assert.equal(reserved.openOutputChannels,1);assert.equal(reserved.cost.tableRows.received_model_submissions,1);assert.equal(reserved.admissionEnforced,true);
  f.store.finishModelRequest(f.lease,request.id,outcome);f.store.closeModelRequestAccounting(f.lease,request.id);
  const isolated=f.store.getProjectCapacityReservations(f.project.id);assert.equal(isolated.openOutputChannels,1);assert.equal(isolated.cost.rows,1);assert.equal(isolated.openModelChannels,0);
  const meter=f.store.getProjectCapacity(f.project.id),receipt=f.store.recordReceivedModelSubmission(f.lease,request.id,calls());
  assert.equal(receipt.requestId,request.id);assert.equal(receipt.status,'received');assert.deepEqual(receipt.calls,calls());assert.deepEqual(f.store.getRunSnapshot(f.project.id,f.job.id),before);
  const after=f.store.getProjectCapacity(f.project.id),rest=f.store.getProjectCapacityReservations(f.project.id);assert.equal(rest.cost.rows,0);assert.equal(rest.openOutputChannels,1);
  assert(after.rowFrameBytes-meter.rowFrameBytes<=isolated.cost.frameBytes);assert(after.rowLogicalBytes-meter.rowLogicalBytes<=isolated.cost.logicalBytes);assert(after.stageOccupiedPageCredits-meter.stageOccupiedPageCredits<=isolated.cost.stagePages);
  f.store.closeModelRequestOutput(f.lease,request.id);assert.equal(f.store.getProjectCapacityReservations(f.project.id).openOutputChannels,0);
});

test('canonical exact replay remains idempotent after close, conflicts never overwrite a received result',t=>{
  const f=fixture(t),r=f.request(),first=[{toolCallId:'call-1',toolName:'submit_text',payload:{text:'正文',extra:{b:2,a:1}}}];
  const receipt=f.store.recordReceivedModelSubmission(f.lease,r.id,first);f.store.closeModelRequestOutput(f.lease,r.id);f.now++;
  assert.deepEqual(f.store.recordReceivedModelSubmission(f.lease,r.id,[{payload:{extra:{a:1,b:2},text:'正文'},toolName:'submit_text',toolCallId:'call-1'}]),receipt);
  assert.throws(()=>f.store.recordReceivedModelSubmission(f.lease,r.id,calls('替换')),{code:'MODEL_SUBMISSION_CONFLICT'});assert.equal(f.store.listReceivedModelSubmissions(f.project.id).total,1);
});

test('late complete response survives cancel and lease fence while replacement owner cannot capture or close',t=>{
  const f=fixture(t),r=f.request(),original=f.lease;f.now+=1001;const newer=f.store.claimJob(f.project.id,f.job.id,1000);f.store.cancelJob(f.project.id,f.job.id);
  assert.throws(()=>f.store.recordReceivedModelSubmission(newer,r.id,calls()),{code:'MODEL_REQUEST_OWNER'});assert.throws(()=>f.store.closeModelRequestOutput(newer,r.id),{code:'MODEL_REQUEST_OWNER'});
  const before=f.store.getRunSnapshot(f.project.id,f.job.id);f.store.recordReceivedModelSubmission(original,r.id,calls());f.store.closeModelRequestOutput(original,r.id);
  assert.deepEqual(f.store.getRunSnapshot(f.project.id,f.job.id),before);assert.equal(f.store.listReceivedModelSubmissions(f.project.id).total,1);
});

test('explicit no-result closure refuses late new batches; accounting closure alone never does',t=>{
  const f=fixture(t),r=f.request();f.store.closeModelRequestOutput(f.lease,r.id);f.store.closeModelRequestOutput(f.lease,r.id);
  assert.throws(()=>f.store.recordReceivedModelSubmission(f.lease,r.id,calls()),{code:'MODEL_OUTPUT_CLOSED'});
  const old=f.store.beginModelRequest(f.lease,metadata);assert.throws(()=>f.store.recordReceivedModelSubmission(f.lease,old.id,calls()),{code:'MODEL_OUTPUT_NOT_RESERVED'});
  assert.equal(f.store.getProjectCapacityReservations(f.project.id).untrackedOutputRequests,1);
});

test('restart retains received content and open output obligation without reviving imported authority',t=>{
  const f=fixture(t),pending=f.request(),captured=f.request();const receipt=f.store.recordReceivedModelSubmission(f.lease,captured.id,calls());
  const expected=f.store.getProjectCapacityReservations(f.project.id);f.store.close();const db=f.db();db.exec("UPDATE capacity_output_channels SET profile='old',cost='{}'");f.store=f.open();
  assert.deepEqual(f.store.getProjectCapacityReservations(f.project.id),expected);assert.deepEqual(f.store.getReceivedModelSubmission(f.project.id,receipt.id),receipt);
  f.store.recordReceivedModelSubmission(f.lease,pending.id,calls('重启后的迟到结果'));assert.equal(f.store.listReceivedModelSubmissions(f.project.id).total,2);
  const target=f.open('import.sqlite');target.restoreProjectBackup(f.store.exportProjectBackup(f.project.id),{mode:'import'});
  assert.deepEqual(target.getReceivedModelSubmission(f.project.id,receipt.id),receipt);assert.equal(target.getProjectCapacityReservations(f.project.id).openOutputChannels,0);
  assert.throws(()=>target.recordReceivedModelSubmission(f.lease,captured.id,calls()),{code:'MODEL_REQUEST_OWNER'});
});

test('insert or channel-consumption failure rolls back both receipt and meter and preserves reservation',t=>{
  const f=fixture(t),r=f.request(),db=f.db(),before=f.store.getProjectCapacity(f.project.id),reserved=f.store.getProjectCapacityReservations(f.project.id);
  db.exec("CREATE TRIGGER reject_submission BEFORE UPDATE OF cost ON capacity_output_channels BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.throws(()=>f.store.recordReceivedModelSubmission(f.lease,r.id,calls()),/fixture failure/);
  assert.equal(f.store.listReceivedModelSubmissions(f.project.id).total,0);assert.deepEqual(f.store.getProjectCapacity(f.project.id),before);assert.deepEqual(f.store.getProjectCapacityReservations(f.project.id),reserved);
  db.exec('DROP TRIGGER reject_submission');f.store.recordReceivedModelSubmission(f.lease,r.id,calls());assert.equal(f.store.listReceivedModelSubmissions(f.project.id).total,1);
});

test('list has stable pagination and metadata only, project boundary applies to list and detail',t=>{
  const f=fixture(t);for(let n=0;n<3;n++){f.now++;const r=f.request();f.store.recordReceivedModelSubmission(f.lease,r.id,calls(`SECRET正文${n}`));}
  const page=f.store.listReceivedModelSubmissions(f.project.id,{limit:2,offset:1,jobId:f.job.id});assert.equal(page.total,3);assert.equal(page.items.length,2);
  assert.equal(JSON.stringify(page).includes('SECRET'),false);assert.equal('calls' in page.items[0],false);assert.deepEqual(page.items[0].toolNames,['submit_text']);assert.equal(page.items[0].callCount,1);
  const other=f.store.createProject({title:'另一本书',genres:['机制'],brief:'不能从另一个项目读取正文。'});assert.throws(()=>f.store.getReceivedModelSubmission(other.id,page.items[0].id),{code:'MODEL_SUBMISSION_NOT_FOUND'});
  for(const query of [null,[],{limit:0},{offset:-1},{limit:101},{unknown:1}])assert.throws(()=>f.store.listReceivedModelSubmissions(f.project.id,query),{code:'INVALID_SUBMISSION_QUERY'});
});

test('invalid host basis rolls back request/ledger/event/channel before any request can be sent',t=>{
  const f=fixture(t),meter=f.store.getProjectCapacity(f.project.id),events=f.store.getEvents(f.project.id,f.job.id);
  for(const binding of [{...f.binding,chapter:2},{...f.binding,canonRevision:5},{...f.binding,policyHash:'f'.repeat(64)},{...f.binding,readScopeId:'absent'},{...f.binding,creationRevision:50}])
    assert.throws(()=>f.request(binding),{code:'INVALID_REQUEST_PREPARATION'});
  assert.equal(f.store.listModelRequests(f.project.id,f.job.id).length,0);assert.deepEqual(f.store.getProjectCapacity(f.project.id),meter);assert.deepEqual(f.store.getEvents(f.project.id,f.job.id),events);
});

test('an updated design shape alone cannot authorize a legacy job or create a bill',t=>{
  const f=fixture(t),before=f.store.getProjectCapacityReservations(f.project.id);
  assert.throws(()=>f.request({...f.binding,creationRef:{version:'creation-updated-design-ref-v1',taskId:'unadopted-task',hash:'a'.repeat(64),inputHash:'b'.repeat(64)}}),{code:'INVALID_REQUEST_PREPARATION'});
  assert.equal(f.store.listModelRequests(f.project.id,f.job.id).length,0);
  assert.equal(f.store.listBillingRequests({projectId:f.project.id}).summary.totalRequests,0);
  assert.deepEqual(f.store.getProjectCapacityReservations(f.project.id),before);
});

test('complete but schema-invalid expected tool payload is retained while foreign-operation tools are rejected',t=>{
  const f=fixture(t),r=f.request();assert.throws(()=>f.store.recordReceivedModelSubmission(f.lease,r.id,[{toolCallId:'wrong',toolName:'submit_design',payload:{}}]),{code:'INVALID_MODEL_SUBMISSION'});
  const invalid=calls();invalid[0].payload={wrongField:'模型给错字段也需要能找回'};assert.deepEqual(f.store.recordReceivedModelSubmission(f.lease,r.id,invalid).calls,invalid);
});

test('bounded canonical JSON counts quotes, astral Unicode, control escaping and call IDs accurately',()=>{
  const overhead=normalizeReceivedCalls(calls('')).codePoints;
  for(const glyph of ['雨','𠮷']){const exact=normalizeReceivedCalls(calls(glyph.repeat(SUBMISSION_LIMITS.codePoints-overhead)));assert.equal(exact.codePoints,50000);assert(exact.bytes<=200000);assert.equal(exact.bytes,Buffer.byteLength(exact.payload));}
  assert.throws(()=>normalizeReceivedCalls(calls('雨'.repeat(SUBMISSION_LIMITS.codePoints-overhead+1))),{code:'MODEL_SUBMISSION_TOO_LARGE'});
  assert.equal(normalizeReceivedCalls(calls('\n"\\')).payload,canonicalSubmissionJson(calls('\n"\\')));
  for(const bad of [[],Array.from({length:33},(_,n)=>({...calls()[0],toolCallId:String(n)})),[calls()[0],calls()[0]],calls('\ud800'),[{...calls()[0],toolCallId:'a'.repeat(513)}],calls(Infinity),[{...calls()[0],payload:undefined}]])assert.throws(()=>normalizeReceivedCalls(bad));
  const cycle={};cycle.self=cycle;assert.throws(()=>normalizeReceivedCalls(calls(cycle)));
});

test('portable schema30 validates receipt hash, request binding, counters and exact JSON; schema17 imports empty inbox',t=>{
  const f=fixture(t),r=f.request();f.store.recordReceivedModelSubmission(f.lease,r.id,calls());const original=JSON.parse(f.store.exportProjectBackup(f.project.id));assert.equal(original.schema, 57);
  assert.equal(Object.keys(original.rows).some(k=>k==='capacity_output_channels'),false);assert.equal('owner_token' in original.rows.received_model_submissions[0],false);
  const edits=[row=>row.payload_hash='a'.repeat(64),row=>row.bytes++,row=>row.request_id='absent',row=>{const b=JSON.parse(row.binding);b.chapter++;row.binding=canonicalSubmissionJson(b);},row=>{const b=JSON.parse(row.binding);b.policyHash='f'.repeat(64);row.binding=canonicalSubmissionJson(b);},row=>row.payload=' '+row.payload];
  for(const edit of edits){const a=structuredClone(original);edit(a.rows.received_model_submissions[0]);assert.throws(()=>f.store.inspectProjectBackup(resign(a)),{code:'INVALID_BACKUP'});}
  const old=structuredClone(original);old.schema=17;omitImageTables(old);delete old.rows.received_model_submissions;const target=f.open('old.sqlite');target.restoreProjectBackup(resign(old),{mode:'import'});assert.equal(target.listReceivedModelSubmissions(f.project.id).total,0);
});

test('v3 file roundtrip preserves exact received batch but not open output channels',async t=>{
  const f=fixture(t),r=f.request(),receipt=f.store.recordReceivedModelSubmission(f.lease,r.id,calls('𠮷雨'.repeat(2000)));
  const path=join(f.dir,'book.backup'),options={scratchDirectory:join(f.dir,'scratch')};mkdirSync(options.scratchDirectory);await f.store.exportProjectBackupFile(f.project.id,path,options);
  const target=f.open('file.sqlite');await target.restoreProjectBackupFile(path,{mode:'import'},options);assert.deepEqual(target.getReceivedModelSubmission(f.project.id,receipt.id),receipt);
  assert.equal(target.getProjectCapacityReservations(f.project.id).openOutputChannels,0);
});

test('replacement retires local output authority while its recovery point keeps subsequently received prose',t=>{
  const f=fixture(t),r=f.request(),before=f.store.exportProjectBackup(f.project.id);
  const receipt=f.store.recordReceivedModelSubmission(f.lease,r.id,calls('备份之后完整收到的正文'));
  f.store.pauseJob(f.project.id,f.job.id);
  const restored=f.store.restoreProjectBackup(before,{mode:'replace',expectedProjectFingerprint:f.store.getRestoration(f.project.id).fingerprint});
  assert.equal(f.store.listReceivedModelSubmissions(f.project.id).total,0);assert.equal(f.store.getProjectCapacityReservations(f.project.id).openOutputChannels,0);
  assert.throws(()=>f.store.recordReceivedModelSubmission(f.lease,r.id,calls()),{code:'MODEL_REQUEST_OWNER'});
  f.store.restoreProjectPoint(f.project.id,restored.restorePointId,{expectedProjectFingerprint:f.store.getRestoration(f.project.id).fingerprint});
  assert.deepEqual(f.store.getReceivedModelSubmission(f.project.id,receipt.id),receipt);assert.equal(f.store.getProjectCapacityReservations(f.project.id).openOutputChannels,0);
});
