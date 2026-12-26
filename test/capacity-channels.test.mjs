import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { imageCreationFixture, imageRead } from './helpers/image-creation-fixtures.mjs';

const outcome={status:'succeeded',errorCode:null,usage:{status:'known',inputTokens:12,outputTokens:3,cachedInputTokens:0,reasoningTokens:0}};
const metadata=(source='openrouter')=>({connectionId:'fixture',modelId:'fixture/model',protocol:'openai-completions',billing:{source,mode:source==='chatgpt'?'subscription':'api',displayName:'容量夹具',revision:1}});
const observed=(n=0)=>({source:'response-usage',actualModel:`fixture-${n}`,cachedWriteTokens:n});
function fixture(t,{extension=false}={}) {
  const root=resolve('.test-runs');mkdirSync(root,{recursive:true});const dir=mkdtempSync(join(root,'capacity-channels-')),stores=[],databases=[];
  const f={dir,now:10000};
  f.open=(name='novels.sqlite')=>{const store=new NovelStore(join(dir,name),{now:()=>f.now});stores.push(store);return store;};
  f.db=(name='novels.sqlite')=>{const db=new DatabaseSync(join(dir,name));databases.push(db);return db;};
  f.store=f.open();f.project=f.store.createProject({title:'容量与请求通道',genres:['机制'],brief:'离线事务验收，不调用模型或外部工具。'});
  if(extension){
    f.store.upsertMcpServer({id:'fixture-server',displayName:'Offline',transport:{type:'http',url:'https://example.invalid/mcp'},credentialRef:'vault:fixture',tools:[{name:'lookup',inputSchema:{type:'object',properties:{query:{type:'string'}},required:['query'],additionalProperties:false},annotations:{readOnlyHint:true}}]});
    f.store.setProjectExtensions(f.project.id,{skillIds:[],serverIds:['fixture-server'],limits:{maxCalls:5,maxResultBytes:32,maxTotalResultBytes:128}});
  }
  f.job=f.store.createJob(f.project.id,1,{inceptionMode:'legacy',planningMode:'legacy'});
  f.store.setModelBudget(f.project.id,f.job.id,{maxRequests:20,unknownUsagePolicy:'allow-with-request-cap'});
  f.lease=f.store.claimJob(f.project.id,f.job.id,1000);
  f.reopen=()=>{f.store.close();f.store=f.open();return f.store;};
  f.reserved=()=>f.store.getProjectCapacityReservations(f.project.id);
  f.request=(source)=>f.store.beginModelRequest(f.lease,metadata(source));
  f.extension=(operationId='extension-1')=>({operationId,operation:'draft',kind:'mcp',extensionId:'fixture-server',toolName:'lookup',args:{query:'潮汐'},contextHash:hashText('fixed context'),expectedChapter:1,expectedCandidateId:null});
  t.after(()=>{for(const db of databases)if(db.isOpen)db.close();for(const store of stores)store.close();const local=relative(root,dir);assert.ok(local&&!local.startsWith('..')&&!isAbsolute(local));rmSync(dir,{recursive:true,force:true});});
  return f;
}
const channel=(db,id)=>db.prepare('SELECT * FROM capacity_model_channels WHERE request_id=?').get(id);

