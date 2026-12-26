import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DomainError, hashText } from '../core/domain.js';
import { normalizeModelOutcome, validateModelBudget, validateModelMetadata } from '../core/model-usage.js';
import type { ModelRequestMetadata, ModelRequestOutcome } from '../core/model-usage.js';
import type { BillingObservationInput } from '../billing/types.js';
import { ScopedRequestAccounting } from '../creation/scoped-request-accounting.js';
import { hashNarrativeValue as hash } from './planning.js';
import { structureRevisionBasisHash } from './structure-revision.js';
import { buildStructurePlanPacket, compileStructurePlanScope, structurePlanPacketScope, structurePlanPreviousHash,
  structurePlanResult, structurePlanWorkHash, validateStructurePlanRawOutput } from './structure-plan-domain.js';
import { STRUCTURE_PLAN_LIMITS as LIMIT } from './structure-plan-types.js';
import type { CreateStructurePlan, StructurePlanAdoptedWork, StructurePlanAdoption, StructurePlanDelivery, StructurePlanDeliveryProof,
  StructurePlanExpectation, StructurePlanHeader, StructurePlanHost, StructurePlanInput, StructurePlanLease, StructurePlanProgress,
  StructurePlanRawOutput, StructurePlanReceivedOutput, StructurePlanRecoverableResult, StructurePlanRequest, StructurePlanRequestBinding,
  StructurePlanRequestTicket, StructurePlanResult, StructurePlanScope, StructurePlanTask, StructurePlanWork } from './structure-plan-types.js';
