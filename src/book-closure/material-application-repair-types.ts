import type { BookStructureRepairParent, BookStructureRepairSource, BookStructureRepairWorkPlan } from './book-structure-repair-types.js';
import type { CreationDesignRef, UpdatedCreationDesignRef } from '../creation/types.js';
import type { BookRepairContextV2 } from './completion-types.js';
import type { BookRepairTargetWorkPlan, BookRepairWorkAction } from './repair-planning-types.js';
import type { BookRepairTargetSource } from './repair-target-types.js';
import type { BookReviewDocumentManifest } from './review-document-types.js';
import type { BookSourceReviewImage } from './source-review-types.js';
import type { BookVisualRequirement } from './visual-requirement.js';
import type { MaterialApplicationStructureAdoption } from '../creation/material-application-adoption-types.js';

/** Real material adoption authority, deliberately separate from book-final repair. */
export interface MaterialApplicationRepairContextV1 {
  version: 'material-application-repair-v1'; projectId: string; jobId: string;
  applicationId: string; parentTaskId: string; adoptionHash: string; applicationHash: string;
  evidenceHash: string; checkpointHash: string; workHash: string; draftHash: string;
  candidateRef: UpdatedCreationDesignRef; parentRef: CreationDesignRef;
  initialPlan: { id: string; revision: number; hash: string };
  chapterPlan: { chapter: number; revision: number; hash: string };
  range: { startChapter: number; endChapter: number };
  documents: { count: number; hash: string };
}
export interface MaterialApplicationRepairContextV2 extends Omit<MaterialApplicationRepairContextV1, 'version'> {
  version: 'material-application-repair-v2'; structure: MaterialApplicationStructureAdoption;
}
export type MaterialApplicationRepairContext = MaterialApplicationRepairContextV1 | MaterialApplicationRepairContextV2;
export interface MaterialRepairDocumentIdentity {
  kind: 'material-application-document'; role: 'chapter-plan' | 'design' | 'author-material' | 'impact-target';
  chapter: number; hash: string;
}
/** Exact host-compiled original. Neither its hash nor its summary is a read receipt. */
export interface MaterialRepairDocumentSource {
  kind: 'material-application-document'; identity: MaterialRepairDocumentIdentity; text: string;
  visual?: BookSourceReviewImage; visualRequirement?: BookVisualRequirement;
}
export interface MaterialRepairWorkPlan {
  version: 'material-application-work-plan-v1'; parentHash: string; chapterCount: number;
  targetIndex: number; targetIdentity: MaterialRepairDocumentIdentity;
  manifest: BookReviewDocumentManifest; resultSetHash: string; actions: BookRepairWorkAction[];
}
export interface MaterialRepairWorkContext {
  parent: MaterialApplicationRepairContext; plans: MaterialRepairWorkPlan[]; workSources: MaterialRepairDocumentSource[];
}
export type PagedRepairParent = BookRepairContextV2 | MaterialApplicationRepairContext | BookStructureRepairParent;
export type PagedRepairWorkPlan = BookRepairTargetWorkPlan | MaterialRepairWorkPlan | BookStructureRepairWorkPlan;
export type PagedRepairWorkSource = BookRepairTargetSource | MaterialRepairDocumentSource | BookStructureRepairSource;