test('open requests reserve settlement plus 128 observations; settlement alone does not release the local channel',t=>{
  const f=fixture(t),request=f.request(),db=f.db(),opened=f.reserved();
  assert.equal(opened.openModelChannels,1);assert.equal(opened.admissionEnforced,true);assert.equal(channel(db,request.id).observation_slots,128);
  assert.deepEqual(opened.cost.tableRows,{events:1,billing_observations:128});assert.equal(opened.cost.rows,129);assert.ok(opened.cost.stagePages>0);
  assert.throws(()=>f.store.closeModelRequestAccounting(f.lease,request.id),{code:'MODEL_ACCOUNTING_PENDING'});assert.deepEqual(f.reserved(),opened);
  f.store.finishModelRequest(f.lease,request.id,outcome);const settled=f.reserved();
  assert.equal(settled.openModelChannels,1);assert.deepEqual(settled.cost.tableRows,{billing_observations:128});assert.ok(settled.cost.frameBytes<opened.cost.frameBytes);
  const entry=observed();f.store.recordModelBillingObservation(f.lease,request.id,entry);const reduced=f.reserved();
  assert.equal(channel(db,request.id).observation_slots,127);assert.equal(reduced.cost.rows,127);
  f.now++;f.store.recordModelBillingObservation(f.lease,request.id,entry);assert.deepEqual(f.reserved(),reduced);
  f.store.closeModelRequestAccounting(f.lease,request.id);const closed=f.reserved();
  assert.equal(closed.openModelChannels,0);assert.equal(closed.cost.frameBytes,0);assert.equal(closed.cost.rows,0);
  f.now++;f.store.closeModelRequestAccounting(f.lease,request.id);assert.deepEqual(f.reserved(),closed);
});

test('closed raw observations allow exact duplicates, reject new facts atomically, and retain explicit reconciliation',t=>{
  const f=fixture(t),r=f.request();const header={source:'response-header',generationId:'gen-channel'};
  f.store.recordModelBillingObservation(f.lease,r.id,header);f.store.finishModelRequest(f.lease,r.id,outcome);f.store.closeModelRequestAccounting(f.lease,r.id);
  const bill=f.store.getBillingRequest(r.id),meter=f.store.getProjectCapacity(f.project.id);
  assert.deepEqual(f.store.recordModelBillingObservation(f.lease,r.id,header),bill);
  assert.throws(()=>f.store.recordModelBillingObservation(f.lease,r.id,{source:'response-usage',generationId:'gen-channel',cost:{currency:'USD',amount:'0.2'}}),{code:'MODEL_ACCOUNTING_CLOSED'});
  assert.deepEqual(f.store.getBillingRequest(r.id),bill);assert.deepEqual(f.store.getProjectCapacity(f.project.id),meter);
  f.store.reconcileBillingObservation(r.id,{source:'generation',generationId:'gen-channel',cost:{currency:'USD',amount:'0.02'}});
  assert.equal(f.store.getBillingRequest(r.id).cost.amount,'0.02');assert.equal(f.reserved().openModelChannels,0);assert.equal(f.reserved().cost.rows,0);
});

test('custom token-only observations consume the same finite slots without pretending to report API money',t=>{
  const f=fixture(t),r=f.request('custom-api');
  for(let n=0;n<128;n++)f.store.recordModelBillingObservation(f.lease,r.id,observed(n));
  assert.equal(f.reserved().cost.rows,1,'only terminal event remains');assert.equal(channel(f.db(),r.id).observation_slots,0);
  assert.throws(()=>f.store.recordModelBillingObservation(f.lease,r.id,observed(128)),{code:'BILLING_OBSERVATION_LIMIT'});
  assert.equal(f.store.getBillingRequest(r.id).observationCount,128);assert.equal(f.store.getBillingRequest(r.id).cost.status,'unknown');
  f.store.recordModelBillingObservation(f.lease,r.id,observed(0));assert.equal(f.reserved().cost.rows,1);
  f.store.finishModelRequest(f.lease,r.id,{status:'cancelled',usage:{status:'unknown'},errorCode:'CANCELLED'});f.store.closeModelRequestAccounting(f.lease,r.id);assert.equal(f.reserved().cost.rows,0);
});

