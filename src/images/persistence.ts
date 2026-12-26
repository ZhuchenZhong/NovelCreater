import type { DatabaseSync } from 'node:sqlite';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { IMAGE_TASK_LIMITS } from './types.js';
import type { ImageTarget, ImageTaskContext, ImageContextInput, ImageSceneRef, ImageRequestBinding, ImageObservation, ImageTaskInput, ImageTask,
  ImageTaskLease, ImageRequestTicket, BeginImageAttempt, ImageRequestState, ImageAttempt, ImageBrief, StoredImageBrief, ReceivedImageOutput,
  ImageReview, StoredImageReview, ImageBinding, ImageOutputBytes, ImageTaskHistory, ImageOutputQuery, ImageOutputPage, ImageTaskSummary, ImageTaskQuery, ImageTaskPage } from './types.js';
import type { BillingSnapshotV2 } from '../billing/types.js';
import type { ModelRequestOutcome } from '../core/model-usage.js';
import type { Project } from '../core/types.js';
import { resolveImageTaskContext, validateImageSceneSource } from './context.js';
import { validateBillingSnapshot } from '../billing/domain.js';
import { normalizeModelOutcome } from '../core/model-usage.js';
import { imageArtifactHash, validateImageResult } from '../materials/image-contract.js';
import { imageTaskFail as fail, imageTaskHash as hash, imageBytesHash, imageKeys, imageId, imageInteger, imageText, imageJson,
  imageDigest, imageTargetKey, validateImageTarget, validateImagePolicy, validateImageTaskInput, validateImageTaskContext, validateImageBrief, validateImageReview } from './domain.js';
import { preparedGeneratedImage, imageReviewDelivery } from './admission.js';
import type { PreparedGeneratedImage, ImageReviewDeliveryCapability } from './admission.js';
import { validateImageRepairContext } from './domain.js';
import type { ImageRepairContext, ImageTaskProgress } from './types.js';
import { imageTaskRepairState } from './repair.js';

/** Portable except image_request_authorities. Outputs and their byte rows survive
 * restore replacement like billing; never add a FK from them to tasks/attempts. */
export const IMAGE_TASK_SCHEMA = `
CREATE TABLE IF NOT EXISTS image_tasks (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), target_key TEXT NOT NULL,
 target TEXT NOT NULL, context TEXT NOT NULL, context_hash TEXT NOT NULL, policy TEXT NOT NULL,
 status TEXT NOT NULL, phase TEXT NOT NULL, reason TEXT, lease_token TEXT, lease_until INTEGER,
 fence INTEGER NOT NULL, generation INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS image_tasks_by_project ON image_tasks(project_id,created_at,id);
CREATE TABLE IF NOT EXISTS image_attempts (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES image_tasks(id), request_id TEXT NOT NULL UNIQUE,
 stage TEXT NOT NULL, brief_id TEXT, output_id TEXT, snapshot TEXT NOT NULL, created_at INTEGER NOT NULL, outcome TEXT, finished_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS image_attempts_by_task ON image_attempts(project_id,task_id,created_at,id);
CREATE TABLE IF NOT EXISTS image_briefs (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES image_tasks(id), request_id TEXT NOT NULL UNIQUE,
 hash TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS image_briefs_by_task ON image_briefs(project_id,task_id,created_at,id);
CREATE TABLE IF NOT EXISTS image_reviews (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES image_tasks(id), request_id TEXT NOT NULL UNIQUE,
 output_id TEXT NOT NULL, brief_hash TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS image_deliveries (
 request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, output_id TEXT NOT NULL, view_hash TEXT NOT NULL,
 wire_hash TEXT NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS image_received_outputs (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, target_key TEXT NOT NULL, target TEXT NOT NULL,
 context_hash TEXT NOT NULL, brief_id TEXT NOT NULL, brief_hash TEXT NOT NULL, brief TEXT NOT NULL,
 artifact TEXT NOT NULL, artifact_hash TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS image_received_by_project ON image_received_outputs(project_id,created_at,id);
CREATE TABLE IF NOT EXISTS image_asset_bytes (
 output_id TEXT NOT NULL REFERENCES image_received_outputs(id), project_id TEXT NOT NULL, role TEXT NOT NULL,
 hash TEXT NOT NULL, mime_type TEXT NOT NULL, data_base64 TEXT NOT NULL, PRIMARY KEY(output_id,role)
) STRICT;
CREATE TABLE IF NOT EXISTS image_bindings (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, target_key TEXT NOT NULL, target TEXT NOT NULL,
 output_id TEXT NOT NULL, review_id TEXT NOT NULL, revision INTEGER NOT NULL, adopted_at INTEGER NOT NULL,
 UNIQUE(project_id,target_key,revision)
) STRICT;
CREATE TABLE IF NOT EXISTS image_request_authorities (
 request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
 token_hash TEXT NOT NULL, owner_fence INTEGER NOT NULL, generation INTEGER NOT NULL, stage TEXT NOT NULL,
 binding TEXT NOT NULL, created_at INTEGER NOT NULL, outcome TEXT, finished_at INTEGER, closed_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS image_authorities_by_project ON image_request_authorities(project_id);
`;
export const IMAGE_PORTABLE_TABLES = ['image_tasks','image_attempts','image_briefs','image_reviews','image_deliveries',
  'image_received_outputs','image_asset_bytes','image_bindings'] as const;
