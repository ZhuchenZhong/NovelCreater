import type { BookRepairContextV3 } from './completion-types.js';
import type { BookRepairWorkAction } from './repair-planning-types.js';
import type { BookReviewDocumentManifest } from './review-document-types.js';
import type { BookSourceReviewImage } from './source-review-types.js';
import type { BookVisualRequirement } from './visual-requirement.js';

/** Per-chapter immutable work basis. The completion step itself does not grow
 * with mutable replans or contain full target documents. */
export interface BookStructureRepairParent {
  version: 'book-completion-structure-work-v1'; repair: BookRepairContextV3;
  projectId: string; jobId: string;
  initialPlan: { id: string; revision: number; hash: string };
  chapterPlan: { chapter: number; revision: number; hash: string };
  range: { startChapter: number; endChapter: number };
  documents: { count: number; hash: string };
}
export interface BookStructureRepairIdentity {
  kind: 'book-structure-document'; role: 'chapter-plan' | 'design' | 'repair-target';
  chapter: number; targetIndex: number | null; hash: string;
}
export interface BookStructureRepairSource {
  kind: 'book-structure-document'; identity: BookStructureRepairIdentity; text: string;
  visual?: BookSourceReviewImage; visualRequirement?: BookVisualRequirement;
}
export interface BookStructureRepairWorkPlan {
  version: 'book-structure-work-plan-v1'; parentHash: string; chapterCount: number;
  targetIndex: number; targetIdentity: BookStructureRepairIdentity;
  manifest: BookReviewDocumentManifest; resultSetHash: string; actions: BookRepairWorkAction[];
}
export interface BookStructureRepairWorkContext {
  parent: BookStructureRepairParent; plans: BookStructureRepairWorkPlan[]; workSources: BookStructureRepairSource[];
}