test('pending and settled-open obligations persist across restart and stale profile costs are recomputed',t=>{
  const f=fixture(t),a=f.request(),b=f.request();f.store.finishModelRequest(f.lease,b.id,outcome);f.store.recordModelBillingObservation(f.lease,b.id,observed());
  const expected=f.reserved();f.reopen();assert.deepEqual(f.reserved(),expected);
  f.store.close();const db=f.db();db.exec("UPDATE capacity_model_channels SET profile='old-runtime',cost='{}'");
  f.store=f.open();assert.deepEqual(f.reserved(),expected);
  assert.equal(channel(db,a.id).observation_slots,128);assert.equal(channel(db,b.id).observation_slots,127);
  assert.notEqual(channel(db,a.id).profile,'old-runtime');assert.equal(f.store.listModelRequests(f.project.id,f.job.id)[0].outcome,null);
});

test('fencing and cancellation preserve original accounting owner but cannot advance novel state',t=>{
  const f=fixture(t),r=f.request(),original=f.lease;f.now+=1001;const replacement=f.store.claimJob(f.project.id,f.job.id,1000);
  assert.throws(()=>f.store.finishModelRequest(replacement,r.id,outcome),{code:'MODEL_REQUEST_OWNER'});
  assert.throws(()=>f.store.closeModelRequestAccounting(replacement,r.id),{code:'MODEL_REQUEST_OWNER'});
  f.store.cancelJob(f.project.id,f.job.id);const before=f.store.getRunSnapshot(f.project.id,f.job.id);
  f.store.recordModelBillingObservation(original,r.id,observed());f.store.finishModelRequest(original,r.id,outcome);f.store.closeModelRequestAccounting(original,r.id);
  assert.deepEqual(f.store.getRunSnapshot(f.project.id,f.job.id),before);assert.equal(f.reserved().cost.rows,0);assert.equal(f.store.getBillingRequest(r.id).usage.status,'known');
});

test('invalid image preparation rolls back its request, ledger, started event and reservation together',t=>{
  const f=fixture(t),before=f.store.getProjectCapacity(f.project.id),events=f.store.getEvents(f.project.id,f.job.id),reservations=f.reserved();
  assert.throws(()=>f.store.beginModelRequest(f.lease,metadata(),{image:{scopeId:'absent',readId:'missing',viewHash:'a'.repeat(64)}}));
  assert.equal(f.store.listModelRequests(f.project.id,f.job.id).length,0);assert.equal(f.store.listBillingRequests().summary.totalRequests,0);
  assert.deepEqual(f.store.getEvents(f.project.id,f.job.id),events);assert.deepEqual(f.store.getProjectCapacity(f.project.id),before);assert.deepEqual(f.reserved(),reservations);
});

test('settlement and close failure roll back their own state without releasing obligations or retrying evidence',t=>{
  const f=fixture(t),r=f.request(),db=f.db(),before=f.reserved();
  db.exec("CREATE TRIGGER fixture_reject_settlement BEFORE UPDATE OF outcome ON billing_requests BEGIN SELECT RAISE(ABORT,'fixture settlement'); END");
  assert.throws(()=>f.store.finishModelRequest(f.lease,r.id,outcome),/fixture settlement/);
  assert.equal(f.store.listModelRequests(f.project.id,f.job.id)[0].outcome,null);assert.equal(f.store.getBillingRequest(r.id).outcome,null);assert.deepEqual(f.reserved(),before);
  db.exec('DROP TRIGGER fixture_reject_settlement');f.store.finishModelRequest(f.lease,r.id,outcome);const settled=f.reserved();
  db.exec("CREATE TRIGGER fixture_reject_close BEFORE UPDATE OF closed_at ON capacity_model_channels BEGIN SELECT RAISE(ABORT,'fixture close'); END");
  assert.throws(()=>f.store.closeModelRequestAccounting(f.lease,r.id),/fixture close/);assert.deepEqual(f.reserved(),settled);
  db.exec('DROP TRIGGER fixture_reject_close');f.reopen();assert.deepEqual(f.reserved(),settled);f.store.closeModelRequestAccounting(f.lease,r.id);assert.equal(f.reserved().cost.rows,0);
});