export const IMAGE_RETAINED_TABLES = ['image_received_outputs','image_asset_bytes'] as const;
export interface ImagePersistenceHost {
  now(): number;
  projectTitle(projectId: string): string;
  restorationGeneration(projectId: string): number;
  assertAvailable(projectId: string): void;
  /** Resolve exact source versions and validate the target against authoritative domain data. */
  resolveContext(projectId: string, target: ImageTarget, input: ImageContextInput): ImageTaskContext;
  validateScene(projectId: string, target: ImageTarget, scene: ImageSceneRef | null): void;
  /** Recheck current official/private pointer or ready design+title; must not use chapter number alone. */
  targetCurrent(projectId: string, target: ImageTarget): boolean;
  reserveBilling(snapshot: BillingSnapshotV2): void;
  observeBilling(requestId: string, input: ImageObservation): boolean;
  settleBilling(requestId: string, outcome: ModelRequestOutcome, now: number): void;
  requestReserved?(requestId: string): void;
  observationRecorded?(requestId: string, inserted: boolean): void;
  outputRecorded?(requestId: string): void;
  requestSettled?(requestId: string): void;
  accountingClosed?(requestId: string): void;
}
/** Implementation follows below; mutations require the caller's transaction. */
export class ImagePersistence {
  constructor(readonly db: DatabaseSync, readonly host: ImagePersistenceHost) {}
  private write(): void { if (!this.db.isTransaction) fail('IMAGE_TRANSACTION_REQUIRED'); }
  private now(): number { const n=this.host.now(); imageInteger(n); return n; }
  private row(projectId:string,id:string):Row {
    imageId(projectId);imageId(id);const row=this.db.prepare('SELECT * FROM image_tasks WHERE project_id=? AND id=?').get(projectId,id);
    if(!row)fail('IMAGE_TASK_NOT_FOUND');return row as Row;
  }
  get(projectId:string,id:string):ImageTask { return task(this.row(projectId,id)); }
  progress(projectId:string,id:string):ImageTaskProgress {
    const current=this.get(projectId,id),history=this.history(projectId,id),state=imageTaskRepairState(current,history);
    return {round:state.revision+1,maxRevisions:current.policy.maxRevisions??0,generated:history.outputs.length,
      maxGenerations:current.policy.maxGenerationRequests,next:state.next,
      canResume:!['completed','cancelled'].includes(current.status)&&state.next!=='stopped'&&!(state.next==='adopt'&&!current.policy.autoAdopt),reason:state.reason};
  }
  repairContext(projectId:string,id:string,reviewId:string):ImageRepairContext {
    imageId(reviewId);const current=this.get(projectId,id),state=imageTaskRepairState(current,this.history(projectId,id),{checkAccounting:false});
    if(state.next!=='repair'||!state.repair||state.repair.review.id!==reviewId)fail('IMAGE_SOURCE_SCOPE');
    // A diagnostic report is useful only when its exact output was delivered.
    // The context contains references, never a newly granted execution lease.
    if(!this.db.prepare('SELECT 1 FROM image_deliveries WHERE project_id=? AND request_id=? AND output_id=?')
      .get(projectId,state.repair.review.requestId,state.repair.output.id))fail('IMAGE_REVIEW_UNSEEN');
    return structuredClone(state.repair);
  }
  list(projectId:string):ImageTask[] { imageId(projectId);return this.db.prepare('SELECT * FROM image_tasks WHERE project_id=? ORDER BY created_at,id').all(projectId).map(r=>task(r as Row)); }
  summaries(projectId:string,query:ImageTaskQuery={}):ImageTaskPage {
    imageId(projectId);imageKeys(query,[],['limit','before']);const limit=query.limit??20;imageInteger(limit,1,100);
    let before:{createdAt:number;id:string}|undefined;
    if(query.before!==undefined){const cursor=query.before;imageKeys(cursor,['createdAt','id']);imageInteger(cursor.createdAt);imageId(cursor.id);before={createdAt:cursor.createdAt,id:cursor.id};}
    // Do not load or parse the up-to-64k source packet for every browser row.
    const columns='id,project_id,target_key,target,status,phase,reason,created_at,updated_at';
    const rows=before===undefined
      ?this.db.prepare(`SELECT ${columns} FROM image_tasks WHERE project_id=? ORDER BY created_at DESC,id DESC LIMIT ?`).all(projectId,limit+1)
      :this.db.prepare(`SELECT ${columns} FROM image_tasks WHERE project_id=? AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT ?`)
        .all(projectId,before.createdAt,before.createdAt,before.id,limit+1);
    const tasks:ImageTaskSummary[]=rows.slice(0,limit).map(row=>({id:String(row.id),projectId:String(row.project_id),targetKey:String(row.target_key),
      target:parse<ImageTarget>(row.target),status:row.status as ImageTaskSummary['status'],phase:row.phase as ImageTaskSummary['phase'],
      reason:row.reason===null?null:String(row.reason),createdAt:Number(row.created_at),updatedAt:Number(row.updated_at)}));
    const last=tasks.at(-1);return {tasks,nextCursor:rows.length>limit&&last?{createdAt:last.createdAt,id:last.id}:null};
  }
  outputs(projectId:string,query:ImageOutputQuery={}):ImageOutputPage {
    imageId(projectId);imageKeys(query,[],['limit','before']);const limit=query.limit??20;imageInteger(limit,1,100);
    let before:{createdAt:number;id:string}|undefined;
    if(query.before!==undefined){const cursor=query.before;imageKeys(cursor,['createdAt','id']);imageInteger(cursor.createdAt);imageId(cursor.id);before={createdAt:cursor.createdAt,id:cursor.id};}
    const ids=before===undefined
      ?this.db.prepare('SELECT id FROM image_received_outputs WHERE project_id=? ORDER BY created_at DESC,id DESC LIMIT ?').all(projectId,limit+1)
      :this.db.prepare('SELECT id FROM image_received_outputs WHERE project_id=? AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT ?')
         .all(projectId,before.createdAt,before.createdAt,before.id,limit+1);
    const items=ids.slice(0,limit).map(row=>storedImageOutput(this.db,projectId,String(row.id))),last=items.at(-1);
    return {items,nextCursor:ids.length>limit&&last?{createdAt:last.createdAt,id:last.id}:null};
  }
  history(projectId:string,id:string):ImageTaskHistory {
    this.row(projectId,id);
    // Request caps are cumulative over the independent ledger, including after
    // restore. Fetch one excess row to fail closed instead of silently truncating
    // progress and accidentally regenerating a received image.
    const max=IMAGE_TASK_LIMITS.maxStageRequests*3, bound=<T>(values:T[]):T[]=>{if(values.length>max)fail('IMAGE_HISTORY_LIMIT');return values;};
    const attempts=bound(this.db.prepare('SELECT request_id FROM image_attempts WHERE project_id=? AND task_id=? ORDER BY created_at,rowid LIMIT ?').all(projectId,id,max+1))
      .map(row=>this.getAttempt(projectId,String(row.request_id)));
    const briefs=bound(this.db.prepare('SELECT * FROM image_briefs WHERE project_id=? AND task_id=? ORDER BY created_at,rowid LIMIT ?').all(projectId,id,max+1)).map(row=>briefRow(row as Row));
    const reviews=bound(this.db.prepare('SELECT * FROM image_reviews WHERE project_id=? AND task_id=? ORDER BY created_at,rowid LIMIT ?').all(projectId,id,max+1)).map(row=>reviewRow(row as Row));
    const outputs=bound(this.db.prepare(`SELECT o.id FROM image_received_outputs o JOIN billing_requests b ON b.request_id=o.request_id AND b.project_id=o.project_id
      WHERE o.project_id=? AND json_extract(b.snapshot,'$.version')='billing-request-v2'
      AND json_extract(b.snapshot,'$.subject.kind')='image-task' AND json_extract(b.snapshot,'$.subject.taskId')=?
      AND json_extract(b.snapshot,'$.subject.stage')='generate' ORDER BY o.created_at,o.rowid LIMIT ?`).all(projectId,id,max+1))
      .map(row=>storedImageOutput(this.db,projectId,String(row.id)));
    const openRequests=bound(this.db.prepare('SELECT request_id,stage FROM image_request_authorities WHERE project_id=? AND task_id=? AND closed_at IS NULL ORDER BY created_at,rowid LIMIT ?').all(projectId,id,max+1))
      .map(row=>({requestId:String(row.request_id),stage:row.stage as ImageTaskHistory['openRequests'][number]['stage']}));
    const requestCounts:ImageTaskHistory['requestCounts']={brief:0,generate:0,review:0};
    for(const row of this.db.prepare(`SELECT json_extract(snapshot,'$.subject.stage') AS stage,COUNT(*) AS count FROM billing_requests
      WHERE project_id=? AND json_extract(snapshot,'$.version')='billing-request-v2' AND json_extract(snapshot,'$.subject.kind')='image-task'
      AND json_extract(snapshot,'$.subject.taskId')=? GROUP BY stage`).all(projectId,id)) {
      if(!['brief','generate','review'].includes(String(row.stage)))fail('IMAGE_HISTORY_LIMIT');
      imageInteger(row.count,0,IMAGE_TASK_LIMITS.maxStageRequests);requestCounts[row.stage as keyof typeof requestCounts]=Number(row.count);
    }
    return {attempts,briefs,outputs,reviews,openRequests,requestCounts};
  }
  create(projectId:string,input:ImageTaskInput):ImageTask {
    this.write();validateImageTaskInput(input);imageId(projectId);if(input.target.projectId!==projectId)fail('IMAGE_SOURCE_SCOPE');
    const frozen=structuredClone(input);this.host.assertAvailable(projectId);
    // Published historical prose can receive a historical illustration. Cover
    // titles and private revision sources still need current host authority.
    if((frozen.target.kind==='cover'||frozen.target.visibility==='private')&&!this.host.targetCurrent(projectId,frozen.target))fail('IMAGE_TARGET_CHANGED');
    const context=this.host.resolveContext(projectId,frozen.target,{intent:frozen.intent,references:frozen.references});validateImageTaskContext(context);
    if(hash(context.target)!==hash(frozen.target)||context.intent!==frozen.intent||hash(context.references)!==hash(frozen.references))fail('IMAGE_SOURCE_SCOPE');
    const id=randomUUID(),now=this.now(),generation=this.host.restorationGeneration(projectId);imageInteger(generation);
    this.db.prepare('INSERT INTO image_tasks VALUES(?,?,?,?,?,?,?,\'queued\',\'brief\',NULL,NULL,NULL,0,?,?,?)')
      .run(id,projectId,imageTargetKey(frozen.target),json(frozen.target),json(context),hash(context),json(frozen.policy),generation,now,now);
    return this.get(projectId,id);
  }
  claim(projectId:string,id:string,leaseMs:number=IMAGE_TASK_LIMITS.leaseMs):ImageTaskLease {
    this.write();imageInteger(leaseMs,1,IMAGE_TASK_LIMITS.maxLeaseMs);this.host.assertAvailable(projectId);
    const row=this.row(projectId,id),now=this.now();
    if(row.status!=='queued' && !(row.status==='running' && Number(row.lease_until)<=now))fail('IMAGE_TASK_BUSY');
    if(Number(row.generation)!==this.host.restorationGeneration(projectId))fail('IMAGE_TASK_RESTORED');
    imageInteger(now,0,Number.MAX_SAFE_INTEGER-leaseMs);imageInteger(row.fence,0,Number.MAX_SAFE_INTEGER-1);const token=randomBytes(32).toString('hex'),fence=Number(row.fence)+1;
    this.db.prepare("UPDATE image_tasks SET status='running',reason=NULL,lease_token=?,lease_until=?,fence=?,updated_at=? WHERE id=?")
      .run(token,now+leaseMs,fence,now,id);return {projectId,taskId:id,token,fence,restorationGeneration:Number(row.generation)};
  }
  private lease(lease:ImageTaskLease):Row {
    imageKeys(lease,['projectId','taskId','token','fence','restorationGeneration']);imageId(lease.token);imageInteger(lease.fence,1);imageInteger(lease.restorationGeneration);
    const row=this.row(lease.projectId,lease.taskId);
    if(row.status!=='running'||row.lease_token!==lease.token||row.fence!==lease.fence||Number(row.lease_until)<=this.now()
      ||row.generation!==lease.restorationGeneration||this.host.restorationGeneration(lease.projectId)!==lease.restorationGeneration)fail('IMAGE_LEASE_LOST');
    this.host.assertAvailable(lease.projectId);return row;
  }
  heartbeat(lease:ImageTaskLease,leaseMs:number=IMAGE_TASK_LIMITS.leaseMs):void {
    this.write();this.lease(lease);imageInteger(leaseMs,1,IMAGE_TASK_LIMITS.maxLeaseMs);const now=this.now();imageInteger(now,0,Number.MAX_SAFE_INTEGER-leaseMs);
    this.db.prepare('UPDATE image_tasks SET lease_until=?,updated_at=? WHERE id=?').run(now+leaseMs,now,lease.taskId);
  }
  pause(projectId:string,id:string,reason='user-paused'):ImageTask {return this.stop(projectId,id,'paused',reason);}
  pauseOwned(lease:ImageTaskLease,reason:string):ImageTask {this.write();this.lease(lease);return this.stop(lease.projectId,lease.taskId,'paused',reason);}
  cancel(projectId:string,id:string):ImageTask {return this.stop(projectId,id,'cancelled','user-cancelled');}
  block(lease:ImageTaskLease,reason:string):ImageTask {this.write();this.lease(lease);return this.stop(lease.projectId,lease.taskId,'blocked',reason);}
  private stop(projectId:string,id:string,status:'paused'|'cancelled'|'blocked',reason:string):ImageTask {
    this.write();imageText(reason,IMAGE_TASK_LIMITS.reasonCharacters);const row=this.row(projectId,id);
    if(row.status===status&&row.reason===reason)return task(row);
    if(['completed','cancelled'].includes(String(row.status)))fail('IMAGE_TASK_TERMINAL');imageInteger(row.fence,0,Number.MAX_SAFE_INTEGER-1);
    this.db.prepare('UPDATE image_tasks SET status=?,reason=?,lease_token=NULL,lease_until=NULL,fence=fence+1,updated_at=? WHERE id=?').run(status,reason,this.now(),id);
    return this.get(projectId,id);
  }
  resume(projectId:string,id:string):ImageTask {
    this.write();this.host.assertAvailable(projectId);const row=this.row(projectId,id);
    if(!['paused','blocked'].includes(String(row.status)))fail('IMAGE_TASK_BUSY');imageInteger(row.fence,0,Number.MAX_SAFE_INTEGER-1);
    this.db.prepare("UPDATE image_tasks SET status='queued',reason=NULL,lease_token=NULL,lease_until=NULL,fence=fence+1,generation=?,updated_at=? WHERE id=?")
      .run(this.host.restorationGeneration(projectId),this.now(),id);return this.get(projectId,id);
  }
  beginRequest(lease:ImageTaskLease,input:BeginImageAttempt):ImageRequestState {
    this.write();imageKeys(input,['stage','metadata'],['briefId','outputId','request','repairReviewId']);
    if(!['brief','generate','review'].includes(input.stage))fail();
    imageKeys(input.metadata,['connectionId','modelId','protocol','billing']);if(input.request!==undefined)imageJson(input.request);
    const current=task(this.lease(lease));
    const versioned=current.policy.maxRevisions!==undefined;
    if(input.repairReviewId!==undefined){imageId(input.repairReviewId);if(!versioned||input.stage!=='brief')fail('IMAGE_SOURCE_SCOPE');}
    // A task may finish an already frozen historical target. Only adoption
    // changes the current displayed image and therefore checks target CAS.
    // A new fenced owner may make its own bounded decision after interruption.
    // Earlier owners retain independent output/accounting authority and their
    // capacity reservations; their requests still count against the same cap.
    if(this.db.prepare('SELECT 1 FROM image_request_authorities WHERE project_id=? AND task_id=? AND owner_fence=? AND generation=? AND closed_at IS NULL LIMIT 1')
      .get(lease.projectId,lease.taskId,lease.fence,lease.restorationGeneration))fail('IMAGE_REQUEST_BUSY');
    const requests=Number(this.db.prepare("SELECT COUNT(*) AS n FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.version')='billing-request-v2' AND json_extract(snapshot,'$.subject.taskId')=? AND json_extract(snapshot,'$.subject.stage')=?").get(lease.projectId,lease.taskId,input.stage)!.n);
    const maximum=input.stage==='brief'?current.policy.maxBriefRequests:input.stage==='generate'?current.policy.maxGenerationRequests:current.policy.maxReviewRequests;
    if(requests>=maximum)fail('IMAGE_REQUEST_LIMIT');
    let brief:StoredImageBrief|null=null,output:ReceivedImageOutput|null=null;
    if(input.stage==='brief') {if(input.briefId!==undefined||input.outputId!==undefined)fail();}
    else {
      if(input.briefId===undefined)fail();brief=this.getBrief(lease.projectId,input.briefId);
      if(brief.taskId!==lease.taskId)fail('IMAGE_SOURCE_SCOPE');
      if(input.stage==='review') {
        if(input.outputId===undefined)fail();output=storedImageOutput(this.db,lease.projectId,input.outputId);
        if(output.briefId!==brief.id||output.briefHash!==brief.hash||output.contextHash!==current.contextHash||hash(output.target)!==hash(current.target))fail('IMAGE_SOURCE_SCOPE');
      } else if(input.outputId!==undefined)fail();
    }
    let repair:ImageRepairContext|null=null;
    if(versioned) {
      const history=this.history(lease.projectId,lease.taskId),state=imageTaskRepairState(current,history,{checkAccounting:false});
      if(history.openRequests.length)fail('IMAGE_ACCOUNTING_PENDING');
      for(const stage of ['brief','generate','review'] as const)
        if(history.requestCounts[stage]!==history.attempts.filter(attempt=>attempt.stage===stage).length)fail('IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED');
      if(input.stage==='brief') {
        if(input.repairReviewId!==undefined){repair=this.repairContext(lease.projectId,lease.taskId,input.repairReviewId);}
        if(state.next!==(repair?'repair':'brief'))fail(state.reason??'IMAGE_SOURCE_SCOPE');
      } else {
        if(state.next!==input.stage||state.brief?.id!==brief!.id||input.stage==='review'&&state.output?.id!==output!.id)fail(state.reason??'IMAGE_SOURCE_SCOPE');
        const producer=this.getAttempt(lease.projectId,brief!.requestId);
        if(producer.snapshot.version!=='image-request-binding-v2')fail('IMAGE_SOURCE_SCOPE');
        repair=producer.snapshot.repair;
      }
      this.pendingStage(lease,history,input.stage,brief?.id??null,output?.id??null,repair);
    }
    const requestId=randomUUID(),attemptId=randomUUID(),now=this.now(),token=randomBytes(32).toString('hex');
    const basis={target:current.target,targetKey:current.targetKey,contextHash:current.contextHash,
      metadata:structuredClone(input.metadata),stage:input.stage,brief,outputId:output?.id??null,request:input.request??null};
    const snapshot:ImageRequestBinding=versioned
      ?{version:'image-request-binding-v2',...basis,repair:structuredClone(repair),execution:{fence:lease.fence,generation:lease.restorationGeneration}}
      :{version:'image-request-binding-v1',...basis};
    const billing:BillingSnapshotV2={version:'billing-request-v2',id:requestId,projectId:lease.projectId,projectTitle:this.host.projectTitle(lease.projectId),
      subject:{kind:'image-task',taskId:lease.taskId,attemptId,stage:input.stage,target:current.target},...input.metadata,createdAt:now};
    validateBillingSnapshot(billing);this.host.reserveBilling(billing);
    this.db.prepare('INSERT INTO image_attempts VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL)').run(attemptId,lease.projectId,lease.taskId,requestId,input.stage,brief?.id??null,output?.id??null,json(snapshot),now);
    this.db.prepare('INSERT INTO image_request_authorities VALUES(?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL)').run(requestId,lease.projectId,lease.taskId,attemptId,imageBytesHash(token),lease.fence,lease.restorationGeneration,input.stage,json(snapshot),now);
    this.db.prepare('UPDATE image_tasks SET phase=?,updated_at=? WHERE id=?').run(input.stage,now,lease.taskId);
    this.host.requestReserved?.(requestId);
    return {ticket:{requestId,projectId:lease.projectId,taskId:lease.taskId,attemptId,token},attempt:this.getAttempt(lease.projectId,requestId)};
  }
  /** Intermediate Pi turns may lack a final product while the same execution
   * continues. A different owner may use saved products, but cannot replay an
   * unfinished paid stage or infer its completion from closed accounting. */
  private pendingStage(lease:ImageTaskLease,history:ImageTaskHistory,stage:ImageAttempt['stage'],briefId:string|null,outputId:string|null,repair:ImageRepairContext|null):void {
    const group=(attempt:ImageAttempt):string=>hash({stage:attempt.stage,briefId:attempt.briefId,outputId:attempt.outputId,
      repair:attempt.snapshot.version==='image-request-binding-v2'?attempt.snapshot.repair:null,
      execution:attempt.snapshot.version==='image-request-binding-v2'?attempt.snapshot.execution:null});
    const completed=new Set<string>();
    const saved=new Set([...history.briefs,...history.reviews].map(value=>value.requestId));
    for(const attempt of history.attempts)if(saved.has(attempt.requestId)||history.outputs.some(value=>value.requestId===attempt.requestId))completed.add(group(attempt));
    const wanted=hash({stage,briefId,outputId,repair,execution:{fence:lease.fence,generation:lease.restorationGeneration}});
    for(const attempt of history.attempts) {
      if(completed.has(group(attempt)))continue;
      const binding=attempt.snapshot;
      // A terminal request without a saved report has no visual judgement. Retrying that
      // review reuses the exact saved image and spends another review request;
      // it never converts a saved fail/unavailable report into permission.
      if(attempt.stage==='review'&&attempt.outcome!==null
        &&history.outputs.some(value=>value.id===attempt.outputId&&value.briefId===attempt.briefId))continue;
      if(stage==='generate'||group(attempt)!==wanted||binding.version!=='image-request-binding-v2'
        ||binding.execution.fence!==lease.fence||binding.execution.generation!==lease.restorationGeneration
        ||attempt.outcome?.status!=='succeeded')fail('IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED');
    }
  }
  private currentExecution(lease:ImageTaskLease,binding:ImageRequestBinding):void {
    if(binding.version==='image-request-binding-v2'&&(binding.execution.fence!==lease.fence||binding.execution.generation!==lease.restorationGeneration))fail('IMAGE_LEASE_LOST');
  }
  private owner(ticket:ImageRequestTicket):Row {
    imageKeys(ticket,['requestId','projectId','taskId','attemptId','token']);for(const id of Object.values(ticket))imageId(id);
    const row=this.db.prepare('SELECT * FROM image_request_authorities WHERE request_id=? AND project_id=?').get(ticket.requestId,ticket.projectId) as Row|undefined;
    if(!row||row.task_id!==ticket.taskId||row.attempt_id!==ticket.attemptId||!/^[a-f0-9]{64}$/u.test(String(row.token_hash))
      ||!timingSafeEqual(Buffer.from(String(row.token_hash),'hex'),Buffer.from(imageBytesHash(ticket.token),'hex')))fail('IMAGE_REQUEST_OWNER');return row;
  }
  observe(ticket:ImageRequestTicket,input:ImageObservation):void {
    this.write();const owner=this.owner(ticket),inserted=this.host.observeBilling(ticket.requestId,input);
    if(inserted&&owner.closed_at!==null)fail('IMAGE_ACCOUNTING_CLOSED');this.host.observationRecorded?.(ticket.requestId,inserted);
  }
  settle(ticket:ImageRequestTicket,outcome:ModelRequestOutcome):void {
    this.write();const normalized=normalizeModelOutcome(outcome),owner=this.owner(ticket);
    if(owner.outcome!==null){if(hash(parse(owner.outcome))!==hash(normalized))fail('IMAGE_REQUEST_CONFLICT');return;}
    if(owner.closed_at!==null)fail('IMAGE_ACCOUNTING_CLOSED');const now=this.now();this.host.settleBilling(ticket.requestId,normalized,now);
    this.db.prepare('UPDATE image_request_authorities SET outcome=?,finished_at=? WHERE request_id=?').run(json(normalized),now,ticket.requestId);
    // An old attempt may have been replaced by restore. Keep its restored local
    // interruption state; the independent ledger still records the real result.
    this.db.prepare('UPDATE image_attempts SET outcome=?,finished_at=? WHERE request_id=? AND outcome IS NULL').run(json(normalized),now,ticket.requestId);
    this.host.requestSettled?.(ticket.requestId);
  }
  close(ticket:ImageRequestTicket):void {
    this.write();const owner=this.owner(ticket);if(owner.closed_at!==null)return;
    if(owner.outcome===null)fail('IMAGE_REQUEST_PENDING');
    if(owner.stage==='generate'&&parse<ModelRequestOutcome>(owner.outcome).status==='succeeded'&&!this.db.prepare('SELECT 1 FROM image_received_outputs WHERE request_id=?').get(ticket.requestId))fail('IMAGE_OUTPUT_REQUIRED');
    this.db.prepare('UPDATE image_request_authorities SET closed_at=? WHERE request_id=?').run(this.now(),ticket.requestId);this.host.accountingClosed?.(ticket.requestId);
  }
  getAttempt(projectId:string,requestId:string):ImageAttempt {
    imageId(projectId);imageId(requestId);const r=this.db.prepare('SELECT * FROM image_attempts WHERE project_id=? AND request_id=?').get(projectId,requestId) as Row|undefined;
    if(!r)fail('IMAGE_ATTEMPT_NOT_FOUND');return {id:String(r.id),projectId,taskId:String(r.task_id),requestId,stage:r.stage as ImageAttempt['stage'],briefId:r.brief_id as string|null,
      outputId:r.output_id as string|null,snapshot:parse(r.snapshot),createdAt:Number(r.created_at),outcome:r.outcome===null?null:parse(r.outcome),finishedAt:r.finished_at===null?null:Number(r.finished_at)};
  }
  getBrief(projectId:string,id:string):StoredImageBrief {
    imageId(projectId);imageId(id);const r=this.db.prepare('SELECT * FROM image_briefs WHERE project_id=? AND id=?').get(projectId,id) as Row|undefined;
    if(!r)fail('IMAGE_BRIEF_NOT_FOUND');return briefRow(r);
  }
  saveBrief(lease:ImageTaskLease,requestId:string,payload:ImageBrief):StoredImageBrief {
    this.write();const current=task(this.lease(lease));validateImageBrief(payload,current.context);this.host.validateScene(lease.projectId,current.target,payload.scene);
    const attempt=this.getAttempt(lease.projectId,requestId);if(attempt.taskId!==lease.taskId||attempt.stage!=='brief'||attempt.outcome?.status!=='succeeded')fail('IMAGE_BRIEF_REQUEST');
    this.currentExecution(lease,attempt.snapshot);
    const previous=this.db.prepare('SELECT * FROM image_briefs WHERE request_id=?').get(requestId) as Row|undefined;
    if(previous){if(hash(payload)!==previous.hash)fail('IMAGE_REQUEST_CONFLICT');return briefRow(previous);}
    const now=this.now();
    if(attempt.snapshot.version==='image-request-binding-v2') {
      const repair=attempt.snapshot.repair,state=imageTaskRepairState(current,this.history(lease.projectId,lease.taskId),{checkAccounting:false});
      if(state.next!==(repair?'repair':'brief')||hash(state.repair)!==hash(repair))fail('IMAGE_REPAIR_CHAIN_INVALID');
      if(repair) {
        const delivered=this.db.prepare(`SELECT a.snapshot,a.outcome,a.created_at AS request_created_at,d.view_hash,d.bytes,d.created_at AS delivered_at FROM image_deliveries d
          JOIN image_attempts a ON a.request_id=d.request_id AND a.project_id=d.project_id
          WHERE a.project_id=? AND a.task_id=? AND a.stage='brief' AND d.output_id=?`).all(lease.projectId,lease.taskId,repair.output.id);
        if(!delivered.some(row=>{
          const binding=parse<ImageRequestBinding>(row.snapshot);
          return binding.version==='image-request-binding-v2'&&binding.execution.fence===lease.fence
            &&binding.execution.generation===lease.restorationGeneration&&hash(binding.repair)===hash(repair)
            &&row.outcome!==null&&parse<ModelRequestOutcome>(row.outcome).status==='succeeded'
            &&Number(row.request_created_at)<=attempt.createdAt&&Number(row.delivered_at)<=now
            &&row.view_hash===repair.output.view.hash&&row.bytes===repair.output.view.bytes;
        }))fail('IMAGE_REVIEW_UNSEEN');
      }
    }
    this.openSubmission(lease,requestId);
    const id=randomUUID();this.db.prepare('INSERT INTO image_briefs VALUES(?,?,?,?,?,?,?)').run(id,lease.projectId,lease.taskId,requestId,hash(payload),json(payload),now);return this.getBrief(lease.projectId,id);
  }
  recordReceived(ticket:ImageRequestTicket,capability:PreparedGeneratedImage):ReceivedImageOutput {
    this.write();const owner=this.owner(ticket),binding=parse<ImageRequestBinding>(owner.binding);
    if(owner.stage!=='generate'||!binding.brief)fail('IMAGE_OUTPUT_SCOPE');
    const data=preparedGeneratedImage(capability,ticket.projectId,ticket.requestId),previous=this.db.prepare('SELECT * FROM image_received_outputs WHERE request_id=?').get(ticket.requestId);
    if(previous){const value=storedImageOutput(this.db,ticket.projectId,ticket.requestId);if(value.artifactHash!==data.artifactHash||!imageOutputBytes(this.db,ticket.projectId,value.id,'raw').data.every((b,i)=>b===data.raw[i]))fail('IMAGE_OUTPUT_CONFLICT');return value;}
    if(owner.closed_at!==null)fail('IMAGE_ACCOUNTING_CLOSED');
    this.db.prepare('INSERT INTO image_received_outputs VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(ticket.requestId,ticket.projectId,ticket.requestId,binding.targetKey,json(binding.target),binding.contextHash,
      binding.brief.id,binding.brief.hash,json(binding.brief.payload),json(data.artifact),data.artifactHash,this.now());
    const insert=this.db.prepare('INSERT INTO image_asset_bytes VALUES(?,?,?,?,?,?)');
    insert.run(ticket.requestId,ticket.projectId,'raw',data.artifact.rawHash,`image/${data.format}`,data.raw.toString('base64'));
    insert.run(ticket.requestId,ticket.projectId,'view',data.artifact.view.hash,'image/png',data.view.toString('base64'));
    this.host.outputRecorded?.(ticket.requestId);return storedImageOutput(this.db,ticket.projectId,ticket.requestId);
  }
  reviewImage(ticket:ImageRequestTicket):ImageOutputBytes {
    const owner=this.owner(ticket),binding=parse<ImageRequestBinding>(owner.binding);
    if(owner.stage!=='review'||!binding.outputId||owner.closed_at!==null)fail('IMAGE_REVIEW_SCOPE');return imageOutputBytes(this.db,ticket.projectId,binding.outputId,'view');
  }
  recordDelivery(ticket:ImageRequestTicket,capability:ImageReviewDeliveryCapability):void {
    this.write();const owner=this.owner(ticket),binding=parse<ImageRequestBinding>(owner.binding),proof=imageReviewDelivery(capability,ticket.projectId,ticket.requestId);
    const repair=binding.version==='image-request-binding-v2'&&binding.stage==='brief'?binding.repair:null;
    const expectedOutput=repair?repair.output.id:binding.outputId;
    if((owner.stage!=='review'&&!repair)||owner.outcome===null||parse<ModelRequestOutcome>(owner.outcome).status!=='succeeded'||expectedOutput!==proof.outputId)fail('IMAGE_REVIEW_DELIVERY');
    const view=imageOutputBytes(this.db,ticket.projectId,proof.outputId,'view');if(view.hash!==proof.viewHash||view.data.byteLength!==proof.bytes)fail('IMAGE_REVIEW_DELIVERY');
    const previous=this.db.prepare('SELECT * FROM image_deliveries WHERE request_id=?').get(ticket.requestId);
    if(previous){if(previous.output_id!==proof.outputId||previous.view_hash!==proof.viewHash||previous.wire_hash!==proof.wireHash||previous.bytes!==proof.bytes)fail('IMAGE_REQUEST_CONFLICT');return;}
    if(owner.closed_at!==null)fail('IMAGE_ACCOUNTING_CLOSED');
    // Delivery is restorable execution evidence, unlike paid image originals
    // and the independent ledger. An interrupted/removed review cannot acquire
    // new evidence after restore merely because its original request succeeds.
    const attempt=this.db.prepare('SELECT task_id,stage,output_id,outcome,snapshot FROM image_attempts WHERE project_id=? AND request_id=?').get(ticket.projectId,ticket.requestId);
    if(!attempt||attempt.task_id!==ticket.taskId||attempt.stage!==owner.stage||hash(parse(attempt.snapshot))!==hash(binding)
      ||(!repair&&attempt.output_id!==proof.outputId)||attempt.outcome===null
      ||parse<ModelRequestOutcome>(attempt.outcome).status!=='succeeded')fail('IMAGE_REVIEW_DELIVERY');
    if(binding.version==='image-request-binding-v2'&&(binding.execution.fence!==owner.owner_fence||binding.execution.generation!==owner.generation))fail('IMAGE_REVIEW_DELIVERY');
    this.db.prepare('INSERT INTO image_deliveries VALUES(?,?,?,?,?,?,?)').run(ticket.requestId,ticket.projectId,proof.outputId,proof.viewHash,proof.wireHash,proof.bytes,this.now());
  }
  saveReview(lease:ImageTaskLease,requestId:string,payload:ImageReview):StoredImageReview {
    this.write();this.lease(lease);validateImageReview(payload);const attempt=this.getAttempt(lease.projectId,requestId);
    if(attempt.taskId!==lease.taskId||attempt.stage!=='review'||!attempt.outputId||!attempt.snapshot.brief||attempt.outcome?.status!=='succeeded')fail('IMAGE_REVIEW_SCOPE');
    this.currentExecution(lease,attempt.snapshot);
    if(payload.status!=='unavailable'&&!this.db.prepare('SELECT 1 FROM image_deliveries WHERE request_id=? AND output_id=?').get(requestId,attempt.outputId))fail('IMAGE_REVIEW_UNSEEN');
    const previous=this.db.prepare('SELECT * FROM image_reviews WHERE request_id=?').get(requestId) as Row|undefined;
    if(previous){if(hash(parse(previous.payload))!==hash(payload))fail('IMAGE_REQUEST_CONFLICT');return reviewRow(previous);}
    if(attempt.snapshot.version==='image-request-binding-v2') {
      const state=imageTaskRepairState(this.get(lease.projectId,lease.taskId),this.history(lease.projectId,lease.taskId),{checkAccounting:false});
      if(state.next!=='review'||state.output?.id!==attempt.outputId||state.brief?.hash!==attempt.snapshot.brief.hash)fail('IMAGE_REPAIR_CHAIN_INVALID');
    }
    this.openSubmission(lease,requestId);
    const id=randomUUID();this.db.prepare('INSERT INTO image_reviews VALUES(?,?,?,?,?,?,?,?)').run(id,lease.projectId,lease.taskId,requestId,attempt.outputId,attempt.snapshot.brief.hash,json(payload),this.now());
    return reviewRow(this.db.prepare('SELECT * FROM image_reviews WHERE id=?').get(id) as Row);
  }
  private openSubmission(lease:ImageTaskLease,requestId:string):void {
    const owner=this.db.prepare('SELECT task_id,closed_at FROM image_request_authorities WHERE project_id=? AND request_id=?').get(lease.projectId,requestId);
    if(!owner||owner.task_id!==lease.taskId||owner.closed_at!==null)fail('IMAGE_ACCOUNTING_CLOSED');
  }
  binding(projectId:string,targetKey:string):ImageBinding|null {
    imageId(projectId);imageText(targetKey,400);const row=this.db.prepare('SELECT * FROM image_bindings WHERE project_id=? AND target_key=? ORDER BY revision DESC LIMIT 1').get(projectId,targetKey) as Row|undefined;
    return row?bindingRow(row):null;
  }
  adopt(lease:ImageTaskLease,input:{outputId:string;reviewId:string;expectedBindingRevision:number;mode:'automatic'|'manual'}):ImageBinding {
    this.write();imageKeys(input,['outputId','reviewId','expectedBindingRevision','mode']);imageId(input.outputId);imageId(input.reviewId);imageInteger(input.expectedBindingRevision);
    if(!['automatic','manual'].includes(input.mode))fail();const current=this.get(lease.projectId,lease.taskId),previous=this.binding(lease.projectId,current.targetKey);
    // Idempotent replay is read-only even after this task became completed.
    if(current.status==='completed'&&previous?.outputId===input.outputId&&previous.reviewId===input.reviewId&&previous.revision===input.expectedBindingRevision+1)return previous;
    this.lease(lease);if(input.mode==='automatic'&&!current.policy.autoAdopt)fail('IMAGE_ADOPTION_POLICY');
    if(current.policy.maxRevisions!==undefined) {
      const state=imageTaskRepairState(current,this.history(lease.projectId,lease.taskId));
      if(state.next!=='adopt'||state.output?.id!==input.outputId||state.review?.id!==input.reviewId)fail(state.reason??'IMAGE_ADOPTION_SCOPE');
    }
    if((previous?.revision??0)!==input.expectedBindingRevision)fail('IMAGE_BINDING_CONFLICT');
    if(!this.host.targetCurrent(lease.projectId,current.target))fail('IMAGE_TARGET_CHANGED');
    const output=storedImageOutput(this.db,lease.projectId,input.outputId),rawReview=this.db.prepare('SELECT * FROM image_reviews WHERE id=? AND project_id=?').get(input.reviewId,lease.projectId) as Row|undefined;
    if(!rawReview)fail('IMAGE_REVIEW_REQUIRED');const review=reviewRow(rawReview);
    if(review.taskId!==lease.taskId||review.outputId!==output.id||review.payload.status!=='pass'||review.briefHash!==output.briefHash
      ||output.contextHash!==current.contextHash||hash(output.target)!==hash(current.target))fail('IMAGE_ADOPTION_SCOPE');
    imageInteger(input.expectedBindingRevision,0,Number.MAX_SAFE_INTEGER-1);const id=randomUUID(),now=this.now();
    this.db.prepare('INSERT INTO image_bindings VALUES(?,?,?,?,?,?,?,?)').run(id,lease.projectId,current.targetKey,json(current.target),output.id,review.id,input.expectedBindingRevision+1,now);
    this.db.prepare("UPDATE image_tasks SET status='completed',phase='done',reason=NULL,lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=?").run(now,lease.taskId);
    return this.binding(lease.projectId,current.targetKey)!;
  }
}

