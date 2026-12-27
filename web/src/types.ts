export type { Candidate, CanonSnapshot, CanonEntry, AcceptedChapter, CheckReport, SourceSpan, JobEvent } from '../../src/core/types';
import type { NovelJob, Project as CoreProject, CanonSnapshot, AcceptedChapter, Candidate, CheckReport, JobEvent } from '../../src/core/types';
import type { ProjectArchiveState, ProjectRestoration, JobRecovery } from '../../src/backup/types';
import type { McpToolDefinition, McpTransport } from '../../src/extensions/types';
import type { JobImport } from '../../src/manuscript/types';
import type { ApiConnectionProfile } from '../../src/agent/api-connection';
import type { CreationState, CreationDesignRef, CreationMaterialStage, CreationReview } from '../../src/creation/types';
import type { PlanningCoverageView } from '../../src/narrative/planning-coverage-types';
export type RestorationSummary = Omit<ProjectRestoration, 'fingerprint'>;
export type Project = CoreProject & { archive?: ProjectArchiveState; restoration?: RestorationSummary };
export type PublicRecovery = Omit<JobRecovery, 'mcp'> & { mcp: Array<JobRecovery['mcp'][number] & { tools: McpToolDefinition[]; matches: Array<{ serverId: string; versionId: string; displayName: string; transport: McpTransport; hasCredential: boolean }> }> };
export type PublicJob = Omit<NovelJob, 'leaseToken' | 'leaseUntil' | 'fence'> & { materialUpdateTaskId: string | null; structurePlanTaskId: string | null; activity?: NovelJob['phase'] | `creation-${CreationState['stage']}` | 'creation-intake' };
export type CreationSummary = Pick<CreationState, 'revision' | 'hash' | 'cycle' | 'stage' | 'status' | 'round'> & { completedStages: CreationMaterialStage[]; reviewStatus: CreationReview['status'] | null; blockReason: CreationState['blockReason'] | null; intake?: { total: number; completed: number; unresolved: number } };
export interface JobCreationSummary { mode: 'required' | 'legacy'; state: CreationSummary | null; design: CreationDesignRef | null }
export interface Budget { maxRequests: number; maxTotalTokens?: number; unknownUsagePolicy: 'stop' | 'allow-with-request-cap' }
export interface Usage { totalRequests: number; pendingRequests: number; unknownRequests: number; knownInputTokens: number; knownOutputTokens: number }
export interface ApiConnection {
  kind: 'api'; id: string; displayName: string; hasCredential: boolean; revision: number;
  profile: ApiConnectionProfile;
}
export interface ChatGptConnection { kind: 'chatgpt'; id: string; displayName: string; profile: { id: string; registrationId: string; modelId: string; imageInput?: boolean } }
export interface CopilotConnection { kind: 'copilot'; id: string; displayName: string; profile: { id: string; accountId: string; modelId: string } }
export interface LocalConnection { kind: 'local'; id: string; displayName: string; profile: { id: string; provider: 'copilot' | 'codex'; modelId: string } }
export type FullConnection = ApiConnection | ChatGptConnection | CopilotConnection;
export type Connection = FullConnection | LocalConnection;
export interface CopilotAccount { accountId: string; githubId: string; login: string; name: string | null; signedIn: boolean; needsSignIn: boolean; expiresAt: number | null; experimental: true; needsConsent: boolean }
export interface CopilotModel { id: string; displayName: string }
export interface CopilotAttempt { attemptId: string; status: 'pending' | 'polling' | 'authorized' | 'cancelled' | 'expired' | 'denied' | 'failed'; userCode: string; verificationUri: 'https://github.com/login/device'; expiresAt: number; nextPollAt: number; intervalSeconds: number; accountId?: string; errorCode?: string }
export type ConnectionInput = { id?: string; displayName: string; profile: Omit<ApiConnection['profile'], 'id'>; apiKey?: string };
export interface ChatGptAccount { registrationId: string; subject: string | null; email: string | null; name: string | null; signedIn: boolean; planEnabled: boolean; needsSignIn: boolean; expiresAt: number | null; needsWelcome: boolean }
export interface ChatGptModel { slug: string; displayName: string }
export interface SignInAttempt { attemptId: string; status: 'pending' | 'completing' | 'authorized' | 'failed' | 'cancelled' | 'expired'; expiresAt: number; launchUrl?: string }
export type ChapterSummary = Omit<AcceptedChapter, 'text'> & { characters: number };
export interface WritingPreferences {
  connectionId: string; planningId: string; reviewId: string; pauseAfterDesign: boolean;
  pauseAfterChapter: boolean; targetChapters: number; budget: Budget;
}
export interface ProjectDetail { writingPreferences?: WritingPreferences; project: Project; activeDesignRef: CreationDesignRef | null; creationSummary?: CreationSummary | null; planningCoverage?: PlanningCoverageView | null; archive?: ProjectArchiveState; restoration?: RestorationSummary; canon: CanonSnapshot; chapters: ChapterSummary[]; jobs: PublicJob[]; planSummary: { id: string; revision: number; plannedChapters: number; sceneCount: number } | null }
export interface PlanningAmendmentActivity { status: 'started' | 'applied' | 'unavailable'; sequence: number; originReceiptId: string; attempt: number; receiptId?: string }
export interface JobDetail { activeModel?: { modelId: string; stage: import('../../src/core/model-usage').WritingStage } | null; writingRoute?: WritingPreferences; usageByStage?: import('../../src/core/model-usage').StageUsage; selection?: import('../../src/core/selection').SelectionProposal; networkRevisionSourceHash?: string | null; connectionId: string | null; job: PublicJob; creation?: JobCreationSummary; planningAmendment?: PlanningAmendmentActivity | null; import?: JobImport | null; importExpectedFence?: number; recovery?: PublicRecovery | null; usage: Usage; budget: Budget | null; events: JobEvent[]; candidate: Candidate | null; candidateAccepted: boolean; candidateStatus: 'pending' | 'staged' | 'accepted' | 'historical' | 'discarded'; checks: CheckReport[]; active: boolean; recoverable: boolean }
export interface Session { token: string; version: string; capabilities: { api: boolean; localModels?: boolean; chatgpt: boolean; copilot: boolean; fixture: boolean; extensions?: boolean; images?: boolean } }