test('historical untracked requests retain late raw accounting compatibility until explicitly closed',t=>{
  const f=fixture(t),r=f.request(),db=f.db();db.prepare('DELETE FROM capacity_model_channels WHERE request_id=?').run(r.id);f.reopen();
  assert.equal(f.reserved().untrackedModelRequests,1);assert.equal(f.reserved().openModelChannels,0);
  f.store.finishModelRequest(f.lease,r.id,outcome);f.store.recordModelBillingObservation(f.lease,r.id,observed());
  f.store.closeModelRequestAccounting(f.lease,r.id);assert.equal(f.reserved().untrackedModelRequests,0);
  assert.throws(()=>f.store.recordModelBillingObservation(f.lease,r.id,observed(1)),{code:'MODEL_ACCOUNTING_CLOSED'});
});

test('backup import and replacement retain billing facts but never transfer local channel execution authority',t=>{
  const f=fixture(t),r=f.request();f.store.recordModelBillingObservation(f.lease,r.id,{source:'response-header',generationId:'gen-restored-channel'});
  const archive=f.store.exportProjectBackup(f.project.id),parsed=JSON.parse(archive);assert.equal(Object.keys(parsed.rows).some(name=>name.startsWith('capacity_')),false);
  const target=f.open('restored.sqlite');target.restoreProjectBackup(archive,{mode:'import'});
  assert.equal(target.getProjectCapacityReservations(f.project.id).openModelChannels,0);assert.equal(target.getProjectCapacityReservations(f.project.id).untrackedModelRequests,1);
  assert.equal(f.db('restored.sqlite').prepare('SELECT COUNT(*) n FROM capacity_model_channels').get().n,0);
  assert.throws(()=>target.closeModelRequestAccounting(f.lease,r.id),{code:'MODEL_REQUEST_OWNER'});
  target.reconcileBillingObservation(r.id,{source:'generation',generationId:'gen-restored-channel',cost:{currency:'USD',amount:'0.1'}});
  assert.equal(target.getBillingRequest(r.id).outcome,null);assert.equal(target.getBillingRequest(r.id).cost.amount,'0.1');
  f.store.pauseJob(f.project.id,f.job.id);f.store.restoreProjectBackup(archive,{mode:'replace',expectedProjectFingerprint:f.store.getRestoration(f.project.id).fingerprint});
  assert.equal(f.reserved().openModelChannels,0);assert.equal(f.db().prepare('SELECT COUNT(*) n FROM capacity_model_channels').get().n,0);
  assert.throws(()=>f.store.finishModelRequest(f.lease,r.id,outcome),{code:'MODEL_REQUEST_OWNER'});
});

test('extension obligations survive reopen and profile changes, release only on successful durable settlement, and replay is idempotent',t=>{
  const f=fixture(t,{extension:true}),input=f.extension(),admission=f.store.beginExtensionCall(f.lease,input),expected=f.reserved();
  assert.equal(expected.pendingExtensionChannels,1);assert.equal(expected.cost.rows,1);assert.ok(expected.cost.frameBytes>0);
  f.reopen();assert.deepEqual(f.store.beginExtensionCall(f.lease,input),{call:admission.call,execute:false});assert.deepEqual(f.reserved(),expected);
  f.store.close();const db=f.db();db.exec("UPDATE capacity_extension_channels SET profile='old-runtime',cost='{}'");f.store=f.open();assert.deepEqual(f.reserved(),expected);
  assert.throws(()=>f.store.finishExtensionCall(f.lease,admission.call.id,{status:'succeeded',text:'x'.repeat(33),errorCode:null}),{code:'INVALID_EXTENSION'});assert.deepEqual(f.reserved(),expected);
  f.now+=1001;const replacement=f.store.claimJob(f.project.id,f.job.id,1000);assert.throws(()=>f.store.finishExtensionCall(replacement,admission.call.id,{status:'succeeded',text:'素材',errorCode:null}),{code:'EXTENSION_CALL_OWNER'});
  f.store.cancelJob(f.project.id,f.job.id);const result=f.store.finishExtensionCall(f.lease,admission.call.id,{status:'succeeded',text:'素材',errorCode:null});
  assert.equal(f.reserved().pendingExtensionChannels,0);assert.equal(f.reserved().cost.rows,0);assert.deepEqual(f.store.finishExtensionCall(f.lease,admission.call.id,{status:'succeeded',text:'素材',errorCode:null}),result);
});

