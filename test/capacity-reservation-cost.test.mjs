import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gzipWorstCaseBytes, frameWorstCaseBytes, reserveModelSettlement, reserveBillingObservations,
  reserveExtensionSettlement, reserveImageDelivery, reserveReceivedSubmission, reserveStructureWritingDelivery, reserveBackupEnvelope, sumReservationCosts } from '../dist/capacity/reservation-cost.js';
import { normalizeReceivedCalls, canonicalSubmissionJson } from '../dist/submissions/domain.js';
import { measureBackupBlockRecord, BACKUP_BLOCK_FORMAT } from '../dist/backup/block-codec.js';
import { BACKUP_TABLES } from '../dist/backup/projection.js';
import { normalizeModelOutcome } from '../dist/core/model-usage.js';
import { normalizeBillingObservation, validateBillingSnapshot, billingHash } from '../dist/billing/domain.js';
import { createStageCostModel, initializeCanonicalStageSchema } from '../dist/capacity/stage-cost.js';
import { STRUCTURE_WRITING_LIMITS } from '../dist/narrative/structure-writing-types.js';

const MAX = Number.MAX_SAFE_INTEGER;
const known = { status:'known',inputTokens:1e9,outputTokens:1e9,cachedInputTokens:1e9,reasoningTokens:1e9 };
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bad = fn => assert.throws(fn, error => error.code === 'INVALID_CAPACITY_RESERVATION');
function fixture({ requestId=randomUUID(),projectId=randomUUID(),pricing=false }={}) {
 const jobId=randomUUID(), billing={source:'openrouter',mode:'api',displayName:'接口',revision:1,
  ...(pricing ? { pricing:{source:'openrouter-models',modelId:'model',fetchedAt:1,
   pricing:Object.fromEntries(Array.from({length:11},(_,i)=>[`quote-${i}`, 'a'.repeat(1900)]))} } : {})};
 const metadata={connectionId:'connection',modelId:'model',protocol:'openai-completions',billing};
 const snapshot={version:'billing-request-v1',id:requestId,projectId,projectTitle:'书',jobId,
  ...metadata,chapter:1,candidateId:null,phase:'draft',createdAt:1};
 validateBillingSnapshot(snapshot);
 return {
  modelRow:{id:requestId,project_id:projectId,job_id:jobId,owner_token:'backup-owner-removed',owner_fence:0,
   chapter:1,candidate_id:null,phase:'draft',metadata:JSON.stringify(metadata),outcome:null,created_at:1,finished_at:null},
  billingRow:{request_id:requestId,project_id:projectId,created_at:1,snapshot:JSON.stringify(snapshot),snapshot_hash:billingHash(snapshot),outcome:null,finished_at:null},
 };
}
function measure(table,row) { return measureBackupBlockRecord({type:'row',table,row}); }
function difference(changes) {
 return changes.reduce((cost,{table,row,current})=>{
  const after=measure(table,row),before=current ? measure(table,current) : {frameBytes:0,logicalBytes:0};
  return {frameBytes:cost.frameBytes+after.frameBytes-before.frameBytes,logicalBytes:cost.logicalBytes+after.logicalBytes-before.logicalBytes};
 },{frameBytes:0,logicalBytes:0});
}
function fits(reserved,changes) {
 const actual=difference(changes);
 assert(reserved.frameBytes>=actual.frameBytes,JSON.stringify({reserved,actual}));
 assert(reserved.logicalBytes>=actual.logicalBytes,JSON.stringify({reserved,actual}));
}
function event(modelRow,type,data) {
 return {sequence:MAX,project_id:modelRow.project_id,job_id:modelRow.job_id,type,data:JSON.stringify(data),created_at:MAX};
}
function noise(length) {
 let seed=0x351ecaff;
 return Buffer.from(Array.from({length},()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return seed&255;}));
}

