import type { CanonDelta, SourceSpan } from '../core/types.js';
import type { ApprovedCreationDesign, CreationDesignRef, MaterialConstraintConflict, MaterialIntakeResult } from '../creation/types.js';
import type { MaterialUpdateIntakeResult } from '../creation/material-update-intake-types.js';
import type { MaterialVersion, MaterialVersionRef } from '../materials/types.js';
import type { NetworkRecord } from '../network/types.js';
import type { TemporalInterpretation } from '../temporal/types.js';

/** Host-frozen author input. Model attributions must never be inserted here. */
export interface ClosureInventoryIntent {
  projectId: string;
  title: string;
  genres: string[];
  brief: string;
  explicitExpectations?: { id: string; text: string }[];
}
export interface ClosureInventoryChapter {
  projectId: string;
  chapter: number;
  candidateId: string;
  canonRevision: number;
  parentCanonRevision: number;
  textHash: string;
}
export interface ClosureInventorySource extends ClosureInventoryChapter { text: string }
/** One envelope per accepted chapter, including chapters with no state changes.
 * Supply ALL network/temporal versions and the original legacy delta, not current
 * heads or an already-filtered promise list. A database adapter must obtain these
 * from one verified official ancestry; this pure component cannot prove an
 * adapter has not omitted a whole identity from an otherwise valid envelope.
 */
export interface ClosureInventoryHistory {
  source: ClosureInventorySource;
  network: NetworkRecord[];
  temporal: TemporalInterpretation[];
  legacy: CanonDelta | null;
}
export type ClosureInventoryMaterialIntake =
  | { results: MaterialIntakeResult[]; conflicts: MaterialConstraintConflict[] }
  | { version: 'material-update-intake-history-v1'; taskId: string; inputHash: string;
      results: MaterialUpdateIntakeResult[]; conflicts: MaterialConstraintConflict[] };
export interface ClosureInventoryInput {
  intent: ClosureInventoryIntent;
  design: ApprovedCreationDesign | null;
  canonRevision: number;
  /** Metadata only; accepted chapter numbers must cover 1..N. */
  branch: ClosureInventoryChapter[];
  /** Read once, in branch order. Does not require retaining all prose in memory. */
  history: Iterable<ClosureInventoryHistory>;
  /** Exact historical text, never a summary. Identity and text hash are checked. */
  resolveSource(candidateId: string): ClosureInventorySource | null;
  /** Required for every material-backed frozen design. The builder enumerates
   * design.input.sources itself; model sourceUses cannot select this inventory.
   */
  resolveMaterial?(source: MaterialVersionRef): ClosureInventoryMaterialSource | null;
  /** Host-authenticated intake history for this exact approved design. The DB
   * adapter replays the admission/read/delivery proofs before supplying it.
   */
  materialIntake?: ClosureInventoryMaterialIntake;
}
export interface ClosureInventoryMaterialSource {
  version: MaterialVersion;
  /** Complete exact extracted text, or null for an image (never inferred OCR). */
  text: string | null;
}
export type ClosureInventoryOrigin = 'author-explicit' | 'approved-design' | 'inferred-from-prose' | 'agent-artistic-choice';
export type ClosureInventoryStatus = 'declared' | 'not-selected' | 'active' | 'retracted' | 'removed' | 'ended' | 'withdrawn' | 'open-ended';
export interface ClosureInventoryLocator {
  projectId: string;
  domain: 'intent' | 'design' | 'network' | 'temporal-promise' | 'legacy-promise' | 'author-material' | 'material-intake' | 'material-resolution' | 'inventory-fragment';
  /** Stable field/key path for design/intent; object identity for prose records.
   * Keyed array entries use their key, not a mutable array index; this is not a
   * JSON Pointer into the original material. Unkeyed lists retain their index.
   */
  key: string;
  /** Exact material/input hash or exact history version. */
  version: string;
}
export interface ClosureInventoryItem {
  id: string;
  source: ClosureInventoryLocator;
  sourceHash: string;
  origin: ClosureInventoryOrigin;
  kind: string;
  status: ClosureInventoryStatus;
  label: string;
  /** Complete original value, never a shortened display summary. */
  content: unknown;
  contentHash: string;
  candidateId: string | null;
  canonRevision: number | null;
  chapter: number | null;
  evidence: SourceSpan[];
  /** Only exact same-identity versions are linked. Names never join chains. */
  previousId: string | null;
  supersededBy: string | null;
}
export interface ClosureInventory {
  version: 'closure-inventory-v1';
  projectId: string;
  canonRevision: number;
  chapterCount: number;
  intentHash: string;
  designRef: CreationDesignRef | null;
  branchHash: string;
  historyHash: string;
  items: ClosureInventoryItem[];
  hash: string;
}
/** A storage/transport representation. Its items are NOT a replacement logical
 * requirement universe: reconstruct sourceInventoryHash before classifying it. */
export interface ClosureStoredInventory extends Omit<ClosureInventory, 'version'> {
  version: 'closure-inventory-v2';
  sourceInventoryHash: string;
  fragmentRecipe: 'closure-item-json-v1';
  logicalItemCount: number;
}
export interface ClosureInventorySourcePart {
  /** Logical source identity and original full content commitment. */
  itemId: string; contentHash: string;
  /** Exact physical item received in this page. A header contains no original text. */
  partId: string; partContentHash: string;
  role: 'complete-source' | 'fragment' | 'header';
}
export interface ClosureInventorySummary {
  inventoryHash: string;
  total: number;
  /** Source versions, not an automated verdict that an obligation is resolved. */
  byOrigin: Record<ClosureInventoryOrigin, number>;
  byStatus: Record<ClosureInventoryStatus, number>;
  supersededVersions: number;
}
export interface ClosureInventoryCursor { inventoryHash: string; offset: number }
export interface ClosureInventoryPageRequest {
  cursor?: ClosureInventoryCursor;
  maxItems: number;
  /** Budget applies to the ENTIRE serialized page, including cursor metadata. */
  maxCodePoints: number;
  maxBytes: number;
}
export interface ClosureInventoryPage {
  version: 'closure-inventory-page-v1' | 'closure-inventory-page-v2';
  /** Present only on v2 transport pages; binds the complete logical universe. */
  sourceInventoryHash?: string;
  inventoryHash: string;
  total: number;
  offset: number;
  items: ClosureInventoryItem[];
  next: ClosureInventoryCursor | null;
}
