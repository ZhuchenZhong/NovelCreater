import type { BookRepairTargetIdentity } from './repair-target-types.js';
import type { BookRepairWorkAction } from './repair-planning-types.js';

/** Human inspection only. None of these records grant model reading/adoption. */
export type BookRepairTargetViewOwner = { kind: 'review'; id: string } | { kind: 'completion'; id: string; round?: number };
export interface BookRepairTargetViewBinding { runId: string; finalResultId: string; targetSetHash: string }
export interface BookRepairTargetViewSnapshot extends BookRepairTargetViewBinding {
  projectId: string; taskId: string; finalResultHash: string;
}
export interface BookRepairTargetViewQuery { offset?: number; limit?: number; binding?: BookRepairTargetViewBinding }
export interface BookRepairTargetFieldQuery { binding: BookRepairTargetViewBinding; field: string; offset?: number; limit?: number }
export interface BookRepairTargetSelection {
  completionTaskId: string | null; round: number | null; availableRounds: number[];
  sourceCurrent: boolean; activeRepair: boolean;
  manuscriptReview: 'not-started' | 'in-progress' | 'complete' | 'needs-work';
}
export interface BookRepairTargetPlanningSummary {
  status: 'not-started' | 'partial' | 'assessed' | 'unavailable'; pageCount: number; adoptedPages: number;
  actions: Array<{ startChapter: number; endChapter: number }>;
  structure?: { outputChapters: number[]; deletedSourceCount: number; deletionVerified: boolean };
}
export interface BookRepairTargetListItem {
  targetIndex: number; identity: BookRepairTargetIdentity; kind: 'issue' | 'concern'; title: string; excerpt: string;
  planning: BookRepairTargetPlanningSummary;
}
export interface BookRepairTargetDirectory {
  supported: boolean; reason: 'review-incomplete' | 'legacy-review' | null;
  snapshot: BookRepairTargetViewSnapshot | null; selection: BookRepairTargetSelection;
  total: number; issueCount: number; concernCount: number; items: BookRepairTargetListItem[]; nextOffset: number | null;
}
export interface BookRepairTargetField {
  field: string; label: string; totalCodePoints: number;
  evidence?: { sourceId: string; sourceHash: string; start: number; end: number; chapter: number | null };
}
export interface BookRepairTargetDetail {
  snapshot: BookRepairTargetViewSnapshot; selection: BookRepairTargetSelection;
  target: BookRepairTargetListItem; fields: BookRepairTargetField[]; documentPageCount: number;
}
export interface BookRepairTargetFieldPage {
  snapshot: BookRepairTargetViewSnapshot; targetIndex: number; field: string; label: string;
  offset: number; nextOffset: number | null; totalCodePoints: number; text: string;
}
export interface BookRepairTargetPlanningPage {
  pageIndex: number; status: 'not-started' | 'pending' | 'assessed' | 'unavailable';
  scopeId: string | null; resultId: string | null; summary: string | null; actions: BookRepairWorkAction[];
  structure?: { phase: 'read' | 'assignment' | 'deletion-verification';
    outputs: import('./structure-repair-planning-types.js').BookStructureRepairOutputWork[]; deletedSourceIds: string[]; supported: boolean | null };
}
export interface BookRepairTargetWorkPage {
  jobId: string; jobStatus: string; chapter: number; revisionPass: number; passId: string;
  stage: 'apply' | 'verify'; attempt: number; isCurrentAttempt: boolean; actionIndex: number; pageIndex: number;
  status: 'not-started' | 'pending' | 'changed' | 'unchanged' | 'satisfied' | 'unresolved' | 'unavailable';
  scopeId: string | null; resultId: string | null; summary: string | null; findings: string[];
  candidateId: string | null; textHash: string; isCurrentCandidate: boolean;
  candidateRole: 'draft' | 'current-candidate' | 'staged' | 'published' | 'historical';
  passComplete: boolean; requiredPages: number; adoptedPages: number;
}
export interface BookRepairTargetRows<T> {
  snapshot: BookRepairTargetViewSnapshot; selection: BookRepairTargetSelection; targetIndex: number;
  total: number; items: T[]; nextOffset: number | null;
}
export interface BookRepairTargetViewStoreApi {
  listBookRepairTargets(projectId: string, owner: BookRepairTargetViewOwner, query?: BookRepairTargetViewQuery): BookRepairTargetDirectory;
  getBookRepairTarget(projectId: string, owner: BookRepairTargetViewOwner, targetIndex: number, binding: BookRepairTargetViewBinding): BookRepairTargetDetail;
  readBookRepairTargetField(projectId: string, owner: BookRepairTargetViewOwner, targetIndex: number, query: BookRepairTargetFieldQuery): BookRepairTargetFieldPage;
  listBookRepairTargetPlanning(projectId: string, owner: BookRepairTargetViewOwner, targetIndex: number, query: BookRepairTargetViewQuery & { binding: BookRepairTargetViewBinding }): BookRepairTargetRows<BookRepairTargetPlanningPage>;
  listBookRepairTargetWork(projectId: string, owner: BookRepairTargetViewOwner, targetIndex: number, query: BookRepairTargetViewQuery & { binding: BookRepairTargetViewBinding }): BookRepairTargetRows<BookRepairTargetWorkPage>;
}