test('fixed gzip bound covers near-incompressible boundaries and rejects unsafe arithmetic',()=>{
 for(const length of [0,1,2577,4095,4096,16383,16384,65536,458825,1048576]) {
  const actual=gzipSync(noise(length),{level:6,windowBits:15,memLevel:8,strategy:0}).length;
  assert(actual<=gzipWorstCaseBytes(length));
  assert.equal(frameWorstCaseBytes(length),gzipWorstCaseBytes(length)+8);
 }
 for(const length of [-1,0.5,NaN,Infinity,MAX,MAX+1]) bad(()=>gzipWorstCaseBytes(length));
});

test('model settlement covers both complete rows and event for every sanitized terminal code',()=>{
 for(const ids of [{}, {requestId:'𠮷"\\'.repeat(60),projectId:'旧"\\'.repeat(60)}]) {
  const f=fixture(ids), original=structuredClone(f), reserved=reserveModelSettlement(f);
  assert.equal(reserved.rows,1);assert.deepEqual(reserved.tableRows,{events:1});assert.equal(reserved.stagePages,null);
  const errors=['AUTH_REQUIRED','RATE_LIMITED','QUOTA_EXCEEDED','CONTEXT_LIMIT','INVALID_REQUEST','NETWORK','TIMEOUT','CANCELLED','PROVIDER_ERROR','PROTOCOL_ERROR','BUDGET_EXCEEDED'];
  const inputs=[{status:'succeeded',errorCode:null},{status:'cancelled',errorCode:'CANCELLED'},...errors.map(errorCode=>({status:'failed',errorCode}))];
  for(const terminal of inputs) for(const usage of [{status:'unknown'},known,{...known,cachedInputTokens:null,reasoningTokens:null}]) {
   const outcome=normalizeModelOutcome({...terminal,usage});
   fits(reserved,[
    {table:'model_requests',current:f.modelRow,row:{...f.modelRow,outcome:JSON.stringify(outcome),finished_at:MAX}},
    {table:'billing_requests',current:f.billingRow,row:{...f.billingRow,outcome:JSON.stringify(outcome),finished_at:MAX}},
    {table:'events',row:event(f.modelRow,'model.request-settled',{requestId:f.modelRow.id,status:terminal.status,usageStatus:usage.status})},
   ]);
  }
  assert.deepEqual(f,original);
 }
});

test('whole-row gzip reservation retains headroom for a highly compressed price snapshot',()=>{
 const f=fixture({pricing:true}), reserved=reserveModelSettlement(f);
 assert(reserved.frameBytes>40000,'Bound is for both full future rows, not a compressed repeated sentinel or just outcome bytes.');
 assert(reserved.logicalBytes<1500,'Existing snapshot is already charged to actual logical occupancy.');
});

test('pending/matching ownership rows are required; stage injection receives canonical detached rows',()=>{
 const f=fixture();
 bad(()=>reserveModelSettlement({...f,billingRow:{...f.billingRow,request_id:'other'}}));
 bad(()=>reserveModelSettlement({...f,modelRow:{...f.modelRow,outcome:'{}'}}));
 let calls=0;
 const reserved=reserveModelSettlement(f,{measureStageRow(table,row){
  calls++; assert(['model_requests','billing_requests','events'].includes(table));
  if(table!=='events') assert.equal(typeof row.metadata==='string'||typeof row.snapshot==='string',true);
  const result=row.outcome===null?2:5; row.project_id='attempted-mutation';return result;
 }});
 assert.equal(calls,5);assert.equal(reserved.stagePages,11);assert.notEqual(f.modelRow.project_id,'attempted-mutation');
 bad(()=>reserveModelSettlement(f,{measureStageRow(){return NaN;}}));
});

