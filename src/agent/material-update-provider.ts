import { Value } from 'typebox/value';
import type { TSchema } from 'typebox';
import { DomainError } from '../core/domain.js';
import { record, keys } from '../core/validation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { creationStageInstructions, creationSubmissionSchema } from '../creation/schema.js';
import { materialUpdateIntakeInstructions, materialUpdateIntakeSubmissionSchema } from '../creation/material-update-intake.js';
import { buildMaterialUpdatePacket, validateMaterialUpdateScope } from '../creation/material-update-task-domain.js';
import type { MaterialUpdateIntakeInput, MaterialUpdateIntakeSubmission } from '../creation/material-update-intake-types.js';
import type { MaterialUpdateDesignInput } from '../creation/material-update-workflow.js';
import type { MaterialUpdateScope, MaterialUpdateWirePacket } from '../creation/material-update-task-types.js';
import type { MaterialUpdateTransport } from '../creation/material-update-transport-types.js';
import type { CreationSubmission } from '../creation/types.js';
import type { MaterialVersionRef } from '../materials/types.js';
import type { ApiRequestHooks } from './api-types.js';
import type { BookReviewerConnection } from './book-review-provider.js';
import type { LiteraryImageTransport } from './material-image-transport.js';
import type { ScopedOperation, ScopedOperationHooks, ScopedOperationImageInput } from './scoped-operation-provider.js';
import { PiScopedOperationProvider } from './pi-scoped-operation-provider.js';
import { CopilotScopedOperationProvider, type CopilotScopedOperationOptions } from './copilot-scoped-operation-provider.js';
import { createFrozenSourceImageInput } from './book-source-image-transport.js';
import { materialUpdatePacketImage, validateMaterialUpdateWire } from './material-update-wire.js';

export type MaterialUpdateSubmission = MaterialUpdateIntakeSubmission | CreationSubmission;
export type MaterialUpdateProviderHooks = ScopedOperationHooks<MaterialUpdateWirePacket>;
/** The task host closes over its exact frozen input and adopted predecessor
 * prefix. Provider content validation never replaces durable host admission. */
export type MaterialUpdateSubmissionValidator = (scope: MaterialUpdateScope, value: unknown) => unknown;
export interface MaterialUpdateProviderImage {
  supportsVision: boolean;
  /** Reopen this exact immutable source version; never resolve a library head. */
  read(source: MaterialVersionRef): Uint8Array;
}
interface MaterialUpdateOperationOptions {
  scope: MaterialUpdateScope;
  validateSubmission: MaterialUpdateSubmissionValidator;
  image?: MaterialUpdateProviderImage;
}
export interface PiMaterialUpdateOptions extends MaterialUpdateOperationOptions {
  hooks: MaterialUpdateProviderHooks;
  maxModelTurns?: number;
  connect(input: { hooks: ApiRequestHooks; materialUpdate: MaterialUpdateTransport; imageTransport?: LiteraryImageTransport }): BookReviewerConnection | Promise<BookReviewerConnection>;
}
export type CopilotMaterialUpdateOptions = Omit<CopilotScopedOperationOptions<MaterialUpdateScope, MaterialUpdateSubmission, MaterialUpdateWirePacket>,
  'operation' | 'transport' | 'initialImage'> & MaterialUpdateOperationOptions;

const changed = (): never => { throw new DomainError('MATERIAL_UPDATE_WORK_CHANGED', 'This isolated session is bound to one complete material-update scope.'); };
const designInstructions = `这是已有小说的独立材料更新候选设计，不是从第1章重新开书，也不授权修改、发布正文或替换正式设计。只提交当前阶段的submit_material_update_design。scope.input.parent是原设计历史参考；本轮材料采用权限只来自scope.input.binding.sources，不复用已撤回来源的旧证据。以intent、变更范围scope和basis评估更新，保留不受影响的设计与真实已写稿约束，不假定新设定早已发生。binding.stage/cycle/inputHash/materials固定本轮阶段及已采用前缀，不替换版本或跳阶段。材料与试写不是正文、正史或人物已知，key是局部设计符号。writerGuidance仅写公开写法，不泄漏秘密、未来真相或身份。若binding.sources非null，sourceUses引用其精确guide.ref，path指向本次/content内字符串；review覆盖全部guide，包括忽略项及原因。idea/research/style不是用户硬要求；新发现硬冲突提交sourceConflicts，旧冲突只能由宿主明确resolution解除，不省略抹除。图片observations只是带不确定性的观察，proposals是建议，requirements来自用户原文；本设计阶段没有重看原图。文档text-only及遗漏边界仍有效，整理摘要不能证明未送达的内容。review对本轮三份完整材料给出精确stage/hash及content字符串的Unicode区间证据，ready仅为候选通过设计审查，尚待宿主影响核查/修订和正式切换。保留必要因果、身份、来源和未决条件；不能靠截断资料制造通过。`;

/** Called only by a trusted task runner. The full scope is frozen once; even a
 * correctly re-signed different scope cannot switch an existing provider. */