test('pending extension backup restores no execution reservation and the original owner cannot finish it',t=>{
  const f=fixture(t,{extension:true}),admission=f.store.beginExtensionCall(f.lease,f.extension()),archive=f.store.exportProjectBackup(f.project.id);
  const target=f.open('extension-restore.sqlite');target.restoreProjectBackup(archive,{mode:'import'});
  assert.equal(target.getProjectCapacityReservations(f.project.id).pendingExtensionChannels,0);
  assert.throws(()=>target.finishExtensionCall(f.lease,admission.call.id,{status:'succeeded',text:'迟到',errorCode:null}),{code:'EXTENSION_CALL_OWNER'});
});

test('a prepared image reserves its exact delivery and duplicate delivery consumes no second slot',async t=>{
  const f=await imageCreationFixture(t),read=imageRead(f),image={scopeId:f.ctx.materialScope.id,readId:read.id,viewHash:read.result.view.hash};
  const r=f.store.beginModelRequest(f.lease,metadata(),{image});
  assert.equal(f.store.getProjectCapacityReservations(f.project.id).cost.tableRows.material_image_deliveries,1);
  f.store.finishModelRequest(f.lease,r.id,outcome);assert.equal(f.store.getProjectCapacityReservations(f.project.id).cost.tableRows.material_image_deliveries,1);
  const delivery={readId:read.id,requestId:r.id,viewHash:image.viewHash,wireHash:image.viewHash};
  const saved=f.store.recordMaterialImageDelivery(f.lease,image.scopeId,delivery),after=f.store.getProjectCapacityReservations(f.project.id);
  assert.equal(after.cost.tableRows.material_image_deliveries,undefined);assert.equal(after.cost.rows,128);
  assert.deepEqual(f.store.recordMaterialImageDelivery(f.lease,image.scopeId,delivery),saved);assert.deepEqual(f.store.getProjectCapacityReservations(f.project.id),after);
  f.store.closeModelRequestAccounting(f.lease,r.id);assert.deepEqual(f.store.recordMaterialImageDelivery(f.lease,image.scopeId,delivery),saved);assert.equal(f.store.getProjectCapacityReservations(f.project.id).cost.rows,0);
});

test('unreserved or closed image delivery rolls back the newly inserted proof',async t=>{
  const f=await imageCreationFixture(t),read=imageRead(f),image={scopeId:f.ctx.materialScope.id,readId:read.id,viewHash:read.result.view.hash};
  for(const prepared of [false,true]){
    const r=f.store.beginModelRequest(f.lease,metadata(),prepared?{image}:undefined);f.store.finishModelRequest(f.lease,r.id,outcome);
    if(prepared)f.store.closeModelRequestAccounting(f.lease,r.id);
    const before=f.store.getProjectCapacity(f.project.id),obligations=f.store.getProjectCapacityReservations(f.project.id);
    assert.throws(()=>f.store.recordMaterialImageDelivery(f.lease,image.scopeId,{readId:read.id,requestId:r.id,viewHash:image.viewHash,wireHash:image.viewHash}),{code:prepared?'MODEL_ACCOUNTING_CLOSED':'MODEL_IMAGE_NOT_RESERVED'});
    assert.equal(f.store.getMaterialReadManifest(f.project.id,image.scopeId).imageDeliveries.length,0);
    assert.deepEqual(f.store.getProjectCapacity(f.project.id),before);assert.deepEqual(f.store.getProjectCapacityReservations(f.project.id),obligations);
  }
});