test('billing observations cover escaped and astral labels, long real IDs, all sources and 128 remaining slots',()=>{
 for(const ids of [{requestId:randomUUID(),projectId:randomUUID()},{requestId:'𠮷"\\'.repeat(60),projectId:'旧"\\'.repeat(60)}]) {
  const one=reserveBillingObservations({...ids,slots:1});
  for(const label of ['𠮷'.repeat(200),'"'.repeat(200),'\\'.repeat(200),noise(100).toString('hex')]) {
   for(const source of ['response-usage','generation','response-header']) {
    const input=normalizeBillingObservation(source==='response-header'?{source,generationId:'gen-'+'a'.repeat(124)}:
     {source,generationId:'gen-'+'a'.repeat(124),actualModel:label,upstreamProvider:label,
      cost:{currency:'USD',amount:'9'.repeat(18)+'.'+'9'.repeat(36)},usage:known,cachedWriteTokens:1e9});
    const id=billingHash({requestId:ids.requestId,input});
    const row={id,request_id:ids.requestId,project_id:ids.projectId,
     payload:JSON.stringify({...input,id,...ids,observedAt:MAX})};
    fits(one,[{table:'billing_observations',row}]);
   }
  }
  const all=reserveBillingObservations({...ids,slots:128});
  assert.equal(all.frameBytes,one.frameBytes*128);assert.equal(all.logicalBytes,one.logicalBytes*128);
  assert.equal(all.rows,128);assert.deepEqual(all.tableRows,{billing_observations:128});
  assert.equal(reserveBillingObservations({...ids,slots:0}).stagePages,0);
 }
 bad(()=>reserveBillingObservations({requestId:'r',projectId:'p',slots:129}));
 assert.equal(reserveBillingObservations({requestId:'r'.repeat(36),projectId:'p'.repeat(36),slots:1}).logicalBytes,2577);
});

function extensionRow() {
 return {id:randomUUID(),project_id:randomUUID(),job_id:randomUUID(),operation_id:'op',owner_token:'backup-owner-removed',owner_fence:0,
  payload:JSON.stringify({operation:'draft',args:{q:'𠮷"\\'.repeat(40)}}),outcome:null,artifact_id:null,result_bytes:0,created_at:1,finished_at:null};
}
test('extension reservation covers maximum double-JSON expansion, success artifact, and event',()=>{
 const callRow=extensionRow(),maxResultBytes=65536, reserved=reserveExtensionSettlement({callRow,maxResultBytes});
 assert.equal(reserved.rows,1);assert.deepEqual(reserved.tableRows,{events:1});
 assert(reserved.logicalBytes>458800);
 for(const text of ['\u0001'.repeat(65536),'"'.repeat(65536),'\\'.repeat(65536),noise(32768).toString('hex'),'𠮷'.repeat(16384)]) {
  for(const [status,errorCode] of [['succeeded',null],['failed','BUDGET_EXCEEDED'],['cancelled','CANCELLED']]) {
   const artifactId=status==='succeeded'?`research-${randomUUID()}`:null,bytes=Buffer.byteLength(text);
   const outcome={status,text,errorCode};
   fits(reserved,[{table:'extension_calls',current:callRow,row:{...callRow,outcome:JSON.stringify(outcome),artifact_id:artifactId,result_bytes:bytes,finished_at:MAX}},
    {table:'events',row:event(callRow,'extension.finished',{callId:callRow.id,status,errorCode,artifactId,resultBytes:bytes})}]);
  }
 }
 bad(()=>reserveExtensionSettlement({callRow,maxResultBytes:65537}));
});

