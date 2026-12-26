import type { CreationMaterialChangeSet } from './material-change-types.js';
import type { CreationDesignRef, CreationInputSnapshot, CreationMaterial, CreationSubmission } from './types.js';

/** Scope is permission, not an assertion that existing prose is consistent. */
export type CreationMaterialUpdateScope =
  | { kind: 'future-only' }
  | { kind: 'rewrite-from'; chapter: number };

/** A host-resolved input. The parent and material versions must be reopened
 * before compiling or validating it; mutable library selection is irrelevant. */
export interface CreationMaterialUpdateInput {
  version: 'creation-material-update-input-v1';
  parent: CreationDesignRef;
  changeSet: CreationMaterialChangeSet;
  effectiveInput: CreationInputSnapshot;
  intent: string;
  scope: CreationMaterialUpdateScope;
  inputHash: string;
}

/** Content-level candidate only. This is not an activated design reference,
 * a source-read receipt, or a successful impact/final-manuscript review. */
export interface CreationMaterialUpdateCandidate {
  version: 'creation-material-update-candidate-v1';
  inputHash: string;
  cycle: number;
  materials: CreationMaterial[];
  review: Extract<CreationSubmission, { stage: 'review' }>;
  hash: string;
}