type Row=Record<string,string|number|null>;
const json=(value:unknown)=>JSON.stringify(value);
const parse=<T>(value:unknown):T=>JSON.parse(String(value)) as T;
function task(r:Row):ImageTask {return {id:String(r.id),projectId:String(r.project_id),targetKey:String(r.target_key),target:parse(r.target),context:parse(r.context),contextHash:String(r.context_hash),policy:parse(r.policy),
  status:r.status as ImageTask['status'],phase:r.phase as ImageTask['phase'],reason:r.reason as string|null,fence:Number(r.fence),generation:Number(r.generation),createdAt:Number(r.created_at),updatedAt:Number(r.updated_at)};}
function briefRow(r:Row):StoredImageBrief{return {id:String(r.id),projectId:String(r.project_id),taskId:String(r.task_id),requestId:String(r.request_id),hash:String(r.hash),payload:parse(r.payload),createdAt:Number(r.created_at)};}
function reviewRow(r:Row):StoredImageReview{return {id:String(r.id),projectId:String(r.project_id),taskId:String(r.task_id),requestId:String(r.request_id),outputId:String(r.output_id),briefHash:String(r.brief_hash),payload:parse(r.payload),createdAt:Number(r.created_at)};}
function bindingRow(r:Row):ImageBinding{return {id:String(r.id),projectId:String(r.project_id),targetKey:String(r.target_key),target:parse(r.target),outputId:String(r.output_id),reviewId:String(r.review_id),revision:Number(r.revision),adoptedAt:Number(r.adopted_at)};}
export function storedImageOutput(db:DatabaseSync,projectId:string,id:string):ReceivedImageOutput {
  imageId(projectId);imageId(id);const r=db.prepare('SELECT * FROM image_received_outputs WHERE project_id=? AND id=?').get(projectId,id) as Row|undefined;if(!r)fail('IMAGE_OUTPUT_NOT_FOUND');
  return {id,projectId,requestId:String(r.request_id),targetKey:String(r.target_key),target:parse(r.target),contextHash:String(r.context_hash),briefId:String(r.brief_id),briefHash:String(r.brief_hash),brief:parse(r.brief),artifact:parse(r.artifact),artifactHash:String(r.artifact_hash),createdAt:Number(r.created_at)};
}
export function imageOutputBytes(db:DatabaseSync,projectId:string,id:string,role:'raw'|'view'):ImageOutputBytes {
  imageId(projectId);imageId(id);if(!['raw','view'].includes(role))fail();
  const row=db.prepare('SELECT * FROM image_asset_bytes WHERE project_id=? AND output_id=? AND role=?').get(projectId,id,role) as Row|undefined;if(!row)fail('IMAGE_OUTPUT_NOT_FOUND');
  const encoded=String(row.data_base64);if(encoded.length>4*Math.ceil(IMAGE_TASK_LIMITS.rawBytes/3)||encoded.length%4||!/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded))fail('IMAGE_OUTPUT_INVALID');
  const data=Buffer.from(encoded,'base64');if(!data.length||data.length>IMAGE_TASK_LIMITS.rawBytes||data.toString('base64')!==encoded||imageBytesHash(data)!==row.hash)fail('IMAGE_OUTPUT_INVALID');
  return {outputId:id,role,hash:String(row.hash),mimeType:String(row.mime_type),data};
}

