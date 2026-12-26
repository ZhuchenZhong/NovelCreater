import { createHash } from 'node:crypto';
import { DomainError } from '../core/domain.js';
import { IMAGE_LIMITS } from '../materials/image-types.js';
import { validateCreationDesignRef } from '../creation/design-ref.js';
import { IMAGE_TASK_LIMITS } from './types.js';
import type { ImageTarget, ImageTaskPolicy, ImageTaskContext, ImageContextInput, ImageBrief, ImageReview, ImageJson, ImageTaskInput, ImageSceneRef, ImageRepairContext } from './types.js';

export function imageTaskFail(code = 'INVALID_IMAGE_TASK'): never { throw new DomainError(code, 'Image task data is invalid, stale or outside its permitted scope.'); }
export const imageTaskHash = (value: unknown): string => createHash('sha256').update(imageTaskStable(value)).digest('hex');
export const imageBytesHash = (value: Uint8Array | string): string => createHash('sha256').update(value).digest('hex');
export const imageTaskStable = (value: unknown): string => Array.isArray(value) ? `[${value.map(imageTaskStable).join(',')}]`
  : value !== null && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${imageTaskStable((value as Record<string, unknown>)[key])}`).join(',')}}` : JSON.stringify(value);
export function imageObject(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)); }
export function imageKeys(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  if (!imageObject(value) || required.some(k => !Object.hasOwn(value, k)) || Object.keys(value).some(k => !required.includes(k) && !optional.includes(k))) imageTaskFail();
}
export function imageText(value: unknown, max = 200, allowEmpty = false): asserts value is string {
  if (typeof value !== 'string' || !allowEmpty && !value.trim() || [...value].length > max || /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) imageTaskFail();
}
export function imageId(value: unknown): asserts value is string { imageText(value); if (/[\u0000-\u0020\u007f]/u.test(value)) imageTaskFail(); }
export function imageDigest(value: unknown): asserts value is string { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) imageTaskFail(); }
export function imageInteger(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): asserts value is number { if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) imageTaskFail(); }
function strings(value: unknown, maxItems = 64, maxChars = 2000): asserts value is string[] { if (!Array.isArray(value) || value.length > maxItems) imageTaskFail(); value.forEach(v => imageText(v, maxChars)); }
export function imageJson(value: unknown, maxBytes:number = IMAGE_TASK_LIMITS.requestBytes): asserts value is ImageJson {
  let nodes = 0;
  const visit = (v: unknown, depth: number): void => {
    if (++nodes > 8192 || depth > 16) imageTaskFail();
    if (v === null || typeof v === 'boolean') return;
    if (typeof v === 'number') { if (!Number.isFinite(v)) imageTaskFail(); return; }
    if (typeof v === 'string') { imageText(v, IMAGE_TASK_LIMITS.contextCharacters, true); return; }
    if (Array.isArray(v)) { if (v.length > 2048) imageTaskFail(); v.forEach(x => visit(x, depth + 1)); return; }
    if (!imageObject(v)) imageTaskFail();
    for (const [k, x] of Object.entries(v)) { imageText(k, 200); if (['__proto__','prototype','constructor'].includes(k)) imageTaskFail(); visit(x, depth + 1); }
  };
  visit(value, 0); if (Buffer.byteLength(JSON.stringify(value)) > maxBytes) imageTaskFail();
}
export function validateImageTarget(value: unknown): asserts value is ImageTarget {
  if (!imageObject(value)) imageTaskFail();
  if (value.kind === 'cover') {
    imageKeys(value, ['kind','projectId','title','titleHash','creationRef']); imageId(value.projectId); imageText(value.title, 400); imageDigest(value.titleHash);
    if (imageBytesHash(value.title) !== value.titleHash) imageTaskFail();
    if (imageObject(value.creationRef) && Object.hasOwn(value.creationRef, 'version')) {
      validateCreationDesignRef(value.creationRef, 'INVALID_IMAGE_TASK');
    } else {
      // Preserve the original cover-target shape check, including revision 0.
      // The storage resolver still requires a real approved design.
      imageKeys(value.creationRef, ['revision','hash','inputHash']); imageInteger(value.creationRef.revision); imageDigest(value.creationRef.hash); imageDigest(value.creationRef.inputHash);
    }
  } else if (value.kind === 'chapter') {
    imageKeys(value, ['kind','projectId','visibility','chapter','candidateId','textHash','contextId','contextHash','revisionJobId']);
    imageId(value.projectId); imageId(value.candidateId); imageDigest(value.textHash); imageInteger(value.chapter, 1);
    if (!['official','private'].includes(String(value.visibility))) imageTaskFail();
    if ((value.contextId === null) !== (value.contextHash === null)) imageTaskFail();
    if (value.contextId !== null) { imageId(value.contextId); imageDigest(value.contextHash); }
    if (value.revisionJobId !== null) imageId(value.revisionJobId);
    if (value.visibility === 'official' && value.revisionJobId !== null) imageTaskFail();
  } else imageTaskFail();
}
/** Logical display slot. CAS still compares the complete versioned target. */
export function imageTargetKey(target: ImageTarget): string {
  validateImageTarget(target);
  return target.kind === 'cover' ? 'cover' : target.visibility === 'official' ? `chapter:${target.chapter}` : `private:${target.candidateId}`;
}
export function validateImageContextInput(value: unknown): asserts value is ImageContextInput {
  imageKeys(value, ['intent','references']); imageText(value.intent, 4000, true);
  if (!Array.isArray(value.references) || value.references.length > 16) imageTaskFail();
  const seen = new Set<string>();
  for (const ref of value.references) {
    if (!imageObject(ref)) imageTaskFail();
    if (ref.kind === 'material-image') { imageKeys(ref, ['kind','source']); imageKeys(ref.source, ['materialId','version','hash']); imageId(ref.source.materialId); imageInteger(ref.source.version,1); imageDigest(ref.source.hash); }
    else if (ref.kind === 'generated-image') { imageKeys(ref, ['kind','outputId']); imageId(ref.outputId); }
    else imageTaskFail();
    const key = imageTaskStable(ref); if (seen.has(key)) imageTaskFail(); seen.add(key);
  }
}
export function validateImagePolicy(value: unknown): asserts value is ImageTaskPolicy {
  imageKeys(value, ['maxBriefRequests','maxGenerationRequests','maxReviewRequests','autoAdopt'], ['maxRevisions']);
  for (const k of ['maxBriefRequests','maxGenerationRequests','maxReviewRequests']) imageInteger(value[k],1,IMAGE_TASK_LIMITS.maxStageRequests);
  if (typeof value.autoAdopt !== 'boolean') imageTaskFail();
  if (Object.hasOwn(value, 'maxRevisions')) imageInteger(value.maxRevisions, 0, 3);
}
export function validateImageTaskInput(value: unknown): asserts value is ImageTaskInput {
  imageKeys(value, ['target','policy','intent','references']); validateImageTarget(value.target); validateImagePolicy(value.policy);
  validateImageContextInput({ intent:value.intent,references:value.references });
}
export function validateImageTaskContext(value: unknown): asserts value is ImageTaskContext {
  imageKeys(value, ['version','target','text','sources','requirements','intent','references']);
  if (value.version !== 'image-task-context-v1') imageTaskFail(); validateImageTarget(value.target); imageText(value.text, IMAGE_TASK_LIMITS.contextCharacters);
  validateImageContextInput({intent:value.intent,references:value.references}); strings(value.requirements);
  if (!Array.isArray(value.sources) || value.sources.length > IMAGE_TASK_LIMITS.sources) imageTaskFail();
  const seen = new Set<string>();
  for (const source of value.sources) {
    imageKeys(source,['id','hash','kind','purpose']); imageId(source.id); imageDigest(source.hash); imageText(source.purpose,2000);
    if (!['design','text','entity','material-image','generated-image'].includes(String(source.kind)) || seen.has(source.id)) imageTaskFail(); seen.add(source.id);
  }
  imageJson(value,IMAGE_TASK_LIMITS.contextBytes);
}
export function validateImageScene(value: unknown): asserts value is ImageSceneRef {
  imageKeys(value,['candidateId','textHash','start','end','quoteHash']); imageId(value.candidateId); imageDigest(value.textHash); imageDigest(value.quoteHash);
  imageInteger(value.start); imageInteger(value.end,1); if (value.start >= value.end) imageTaskFail();
}
export function validateImageBrief(value: unknown, context?: ImageTaskContext): asserts value is ImageBrief {
  imageKeys(value,['version','purpose','composition','prompt','required','excluded','sourceUses','references','scene','output']);
  if (value.version !== 'image-brief-v1') imageTaskFail(); imageText(value.purpose,2000); imageText(value.composition,8000); imageText(value.prompt,IMAGE_TASK_LIMITS.promptCharacters);
  strings(value.required); strings(value.excluded); imageKeys(value.output,['aspectRatio','leaveTitleSpace']);
  if (typeof value.output.aspectRatio !== 'string' || !/^[1-9]\d?:[1-9]\d?$/u.test(value.output.aspectRatio) || typeof value.output.leaveTitleSpace !== 'boolean') imageTaskFail();
  if (!Array.isArray(value.sourceUses) || value.sourceUses.length > IMAGE_TASK_LIMITS.sources || !Array.isArray(value.references) || value.references.length > 16) imageTaskFail();
  const seen = new Set<string>();
  for (const use of value.sourceUses) {
    imageKeys(use,['id','hash','rationale']); imageId(use.id); imageDigest(use.hash); imageText(use.rationale,2000);
    if (seen.has(use.id) || context && !context.sources.some(s=>s.id===use.id && s.hash===use.hash)) imageTaskFail('IMAGE_SOURCE_SCOPE'); seen.add(use.id);
  }
  const refs = new Set<string>();
  for (const ref of value.references) {
    imageKeys(ref,['id','hash','purpose']); imageId(ref.id); imageDigest(ref.hash); imageText(ref.purpose,2000);
    if (refs.has(ref.id) || !value.sourceUses.some(u => imageObject(u) && u.id===ref.id && u.hash===ref.hash)
      || context && !context.sources.some(s=>s.id===ref.id && s.hash===ref.hash && ['material-image','generated-image'].includes(s.kind))) imageTaskFail('IMAGE_SOURCE_SCOPE'); refs.add(ref.id);
  }
  if (value.scene !== null) validateImageScene(value.scene);
  if (context) {
    if (context.target.kind === 'cover' ? value.scene !== null : value.scene === null || value.scene.candidateId !== context.target.candidateId || value.scene.textHash !== context.target.textHash) imageTaskFail('IMAGE_SOURCE_SCOPE');
    if (context.requirements.some(r => !(value.required as string[]).includes(r))) imageTaskFail('IMAGE_REQUIREMENT_MISSING');
  }
  imageJson(value,IMAGE_TASK_LIMITS.briefBytes);
}
export function validateImageReview(value: unknown): asserts value is ImageReview {
  imageKeys(value,['version','status','summary','issues']);
  if (value.version !== 'image-review-v1' || !['pass','fail','unavailable'].includes(String(value.status))) imageTaskFail(); imageText(value.summary,8000);
  if (!Array.isArray(value.issues) || value.issues.length > 64) imageTaskFail();
  for (const issue of value.issues) { imageKeys(issue,['code','severity','message']); imageId(issue.code); imageText(issue.message,2000); if (!['major','minor'].includes(String(issue.severity))) imageTaskFail(); }
  if (value.status==='pass' && value.issues.some(i=>imageObject(i)&&i.severity==='major')) imageTaskFail(); imageJson(value,IMAGE_TASK_LIMITS.reviewBytes);
}

