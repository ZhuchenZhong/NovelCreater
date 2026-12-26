import { hash, id, integer, invalid, keys, record } from '../core/validation.js';
import type { BookReviewBasis } from '../book-closure/task-types.js';
import { isUpdatedCreationDesignRef, validateCreationDesignRef } from './design-ref.js';
import type { CreationDesignRef, UpdatedCreationDesignRef } from './types.js';
import type { CreationMaterialChangeBasis } from './material-change-types.js';
import type { CreationMaterialUpdateScope } from './material-update-types.js';

/** A compact purpose/boundary, not a substitute for delivered author sources. */
export interface MaterialImpactReviewContext {
  version: 'material-impact-context-v1';
  applicationId: string; applicationHash: string; taskId: string;
  candidateRef: UpdatedCreationDesignRef; parentRef: CreationDesignRef;
  scope: CreationMaterialUpdateScope; sourceBasis: CreationMaterialChangeBasis;
}
const CODE = 'MATERIAL_IMPACT_CONTEXT_INVALID';
export function validateMaterialImpactReviewContext(value: unknown, projectId?: string): asserts value is MaterialImpactReviewContext {
  record(value, CODE, 'Material impact context');
  keys(value, ['version', 'applicationId', 'applicationHash', 'taskId', 'candidateRef', 'parentRef', 'scope', 'sourceBasis'], [], CODE, 'Material impact context');
  if (value.version !== 'material-impact-context-v1') invalid(CODE, 'Unknown material impact context');
  id(value.applicationId, CODE, 'Application'); id(value.taskId, CODE, 'Material update'); hash(value.applicationHash, CODE, 'Application hash');
  validateCreationDesignRef(value.candidateRef, CODE); validateCreationDesignRef(value.parentRef, CODE);
  if (!isUpdatedCreationDesignRef(value.candidateRef) || value.candidateRef.taskId !== value.taskId) invalid(CODE, 'Candidate belongs to another update');
  record(value.scope, CODE, 'Impact scope');
  if (value.scope.kind === 'future-only') keys(value.scope, ['kind'], [], CODE, 'Impact scope');
  else if (value.scope.kind === 'rewrite-from') {
    keys(value.scope, ['kind', 'chapter'], [], CODE, 'Impact scope'); integer(value.scope.chapter, 1, CODE, 'Rewrite start');
  } else invalid(CODE, 'Unknown impact scope');
  record(value.sourceBasis, CODE, 'Impact source');
  keys(value.sourceBasis, ['projectId', 'designHash', 'inputHash', 'canonHash', 'manuscriptHash', 'planHash'], [], CODE, 'Impact source');
  id(value.sourceBasis.projectId, CODE, 'Project');
  for (const key of ['designHash', 'inputHash', 'canonHash', 'manuscriptHash']) hash(value.sourceBasis[key], CODE, key);
  if (value.sourceBasis.planHash !== null) hash(value.sourceBasis.planHash, CODE, 'Plan hash');
  if (projectId !== undefined && projectId !== value.sourceBasis.projectId
    || value.sourceBasis.designHash !== value.parentRef.hash || value.sourceBasis.inputHash !== value.parentRef.inputHash)
    invalid(CODE, 'Impact source differs from its exact parent');
}

export function materialImpactReviewContext(basis: BookReviewBasis): MaterialImpactReviewContext | undefined {
  if (basis.version !== 'book-review-basis-v3') return undefined;
  const source = basis.materialImpact;
  const context: MaterialImpactReviewContext = { version: 'material-impact-context-v1', applicationId: source.applicationId,
    applicationHash: source.applicationHash, taskId: source.taskId, candidateRef: source.candidateRef, parentRef: source.parentRef,
    scope: source.scope, sourceBasis: source.sourceBasis };
  validateMaterialImpactReviewContext(context, basis.projectId); return structuredClone(context);
}

export const MATERIAL_IMPACT_REVIEW_INSTRUCTIONS = '\n本轮属于材料变更影响证据审查。scope.materialImpact固定待应用候选、旧正式版本和作者允许的修改范围，候选尚未生效。作者变更要求、完整变更清单、旧设计与旧材料、新候选与有效材料均须按本轮实际提供的原件及合法已读证据区分；这些身份和hash不表示已经读过。旧材料用于说明变化前的依据，不能自动作为新版本必须继续满足的义务。检查现有正文与新要求及相关设计变化之间的具体关系；未来章节尚未写出、伏笔暂未收回、故事尚未结束本身不等于变更冲突。future-only保留全部现有正文，rewrite-from仅允许从指定章起重写，不能擅自扩大范围。只提交当前来源或议题的证据和判断，不宣布整书完成、设计已生效或已经获得改稿权限；不确定、未读或证据不足时保留unavailable。';