export function materialUpdateOperation(scope: MaterialUpdateScope, validateSubmission: MaterialUpdateSubmissionValidator):
  ScopedOperation<MaterialUpdateScope, MaterialUpdateSubmission, MaterialUpdateWirePacket> {
  validateMaterialUpdateScope(scope);
  const expected = structuredClone(scope), scopeDigest = hashNarrativeValue(expected);
  const inner = expected.input;
  record(inner, 'MATERIAL_UPDATE_INVALID', 'Material update operation input');
  let instructions: string, schema: TSchema;
  if (expected.phase === 'intake') {
    const input = inner as unknown as MaterialUpdateIntakeInput;
    if (input.version !== 'material-update-intake-input-v1' || !input.scope
      || input.scope.projectId !== expected.projectId || input.scope.taskId !== expected.taskId
      || input.scope.inputHash !== expected.inputHash || input.scope.ordinal !== expected.ordinal + 1) changed();
    schema = materialUpdateIntakeSubmissionSchema(input);
    instructions = `${materialUpdateIntakeInstructions}\n外层scope是独立任务的执行绑定；提交scopeId必须是scope.input.scopeId。外层ordinal可含宿主控制事件，不是章节或旧job读取序号。`;
  } else {
    keys(inner, ['version', 'updateInputHash', 'parent', 'intent', 'scope', 'basis', 'sources', 'binding'], ['previousReview'], 'MATERIAL_UPDATE_INVALID', 'Material update design input');
    const input = inner as unknown as MaterialUpdateDesignInput;
    if (input.version !== 'material-update-design-input-v1' || input.updateInputHash !== expected.inputHash
      || !input.binding || input.binding.inputHash !== expected.inputHash || input.binding.stage !== expected.phase) changed();
    schema = creationSubmissionSchema(input.binding.stage, input.binding.sources !== null);
    instructions = `${designInstructions}\ninput.sources是本次全部有效材料的固定元数据，须核对用途、文档coverage/issues和图片reference；它不是原文或读取回执。input.binding.sources是此前实际整理的guides及宿主登记conflicts，sourceUses只引用这里的精确guide.ref。本阶段没有重新读取新原件或看图；图像观察与提案保留不确定性，整理结果和发送成功均不证明视觉理解正确。\n${creationStageInstructions(input.binding.stage)}`;
  }
  const fixedSchema = structuredClone(schema);
  const checkScope = (supplied: MaterialUpdateScope): void => {
    validateMaterialUpdateScope(supplied);
    if (hashNarrativeValue(supplied) !== scopeDigest) changed();
  };
  return Object.freeze({ instructions, schema: fixedSchema, toolName: expected.toolName,
    toolMessages: { label: expected.phase === 'intake' ? '提交本组材料整理' : '提交本阶段更新候选',
      description: 'Submit only the host-assigned material update scope. The host separately validates delivery, adoption and any later activation.',
      invalidSubmission: 'Submission did not match the fixed material update scope, stage or exact source evidence. Correct this submission without changing the assigned input.',
      acceptedSubmission: 'Candidate received for host admission. No formal design, canon or manuscript has been changed by this tool.' },
    packet(supplied: MaterialUpdateScope) { checkScope(supplied); return buildMaterialUpdatePacket(expected); },
    validateWire: validateMaterialUpdateWire,
    validateSubmission(value: unknown, supplied: MaterialUpdateScope): MaterialUpdateSubmission {
      checkScope(supplied);
      if (!Value.Check(fixedSchema, value)) throw new DomainError('MATERIAL_UPDATE_INVALID', 'Submission does not match the fixed current-stage schema.');
      const accepted = validateSubmission(structuredClone(expected), structuredClone(value));
      // Validators must return the submitted proposal, not rewrite it after its
      // original provider bytes and tool arguments have already been retained.
      if (hashNarrativeValue(accepted) !== hashNarrativeValue(value)) changed();
      return structuredClone(accepted) as MaterialUpdateSubmission;
    } });
}

function initialImage(scope: MaterialUpdateScope, image: MaterialUpdateProviderImage | undefined, native: boolean): ScopedOperationImageInput | undefined {
  const visual = materialUpdatePacketImage(buildMaterialUpdatePacket(scope));
  if (!visual) return undefined;
  if (!image?.supportsVision) throw new DomainError('MATERIAL_IMAGE_UNSUPPORTED', 'This model has no verified image-input capability.');
  if (native && (visual.view.width > 2000 || visual.view.height > 2000))
    throw new DomainError('MATERIAL_IMAGE_COPILOT_SIZE', 'The native runtime would resize this frozen image; both edges must be at most 2000 pixels.');
  return createFrozenSourceImageInput(scope.id, scope.hash, visual, image.read(structuredClone(visual.source)));
}

/** API and ChatGPT reuse their existing connection factory and request observer. */
export class PiMaterialUpdateProvider extends PiScopedOperationProvider<MaterialUpdateScope, MaterialUpdateSubmission, MaterialUpdateWirePacket> {
  constructor(options: PiMaterialUpdateOptions) {
    const operation = materialUpdateOperation(options.scope, options.validateSubmission);
    const image = initialImage(options.scope, options.image, false);
    super({ hooks: options.hooks, maxModelTurns: options.maxModelTurns, operation, initialImage: image,
      connect: ({ hooks, imageTransport, ...materialUpdate }) => options.connect({ hooks, materialUpdate, ...(imageTransport ? { imageTransport } : {}) }) });
  }
}

/** Native Copilot retains its empty-mode runtime, exact wire and drain rules. */
export class CopilotMaterialUpdateProvider extends CopilotScopedOperationProvider<MaterialUpdateScope, MaterialUpdateSubmission, MaterialUpdateWirePacket> {
  constructor(options: CopilotMaterialUpdateOptions) {
    const operation = materialUpdateOperation(options.scope, options.validateSubmission);
    const image = initialImage(options.scope, options.image, true);
    super({ ...options, operation, initialImage: image, transport: materialUpdate => ({ materialUpdate }) });
  }
}