/** Feedback is a host snapshot of a saved failure, never model-selected authority. */
export function validateImageRepairContext(value: unknown, context?: ImageTaskContext): asserts value is ImageRepairContext {
  imageKeys(value, ['version','revision','previousBrief','output','review']);
  if (value.version !== 'image-repair-v1') imageTaskFail();
  imageInteger(value.revision, 1, 3);
  const brief = value.previousBrief;
  imageKeys(brief, ['id','projectId','taskId','requestId','hash','payload','createdAt']);
  for (const key of ['id','projectId','taskId','requestId']) imageId(brief[key]);
  imageDigest(brief.hash); imageInteger(brief.createdAt); validateImageBrief(brief.payload, context);
  if (imageTaskHash(brief.payload) !== brief.hash || context && brief.projectId !== context.target.projectId) imageTaskFail('IMAGE_REPAIR_CHAIN_INVALID');
  const output = value.output;
  imageKeys(output, ['id','requestId','artifactHash','view']);
  imageId(output.id); imageId(output.requestId); imageDigest(output.artifactHash);
  if (output.id !== output.requestId) imageTaskFail('IMAGE_REPAIR_CHAIN_INVALID');
  imageKeys(output.view, ['hash','bytes','mimeType','width','height','colourSpace','bitDepth']);
  imageDigest(output.view.hash); imageInteger(output.view.bytes, 1, IMAGE_LIMITS.viewBytes);
  imageInteger(output.view.width, 1, IMAGE_LIMITS.viewEdge); imageInteger(output.view.height, 1, IMAGE_LIMITS.viewEdge);
  if (output.view.mimeType !== 'image/png' || output.view.colourSpace !== 'srgb' || output.view.bitDepth !== 8
    || output.view.width * output.view.height > IMAGE_LIMITS.viewPixels) imageTaskFail();
  const review = value.review;
  imageKeys(review, ['id','projectId','taskId','requestId','outputId','briefHash','payload','createdAt']);
  for (const key of ['id','projectId','taskId','requestId','outputId']) imageId(review[key]);
  imageDigest(review.briefHash); imageInteger(review.createdAt); validateImageReview(review.payload);
  if (review.payload.status !== 'fail' || review.projectId !== brief.projectId || review.taskId !== brief.taskId
    || review.outputId !== output.id || review.briefHash !== brief.hash) imageTaskFail('IMAGE_REPAIR_CHAIN_INVALID');
  imageJson(value, IMAGE_TASK_LIMITS.requestBytes);
}
