import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { DomainError } from '../core/domain.js';
import type { Lease } from '../core/types.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { MaterialIntakeContext, MaterialIntakeSubmission } from '../creation/types.js';
import { materialSourceRefSchema, intakeSame, validateMaterialIntakeReads, createIntakeWorkItems, validateCreationMaterialsInput, materialScopeSources } from '../creation/intake.js';
import { hashCreationInput } from '../creation/domain.js';
import { MATERIAL_PURPOSES, type MaterialReadScope, type MaterialReadQuery, type MaterialReadReceipt } from '../materials/types.js';
import { createMaterialImageTransport, type LiteraryImageTransport } from './material-image-transport.js';

const strict = { additionalProperties: false };
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const page = { limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })), cursor: Type.Optional(text(2000)) };
export const materialToolDefinitions = [
  { name: 'list_materials', label: '查看固定材料', description: '分页查看当前整理任务固定的材料版本及用途；列表不代表读过原文。只能使用返回的准确来源引用，不读取本机路径。', parameters: Type.Object({ query: Type.Optional(text(200)), purpose: Type.Optional(Type.Union(MATERIAL_PURPOSES.map(x => Type.Literal(x)))), ...page }, strict) },
  { name: 'search_materials', label: '搜索创作材料', description: '对任务固定材料作词面搜索。结果是片段；零结果不代表没有相关内容，也不能代替完整阅读当前 workItem.spans。', parameters: Type.Object({ query: text(200), source: Type.Optional(materialSourceRefSchema), ...page }, strict) },
  { name: 'read_material', label: '读取材料文字', description: '按准确source读取文字，offset和limit按Unicode码点。必须读完当前workItem每个spans的[start,end)范围；有span.plannedReads时按各项start/end设置offset=start、limit=end-start，不合并越过计划窗口；可在同轮请求多个互不依赖的范围。文档document信息仅证明已提取文字及其页/段定位；遗漏的图片、脚注等不算已读，不能据此声称理解完整原件。按实际end/nextOffset继续；若预算错误则缩小窗口。响应id用作sourceUses.readId；列表或界面预览不算阅读。返回后下一模型轮才提交。', parameters: Type.Object({ source: materialSourceRefSchema, offset: Type.Integer({ minimum: 0 }), limit: Type.Integer({ minimum: 1, maximum: 12000 }) }, strict) },
];
export const materialImageToolDefinition = { name:'read_material_image',label:'读取当前参考图',description:'读取当前图片整理批次的准确source，返回宿主准备的PNG像素和引用回执。只读本批唯一图片，不接受URL/路径/裁剪。返回后必须等待下一模型请求接收图片，才能引用readId提交；用户description是要求来源，视觉观察只是观察，准备或发送成功不代表理解正确。每批仅读取一次。',parameters:Type.Object({source:materialSourceRefSchema},strict) };
export const materialToolsFor = (context:MaterialIntakeContext) => context.creation.workItem.kind==='image' ? [materialImageToolDefinition] : materialToolDefinitions;
/** A lease-bound host capability, never serialized into model input. */
export interface LiteraryMaterialAccess {
  bind?(context?:MaterialIntakeContext):void;
  imageTransport?:LiteraryImageTransport;
  scope(id: string): MaterialReadScope;
  reads(id: string): MaterialReadReceipt[];
  execute(scopeId: string, callId: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; image?: {type:'image';mimeType:'image/png';data:string}; isError?: boolean }>;
  validate(scopeId: string, submission: MaterialIntakeSubmission): void;
}
const recoverable = new Set(['INVALID_MATERIAL_QUERY', 'MATERIAL_CURSOR', 'MATERIAL_CURSOR_CHANGED', 'MATERIAL_RANGE', 'MATERIAL_EXTRACTION_FAILED', 'MATERIAL_READ_BUDGET', 'MATERIAL_NOT_READY', 'MATERIAL_SOURCE_NOT_ALLOWED']);
export function createLiteraryMaterialAccess(store: NovelStoreApi, rawLease: Lease): LiteraryMaterialAccess {
  const lease = structuredClone(rawLease);
  const transport=createMaterialImageTransport((requestId,spec)=>store.recordMaterialImageDelivery(lease,spec.scopeId,{readId:spec.readId,requestId,viewHash:spec.viewHash,wireHash:spec.viewHash}));
  let context:MaterialIntakeContext|undefined;
  return {
    bind: input=>{context=input?structuredClone(input):undefined;transport.bind(input?.materialScope.id);},
    imageTransport:transport.adapter,
    scope: id => store.getMaterialReadScope(lease.projectId, id),
    reads: id => store.getMaterialReadManifest(lease.projectId, id).reads,
    validate: (id, submission) => store.validateMaterialEvidence(lease, id, submission.sourceUses, submission),
    async execute(scopeId, callId, name, args, signal) {
      signal.throwIfAborted();
      const tool = [...materialToolDefinitions,materialImageToolDefinition].find(x => x.name === name);
      if (!tool || !Value.Check(tool.parameters, args)) throw new DomainError('INVALID_MATERIAL_QUERY', 'Invalid material read.');
      try {
        if (name==='read_material_image') {
          if(context?.creation.workItem.kind!=='image' || context.materialScope.id!==scopeId || !('source' in args) || !intakeSame(context.creation.workItem.image.source,args.source)) throw new DomainError('MATERIAL_SOURCE_NOT_ALLOWED','Only the current exact image work item may be read.');
          if(transport.adapter.pending().length) return {text:JSON.stringify({error:'MATERIAL_IMAGE_ALREADY_READ',use:'Use the image and receipt already returned in this operation.'}),isError:true};
        }
        const kind = name==='read_material_image'?'image':name === 'read_material' ? 'text' : name === 'search_materials' ? 'search' : 'list';
        const result = store.readCreationMaterial(lease, scopeId, callId, { ...structuredClone(args), kind } as MaterialReadQuery);
        if(name==='read_material_image') {
          const pixels=store.getMaterialImageForRead(lease,scopeId,result.id); signal.throwIfAborted(); transport.register(result,pixels);
          return {text:JSON.stringify(result),image:{type:'image',mimeType:pixels.mimeType,data:pixels.dataBase64}};
        }
        signal.throwIfAborted(); return { text: JSON.stringify(result) };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DomainError && recoverable.has(error.code)) return { text: JSON.stringify({ error: error.code, coverage: 'incomplete' }), isError: true };
        throw error;
      }
    },
  };
}
export function validateMaterialContext(value: unknown): asserts value is MaterialIntakeContext {
  const c = value as MaterialIntakeContext;
  if (!c?.project?.id || c.chapter !== 1 || c.project.acceptedChapterCount !== 0 || c.canon?.revision !== 0 || c.canon.entries.length || c.previousChapters?.length !== 0 ||
      c.materialScope?.projectId !== c.project.id || c.materialScope.sealed || c.materialScope.binding.inputHash !== c.creation?.inputHash ||
      c.materialScope.binding.creationHash !== c.creation.hash || c.materialScope.binding.creationRevision !== c.creation.revision ||
      !c.creation.workItem || (c.creation.workItem.kind==='image' ? !c.materialScope.sources.some(ref=>intakeSame(ref,c.creation.workItem.kind==='image'?c.creation.workItem.image.source:null))
        : !c.creation.workItem.spans.length || c.creation.workItem.spans.some(span => !c.materialScope.sources.some(ref => intakeSame(ref, span.source)) || span.start < 0 || span.end <= span.start || span.end > span.codePoints))) {
    throw new DomainError('MATERIAL_SCOPE_CHANGED', 'Material context does not match the admitted work item.');
  }
  try {
    const input = { ...c.creation.input,
      project: { id: c.project.id, title: c.project.title, genres: c.project.genres, brief: c.project.brief } };
    validateCreationMaterialsInput(input);
    if (hashCreationInput(input) !== c.creation.inputHash || c.materialScope.version!==(input.version==='creation-input-v4'?'material-read-v2':'material-read-v1') || !intakeSame(materialScopeSources(input,c.creation.workItem), c.materialScope.sources)
        || !createIntakeWorkItems(input).some(work => intakeSame(work, c.creation.workItem))) throw Error('Changed material input');
  } catch { throw new DomainError('MATERIAL_SCOPE_CHANGED', 'Material disclosures and source ranges must match the pinned input.'); }
}
export function bindMaterialTools(access: LiteraryMaterialAccess | undefined, context: MaterialIntakeContext) {
  validateMaterialContext(context);
  if (!access || !intakeSame(access.scope(context.materialScope.id), context.materialScope)) throw new DomainError('MATERIAL_SCOPE_CHANGED', 'Material access is required for the exact host scope.');
  access.bind?.(context);
  return {
    imageTransport:access.imageTransport,
    execute: (callId: string, name: string, args: Record<string, unknown>, signal: AbortSignal) => {
      if(!materialToolsFor(context).some(tool=>tool.name===name)) throw new DomainError('MATERIAL_SOURCE_NOT_ALLOWED','This tool is not available for the current material work item.');
      return access.execute(context.materialScope.id, callId, name, args, signal);
    },
    validate: (submission: MaterialIntakeSubmission) => {
      access.validate(context.materialScope.id, submission);
      validateMaterialIntakeReads(context, access.reads(context.materialScope.id), submission);
    },
  };
}
