import { BOOK_ISSUE_REVIEW_INSTRUCTIONS, bookIssueReviewSchema, buildBookIssueReviewPacket,
  validateBookIssueReviewInput, validateBookIssueReviewSubmission } from '../book-closure/issue-review-domain.js';
import { BOOK_ISSUE_REVIEW_V2_INSTRUCTIONS, bookIssueReviewV2Schema, bookIssueReviewVisualSchema } from '../book-closure/issue-review-v2-domain.js';
import type { BookIssueReviewInput, BookIssueReviewSubmission } from '../book-closure/issue-review-types.js';
import { defineBookReviewOperation, type BookReviewOperation } from './book-review-operation.js';
import { MATERIAL_IMPACT_REVIEW_INSTRUCTIONS } from '../creation/material-impact-context.js';

/** Trusted host descriptor. Stage, schema and tool cannot be supplied by model/UI data. */
export const bookIssueReviewOperation = defineBookReviewOperation<BookIssueReviewInput, BookIssueReviewSubmission>({
  stage: 'issue-review', instructions: BOOK_ISSUE_REVIEW_INSTRUCTIONS, schema: bookIssueReviewSchema,
  buildPacket: buildBookIssueReviewPacket, validateSubmission: validateBookIssueReviewSubmission,
});

export const bookIssueReviewV2Operation = defineBookReviewOperation<BookIssueReviewInput, BookIssueReviewSubmission>({
  stage: 'issue-review', instructions: BOOK_ISSUE_REVIEW_V2_INSTRUCTIONS, schema: bookIssueReviewV2Schema,
  buildPacket: buildBookIssueReviewPacket, validateSubmission: validateBookIssueReviewSubmission,
});

const bookIssueReviewVisualOperation = defineBookReviewOperation<BookIssueReviewInput, BookIssueReviewSubmission>({
  stage: 'issue-review', instructions: `${BOOK_ISSUE_REVIEW_V2_INSTRUCTIONS}\n本次scope.visualRequirement是作者明确的图片要求，初始用户消息同时提供该冻结PNG。每个原件页、导航页和decision都须以实际图片观察辅助阅读；不要把描述、摘要或hash当作看过图片。图片不能生成虚构的正文quote，正文仍需使用本轮或真实已读页的grants/receipt。assess须提交visualAssessment，照录requirementHash，observation写实际可见内容，并以matches/conflicts/unclear区分正文与作者指定图片要求的关系；分别对应resolved/open/unavailable。关系是整个已覆盖核查的累计结论，前页unavailable仍须unclear；即使当前可见部分相符，也须在observation区分前页未核实部分，不能据最后一页清除失败。无法可靠辨识或缺少正文依据须保留不可用，不得改成context-only或全书通过。`,
  schema: bookIssueReviewVisualSchema,
  buildPacket: buildBookIssueReviewPacket, validateSubmission: validateBookIssueReviewSubmission,
});

const materialImpactOperations = new Map([bookIssueReviewV2Operation, bookIssueReviewVisualOperation].map(operation => [operation,
  defineBookReviewOperation<BookIssueReviewInput, BookIssueReviewSubmission>({
    stage: 'issue-review', instructions: operation.instructions + MATERIAL_IMPACT_REVIEW_INSTRUCTIONS,
    schema: operation.schema, buildPacket: buildBookIssueReviewPacket, validateSubmission: validateBookIssueReviewSubmission,
  })]));

/** Only the validated, host-frozen scope selects a registered operation. Model
 * arguments and failed raw responses cannot upgrade a historical V1 request. */
export function bookIssueReviewOperationFor(input: BookIssueReviewInput): BookReviewOperation<BookIssueReviewInput, BookIssueReviewSubmission> {
  validateBookIssueReviewInput(input);
  const operation = input.scope.version === 'book-issue-review-scope-v2'
    ? input.scope.visualRequirement ? bookIssueReviewVisualOperation : bookIssueReviewV2Operation : bookIssueReviewOperation;
  return input.scope.version === 'book-issue-review-scope-v2' && input.scope.materialImpact ? materialImpactOperations.get(operation)! : operation;
}
