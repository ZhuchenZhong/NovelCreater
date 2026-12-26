import { creationRunProjections } from '../creation/domain.js';
import type { ApprovedCreationDesign, CreationAuthorProjection, CreationDesignRef, CreationWriterProjection } from '../creation/types.js';

/** Intent and writing guidance, never canonical evidence or implicit character knowledge. */
export interface CreativeRunContext {
  ref: CreationDesignRef;
  writing: CreationWriterProjection;
  author?: CreationAuthorProjection;
}

export function creativeRunContext(design: ApprovedCreationDesign, author: boolean): CreativeRunContext {
  const projections = creationRunProjections(design.materials, design.ref.inputHash);
  return { ref: structuredClone(design.ref), writing: projections.writing,
    ...(author ? { author: projections.author } : {}) };
}

export const CREATIVE_RUN_INSTRUCTIONS = '如有creative，本次创作与审稿共用其ref指定的本书约定。writing.writerGuidance按dimension、scope和strength适用，不把文学性等同华丽、网文等同每章反转，不因修辞、长句、留白或安静场景本身判错。author仅为作者设计，不是已经发生的正文事实，不赋予人物知识，不作正史证据。场景许可的认知、视角及既有正文优先约束实际叙述，未来意图可需重新评估。意见须指出具体问题与影响，区分事实缺陷、创作目标与可选文风建议；不得为使当前稿通过而私自修改本书约定。';
