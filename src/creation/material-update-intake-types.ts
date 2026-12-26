import type { MaterialReadHit, MaterialVersionRef } from '../materials/types.js';
import type { MaterialConstraintConflict, MaterialIntakeGuide, MaterialIntakeWorkItem,
  MaterialTextIntakeSubmission, MaterialImageIntakeSubmission } from './types.js';

/** Exact host-resolved text windows. These are packet content, not old job/tool
 * receipts; storage must reopen the original text and document locators. */
export type MaterialUpdateIntakeSegment = MaterialReadHit;

export interface MaterialUpdateIntakeScope {
  version: 'material-update-intake-scope-v1';
  projectId: string;
  taskId: string;
  inputHash: string;
  /** The independent task's global work ordinal, not a chapter/job number. */
  ordinal: number;
  workItemId: string;
  workItem: MaterialIntakeWorkItem;
  segments: MaterialUpdateIntakeSegment[];
  previous: MaterialIntakeGuide[];
  conflicts: MaterialConstraintConflict[];
}

export interface MaterialUpdateIntakeInput {
  version: 'material-update-intake-input-v1';
  scopeId: string;
  scopeHash: string;
  scope: MaterialUpdateIntakeScope;
}

export interface MaterialUpdateTextEvidence {
  scopeId: string;
  source: MaterialVersionRef;
  textHash: string;
  start: number;
  end: number;
  quote: string;
  path: string;
}
export type MaterialUpdateImageEvidence = {
  kind: 'image'; scopeId: string; source: MaterialVersionRef;
  artifactHash: string; viewHash: string; path: string;
} & ({ basis: 'visual' } | { basis: 'user-description'; start: number; end: number; quote: string });

export type MaterialUpdateIntakeSubmission = {
  version: 'material-update-intake-submission-v1'; scopeId: string;
} & (
  (Omit<MaterialTextIntakeSubmission, 'workItemId' | 'sourceUses'> & { sourceUses: MaterialUpdateTextEvidence[] })
  | (Omit<MaterialImageIntakeSubmission, 'workItemId' | 'sourceUses'> & { sourceUses: MaterialUpdateImageEvidence[] })
);

/** Content-level compilation only. It grants neither source reading nor
 * adoption: durable request/raw/wire/accounting proof is a host concern. */
export interface MaterialUpdateIntakeResult {
  version: 'material-update-intake-result-v1';
  scopeId: string;
  scopeHash: string;
  submission: MaterialUpdateIntakeSubmission;
  /** Commitment to version, scopeId, scopeHash and the exact submission. */
  hash: string;
  guide: MaterialIntakeGuide;
  /** Newly discovered hard conflicts only; the host retains all prior ones. */
  hardConflicts: MaterialConstraintConflict[];
}
