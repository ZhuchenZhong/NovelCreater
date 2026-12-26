/** Stage-specific names shared by the host registry and isolated transport policy. */
export const BOOK_REVIEW_OPERATION_TOOLS = Object.freeze({
  leaf: 'submit_book_assessment', reader: 'submit_book_reader', synthesis: 'submit_book_synthesis',
  'issue-review': 'submit_book_issue_review', 'final-review': 'submit_book_final_review',
} as const);
