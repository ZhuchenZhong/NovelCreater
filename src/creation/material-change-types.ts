import type { MaterialVersionRef } from '../materials/types.js';

/** Host-resolved effective design and manuscript basis, not model assertions.
 * A missing plan is distinct from a hash of an empty plan. */
export interface CreationMaterialChangeBasis {
  projectId: string;
  designHash: string;
  inputHash: string;
  canonHash: string;
  manuscriptHash: string;
  planHash: string | null;
}

export type CreationMaterialChange =
  | { kind: 'add'; source: MaterialVersionRef }
  | { kind: 'replace'; expected: MaterialVersionRef; source: MaterialVersionRef }
  | { kind: 'withdraw'; expected: MaterialVersionRef };

/** Frozen proposal only. This object proves neither a source read nor design
 * adoption. The host must resolve every ref within basis.projectId first. */
export interface CreationMaterialChangeSet {
  version: 'creation-material-change-v1';
  basis: CreationMaterialChangeBasis;
  previousSources: MaterialVersionRef[];
  changes: CreationMaterialChange[];
  sources: MaterialVersionRef[];
  hash: string;
}
