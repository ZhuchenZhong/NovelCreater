import type { BookReviewTask, BookReviewUnit } from '../../src/book-closure/task-types';
import type { BookReviewExecutionProgress, BookReviewRuntime, StoredBookReviewAssessment } from '../../src/book-closure/execution-types';
import type { ModelRequestOutcome } from '../../src/core/model-usage';
import type { BookIssueReviewProgress } from '../../src/book-closure/issue-review-persistence';
import type { BookSourceReviewProgress } from '../../src/book-closure/source-review-persistence';
import type { BookAggregateReviewProgress } from '../../src/book-closure/aggregate-review-persistence';
import { api, projectPath } from './api';
import type { Budget } from './types';

export type { BookReviewTask, BookReviewUnit, StoredBookReviewAssessment };
export interface ReviewPage<T> { items: T[]; total: number; nextOffset: number | null }
export interface ReviewDetail { task: BookReviewTask; bookCompletionTaskId: string | null; materialUpdateTaskId: string | null; active: boolean; runtime: BookReviewRuntime | null; progress: BookReviewExecutionProgress; issues: BookIssueReviewProgress | null; sources: BookSourceReviewProgress | null; aggregate: BookAggregateReviewProgress | null }
export interface ReviewRequest { id: string; taskId: string; projectId: string; stage: 'leaf' | 'reader' | 'issue-review' | 'synthesis' | 'final-review'; purpose: string | null; unitId: string | null; unitHash: string | null; modelId: string; createdAt: number; finishedAt: number | null; outcome: ModelRequestOutcome | null }
export const reviewPath = (projectId: string, taskId?: string) => `${projectPath(projectId)}/book-reviews${taskId ? `/${encodeURIComponent(taskId)}` : ''}`;
export const createReview = (projectId: string, input: { requestId: string; connectionId: string; budget: Budget }) => api<{ task: BookReviewTask }>(reviewPath(projectId), { method: 'POST', body: input });
export const reviewAction = (projectId: string, taskId: string, action: 'pause' | 'cancel' | 'resume', settings?: { connectionId: string; budget: Budget }) => api<{ task: BookReviewTask }>(`${reviewPath(projectId, taskId)}/${action}`, { method: 'POST', body: settings ? { connectionId: settings.connectionId, budget: settings.budget } : {} });