/** Structural/domain replay. A separate isolated decoder must verify each raw
 * image and exact derived view before providing verifyOutput. This function
 * never treats JSON metadata or a pixel hash as proof of native decoding. */
export function validateImageTaskArchive(db:DatabaseSync,projectId:string,verifyOutput?:(output:ReceivedImageOutput)=>void):void {
  imageId(projectId);
  const rows=(table:typeof IMAGE_PORTABLE_TABLES[number])=>db.prepare(`SELECT * FROM ${table} WHERE project_id=?`).all(projectId) as Row[];
  const tasks=new Map<string,ImageTask>(),attempts=new Map<string,ImageAttempt>(),briefs=new Map<string,StoredImageBrief>(),outputs=new Map<string,ReceivedImageOutput>(),reviews=new Map<string,StoredImageReview>();
  const bills=new Map<string,BillingSnapshotV2>();
  let project:Project|undefined;
  const sourceProject=():Project=>{
    if(project)return project;
    const row=db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);if(!row)fail('IMAGE_SOURCE_SCOPE');
    project={id:projectId,title:String(row.title),genres:parse(row.genres),brief:String(row.brief),canonRevision:Number(row.canon_revision),
      acceptedChapterCount:Number(row.chapter_count),policy:parse(row.policy),policyHash:String(row.policy_hash)};return project;
  };
  const billing=(requestId:string):BillingSnapshotV2=>{
    const known=bills.get(requestId);if(known)return known;
    const row=db.prepare('SELECT snapshot FROM billing_requests WHERE request_id=? AND project_id=?').get(requestId,projectId);if(!row)fail('IMAGE_ARCHIVE_BILLING');
    const snapshot=parse<BillingSnapshotV2>(row.snapshot);validateBillingSnapshot(snapshot);if(snapshot.version!=='billing-request-v2'||snapshot.id!==requestId||snapshot.projectId!==projectId)fail('IMAGE_ARCHIVE_BILLING');bills.set(requestId,snapshot);return snapshot;
  };
  const same=(a:unknown,b:unknown)=>{if(hash(a)!==hash(b))fail('IMAGE_ARCHIVE_CONFLICT');};
  for(const row of rows('image_tasks')) {
    const value=task(row);imageId(value.id);validateImageTarget(value.target);validateImageTaskContext(value.context);validateImagePolicy(value.policy);
    if(value.projectId!==projectId||value.target.projectId!==projectId||value.targetKey!==imageTargetKey(value.target)||value.contextHash!==hash(value.context))fail('IMAGE_ARCHIVE_CONFLICT');
    same(value.target,value.context.target);imageInteger(value.fence,0,Number.MAX_SAFE_INTEGER-1);imageInteger(value.generation);imageInteger(value.createdAt);imageInteger(value.updatedAt,value.createdAt);
    same(value.context,resolveImageTaskContext(db,sourceProject(),value.target,{intent:value.context.intent,references:value.context.references}));
    if(!['queued','running','paused','blocked','completed','cancelled'].includes(value.status)||!['brief','generate','review','done'].includes(value.phase)
      ||row.lease_token!==null||row.lease_until!==null||value.status==='completed'&&value.phase!=='done'||value.status!=='completed'&&value.phase==='done')fail('IMAGE_ARCHIVE_CONFLICT');
    if(value.reason!==null)imageText(value.reason,IMAGE_TASK_LIMITS.reasonCharacters);tasks.set(value.id,value);
  }
  for(const row of rows('image_attempts')) {
    const parent=tasks.get(String(row.task_id));if(!parent)fail('IMAGE_ARCHIVE_CONFLICT');
    const binding=parse<ImageRequestBinding>(row.snapshot),modern=Object.hasOwn(parent.policy,'maxRevisions');
    imageKeys(binding,['version','target','targetKey','contextHash','metadata','stage','brief','outputId','request',...(modern?['repair','execution']:[])]);
    if(binding.version!==(modern?'image-request-binding-v2':'image-request-binding-v1')||!['brief','generate','review'].includes(binding.stage))fail();
    if(binding.version==='image-request-binding-v2') {
      imageKeys(binding.execution,['fence','generation']);imageInteger(binding.execution.fence,1);imageInteger(binding.execution.generation);
      if(binding.repair!==null)validateImageRepairContext(binding.repair,parent.context);
    }
    imageId(row.id);imageId(row.request_id);imageInteger(row.created_at);validateImageTarget(binding.target);imageDigest(binding.contextHash);imageKeys(binding.metadata,['connectionId','modelId','protocol','billing']);
    if(binding.targetKey!==parent.targetKey||binding.contextHash!==parent.contextHash||binding.stage!==row.stage)fail('IMAGE_ARCHIVE_CONFLICT');same(binding.target,parent.target);
    if(binding.request!==null)imageJson(binding.request);if((row.outcome===null)!==(row.finished_at===null))fail();
    if(row.outcome!==null){normalizeModelOutcome(parse(row.outcome));imageInteger(row.finished_at);}
    const bill=billing(String(row.request_id));
    same(bill.subject,{kind:'image-task',taskId:parent.id,attemptId:row.id,stage:row.stage,target:binding.target});
    same({connectionId:bill.connectionId,modelId:bill.modelId,protocol:bill.protocol,billing:bill.billing},binding.metadata);if(bill.createdAt!==row.created_at)fail('IMAGE_ARCHIVE_BILLING');
    if(binding.stage==='brief'?(binding.brief!==null||binding.outputId!==null||row.brief_id!==null||row.output_id!==null)
      :binding.brief===null||binding.brief.id!==row.brief_id||binding.outputId!==row.output_id||binding.stage==='generate'&&binding.outputId!==null||binding.stage==='review'&&binding.outputId===null)fail('IMAGE_ARCHIVE_CONFLICT');
    attempts.set(String(row.request_id),{id:String(row.id),projectId,taskId:parent.id,requestId:String(row.request_id),stage:binding.stage,briefId:row.brief_id as string|null,outputId:row.output_id as string|null,
      snapshot:binding,createdAt:Number(row.created_at),outcome:row.outcome===null?null:parse(row.outcome),finishedAt:row.finished_at===null?null:Number(row.finished_at)});
  }
  for(const row of rows('image_briefs')) {
    const value=briefRow(row),parent=tasks.get(value.taskId),attempt=attempts.get(value.requestId);imageId(value.id);imageInteger(value.createdAt);
    if(!parent||!attempt||attempt.taskId!==value.taskId||attempt.stage!=='brief'||attempt.outcome?.status!=='succeeded'||value.hash!==hash(value.payload))fail('IMAGE_ARCHIVE_CONFLICT');
    validateImageBrief(value.payload,parent.context);
    validateImageSceneSource(db,projectId,parent.target,value.payload.scene);
    briefs.set(value.id,value);
  }
  for(const attempt of attempts.values())if(attempt.snapshot.brief){const brief=briefs.get(attempt.snapshot.brief.id);if(!brief||brief.taskId!==attempt.taskId)fail('IMAGE_ARCHIVE_CONFLICT');same(brief,attempt.snapshot.brief);}
  for(const row of rows('image_received_outputs')) {
    const value=storedImageOutput(db,projectId,String(row.id));imageId(value.id);imageId(value.briefId);imageInteger(value.createdAt);imageDigest(value.contextHash);validateImageTarget(value.target);validateImageBrief(value.brief);
    if(value.requestId!==value.id||value.target.projectId!==projectId||value.targetKey!==imageTargetKey(value.target)||hash(value.brief)!==value.briefHash||value.artifact.status!=='prepared'||imageArtifactHash(value.artifact)!==value.artifactHash)fail('IMAGE_ARCHIVE_CONFLICT');
    const bill=billing(value.requestId);if(bill.subject.stage!=='generate')fail('IMAGE_ARCHIVE_BILLING');same(bill.subject.target,value.target);
    const attempt=attempts.get(value.requestId);if(attempt){if(attempt.snapshot.brief?.id!==value.briefId||attempt.snapshot.contextHash!==value.contextHash)fail('IMAGE_ARCHIVE_CONFLICT');same(attempt.snapshot.brief.payload,value.brief);}
    const raw=imageOutputBytes(db,projectId,value.id,'raw'),view=imageOutputBytes(db,projectId,value.id,'view');
    if(raw.mimeType!==`image/${value.artifact.format}`||view.mimeType!=='image/png'||raw.hash!==value.artifact.rawHash||view.hash!==value.artifact.view.hash)fail('IMAGE_OUTPUT_INVALID');
    try{validateImageResult({...value.artifact,dataBase64:Buffer.from(view.data).toString('base64')},value.artifact.format,raw.data);}catch{fail('IMAGE_OUTPUT_INVALID');}
    if(!verifyOutput)fail('IMAGE_OUTPUT_VERIFICATION_REQUIRED');verifyOutput(value);outputs.set(value.id,value);
  }
  if(Number(db.prepare('SELECT COUNT(*) AS n FROM image_asset_bytes WHERE project_id=?').get(projectId)!.n)!==outputs.size*2)fail('IMAGE_ARCHIVE_CONFLICT');
  for(const row of db.prepare('SELECT output_id,role FROM image_asset_bytes WHERE project_id=?').iterate(projectId))
    if(!outputs.has(String(row.output_id))||!['raw','view'].includes(String(row.role)))fail('IMAGE_ARCHIVE_CONFLICT');
  const deliveryRequests=new Set<string>(),deliveryTimes=new Map<string,number>();
  for(const row of rows('image_deliveries')) {
    const attempt=attempts.get(String(row.request_id)),output=outputs.get(String(row.output_id));imageInteger(row.created_at);imageInteger(row.bytes,1,IMAGE_TASK_LIMITS.viewBytes);
    const expectedOutput=attempt?.stage==='review'?attempt.outputId
      :attempt?.stage==='brief'&&attempt.snapshot.version==='image-request-binding-v2'?attempt.snapshot.repair?.output.id:null;
    if(!attempt||!expectedOutput||expectedOutput!==row.output_id||!output||row.view_hash!==output.artifact.view.hash||row.wire_hash!==row.view_hash||row.bytes!==output.artifact.view.bytes||attempt.outcome?.status!=='succeeded')fail('IMAGE_ARCHIVE_CONFLICT');
    deliveryRequests.add(String(row.request_id));deliveryTimes.set(String(row.request_id),Number(row.created_at));
  }
  for(const row of rows('image_reviews')) {
    const value=reviewRow(row),attempt=attempts.get(value.requestId),output=outputs.get(value.outputId);imageId(value.id);imageInteger(value.createdAt);validateImageReview(value.payload);
    if(!attempt||attempt.stage!=='review'||attempt.taskId!==value.taskId||attempt.outputId!==value.outputId||!output||value.briefHash!==output.briefHash||attempt.outcome?.status!=='succeeded'
      ||value.payload.status!=='unavailable'&&!deliveryRequests.has(value.requestId))fail('IMAGE_ARCHIVE_CONFLICT');reviews.set(value.id,value);
  }
  for(const attempt of attempts.values())if(attempt.outputId&&!outputs.has(attempt.outputId))fail('IMAGE_ARCHIVE_CONFLICT');
  // V2 shares the host's complete ancestry replay, then verifies its durable
  // visual evidence. Reading a prior round in another lease or restoration
  // generation cannot authorize this round's new composition submission.
  for(const parent of tasks.values())if(Object.hasOwn(parent.policy,'maxRevisions')) {
    const taskAttempts=[...attempts.values()].filter(value=>value.taskId===parent.id),taskBriefs=[...briefs.values()].filter(value=>value.taskId===parent.id);
    const taskOutputs=[...outputs.values()].filter(value=>billing(value.requestId).subject.taskId===parent.id);
    const requestCounts:ImageTaskHistory['requestCounts']={brief:0,generate:0,review:0};
    for(const row of db.prepare("SELECT json_extract(snapshot,'$.subject.stage') AS stage,COUNT(*) AS count FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.version')='billing-request-v2' AND json_extract(snapshot,'$.subject.taskId')=? GROUP BY stage").all(projectId,parent.id)) {
      if(!['brief','generate','review'].includes(String(row.stage)))fail('IMAGE_ARCHIVE_BILLING');
      requestCounts[row.stage as keyof typeof requestCounts]=Number(row.count);
    }
    const state=imageTaskRepairState(parent,{attempts:taskAttempts,briefs:taskBriefs,outputs:taskOutputs,
      reviews:[...reviews.values()].filter(value=>value.taskId===parent.id),openRequests:[],requestCounts},{checkAccounting:false});
    if(state.reason==='IMAGE_REPAIR_CHAIN_INVALID')fail('IMAGE_ARCHIVE_CONFLICT');
    for(const attempt of taskAttempts)if(attempt.stage==='review') {
      const output=outputs.get(attempt.outputId!),brief=attempt.snapshot.brief;
      if(!output||!brief||output.briefId!==brief.id||output.briefHash!==brief.hash||output.contextHash!==parent.contextHash
        ||billing(output.requestId).subject.taskId!==parent.id)fail('IMAGE_ARCHIVE_CONFLICT');same(output.target,parent.target);
    }
    for(const brief of taskBriefs) {
      const current=attempts.get(brief.requestId)!;
      if(current.snapshot.version!=='image-request-binding-v2')fail('IMAGE_ARCHIVE_CONFLICT');
      if(current.snapshot.repair===null)continue;
      const currentBinding=current.snapshot;
      if(!taskAttempts.some(candidate=>candidate.stage==='brief'&&candidate.outcome?.status==='succeeded'&&deliveryRequests.has(candidate.requestId)
        &&candidate.createdAt<=current.createdAt&&deliveryTimes.get(candidate.requestId)!<=brief.createdAt
        &&candidate.snapshot.version==='image-request-binding-v2'&&hash(candidate.snapshot.repair)===hash(currentBinding.repair)
        &&hash(candidate.snapshot.execution)===hash(currentBinding.execution)))fail('IMAGE_REVIEW_UNSEEN');
    }
  }
  const revisions=new Map<string,number[]>(),completed=new Set<string>();
  for(const row of rows('image_bindings')) {
    const value=bindingRow(row),output=outputs.get(value.outputId),review=reviews.get(value.reviewId);imageId(value.id);imageInteger(value.revision,1);imageInteger(value.adoptedAt);validateImageTarget(value.target);
    if(!output||!review||review.outputId!==value.outputId||review.payload.status!=='pass'||value.targetKey!==imageTargetKey(value.target))fail('IMAGE_ARCHIVE_CONFLICT');same(value.target,output.target);
    const parent=tasks.get(review.taskId);if(!parent||parent.status!=='completed'||parent.contextHash!==output.contextHash)fail('IMAGE_ARCHIVE_CONFLICT');same(parent.target,value.target);completed.add(parent.id);
    const list=revisions.get(value.targetKey)??[];list.push(value.revision);revisions.set(value.targetKey,list);
  }
  for(const list of revisions.values())if(!list.sort((a,b)=>a-b).every((n,i)=>n===i+1))fail('IMAGE_ARCHIVE_CONFLICT');
  for(const value of tasks.values())if(value.status==='completed'&&!completed.has(value.id))fail('IMAGE_ARCHIVE_CONFLICT');
}
