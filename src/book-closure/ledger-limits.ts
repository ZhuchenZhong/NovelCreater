export const CLOSURE_MAX_GRANT_CODE_POINTS = 8000;
export const CLOSURE_LEDGER_LIMITS = Object.freeze({ maxOperations: 128, maxIssues: 100000, maxVersions: 500000,
  maxRounds: 100000, maxInventoryItems: 250000, maxGrants: 512, maxGrantCodePoints: CLOSURE_MAX_GRANT_CODE_POINTS,
  maxEvidence: 32, maxFindings: 128, maxReviewNodes: 20000, maxUnits: 10000,
  // Legacy leaf schemas count graphemes; preserve the full adopted finding,
  // bounded by the complete raw response, instead of truncating its question.
  maxQuestionCodePoints: 50000, maxDependencies: 16, maxDepth: 64, maxSubmissionBytes: 262144 });
