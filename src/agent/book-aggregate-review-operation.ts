import { DomainError } from '../core/validation.js';
import { BOOK_AGGREGATE_REVIEW_INSTRUCTIONS, BOOK_AGGREGATE_REVIEW_V2_INSTRUCTIONS, BOOK_AGGREGATE_DOCUMENT_REVIEW_INSTRUCTIONS,
  bookAggregateReviewSchema, bookAggregateFinalReviewSchema, bookAggregateDocumentReviewSchema, buildBookAggregateReviewPacket,
  BOOK_AGGREGATE_REVIEW_V3_INSTRUCTIONS, BOOK_AGGREGATE_DOCUMENT_REVIEW_V3_INSTRUCTIONS,
  bookAggregateReviewV3Schema, bookAggregateFinalReviewV3Schema, bookAggregateDocumentReviewV3Schema,
  bookAggregateReviewV5Schema, bookAggregateFinalReviewV5Schema, bookAggregateDocumentReviewV5Schema, validateBookAggregateReviewV5Submission,
  validateBookAggregateReviewInput, validateBookAggregateReviewScope, validateBookAggregateReviewSubmission,
  validateBookAggregateReviewV3Submission } from '../book-closure/aggregate-review-domain.js';
import type { BookAggregateReviewInput, BookAggregateReviewPurpose, BookAggregateReviewScope, BookAggregateReviewSubmission } from '../book-closure/aggregate-review-types.js';
import { defineBookReviewOperation } from './book-review-operation.js';

