import { DomainError } from '../core/domain.js';
import { BOOK_REPAIR_WORK_INSTRUCTIONS, bookRepairApplySubmissionSchema, bookRepairVerifySubmissionSchema, bookRepairVerifyVisualSubmissionSchema,
  validateBookRepairWorkSubmission } from '../book-closure/repair-work-domain.js';
import type { BookRepairWorkInput, BookRepairWorkStage, BookRepairWorkSubmission } from '../book-closure/repair-work-types.js';
import type { BookRepairWorkWirePacket } from '../book-closure/repair-work-transport-types.js';
import type { ScopedOperation } from './scoped-operation-provider.js';
import { buildBookRepairWorkPacket, validateBookRepairWorkWire } from './book-repair-work-wire.js';

export function bookRepairWorkOperation(stage: BookRepairWorkStage, visual = false, image = visual): ScopedOperation<BookRepairWorkInput, BookRepairWorkSubmission, BookRepairWorkWirePacket> {
  if (stage !== 'apply' && stage !== 'verify') throw new DomainError('BOOK_REPAIR_WORK_INVALID', 'Select one fixed repair work stage.');
  return Object.freeze({ instructions: visual ? `${BOOK_REPAIR_WORK_INSTRUCTIONS}\n本次scope.visualRequirement是作者明确的图片要求，同一用户消息附有它的冻结PNG，必须阅读实际图像；不能仅凭文字描述、hash或旧核验摘要声称符合。apply结合真实图像及当前目标/action修改本章，无法可靠辨识则unavailable，不得修改其他章节。verify须提交visualAssessment，照录requirementHash，observation写实际可见内容，并以matches/conflicts/unclear表示固定候选全文与当前作者图片要求的关系；本目标分别对应satisfied/unresolved/unavailable。输出status仍须与previousStatus合并，优先级unavailable高于unresolved高于satisfied；当前matches可与之前未解决目标的unresolved并存，不得伪造当前图像冲突，也不能用当前matches抹除此前失败。图片观察不是正文引文或正史事实，不能伪造证据。` : image ? `${BOOK_REPAIR_WORK_INSTRUCTIONS}\n本次scope.visual是作者提供的灵感或参考图，同一用户消息附有固定PNG，必须结合真实图像阅读材料，但不得把灵感升级为必须遵从的硬要求，也不得伪造图片要求或visualAssessment。图片观察不构成正史事实。` : BOOK_REPAIR_WORK_INSTRUCTIONS,
    schema: structuredClone(stage === 'apply' ? bookRepairApplySubmissionSchema : visual ? bookRepairVerifyVisualSubmissionSchema : bookRepairVerifySubmissionSchema), toolName: 'submit_book_repair_work',
    toolMessages: { label: stage === 'apply' ? '提交本页修订' : '提交本页核验',
      description: 'Submit the assigned repair page result for this writing job. Apply may return the complete revised chapter; verify must assess the exact supplied candidate. Only the host may adopt or publish it.',
      invalidSubmission: 'Invalid repair work submission. Match the fixed scope and stage. Apply changed requires the complete revised text; verify requires the exact candidate ID and text hash.',
      acceptedSubmission: 'This page result is received for host admission. Remaining pages and candidate checks still require their own actual operations.' },
    packet(input: BookRepairWorkInput) {
      const packet = buildBookRepairWorkPacket(input);
      if (packet.stage !== stage || !!input.scope.visualRequirement !== visual || !!(input.scope.visualRequirement?.image ?? input.scope.visual) !== image) throw new DomainError('BOOK_REPAIR_WORK_INVALID', 'The work stage and frozen image mode are fixed for this isolated session.');
      return packet;
    }, validateWire: validateBookRepairWorkWire, validateSubmission: validateBookRepairWorkSubmission });
}