test('image delivery reservation includes full priced ModelRequest snapshot and exact known source binding',()=>{
 const {modelRow}=fixture({pricing:true}), scopeId=randomUUID(),readId=randomUUID(),viewHash='f'.repeat(64);
 const requestAnchor={ordinal:17,requestId:randomUUID()},requestOrdinal=18;
 const input={modelRow,scopeId,readId,viewHash,requestAnchor,requestOrdinal};
 let measured;
 const reserved=reserveImageDelivery(input,{measureStageRow(table,row){assert.equal(table,'material_image_deliveries');measured=structuredClone(row);return 7;}});
 assert.equal(reserved.stagePages,7);assert.equal(reserved.rows,1);assert.deepEqual(reserved.tableRows,{material_image_deliveries:1});
 const value=JSON.parse(measured.payload);
 assert.deepEqual(value.requestAnchor,requestAnchor);assert.equal(value.requestOrdinal,requestOrdinal);
 assert.deepEqual(value.request.billing,JSON.parse(modelRow.metadata).billing);
 assert.equal(value.request.owner_token,undefined);assert(reserved.logicalBytes>22000);
 value.id=randomUUID();value.hash=hash(value);value.request.outcome=normalizeModelOutcome({status:'succeeded',usage:{status:'unknown'},errorCode:null});
 fits(reserved,[{table:'material_image_deliveries',row:{...measured,id:value.id,hash:value.hash,payload:JSON.stringify(value)}}]);
 assert.equal(requestAnchor.ordinal,17);
 bad(()=>reserveImageDelivery({...input,requestOrdinal:17}));
 bad(()=>reserveImageDelivery({...input,viewHash:'not-a-hash'}));
});

test('backup envelope includes magic, all table maximum counters, and hash entropy',()=>{
 const header={type:'header',format:BACKUP_BLOCK_FORMAT,schema:17,backupId:randomUUID(),createdAt:1,
  projectId:'𠮷"\\'.repeat(60),archived:true,tables:[...BACKUP_TABLES]};
 const reserved=reserveBackupEnvelope({header});
 const actualHeader={...header,createdAt:MAX,archived:false};
 const footer={type:'footer',rows:5_000_000,bytes:1_073_741_824,
  tableCounts:Object.fromEntries(header.tables.map(t=>[t,1_000_000])),sha256:hash(noise(128))};
 assert.equal(reserved.rows,0);assert.equal(reserved.stagePages,0);
 assert.equal(reserved.logicalBytes,measureBackupBlockRecord(actualHeader).logicalBytes+measureBackupBlockRecord(footer).logicalBytes);
 assert(reserved.frameBytes>=8+measureBackupBlockRecord(actualHeader).frameBytes+measureBackupBlockRecord(footer).frameBytes);
 bad(()=>reserveBackupEnvelope({header:{...header,tables:['projects']}}));
});

test('received submission bound covers canonical escaping, long call IDs, all rows and real stage indexes',()=>{
 const db=new DatabaseSync(':memory:');initializeCanonicalStageSchema(db);const stage=createStageCostModel(db);
 try {
  const {modelRow}=fixture(),binding={operation:'draft',contextHash:'a'.repeat(64),chapter:1,policyHash:'b'.repeat(64),canonRevision:0};
  const reserved=reserveReceivedSubmission({modelRow,binding},{measureStageRow:(table,row)=>stage.row(table,row).stagePages});
  assert.equal(reserved.rows,1);assert.deepEqual(reserved.tableRows,{received_model_submissions:1});assert(reserved.stagePages>0);
  for(const glyph of ['𠮷','雨','"','\\','\n']) {
   const make=text=>[{toolCallId:'𠮷'.repeat(512),toolName:'submit_text',payload:{text}}];
   let low=0,high=50000;
   while(low<high){const mid=Math.ceil((low+high)/2);try{normalizeReceivedCalls(make(glyph.repeat(mid)));low=mid;}catch{high=mid-1;}}
   const n=normalizeReceivedCalls(make(glyph.repeat(low))),row={id:modelRow.id,project_id:modelRow.project_id,job_id:modelRow.job_id,request_id:modelRow.id,
    binding:canonicalSubmissionJson(binding),payload:n.payload,payload_hash:n.payloadHash,code_points:n.codePoints,bytes:n.bytes,created_at:MAX};
   fits(reserved,[{table:'received_model_submissions',row}]);assert(stage.row('received_model_submissions',row).stagePages<=reserved.stagePages);
  }
 } finally {stage.close();db.close();}
});