function packet(input: BookAggregateReviewInput, final: boolean, mode: 'v1' | 'v2' | 'document' | 'v3' | 'document-v3' | 'v4' | 'document-v4' | 'issue-document-v4' | 'v5' | 'document-v5' | 'issue-document-v5' = 'v1') {
  validateBookAggregateReviewInput(input);
  if ((input.scope.purpose === 'book-final') !== final) throw new DomainError('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED', 'The trusted operation does not accept this review purpose.');
  const current = input.scope.version === 'book-aggregate-review-scope-v1' ? 'v1'
    : input.scope.version === 'book-aggregate-review-scope-v5' ? input.scope.issueDocumentPage !== null ? 'issue-document-v5' : input.scope.documentPage !== null ? 'document-v5' : 'v5'
    : input.scope.version === 'book-aggregate-review-scope-v4' ? input.scope.issueDocumentPage !== null ? 'issue-document-v4' : input.scope.documentPage !== null ? 'document-v4' : 'v4'
    : input.scope.version === 'book-aggregate-review-scope-v3' ? input.scope.documentPage === null ? 'v3' : 'document-v3'
      : input.scope.documentPage === null ? 'v2' : 'document';
  if (current !== mode) throw new DomainError('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED', 'The trusted operation does not accept this review document mode.');
  return buildBookAggregateReviewPacket(input);
}
/** Only trusted host modules choose these registered capabilities. */
export const bookAggregateSynthesisOperation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'synthesis', instructions: BOOK_AGGREGATE_REVIEW_INSTRUCTIONS, schema: bookAggregateReviewSchema,
  buildPacket: input => packet(input, false), validateSubmission: validateBookAggregateReviewSubmission,
});
export const bookAggregateFinalOperation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'final-review', instructions: BOOK_AGGREGATE_REVIEW_INSTRUCTIONS, schema: bookAggregateFinalReviewSchema,
  buildPacket: input => packet(input, true), validateSubmission: validateBookAggregateReviewSubmission,
});
export const bookAggregateSynthesisV2Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'synthesis', instructions: BOOK_AGGREGATE_REVIEW_V2_INSTRUCTIONS, schema: bookAggregateReviewSchema,
  buildPacket: input => packet(input, false, 'v2'), validateSubmission: validateBookAggregateReviewSubmission,
});
export const bookAggregateFinalV2Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'final-review', instructions: BOOK_AGGREGATE_REVIEW_V2_INSTRUCTIONS, schema: bookAggregateFinalReviewSchema,
  buildPacket: input => packet(input, true, 'v2'), validateSubmission: validateBookAggregateReviewSubmission,
});
export const bookAggregateDocumentOperation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'synthesis', instructions: BOOK_AGGREGATE_DOCUMENT_REVIEW_INSTRUCTIONS, schema: bookAggregateDocumentReviewSchema,
  buildPacket: input => packet(input, false, 'document'), validateSubmission: validateBookAggregateReviewSubmission,
});
export const bookAggregateSynthesisV3Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'synthesis', instructions: BOOK_AGGREGATE_REVIEW_V3_INSTRUCTIONS, schema: bookAggregateReviewV3Schema,
  buildPacket: input => packet(input, false, 'v3'), validateSubmission: validateBookAggregateReviewV3Submission,
});
export const bookAggregateFinalV3Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'final-review', instructions: BOOK_AGGREGATE_REVIEW_V3_INSTRUCTIONS, schema: bookAggregateFinalReviewV3Schema,
  buildPacket: input => packet(input, true, 'v3'), validateSubmission: validateBookAggregateReviewV3Submission,
});
export const bookAggregateDocumentV3Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'synthesis', instructions: BOOK_AGGREGATE_DOCUMENT_REVIEW_V3_INSTRUCTIONS, schema: bookAggregateDocumentReviewV3Schema,
  buildPacket: input => packet(input, false, 'document-v3'), validateSubmission: validateBookAggregateReviewV3Submission,
});
const v4Instructions = BOOK_AGGREGATE_REVIEW_V3_INSTRUCTIONS + '\nV4的issueHeads是当前完整账本议题的身份、处置和已采用原件分页摘要，不是议题全文。完整canonical issue JSON各页均由此前独立请求实际评阅，所有页结果仍进入本轮整体依赖；summary不能代替原文引文或解除未决问题。';
export const bookAggregateSynthesisV4Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'synthesis', instructions: v4Instructions, schema: bookAggregateReviewV3Schema,
  buildPacket: input => packet(input, false, 'v4'), validateSubmission: validateBookAggregateReviewV3Submission,
});
export const bookAggregateFinalV4Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'final-review', instructions: v4Instructions, schema: bookAggregateFinalReviewV3Schema,
  buildPacket: input => packet(input, true, 'v4'), validateSubmission: validateBookAggregateReviewV3Submission,
});
export const bookAggregateDocumentV4Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'synthesis', instructions: BOOK_AGGREGATE_DOCUMENT_REVIEW_V3_INSTRUCTIONS, schema: bookAggregateDocumentReviewV3Schema,
  buildPacket: input => packet(input, false, 'document-v4'), validateSubmission: validateBookAggregateReviewV3Submission,
});
export const bookAggregateIssueDocumentV4Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'synthesis', instructions: BOOK_AGGREGATE_REVIEW_V3_INSTRUCTIONS + '\n本次是issueDocumentPage议题原件分页，purpose固定book-reconcile。只审阅page.text的精确片段并结合previous.summary更新有界摘要；页可能从JSON字段中间开始，不能假设本页就是完整JSON。它是宿主完整账本记录，不是供应商原始回包；页偏移属于JSON字符串，不是正文偏移。不得伪造原文引用。existingFindings固定空，不得提交repairPlan。未读后页、读取困难及不确定性保留在summary中；无法判断使用unavailable。局部页complete不表示全议题或全书完成，targets非空仍须使用needs-writing/needs-revision或unavailable。',
  schema: bookAggregateReviewV3Schema, buildPacket: input => packet(input, false, 'issue-document-v4'), validateSubmission: validateBookAggregateReviewV3Submission,
});
const v5Instructions = v4Instructions.replaceAll('book-aggregate-review-v2', 'book-aggregate-review-v3')
  + '\nV5额外允许version=book-repair-plan-v3且action={kind:structure,startChapter:起始章号}，用于有依据地拆章、合章、删章或重新组织该章至现有末章的完整后缀。起点必须在1..repairContext.chapterCount；起点以前保留。结构行动仅请求后续独立规划，不得在本次伪造新章节、删除回执或宣称修复完成。固定章节数revision和续写append仍使用book-repair-plan-v2；book-repair-plan-v3只允许structure。只有章节边界或数量确需改变才选择structure。后续必须逐页阅读完整资料和全部问题、绑定新章纲及每项问题，删除还需全局及逐问题验证；发布后必须重新整书审读。';