const json=JSON.stringify, parse=<T>(v:unknown):T=>JSON.parse(String(v)) as T, same=(a:unknown,b:unknown)=>hash(a)===hash(b);
const natural=(v:unknown,min=0):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min;
const identifier=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=200&&!/[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(v);
function need(v:unknown,code='STRUCTURE_PLAN_CORRUPT'):asserts v {if(!v)throw new DomainError(code,'Structural planning requires its fixed source, exact paid work and current owner.');}
function exact(v:unknown,fields:string[],optional:string[]=[]):asserts v is Record<string,unknown>{need(v&&typeof v==='object'&&!Array.isArray(v)&&fields.every(k=>Object.hasOwn(v,k))&&Object.keys(v).every(k=>fields.includes(k)||optional.includes(k)));}
const identity=(t:StructurePlanTask)=>({projectId:t.projectId,taskId:t.id,inputHash:t.inputHash});
export function structurePlanHeader(t:StructurePlanTask):StructurePlanHeader{return {version:'structure-plan-header-v1',...identity(t),basisHash:t.input.basisHash,connectionId:t.input.connectionId,budget:structuredClone(t.input.budget)};}
function proofOnly(d:StructurePlanDelivery):StructurePlanDeliveryProof{const{createdAt:_,...proof}=d;return proof;}
export function validateStructurePlanInput(input:unknown,projectId:string):asserts input is StructurePlanInput{
  exact(input,['version','requestId','instruction','minimumStartChapter','connectionId','budget','basis','basisHash','nodeNamespace']);
  need((input.version==='structure-plan-input-v1'||input.version==='structure-plan-input-v2')&&identifier(input.requestId)&&identifier(input.connectionId)&&typeof input.instruction==='string'&&input.instruction.trim()&&[...input.instruction].length<=8000);
  validateModelBudget(input.budget);need(natural(input.minimumStartChapter,1)&&input.basis&&typeof input.basis==='object'&&(input.basis as {projectId?:unknown}).projectId===projectId
    &&typeof input.basisHash==='string'&&/^[a-f0-9]{64}$/u.test(input.basisHash)&&typeof input.nodeNamespace==='string'&&Buffer.byteLength(json(input))<=LIMIT.taskBytes);
}
export function readStructurePlanAdoption(db:DatabaseSync,projectId:string,taskId:string):StructurePlanAdoption|null{
  const row=db.prepare('SELECT * FROM structure_plan_adoptions WHERE project_id=? AND task_id=?').get(projectId,taskId);if(!row)return null;
  const a=parse<StructurePlanAdoption>(row.payload);exact(a,['version','projectId','taskId','inputHash','input','finalWorkHash','checkpointHash','preparationId','manifestHash','writerJobId','publicationId','createdAt','hash']);const{hash:digest,...body}=a;validateStructurePlanInput(a.input,projectId);
  need(a.version==='structure-plan-adoption-v1'&&a.projectId===projectId&&a.taskId===taskId&&a.inputHash===hash(a.input)&&a.hash===row.hash&&hash(body)===digest
    &&a.preparationId===row.preparation_id&&a.writerJobId===row.writer_job_id&&a.createdAt===row.created_at&&natural(a.createdAt)
    &&identifier(a.preparationId)&&[a.finalWorkHash,a.checkpointHash,a.manifestHash,a.inputHash].every(h=>typeof h==='string'&&/^[a-f0-9]{64}$/u.test(h))
    &&((identifier(a.writerJobId)&&a.publicationId===null)||(a.writerJobId===null&&identifier(a.publicationId)))&&Buffer.byteLength(json(a))<=LIMIT.taskBytes+16384);return a;
}
/** A retained anchor is accounting history even when restoring an older projection.
 * It grants no authority to recreate a missing preparation or child. */
function adoptionProjection(db:DatabaseSync,a:StructurePlanAdoption):boolean{
  const prep=db.prepare('SELECT payload FROM structure_revision_preparations WHERE id=? AND project_id=?').get(a.preparationId,a.projectId);
  const writer=a.writerJobId?db.prepare('SELECT preparation_id,manifest_hash FROM structure_revision_writers WHERE project_id=? AND job_id=?').get(a.projectId,a.writerJobId):undefined;
  const publication=db.prepare('SELECT id FROM structure_revision_publications WHERE project_id=? AND preparation_id=?').get(a.projectId,a.preparationId);
  if(!prep){need(!writer&&!publication);return false;}
  const p=parse<{planningOrigin:unknown;manifest:{hash:string}|null}>(prep.payload);
  need(same(p.planningOrigin,{taskId:a.taskId,inputHash:a.inputHash,finalWorkHash:a.finalWorkHash,checkpointHash:a.checkpointHash})&&p.manifest?.hash===a.manifestHash);
  if(a.writerJobId)need(writer&&writer.preparation_id===a.preparationId&&writer.manifest_hash===a.manifestHash);
  else need(publication&&publication.id===a.publicationId);return true;
}
/** Synchronous caller-owned transactions. Raw originals and adoption anchors survive project replacement. */
export class StructurePlanPersistence {
  constructor(readonly db:DatabaseSync,readonly host:StructurePlanHost){}
  private write(){need(this.db.isTransaction,'STRUCTURE_PLAN_TRANSACTION_REQUIRED');}
  private row(pid:string,id:string){const r=this.db.prepare('SELECT * FROM structure_plan_tasks WHERE project_id=? AND id=?').get(pid,id);need(r,'STRUCTURE_PLAN_NOT_FOUND');return r;}
  get(pid:string,id:string):StructurePlanTask{
    const r=this.row(pid,id),input=parse<StructurePlanInput>(r.input);validateStructurePlanInput(input,pid);
    need(input.requestId===r.request_id&&hash(input)===r.input_hash&&input.nodeNamespace===`structure-${id}-`&&natural(r.fence)&&natural(r.generation)&&natural(r.created_at)&&natural(r.updated_at)
      &&['running','paused','ready','writing','completed','cancelled','unavailable'].includes(String(r.status))&&(r.lease_token===null)===(r.lease_until===null));
    return {id,projectId:pid,input,inputHash:String(r.input_hash),status:r.status as StructurePlanTask['status'],reason:r.reason===null?null:String(r.reason),fence:Number(r.fence),restorationGeneration:Number(r.generation),
      createdAt:Number(r.created_at),updatedAt:Number(r.updated_at),current:this.host.isCurrent(pid,input)};
  }
  find(pid:string,requestId:string){const r=this.db.prepare('SELECT id FROM structure_plan_tasks WHERE project_id=? AND request_id=?').get(pid,requestId);return r?this.get(pid,String(r.id)):null;}
  list(pid:string,query:{offset?:number;limit?:number}={}){exact(query,[],['offset','limit']);const offset=query.offset??0,limit=query.limit??20;need(natural(offset)&&natural(limit,1)&&limit<=100,'INVALID_INPUT');
    const total=Number(this.db.prepare('SELECT COUNT(*) AS n FROM structure_plan_tasks WHERE project_id=?').get(pid)!.n);
    const items=this.db.prepare('SELECT id FROM structure_plan_tasks WHERE project_id=? ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?').all(pid,limit,offset).map(r=>this.get(pid,String(r.id)));return {items,total,nextOffset:offset+items.length<total?offset+items.length:null};}
  usage(pid:string,id:string){this.get(pid,id);return this.host.budgetUsage(pid,id);}
  create(pid:string,input:CreateStructurePlan):StructurePlanTask{
    this.write();exact(input,['requestId','instruction','connectionId','budget'],['startChapter']);need(identifier(input.requestId)&&identifier(input.connectionId)&&typeof input.instruction==='string'&&input.instruction.trim()&&[...input.instruction].length<=8000,'INVALID_INPUT');validateModelBudget(input.budget);
    const previous=this.find(pid,input.requestId);if(previous){need(previous.input.instruction===input.instruction&&previous.input.connectionId===input.connectionId&&same(previous.input.budget,input.budget)&&previous.input.minimumStartChapter===(input.startChapter??1),'STRUCTURE_PLAN_REQUEST_CONFLICT');return previous;}
    // The client request identity survives rollback through the independent bill,
    // even if no result or final adoption had yet been recorded. A different
    // explicit requestId remains a new task; instructions are never deduplicated.
    const id=`sp-${hash({projectId:pid,requestId:input.requestId}).slice(0,32)}`;
    need(!this.db.prepare("SELECT 1 FROM structure_plan_adoptions WHERE project_id=? AND (task_id=? OR json_extract(payload,'$.input.requestId')=?)").get(pid,id,input.requestId)
      &&!this.db.prepare("SELECT 1 FROM structure_plan_received_outputs WHERE project_id=? AND json_extract(binding,'$.taskId')=?").get(pid,id)
      &&!this.db.prepare("SELECT 1 FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.subject.kind')='structure-plan' AND json_extract(snapshot,'$.subject.taskId')=?").get(pid,id),'STRUCTURE_PLAN_HISTORY_MISSING');
    need(!this.db.prepare("SELECT 1 FROM structure_plan_tasks WHERE project_id=? AND status NOT IN ('completed','cancelled','unavailable')").get(pid),'STRUCTURE_PLAN_EXISTS');
    this.host.assertAvailable(pid);const basis=this.host.capture(pid),minimum=input.startChapter??1;need(natural(minimum,1)&&minimum<=basis.chapterCount+1,'INVALID_INPUT');
    const now=this.host.now(),{plan,...rest}=basis;
    const frozen:StructurePlanInput={version:'structure-plan-input-v2',requestId:input.requestId,instruction:input.instruction,minimumStartChapter:minimum,connectionId:input.connectionId,budget:structuredClone(input.budget),
      basis:{...rest,planRef:{id:plan.id,revision:plan.revision,hash:hash(plan)}},basisHash:structureRevisionBasisHash(basis),nodeNamespace:`structure-${id}-`};validateStructurePlanInput(frozen,pid);
    this.db.prepare("INSERT INTO structure_plan_tasks VALUES (?,?,?,?,?,'running',NULL,0,?,NULL,NULL,?,?)").run(id,pid,input.requestId,json(frozen),hash(frozen),this.host.generation(pid),now,now);return this.get(pid,id);
  }
  private expected(t:StructurePlanTask,e:StructurePlanExpectation){exact(e,['fence','restorationGeneration']);need(e.fence===t.fence&&e.restorationGeneration===t.restorationGeneration&&e.restorationGeneration===this.host.generation(t.projectId),'STRUCTURE_PLAN_OWNER_CHANGED');}
  private available(t:StructurePlanTask){this.host.assertAvailable(t.projectId);need(t.current,'STRUCTURE_PLAN_SOURCE_CHANGED');need(t.restorationGeneration===this.host.generation(t.projectId),'STRUCTURE_PLAN_RESTORED');}
  claim(pid:string,id:string,leaseMs=60000,expected?:StructurePlanExpectation):StructurePlanLease{
    this.write();const t=this.get(pid,id),r=this.row(pid,id);if(expected)this.expected(t,expected);need(!this.adoption(pid,id),'STRUCTURE_PLAN_HISTORY_MISSING');this.available(t);
    need(t.status==='running'&&(r.lease_token===null||Number(r.lease_until)<=this.host.now()),'STRUCTURE_PLAN_BUSY');need(natural(leaseMs,1000)&&leaseMs<=3600000);
    const token=randomBytes(32).toString('base64url'),fence=t.fence+1,now=this.host.now();this.db.prepare('UPDATE structure_plan_tasks SET lease_token=?,lease_until=?,fence=?,updated_at=? WHERE id=?').run(token,now+leaseMs,fence,now,id);
    return {projectId:pid,taskId:id,token,fence,restorationGeneration:t.restorationGeneration};
  }
  private lease(l:StructurePlanLease,current=true){exact(l,['projectId','taskId','token','fence','restorationGeneration']);const t=this.get(l.projectId,l.taskId),r=this.row(l.projectId,l.taskId);this.expected(t,{fence:l.fence,restorationGeneration:l.restorationGeneration});need(!this.adoption(t.projectId,t.id),'STRUCTURE_PLAN_HISTORY_MISSING');this.host.assertAvailable(t.projectId);
    need(t.status==='running'&&r.lease_token===l.token&&Number(r.lease_until)>this.host.now(),'STRUCTURE_PLAN_LEASE_LOST');if(current)need(t.current,'STRUCTURE_PLAN_SOURCE_CHANGED');return t;}
  heartbeat(l:StructurePlanLease,leaseMs=60000){this.write();this.lease(l);need(natural(leaseMs,1000)&&leaseMs<=3600000);this.db.prepare('UPDATE structure_plan_tasks SET lease_until=?,updated_at=? WHERE id=?').run(this.host.now()+leaseMs,this.host.now(),l.taskId);}
  pauseLease(l:StructurePlanLease,reason:string){this.write();const t=this.lease(l,false);return this.pause(t.projectId,t.id,reason,{fence:t.fence,restorationGeneration:t.restorationGeneration});}
  pause(pid:string,id:string,reason:string,expected:StructurePlanExpectation){this.write();const t=this.get(pid,id);this.expected(t,expected);need(typeof reason==='string'&&reason.length>0&&[...reason].length<=2000);if(['completed','cancelled','unavailable'].includes(t.status))return t;
    const a=this.adoption(pid,id);if(a?.writerJobId&&adoptionProjection(this.db,a))this.host.stopWriter(pid,a.writerJobId,false);this.db.prepare("UPDATE structure_plan_tasks SET status='paused',reason=?,lease_token=NULL,lease_until=NULL,fence=fence+1,updated_at=? WHERE id=?").run(reason,this.host.now(),id);return this.get(pid,id);}
  cancel(pid:string,id:string,expected:StructurePlanExpectation){this.write();const t=this.get(pid,id);this.expected(t,expected);need(t.status!=='completed','STRUCTURE_PLAN_COMPLETED');if(t.status==='cancelled')return t;
    const a=this.adoption(pid,id);if(a?.writerJobId&&adoptionProjection(this.db,a))this.host.stopWriter(pid,a.writerJobId,true);this.db.prepare("UPDATE structure_plan_tasks SET status='cancelled',reason=NULL,lease_token=NULL,lease_until=NULL,fence=fence+1,updated_at=? WHERE id=?").run(this.host.now(),id);return this.get(pid,id);}
  resume(pid:string,id:string,expected:StructurePlanExpectation){this.write();const t=this.get(pid,id);this.expected(t,expected);if(t.status==='completed')return t;
    need(['paused','running','ready','writing'].includes(t.status),'STRUCTURE_PLAN_NOT_PAUSED');const row=this.row(pid,id);need(row.lease_token===null||Number(row.lease_until)<=this.host.now(),'STRUCTURE_PLAN_BUSY');
    const a=this.adoption(pid,id);if(a){need(adoptionProjection(this.db,a),'STRUCTURE_PLAN_HISTORY_MISSING');const synced=this.sync(pid,id,expected);if(synced.status==='completed')return synced;need(t.current,'STRUCTURE_PLAN_SOURCE_CHANGED');}else this.available(t);
    const checkpoint=this.progress(pid,id).checkpoint;const status=a?'writing':checkpoint?.status==='unavailable'?'unavailable':checkpoint?'ready':'running';
    this.db.prepare('UPDATE structure_plan_tasks SET status=?,reason=NULL,lease_token=NULL,lease_until=NULL,fence=fence+1,updated_at=? WHERE id=?').run(status,this.host.now(),id);return this.get(pid,id);}
  history(pid:string,id:string):StructurePlanWork[]{
    const t=this.get(pid,id),prior:StructurePlanAdoptedWork[]=[],all:StructurePlanWork[]=[];const rows=this.db.prepare('SELECT * FROM structure_plan_work WHERE project_id=? AND task_id=? ORDER BY ordinal').all(pid,id);need(rows.length<=LIMIT.maxWork);
    for(const row of rows){need(row.ordinal===all.length&&natural(row.created_at));const spec=this.host.nextWork(t,prior);need(spec,'STRUCTURE_PLAN_WORK_ORDER');const scope=compileStructurePlanScope(identity(t),all.length,structurePlanPreviousHash(identity(t),prior),spec);
      need(same(parse(row.payload),scope)&&row.id===scope.id&&row.hash===scope.hash);let result:StructurePlanResult|null=null,workHash:string|null=null;
      if(row.result!==null){const actual=parse<StructurePlanResult>(row.result);result=structurePlanResult(scope,actual.requestId,actual.submission,actual.createdAt);need(same(result,actual)&&row.result_hash===result.hash&&row.request_id===result.requestId);
        this.admission(t,scope,result.requestId,result.submission);need(same(this.host.validateSubmission(t,scope,result.submission,prior),result.submission));workHash=structurePlanWorkHash(scope,result);need(row.work_hash===workHash);
      }else need(row.result_hash===null&&row.request_id===null&&row.work_hash===null&&all.length===rows.length-1);
      const w={scope,result,workHash,createdAt:Number(row.created_at)};all.push(w);if(result)prior.push(w as StructurePlanAdoptedWork);
    }return all;
  }
  prepare(l:StructurePlanLease):StructurePlanScope|null{
    this.write();const t=this.lease(l),history=this.history(t.projectId,t.id),last=history.at(-1);if(last&&!last.result)return last.scope;
    const prior=history as StructurePlanAdoptedWork[],checkpoint=this.host.checkpoint(t,prior);if(checkpoint){this.db.prepare('UPDATE structure_plan_tasks SET status=?,reason=?,lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=?')
      .run(checkpoint.status==='prepared'?'ready':'unavailable',checkpoint.reason,this.host.now(),t.id);return null;}
    const spec=this.host.nextWork(t,prior);need(spec);const scope=compileStructurePlanScope(identity(t),history.length,structurePlanPreviousHash(identity(t),prior),spec);buildStructurePlanPacket(scope);
    this.db.prepare('INSERT INTO structure_plan_work VALUES(?,?,?,?,?,?,NULL,NULL,NULL,NULL,?)').run(scope.id,t.projectId,t.id,scope.ordinal,json(scope),scope.hash,this.host.now());return scope;
  }
  input(l:StructurePlanLease,scopeId:string){const t=this.lease(l),w=this.history(t.projectId,t.id).find(x=>x.scope.id===scopeId);need(w,'STRUCTURE_PLAN_SCOPE_NOT_FOUND');return w.scope;}
  validateSubmission(l:StructurePlanLease,scopeId:string,value:unknown){const t=this.lease(l),all=this.history(t.projectId,t.id),w=all.at(-1);need(w&&w.scope.id===scopeId&&!w.result);return this.host.validateSubmission(t,w.scope,value,all.filter(x=>x.result) as StructurePlanAdoptedWork[]);}
  private validateBinding(b:StructurePlanRequestBinding){
    exact(b,['version','projectId','taskId','requestId','inputHash','scopeId','scopeHash','phase','toolName','header','packet','packetHash','metadata','ownerFence','restorationGeneration']);
    need(b.version==='structure-plan-request-v1'&&identifier(b.requestId)&&natural(b.ownerFence,1)&&natural(b.restorationGeneration));validateModelMetadata(b.metadata);need(b.metadata.billing);
    const s=structurePlanPacketScope(b.packet);need(b.projectId===s.projectId&&b.taskId===s.taskId&&b.inputHash===s.inputHash&&b.scopeId===s.id&&b.scopeHash===s.hash&&b.phase===s.phase&&b.toolName===s.toolName&&b.packetHash===hashText(b.packet.text));
    exact(b.header,['version','projectId','taskId','inputHash','basisHash','connectionId','budget']);validateModelBudget(b.header.budget);
    need(b.header.version==='structure-plan-header-v1'&&b.header.projectId===b.projectId&&b.header.taskId===b.taskId&&b.header.inputHash===b.inputHash&&b.header.basisHash===s.input.basisHash&&b.header.connectionId===b.metadata.connectionId&&Buffer.byteLength(json(b))<=LIMIT.bindingBytes);return s;
  }
  beginRequest(l:StructurePlanLease,input:{scopeId:string;metadata:ModelRequestMetadata}){
    this.write();exact(input,['scopeId','metadata']);validateModelMetadata(input.metadata);need(input.metadata.billing);const t=this.lease(l),all=this.history(t.projectId,t.id),w=all.at(-1);need(w&&w.scope.id===input.scopeId&&!w.result,'STRUCTURE_PLAN_PENDING_WORK');need(t.input.connectionId===input.metadata.connectionId,'STRUCTURE_PLAN_CONNECTION_FIXED');
    need(!this.db.prepare('SELECT 1 FROM structure_plan_request_authorities WHERE project_id=? AND task_id=? AND closed_at IS NULL').get(t.projectId,t.id),'STRUCTURE_PLAN_REQUEST_BUSY');
    need(!this.recoverable(t,w.scope,all.filter(x=>x.result) as StructurePlanAdoptedWork[],l),'STRUCTURE_PLAN_ADOPTION_REQUIRED');
    need(!this.db.prepare("SELECT 1 FROM structure_plan_requests WHERE project_id=? AND task_id=? AND scope_id=? AND json_extract(binding,'$.restorationGeneration')<>?").get(t.projectId,t.id,w.scope.id,l.restorationGeneration),'STRUCTURE_PLAN_PREVIOUS_REQUEST_UNRESOLVED');
    need(!this.db.prepare("SELECT 1 FROM billing_requests b WHERE b.project_id=? AND json_extract(b.snapshot,'$.subject.kind')='structure-plan' AND json_extract(b.snapshot,'$.subject.taskId')=? AND json_extract(b.snapshot,'$.subject.scopeId')=? AND NOT EXISTS(SELECT 1 FROM structure_plan_requests r WHERE r.id=b.request_id)").get(t.projectId,t.id,w.scope.id),'STRUCTURE_PLAN_PREVIOUS_REQUEST_UNRESOLVED');
    need(!this.db.prepare("SELECT 1 FROM structure_plan_received_outputs o WHERE o.project_id=? AND json_extract(o.binding,'$.taskId')=? AND json_extract(o.binding,'$.scopeId')=? AND NOT EXISTS(SELECT 1 FROM structure_plan_requests r WHERE r.id=o.request_id)").get(t.projectId,t.id,w.scope.id),'STRUCTURE_PLAN_PREVIOUS_REQUEST_UNRESOLVED');
    const usage=this.host.budgetUsage(t.projectId,t.id),budget=t.input.budget;need(!usage.pendingRequests,'STRUCTURE_PLAN_PREVIOUS_REQUEST_UNRESOLVED');need(usage.totalRequests<budget.maxRequests&&(budget.unknownUsagePolicy!=='stop'||!usage.unknownRequests)&&(budget.maxTotalTokens===undefined||usage.knownInputTokens+usage.knownOutputTokens<budget.maxTotalTokens),'MODEL_BUDGET_EXCEEDED');
    const id=randomUUID(),now=this.host.now(),token=randomBytes(32).toString('base64url'),packet=buildStructurePlanPacket(w.scope);
    const binding:StructurePlanRequestBinding={version:'structure-plan-request-v1',...identity(t),requestId:id,scopeId:w.scope.id,scopeHash:w.scope.hash,phase:'planning',toolName:w.scope.toolName,header:structurePlanHeader(t),packet,packetHash:hashText(packet.text),metadata:structuredClone(input.metadata),ownerFence:l.fence,restorationGeneration:l.restorationGeneration};
    this.validateBinding(binding);this.lease(l);this.host.reserveBilling(binding,now);this.db.prepare('INSERT INTO structure_plan_requests VALUES(?,?,?,?,?,NULL,NULL,?,NULL,NULL)').run(id,t.projectId,t.id,w.scope.id,json(binding),now);
    this.db.prepare('INSERT INTO structure_plan_request_authorities VALUES(?,?,?,?,?,?,NULL,NULL,NULL)').run(id,t.projectId,t.id,createHash('sha256').update(token).digest('hex'),json(binding),now);this.host.requestReserved(id);
    return {ticket:{projectId:t.projectId,taskId:t.id,requestId:id,token},request:this.request(t.projectId,id),packet};
  }
  private accounting(){return new ScopedRequestAccounting<StructurePlanRequestTicket,StructurePlanReceivedOutput>(this.db,'structure-plan',this.host,(p,id)=>this.receivedOutput(p,id),validateStructurePlanRawOutput);}
  private validateProof(b:StructurePlanRequestBinding,p:StructurePlanDeliveryProof){exact(p,['protocol','requestHash','packetHash','role','occurrences','bindingHash']);need(['openai-completions','openai-responses'].includes(p.protocol)&&p.role==='user'&&p.occurrences===1&&/^[a-f0-9]{64}$/u.test(p.requestHash)&&p.packetHash===b.packetHash&&p.bindingHash===hash(b)&&(b.metadata.protocol==='copilot-sdk'||b.metadata.protocol===p.protocol)&&Buffer.byteLength(json(p))<=LIMIT.deliveryBytes);this.host.validateStoredDelivery(b,p);}
  recordDelivery(ticket:StructurePlanRequestTicket,capability:unknown){this.write();const owner=this.accounting().owner(ticket),b=parse<StructurePlanRequestBinding>(owner.binding),r=this.request(ticket.projectId,ticket.requestId),t=this.get(ticket.projectId,ticket.taskId);need(same(r.binding,b)&&r.outcome===null&&t.restorationGeneration===b.restorationGeneration&&this.host.generation(ticket.projectId)===b.restorationGeneration,'STRUCTURE_PLAN_DELIVERY_STALE');
    const proof=this.host.validateDelivery(b,capability);this.validateProof(b,proof);if(r.delivery){need(same(proofOnly(r.delivery),proof));return;}const d={...proof,createdAt:this.host.now()};this.db.prepare('UPDATE structure_plan_requests SET delivery=?,delivery_hash=? WHERE id=?').run(json(d),hash(d),ticket.requestId);this.host.outputRecorded(ticket.requestId);}
  receiveRaw(t:StructurePlanRequestTicket,raw:StructurePlanRawOutput){return this.accounting().receiveRaw(t,raw);}
  observe(t:StructurePlanRequestTicket,o:BillingObservationInput){this.accounting().observe(t,o);}
  settle(t:StructurePlanRequestTicket,o:ModelRequestOutcome){this.accounting().settle(t,o);}
  close(t:StructurePlanRequestTicket){this.accounting().close(t);}
  request(pid:string,id:string):StructurePlanRequest{
    const r=this.db.prepare('SELECT * FROM structure_plan_requests WHERE project_id=? AND id=?').get(pid,id);need(r,'STRUCTURE_PLAN_REQUEST_NOT_FOUND');const b=parse<StructurePlanRequestBinding>(r.binding);this.validateBinding(b);need(b.projectId===pid&&b.requestId===id&&b.taskId===r.task_id&&b.scopeId===r.scope_id);
    const outcome=r.outcome===null?null:normalizeModelOutcome(parse(r.outcome));need((outcome===null)===(r.finished_at===null)&&natural(r.created_at)&&(r.finished_at===null||natural(r.finished_at)));
    const delivery=r.delivery===null?null:parse<StructurePlanDelivery>(r.delivery);if(delivery){need(r.delivery_hash===hash(delivery)&&natural(delivery.createdAt));this.validateProof(b,proofOnly(delivery));}else need(r.delivery_hash===null);
    this.host.validateBilling(b,outcome);need(this.db.prepare('SELECT created_at FROM billing_requests WHERE project_id=? AND request_id=?').get(pid,id)?.created_at===r.created_at);
    return {id,projectId:pid,taskId:b.taskId,binding:b,delivery,createdAt:Number(r.created_at),outcome,finishedAt:r.finished_at===null?null:Number(r.finished_at)};
  }
  receivedOutput(pid:string,id:string):StructurePlanReceivedOutput|null{
    const r=this.db.prepare('SELECT * FROM structure_plan_received_outputs WHERE project_id=? AND request_id=?').get(pid,id);if(!r)return null;const binding=parse<StructurePlanRequestBinding>(r.binding),raw=parse<StructurePlanRawOutput>(r.payload);this.validateBinding(binding);validateStructurePlanRawOutput(raw);const payload=json(raw);
    need(r.id===id&&binding.projectId===pid&&binding.requestId===id&&r.payload_hash===hash(raw)&&r.code_points===[...payload].length&&r.bytes===Buffer.byteLength(payload)&&natural(r.created_at)&&(binding.metadata.protocol==='copilot-sdk'||binding.metadata.protocol===raw.protocol));
    return {id,projectId:pid,requestId:id,binding,raw,hash:String(r.payload_hash),codePoints:Number(r.code_points),bytes:Number(r.bytes),createdAt:Number(r.created_at)};
  }
  private admission(t:StructurePlanTask,s:StructurePlanScope,id:string,v:unknown){const r=this.request(t.projectId,id),b=r.binding;need(b.taskId===t.id&&same(b.header,structurePlanHeader(t))&&same(structurePlanPacketScope(b.packet),s));need(r.outcome?.status==='succeeded'&&r.delivery,'STRUCTURE_PLAN_REQUEST_UNSETTLED');
    const bill=this.db.prepare('SELECT outcome,finished_at FROM billing_requests WHERE project_id=? AND request_id=?').get(t.projectId,id);need(bill?.outcome&&same(parse(bill.outcome),r.outcome)&&bill.finished_at===r.finishedAt);
    const output=this.receivedOutput(t.projectId,id);need(output&&same(output.binding,b));const raw=output.raw,call=raw.toolCalls[0];need(raw.protocol===r.delivery.protocol&&raw.toolCalls.length===1&&call&&identifier(call.id)&&call.name===s.toolName);let original:unknown;try{original=JSON.parse(call.arguments);}catch{need(false,'STRUCTURE_PLAN_RAW_MISMATCH');}need(same(original,v),'STRUCTURE_PLAN_RAW_MISMATCH');return r;}
  private closed(r:StructurePlanRequest,l:StructurePlanLease){need(r.binding.ownerFence<=l.fence&&r.binding.restorationGeneration===l.restorationGeneration,'STRUCTURE_PLAN_LEASE_LOST');const o=this.db.prepare('SELECT * FROM structure_plan_request_authorities WHERE project_id=? AND request_id=?').get(l.projectId,r.id);need(o&&o.task_id===l.taskId&&o.closed_at!==null&&same(parse(o.binding),r.binding)&&o.outcome!==null&&same(parse(o.outcome),r.outcome)&&o.finished_at===r.finishedAt,'STRUCTURE_PLAN_ACCOUNTING_OPEN');}
  private recoverable(t:StructurePlanTask,s:StructurePlanScope,prior:readonly StructurePlanAdoptedWork[],l:StructurePlanLease):StructurePlanRecoverableResult|null{
    for(const row of this.db.prepare('SELECT id FROM structure_plan_requests WHERE project_id=? AND task_id=? AND scope_id=? ORDER BY rowid DESC').iterate(t.projectId,t.id,s.id)){
      const r=this.request(t.projectId,String(row.id));if(r.binding.restorationGeneration!==l.restorationGeneration||r.outcome?.status!=='succeeded')continue;const owner=this.db.prepare('SELECT closed_at FROM structure_plan_request_authorities WHERE request_id=?').get(r.id);if(!owner||owner.closed_at===null)continue;
      const output=this.receivedOutput(t.projectId,r.id),call=output?.raw.toolCalls[0];if(!output||!r.delivery||output.raw.toolCalls.length!==1||!call||call.name!==s.toolName||!identifier(call.id))continue;
      let submission:unknown;try{submission=JSON.parse(call.arguments);}catch{continue;}this.admission(t,s,r.id,submission);this.closed(r,l);try{if(!same(this.host.validateSubmission(t,s,submission,prior),submission))continue;}catch(e){if(e instanceof DomainError)continue;throw e;}return {request:r,submission};
    }return null;
  }
  recoverableRequest(l:StructurePlanLease,scopeId:string){const t=this.lease(l),all=this.history(t.projectId,t.id),w=all.at(-1);need(w&&w.scope.id===scopeId&&!w.result);return this.recoverable(t,w.scope,all.filter(x=>x.result) as StructurePlanAdoptedWork[],l);}
  adopt(l:StructurePlanLease,id:string,v:unknown):StructurePlanResult{
    this.write();const t=this.lease(l),all=this.history(t.projectId,t.id),r=this.request(t.projectId,id),w=all.find(x=>x.scope.id===r.binding.scopeId);need(w);this.admission(t,w.scope,id,v);this.closed(r,l);
    if(w.result){need(w.result.requestId===id&&same(w.result.submission,v));return w.result;}need(w===all.at(-1),'STRUCTURE_PLAN_WORK_ORDER');need(same(this.host.validateSubmission(t,w.scope,v,all.filter(x=>x.result) as StructurePlanAdoptedWork[]),v));
    const result=structurePlanResult(w.scope,id,v,this.host.now());this.lease(l);this.db.prepare('UPDATE structure_plan_work SET result=?,result_hash=?,request_id=?,work_hash=? WHERE id=? AND result IS NULL').run(json(result),result.hash,id,structurePlanWorkHash(w.scope,result),w.scope.id);
    this.db.prepare('UPDATE structure_plan_tasks SET updated_at=? WHERE id=?').run(this.host.now(),t.id);this.host.outputRecorded(id);return result;
  }
  progress(pid:string,id:string):StructurePlanProgress{const t=this.get(pid,id),all=this.history(pid,id),prior=all.filter(x=>x.result) as StructurePlanAdoptedWork[],last=all.at(-1);return {completedWork:prior.length,pendingScopeId:last&&!last.result?last.scope.id:null,workHash:structurePlanPreviousHash(identity(t),prior),checkpoint:this.host.checkpoint(t,prior),usage:this.host.budgetUsage(pid,id)};}
  adoption(pid:string,id:string){return readStructurePlanAdoption(this.db,pid,id);}
  apply(pid:string,id:string,expected:StructurePlanExpectation){this.write();const t=this.get(pid,id);this.expected(t,expected);const old=this.adoption(pid,id);if(old){need(adoptionProjection(this.db,old),'STRUCTURE_PLAN_HISTORY_MISSING');return {task:t,adoption:old,replayed:true};}this.available(t);need(t.status==='ready','STRUCTURE_PLAN_NOT_READY');
    const p=this.progress(pid,id),c=p.checkpoint;need(c?.status==='prepared'&&c.manifest&&!p.pendingScopeId);const origin={taskId:id,inputHash:t.inputHash,finalWorkHash:p.workHash,checkpointHash:c.hash},hand=this.host.handoff(t,c,origin);
    need(hand.manifestHash===c.manifest.hash&&((c.manifest.outputs.length===0&&hand.publication&&!hand.writer)||(c.manifest.outputs.length>0&&hand.writer&&!hand.publication)));
    const body={version:'structure-plan-adoption-v1' as const,projectId:pid,taskId:id,inputHash:t.inputHash,input:structuredClone(t.input),finalWorkHash:p.workHash,checkpointHash:c.hash,preparationId:hand.preparationId,manifestHash:hand.manifestHash,writerJobId:hand.writer?.jobId??null,publicationId:hand.publication?.id??null,createdAt:this.host.now()};
    const a={...body,hash:hash(body)};this.db.prepare('INSERT INTO structure_plan_adoptions VALUES(?,?,?,?,?,?,?)').run(id,pid,a.preparationId,a.writerJobId,json(a),a.hash,a.createdAt);
    this.db.prepare('UPDATE structure_plan_tasks SET status=?,reason=NULL,lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=?').run(hand.writer?'writing':'completed',this.host.now(),id);return {task:this.get(pid,id),adoption:a,replayed:false};
  }
  sync(pid:string,id:string,expected:StructurePlanExpectation){this.write();const t=this.get(pid,id);this.expected(t,expected);if(t.status==='completed'||t.status==='cancelled')return t;const a=this.adoption(pid,id);need(a,'STRUCTURE_PLAN_NOT_ADOPTED');need(adoptionProjection(this.db,a),'STRUCTURE_PLAN_HISTORY_MISSING');
    if(a.writerJobId){const state=this.host.writerState(pid,a.writerJobId);if(state.publication){need(state.publication.preparationId===a.preparationId&&state.publication.manifestHash===a.manifestHash&&state.publication.version==='structure-revision-publication-v2'&&state.publication.writerJobId===a.writerJobId);this.db.prepare("UPDATE structure_plan_tasks SET status='completed',reason=NULL,lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=?").run(this.host.now(),id);}
      else if(!['running','queued'].includes(state.status))this.db.prepare("UPDATE structure_plan_tasks SET status='paused',reason='structure-writer-incomplete',lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=?").run(this.host.now(),id);
    }else this.db.prepare("UPDATE structure_plan_tasks SET status='completed',reason=NULL,lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=?").run(this.host.now(),id);return this.get(pid,id);
  }
}
export function validateStructurePlanArchive(db:DatabaseSync,pid:string,host:StructurePlanHost):void{
  need(db.isTransaction);const p=new StructurePlanPersistence(db,host);
  for(const row of db.prepare('SELECT id FROM structure_plan_tasks WHERE project_id=? ORDER BY created_at,id').iterate(pid)){const t=p.get(pid,String(row.id)),all=p.history(pid,t.id),prior=all.filter(w=>w.result) as StructurePlanAdoptedWork[],c=host.checkpoint(t,prior),a=p.adoption(pid,t.id);
    if(['ready','writing','completed'].includes(t.status))need(c?.status==='prepared');if(t.status==='unavailable')need(c?.status==='unavailable');
    if(a){need(a.inputHash===t.inputHash&&same(a.input,t.input));
      if(adoptionProjection(db,a)){
        need(c?.status==='prepared'&&a.checkpointHash===c.hash&&a.manifestHash===c.manifest?.hash&&a.finalWorkHash===structurePlanPreviousHash(identity(t),prior));
        const v=parse<{manifest:unknown}>(db.prepare('SELECT payload FROM structure_revision_preparations WHERE id=? AND project_id=?').get(a.preparationId,pid)!.payload);need(same(v.manifest,c.manifest));
        if(t.status==='completed')need(db.prepare('SELECT 1 FROM structure_revision_publications WHERE project_id=? AND preparation_id=?').get(pid,a.preparationId));
      }else need(!['writing','completed'].includes(t.status));
    }else need(!['writing','completed'].includes(t.status));
  }
  for(const r of db.prepare('SELECT id FROM structure_plan_requests WHERE project_id=?').iterate(pid)){const request=p.request(pid,String(r.id)),t=p.get(pid,request.taskId);need(same(request.binding.header,structurePlanHeader(t)));}
  for(const r of db.prepare('SELECT request_id FROM structure_plan_received_outputs WHERE project_id=?').iterate(pid)){
    const raw=p.receivedOutput(pid,String(r.request_id));need(raw);const bill=db.prepare('SELECT outcome FROM billing_requests WHERE project_id=? AND request_id=?').get(pid,String(r.request_id));need(bill);
    host.validateBilling(raw.binding,bill.outcome===null?null:parse<ModelRequestOutcome>(bill.outcome));
  }
  for(const r of db.prepare('SELECT task_id FROM structure_plan_adoptions WHERE project_id=?').iterate(pid))readStructurePlanAdoption(db,pid,String(r.task_id));
  for(const r of db.prepare("SELECT id FROM structure_revision_preparations WHERE project_id=? AND json_extract(payload,'$.version')='structure-revision-preparation-v3'").iterate(pid)){
    const a=readStructurePlanAdoption(db,pid,String(r.id));need(a&&a.preparationId===r.id&&adoptionProjection(db,a));
  }
}
export function restoreStructurePlans(db:DatabaseSync,pid:string,generation:number,now:number){need(db.isTransaction);db.prepare("UPDATE structure_plan_tasks SET status=CASE WHEN status IN ('completed','cancelled','unavailable') THEN status ELSE 'paused' END, reason=CASE WHEN status IN ('completed','cancelled','unavailable') THEN reason ELSE 'restored' END,lease_token=NULL,lease_until=NULL,fence=fence+1,generation=?,updated_at=? WHERE project_id=?").run(generation,now,pid);}
export function pauseStructurePlansForArchive(db:DatabaseSync,pid:string,now:number){need(db.isTransaction);db.prepare("UPDATE structure_plan_tasks SET status='paused',reason='project-archived',lease_token=NULL,lease_until=NULL,fence=fence+1,updated_at=? WHERE project_id=? AND status IN ('running','writing')").run(now,pid);}