test('cost combination preserves unknown stage accounting and rejects overflow',()=>{
 const a=reserveBillingObservations({requestId:'r',projectId:'p',slots:1},{measureStageRow:()=>6});
 const b=reserveBillingObservations({requestId:'r',projectId:'p',slots:1});
 const sum=sumReservationCosts(a,b);assert.equal(sum.stagePages,null);assert.equal(sum.tableRows.billing_observations,2);
 assert.deepEqual(sumReservationCosts(),{frameBytes:0,logicalBytes:0,rows:0,tableRows:{},stagePages:0,maxRecordBytes:0});
 bad(()=>sumReservationCosts({...a,frameBytes:MAX},a));
});

test('structure delivery reservation covers the bounded serialized wire and real portable row escaping',()=>{
 const db=new DatabaseSync(':memory:');initializeCanonicalStageSchema(db);const stage=createStageCostModel(db);
 try {
  const {modelRow}=fixture(),scopeId=randomUUID();
  const reserved=reserveStructureWritingDelivery({modelRow,scopeId},{measureStageRow:(table,row)=>stage.row(table,row).stagePages});
  assert.equal(reserved.rows,1);assert.deepEqual(reserved.tableRows,{structure_writing_deliveries:1});
  for(const glyph of ['𠮷','"\\','\u0001']) {
   const make=n=>({protocol:'openai-completions',body:JSON.stringify({messages:[{role:'user',content:glyph.repeat(n)}]})});
   let low=0,high=STRUCTURE_WRITING_LIMITS.wireBytes;
   while(low<high){const mid=Math.ceil((low+high)/2);if(Buffer.byteLength(JSON.stringify({wire:make(mid)}))<=STRUCTURE_WRITING_LIMITS.wireBytes)low=mid;else high=mid-1;}
   const payload=JSON.stringify({version:'structure-writing-delivery-v1',scopeId,requestId:modelRow.id,wire:make(low),
    contextSeen:true,readIds:Array.from({length:STRUCTURE_WRITING_LIMITS.readsPerScope},()=>randomUUID())});
   assert(Buffer.byteLength(payload)<=STRUCTURE_WRITING_LIMITS.wireBytes+65536);
   const row={request_id:modelRow.id,project_id:modelRow.project_id,job_id:modelRow.job_id,scope_id:scopeId,payload,hash:hash(payload),created_at:MAX};
   fits(reserved,[{table:'structure_writing_deliveries',row}]);
   assert(stage.row('structure_writing_deliveries',row).stagePages<=reserved.stagePages);
  }
 } finally {stage.close();db.close();}
});

test('all reservation row shapes are accepted by the real fixed stage cost model',()=>{
 const db=new DatabaseSync(':memory:');initializeCanonicalStageSchema(db);const stage=createStageCostModel(db);
 try {
  const options={measureStageRow:(table,row)=>stage.row(table,row).stagePages};
  const f=fixture({pricing:true});
  const costs=[reserveModelSettlement(f,options),
   reserveBillingObservations({requestId:f.modelRow.id,projectId:f.modelRow.project_id,slots:128},options),
   reserveExtensionSettlement({callRow:extensionRow(),maxResultBytes:65536},options),
   reserveImageDelivery({modelRow:f.modelRow,scopeId:randomUUID(),readId:randomUUID(),viewHash:'a'.repeat(64),
    requestAnchor:{ordinal:0,requestId:null},requestOrdinal:1},options)];
  assert(costs.every(cost=>Number.isSafeInteger(cost.stagePages)&&cost.stagePages>0));
  assert.equal(sumReservationCosts(...costs).stagePages,costs.reduce((n,cost)=>n+cost.stagePages,0));
 } finally {stage.close();db.close();}
});