export const bookAggregateSynthesisV5Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'synthesis', instructions: v5Instructions, schema: bookAggregateReviewV5Schema,
  buildPacket: input => packet(input, false, 'v5'), validateSubmission: validateBookAggregateReviewV5Submission,
});
export const bookAggregateFinalV5Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'final-review', instructions: v5Instructions, schema: bookAggregateFinalReviewV5Schema,
  buildPacket: input => packet(input, true, 'v5'), validateSubmission: validateBookAggregateReviewV5Submission,
});
export const bookAggregateDocumentV5Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'synthesis', instructions: BOOK_AGGREGATE_DOCUMENT_REVIEW_V3_INSTRUCTIONS.replaceAll('book-aggregate-review-v2', 'book-aggregate-review-v3'),
  schema: bookAggregateDocumentReviewV5Schema, buildPacket: input => packet(input, false, 'document-v5'), validateSubmission: validateBookAggregateReviewV5Submission,
});
export const bookAggregateIssueDocumentV5Operation = defineBookReviewOperation<BookAggregateReviewInput, BookAggregateReviewSubmission>({
  stage: 'synthesis', instructions: v5Instructions + '\n本次是issueDocumentPage账本原件分页，purpose固定book-reconcile。只审阅本页精确片段并结合previous摘要，existingFindings固定空，禁止repairPlan。不得把账本JSON偏移当正文引文，不得声称未读部分已读；不确定性保留。局部页complete不代表全书完成。',
  schema: bookAggregateReviewV5Schema, buildPacket: input => packet(input, false, 'issue-document-v5'), validateSubmission: validateBookAggregateReviewV5Submission,
});
export function bookAggregateReviewOperation(purpose: BookAggregateReviewPurpose, scope?: BookAggregateReviewScope) {
  if (!['book-reduce', 'book-reconcile', 'book-final'].includes(purpose)) throw new DomainError('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED', 'Unknown aggregate purpose.');
  if (scope !== undefined) {
    validateBookAggregateReviewScope(scope);
    if (scope.purpose !== purpose) throw new DomainError('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED', 'The selected purpose does not match the trusted scope.');
    if (scope.version === 'book-aggregate-review-scope-v5') return scope.issueDocumentPage !== null ? bookAggregateIssueDocumentV5Operation
      : scope.documentPage !== null ? bookAggregateDocumentV5Operation : purpose === 'book-final' ? bookAggregateFinalV5Operation : bookAggregateSynthesisV5Operation;
    if (scope.version === 'book-aggregate-review-scope-v4') return scope.issueDocumentPage !== null ? bookAggregateIssueDocumentV4Operation
      : scope.documentPage !== null ? bookAggregateDocumentV4Operation : purpose === 'book-final' ? bookAggregateFinalV4Operation : bookAggregateSynthesisV4Operation;
    if (scope.version === 'book-aggregate-review-scope-v3') return scope.documentPage !== null ? bookAggregateDocumentV3Operation
      : purpose === 'book-final' ? bookAggregateFinalV3Operation : bookAggregateSynthesisV3Operation;
    if (scope.version === 'book-aggregate-review-scope-v2') return scope.documentPage !== null ? bookAggregateDocumentOperation
      : purpose === 'book-final' ? bookAggregateFinalV2Operation : bookAggregateSynthesisV2Operation;
  }
  return purpose === 'book-final' ? bookAggregateFinalOperation : bookAggregateSynthesisOperation;
}
