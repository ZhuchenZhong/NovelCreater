import type { Candidate, CheckReport, CommitResult, Lease, NovelJob, Project, CanonSnapshot, AcceptedChapter, ChapterSummary, JobEvent, QualityPolicy, RunSnapshot } from './types.js';
import type { ModelBudget, ModelRequest, ModelRequestMetadata, ModelRequestOutcome, ModelUsageSummary, StageUsage, ModelRequestPreparation } from './model-usage.js';
import type { NarrativePlan } from '../narrative/types.js';
import type { StructureRevisionPersistence } from '../narrative/structure-revision-persistence.js';
import type { StructureRevisionProposal } from '../narrative/structure-revision-types.js';
import type { StructureRevisionHostReadQuery, StructureRevisionWriterOptions } from '../narrative/structure-revision-persistence-types.js';
import type { StructureWritingInput, StructureWritingScope, StructureSourceQuery, StructureSourcePage } from '../narrative/structure-writing-types.js';
import type { BookReviewActualWire } from '../book-closure/transport-types.js';
import type { PlanningCoverageState, PlanningCoverageView, SavePlanningCoverageInput, SavedPlanningCoverage } from '../narrative/planning-coverage-types.js';
import type { FuturePlanAmendmentState, SavePlanningAmendmentInput, PlanningAmendmentDetail, PlanningAmendmentPage } from '../narrative/future-planning-types.js';
import type { ChapterNarrativeContext, CompileChapterContextOptions, JobPlanBinding, NarrativeImpact, NarrativePlanDraft } from '../narrative/persistence-types.js';
import type { ExtensionArtifactPage, ExtensionCall, ExtensionCallAdmission, ExtensionCallInput, ExtensionCallOutcome, ExtensionCallSummary, ExtensionKind,
  InstallSkillInput, JobExtensions, McpServerInstallation, ProjectExtensions, SkillInstallation, UpsertMcpServerInput } from '../extensions/types.js';
import type { ProjectBackupApi } from '../backup/types.js';
import type { ManuscriptStoreApi } from '../manuscript/types.js';
import type { CanonStoreApi } from '../canon/types.js';
import type { StateDelta } from '../temporal/types.js';
import type { NetworkState } from '../network/types.js';
import type { NetworkRevisionRequest, NetworkRevisionSource, NetworkRevisionCreation } from '../network/revision-types.js';
import type { NetworkFilterOptionsPage, NetworkFilterOptionsRequest, NetworkQueryPage, NetworkQueryRequest, NetworkSourcePage, NetworkSourceRequest } from '../network/query-types.js';
import type { ReadingSnapshot, ReadingSnapshotOptions } from '../evaluation/reading-snapshot.js';
import type { ChapterPreparation } from '../narrative/identity-persistence.js';
import type { ApprovedCreationDesign, CreationDesignRef, CreationState, CreationSubmission, JobCreation, MaterialIntakeSubmission, MaterialIntakeContext, MaterialIntakeResult, MaterialIntakeGuide, CreationContext, CreationRestartInput, CreationRestartView, CreationRoundSummary } from '../creation/types.js';
import type { SaveMaterialInput, MaterialVersion, MaterialVersionRef, MaterialListQuery, MaterialListPage, MaterialTextPage, MaterialReadScope, MaterialReadQuery, MaterialReadReceipt, MaterialCreationBinding, MaterialEvidence, MaterialReadSeal } from '../materials/types.js';
import type { PreparedDocumentMaterial } from '../materials/document-admission.js';
import type { PreparedImageMaterial } from '../materials/image-admission.js';
import type { MaterialImageView, MaterialReadManifest, MaterialImageReadBytes, MaterialImageDeliveryInput, MaterialImageDelivery } from '../materials/types.js';
import type { BillingFilters, BillingObservationInput, BillingPage, BillingRequest } from '../billing/types.js';
import type { BookCompletionConnectionRecoveryEvidence, MaterialConnectionRecoveryEvidence } from '../billing/material-connection-recovery.js';
import type { BillingReconciliationTicket } from '../capacity/reconciliation.js';
import type { ProjectCapacityMeasurement } from '../capacity/meter.js';
import type { ImageStoreApi } from '../images/store-api.js';
import type { CoverStoreApi } from '../images/cover-store-api.js';
import type { IllustratedExportSnapshot } from '../manuscript/illustrated-snapshot.js';
import type { BookReadingDelivery, BookReadingLimits, BookReadingManifest } from '../book-closure/reading-types.js';
import type { BookClosureSourceSnapshot } from '../book-closure/source-snapshot.js';
import type { BookReviewStoreApi } from '../book-closure/task-types.js';
import type { BookReviewExecutionStoreApi } from '../book-closure/execution-types.js';
import type { BookReviewSynthesisStoreApi } from '../book-closure/synthesis-store-api.js';
import type { BookCompletionStoreApi } from '../book-closure/completion-types.js';
import type { BookRepairWorkStoreApi } from '../book-closure/repair-work-store-api.js';
import type { BookRepairTargetViewStoreApi } from '../book-closure/repair-target-view-types.js';
import type { BookIssueVisualQuery, BookIssueVisualEvidence } from '../book-closure/issue-visual-view.js';
import type { MaterialUpdateStoreApi } from '../creation/material-update-store-api.js';
import type { MaterialApplicationStoreApi } from '../creation/material-application-store-api.js';
import type { MaterialApplicationPlanStoreApi } from '../creation/material-application-plan-store-api.js';
import type { StructurePlanStoreApi } from '../narrative/structure-plan-store-api.js';
import type { MaterialApplicationAdoptionStoreApi } from '../creation/material-application-adoption-types.js';
export interface NewCandidate {
  text: string; baseCanonRevision: number; policyHash: string; parentId?: string; contextId?: string; readScopeId?: string;
}
export type NewCheck = Omit<CheckReport, 'id' | 'createdAt'>;
export interface NewRevisionJob {
  chapter: number; expectedCandidateId: string; instruction: string; replacementText?: string;
  connectionId?: string; budget?: ModelBudget;
}
/** Trusted local host interface. Providers only receive selected domain tools, never this store. */
export interface NovelStoreApi extends ProjectBackupApi, ManuscriptStoreApi, CanonStoreApi, ImageStoreApi, CoverStoreApi, BookReviewStoreApi, BookReviewExecutionStoreApi, BookReviewSynthesisStoreApi, BookCompletionStoreApi, BookRepairWorkStoreApi, BookRepairTargetViewStoreApi, MaterialUpdateStoreApi, MaterialApplicationStoreApi, MaterialApplicationPlanStoreApi, MaterialApplicationAdoptionStoreApi, StructurePlanStoreApi {
  getBookIssueVisualEvidence(projectId: string, taskId: string, query: BookIssueVisualQuery): BookIssueVisualEvidence | null;
  getIllustratedExportSnapshot(projectId: string): IllustratedExportSnapshot;
  getProjectCapacity(projectId: string): ProjectCapacityMeasurement;
  /** Local execution host only, never expose in HTTP responses. */
  readonly databasePath: string | null;
  getProject(projectId: string): Project;
  listProjects(): Project[];
  createProject(input: { title: string; brief: string; genres: string[]; policy?: QualityPolicy }): Project;
  updatePolicy(projectId: string, policy: QualityPolicy): Project;
  getCanon(projectId: string): CanonSnapshot;
  /** Trusted host read of one exact ancestry. Do not send the full graph to models or public polling. */
  getStoryNetwork(projectId: string, canonRevision?: number): NetworkState;
  queryStoryNetwork(projectId: string, input: NetworkQueryRequest): NetworkQueryPage;
  queryStoryNetworkFilterOptions(projectId: string, input: NetworkFilterOptionsRequest): NetworkFilterOptionsPage;
  readStoryNetworkSource(projectId: string, input: NetworkSourceRequest): NetworkSourcePage;
  findNetworkRevision(projectId: string, input: NetworkRevisionRequest): NetworkRevisionCreation | null;
  createNetworkRevision(projectId: string, input: NetworkRevisionRequest): NetworkRevisionCreation;
  getNetworkRevisionSource(projectId: string, jobId: string): NetworkRevisionSource | null;
  getNetworkRevisionSourceHash(projectId: string, jobId: string): string | null;
  /** Author operations only; this historical editing reference grants no canon read authority. */
  getNetworkRevisionSourceForLease(lease: Lease): NetworkRevisionSource | null;
  getRunSnapshot(projectId: string, jobId: string, options?: { acceptedLimit?: number }): RunSnapshot;
  /** Private local-host evidence for independent reading, captured in one read transaction. */
  captureReadingSnapshot(projectId: string, options: ReadingSnapshotOptions): ReadingSnapshot;
  /** Host-only full-manuscript reading plan; never a whole-book literary verdict or a public polling payload. */
  captureBookReadingManifest(projectId: string, limits?: BookReadingLimits): BookReadingManifest;
  captureBookClosureSources(projectId: string, limits?: BookReadingLimits): BookClosureSourceSnapshot;
  readBookReadingUnit(projectId: string, manifest: BookReadingManifest, unitId: string): BookReadingDelivery;
  verifyBookReadingManifest(projectId: string, manifest: BookReadingManifest, options?: { current?: boolean }): void;
  /** Match imported prose and immutable provenance to this project's published history. */
  verifyReadingSnapshot(projectId: string, snapshot: unknown): void;
  /** inceptionMode is trusted-host legacy fixture compatibility; never expose in UI/HTTP/CLI. */
  createJob(projectId: string, targetChapters: number, options?: { connectionId?: string; budget?: ModelBudget; planningMode?: 'required' | 'legacy'; inceptionMode?: 'legacy'; stageModels?: boolean }): NovelJob;
  getProjectCreation(projectId: string): CreationState | null;
  getCreationRestart(projectId: string, jobId: string): CreationRestartView | null;
  restartCreation(projectId: string, jobId: string, input: CreationRestartInput): {job:NovelJob;creation:JobCreation;replayed:boolean};
  listCreationRounds(projectId: string, query?: {before?:number;limit?:number}): {items:CreationRoundSummary[];nextBefore:number|null};
  getCreationRound(projectId: string, revision: number): {state:CreationState;intake:MaterialIntakeResult[]};
  getCurrentApprovedCreationDesign(projectId: string): ApprovedCreationDesign | null;
  /** Lightweight navigation/cache identity only; never design-use authority. */
  getCurrentCreationDesignRef(projectId: string): CreationDesignRef | null;
  getMaterialUpdateTaskIdForChild(projectId: string, kind: 'review' | 'write', childId: string): string | null;
  getJobCreation(projectId: string, jobId: string): JobCreation;
  getRunCreativeDesign(projectId: string, jobId: string): ApprovedCreationDesign | null;
  beginCreationAttempt(lease: Lease, expected: { revision: number; hash: string }): JobCreation;
  submitCreation(lease: Lease, expected: { revision: number; hash: string }, submission: CreationSubmission): JobCreation;
  saveMaterial(projectId: string, input: SaveMaterialInput): MaterialVersion;
  savePreparedMaterial(projectId: string, input: SaveMaterialInput, prepared: PreparedDocumentMaterial): MaterialVersion;
  savePreparedImageMaterial(projectId: string, input: SaveMaterialInput, prepared: PreparedImageMaterial): MaterialVersion;
  listMaterials(projectId: string, query?: MaterialListQuery): MaterialListPage;
  getMaterialVersion(projectId: string, source: MaterialVersionRef): MaterialVersion;
  readMaterialText(projectId: string, source: MaterialVersionRef, offset: number, limit?: number): MaterialTextPage;
  getMaterialBytes(projectId: string, source: MaterialVersionRef): Uint8Array;
  getMaterialImage(projectId: string, source: MaterialVersionRef): MaterialImageView;
  getMaterialImageBytes(projectId: string, source: MaterialVersionRef): Uint8Array;
  getSelectedMaterials(projectId: string): MaterialVersion[];
  beginMaterialReadScope(lease: Lease, binding: MaterialCreationBinding): MaterialReadScope;
  readCreationMaterial(lease: Lease, scopeId: string, callId: string, query: MaterialReadQuery): MaterialReadReceipt;
  getMaterialReadScope(projectId: string, scopeId: string): MaterialReadScope;
  getMaterialReadManifest(projectId: string, scopeId: string): MaterialReadManifest;
  getMaterialImageForRead(lease: Lease, scopeId: string, readId: string): MaterialImageReadBytes;
  recordMaterialImageDelivery(lease: Lease, scopeId: string, input: MaterialImageDeliveryInput): MaterialImageDelivery;
  validateMaterialEvidence(lease: Lease, scopeId: string, evidence: MaterialEvidence[], submission: unknown): void;
  sealMaterialReadScope(lease: Lease, scopeId: string, binding: MaterialCreationBinding, evidence: MaterialEvidence[], submission: unknown, target: MaterialReadSeal): void;
  getMaterialIntake(projectId: string, jobId: string): { state: CreationState | undefined; results: MaterialIntakeResult[]; guides: MaterialIntakeGuide[] };
  getProjectMaterialIntake(projectId: string): MaterialIntakeResult[];
  beginMaterialIntake(lease: Lease, expected: { revision: number; hash: string }): JobCreation;
  getMaterialIntakeContext(lease: Lease): MaterialIntakeContext;
  submitMaterialIntake(lease: Lease, expected: { revision: number; hash: string }, scopeId: string, submission: MaterialIntakeSubmission): JobCreation;
  getCreationContext(projectId: string, jobId: string): CreationContext;
  resolveMaterialConflict(projectId: string, expected: { revision: number; hash: string }, input: { conflictId: string; decision: string; reason: string }): CreationState;
  createRevisionJob(projectId: string, input: NewRevisionJob): NovelJob;
  /** Host editor only; host reads are not model-delivery or paid-planner evidence. */
  createStructureRevision(projectId: string, input: { instruction: string; startChapter: number; version?: 'structure-revision-preparation-v2' }): ReturnType<StructureRevisionPersistence['create']>;
  getStructureRevision(projectId: string, id: string): ReturnType<StructureRevisionPersistence['get']>;
  listStructureRevisionDocuments(projectId: string, id: string, query: { offset: number; limit: number }): ReturnType<StructureRevisionPersistence['documents']>;
  readStructureRevisionDocument(projectId: string, id: string, query: StructureRevisionHostReadQuery): ReturnType<StructureRevisionPersistence['read']>;
  sealStructureRevision(projectId: string, id: string, proposal: StructureRevisionProposal): ReturnType<StructureRevisionPersistence['seal']>;
  publishStructureRevision(projectId: string, id: string, manifestHash: string): ReturnType<StructureRevisionPersistence['publishZero']>;
  cancelStructureRevision(projectId: string, id: string): ReturnType<StructureRevisionPersistence['cancel']>;
  startStructureRevisionWriter(projectId: string, id: string, manifestHash: string, options?: StructureRevisionWriterOptions): ReturnType<StructureRevisionPersistence['startWriter']>;
  prepareStructureWriting(lease: Lease, input: StructureWritingInput): StructureWritingScope;
  getStructureWritingScope(projectId: string, id: string): StructureWritingScope;
  readStructureWritingSource(lease: Lease, scopeId: string, query: StructureSourceQuery): StructureSourcePage;
  recordStructureWritingDelivery(lease: Lease, requestId: string, wire: BookReviewActualWire): void;
  getStructureRevisionSeed(lease: Lease): string | null;
  recoverStructureDraft(lease: Lease): Candidate | null;
  adoptStructureDraft(lease: Lease, scopeId: string): Candidate;
  getActivePlan(projectId: string): NarrativePlan | null;
  getRunPlan(projectId: string, jobId: string): NarrativePlan | null;
  getPlan(projectId: string, revision: number): NarrativePlan;
  getJobPlan(projectId: string, jobId: string): JobPlanBinding;
  savePlan(lease: Lease, draft: NarrativePlanDraft, readScopeId?: string): NarrativePlan;
  getPlanningCoverageState(lease: Lease): PlanningCoverageState;
  savePlanningCoverage(lease: Lease, scopeId: string, input: SavePlanningCoverageInput): SavedPlanningCoverage;
  getPlanningCoverageView(projectId: string): PlanningCoverageView | null;
  getPlanningAmendmentState(lease: Lease): FuturePlanAmendmentState;
  savePlanningAmendment(lease: Lease, scopeId: string, input: SavePlanningAmendmentInput): SavedPlanningCoverage;
  listPlanningAmendments(projectId: string, query?: { before?: number; limit?: number }): PlanningAmendmentPage;
  getPlanningAmendment(projectId: string, id: string): PlanningAmendmentDetail;
  hasChapterReplan(projectId: string, jobId: string, chapter: number, planRevision?: number): boolean;
  saveRevisionChapterPlan(lease: Lease, draft: NarrativePlanDraft, readScopeId?: string): NarrativePlan;
  getChapterPreparation(projectId: string, jobId: string, chapter: number): ChapterPreparation;
  /** Repair admitted identity slots and missing time annotations on the unwritten append chapter. */
  saveTemporalChapterPlan(lease: Lease, draft: NarrativePlanDraft, readScopeId: string): NarrativePlan;
  /** Counts admitted replanning scopes, including failed/unbound attempts, across resumes. */
  countTemporalPlanRecoveryAttempts(projectId: string, jobId: string, chapter: number): number;
  compileChapterContext(lease: Lease, options: CompileChapterContextOptions): ChapterNarrativeContext;
  getNarrativeContext(projectId: string, contextId: string): ChapterNarrativeContext;
  getCandidateContext(projectId: string, candidateId: string): ChapterNarrativeContext | null;
  getNarrativeImpact(projectId: string, changedDependencyIds: string[]): NarrativeImpact;
  listJobs(projectId: string): NovelJob[];
  getJobConnectionId(projectId: string, jobId: string): string | null;
  getJob(projectId: string, jobId: string): NovelJob;
  claimJob(projectId: string, jobId: string, leaseMs?: number): Lease;
  heartbeat(lease: Lease, leaseMs?: number): void;
  pauseJob(projectId: string, jobId: string, reason?: string): NovelJob;
  /** Worker cancellation must compare its lease and pause in the same transaction. */
  pauseOwnedJob(lease: Lease, reason?: string): NovelJob;
  pauseExpiredOwnedJob(lease: Lease, reason?: string): NovelJob;
  /** Automatic preflight cleanup may stop only its unchanged, still-unclaimed queue generation. */
  pauseQueuedJob(projectId: string, jobId: string, expectedFence: number, reason?: string): NovelJob;
  cancelJob(projectId: string, jobId: string): NovelJob;
  selectionProposal(projectId: string, jobId: string): import('./selection.js').SelectionProposal;
  finishSelection(lease: Lease, replacement: string): NovelJob;
  resumeJob(projectId: string, jobId: string): NovelJob;
  /** Explicit app recovery rechecks expiry, changes budget and queues work in one write transaction. */
  prepareJobResume(projectId: string, jobId: string, budget?: ModelBudget): NovelJob;
  blockJob(lease: Lease, reason: string): NovelJob;
  setPhase(lease: Lease, phase: 'draft' | 'check' | 'revise' | 'commit'): void;
  saveCandidate(lease: Lease, input: NewCandidate): Candidate;
  getCandidate(projectId: string, candidateId: string): Candidate;
  getChecks(projectId: string, candidateId: string): CheckReport[];
  getWritingEntry(projectId: string, jobId: string, sequence: number): { candidate: Candidate; report: CheckReport | null; current: boolean };
  recordCheck(lease: Lease, report: NewCheck, readScopeId?: string): CheckReport;
  /** Read-only target and provenance validation against this candidate's exact prefix. */
  validateStateProposal(lease: Lease, candidateId: string, delta: StateDelta): void;
  commitCandidate(lease: Lease, input: { candidateId: string; operationId: string }): CommitResult;
  listAccepted(projectId: string): AcceptedChapter[];
  listChapterSummaries(projectId: string): ChapterSummary[];
  getAcceptedChapter(projectId: string, chapter: number): AcceptedChapter;
  getAcceptedRevision(projectId: string, revisionId: string): AcceptedChapter | undefined;
  /** Current readable versions plus earlier published versions; excludes unfinished revision branches. */
  listChapterVersions(projectId: string, chapter: number): AcceptedChapter[];
  /** Evidence resolver: formal prefix + validated private suffix only, never old/future suffix. */
  getRunAcceptedRevision(projectId: string, jobId: string, revisionId: string): AcceptedChapter | undefined;
  getJobAcceptedChapter(projectId: string, jobId: string, chapter: number): AcceptedChapter;
  getEvents(projectId: string, jobId: string): JobEvent[];
  setModelBudget(projectId: string, jobId: string, budget: ModelBudget): void;
  getModelBudget(projectId: string, jobId: string): ModelBudget;
  beginModelRequest(lease: Lease, metadata: ModelRequestMetadata, preparation?: ModelRequestPreparation): ModelRequest;
  finishModelRequest(lease: Lease, requestId: string, outcome: ModelRequestOutcome): ModelRequest;
  closeModelRequestAccounting(lease: Lease, requestId: string): void;
  recordReceivedModelSubmission(lease: Lease, requestId: string, calls: import('../submissions/types.js').ReceivedModelSubmissionCall[]): import('../submissions/types.js').ReceivedModelSubmission;
  closeModelRequestOutput(lease: Lease, requestId: string): void;
  listReceivedModelSubmissions(projectId: string, query?: import('../submissions/types.js').ReceivedModelSubmissionQuery): import('../submissions/types.js').ReceivedModelSubmissionPage;
  getReceivedModelSubmission(projectId: string, id: string): import('../submissions/types.js').ReceivedModelSubmission;
  listModelRequests(projectId: string, jobId: string): ModelRequest[];
  getStageUsage(projectId: string, jobId: string): StageUsage;
  activeModel(projectId: string, jobId: string): { modelId: string; stage: import('./model-usage.js').WritingStage } | null;
  hasWritingRoute(projectId: string, jobId: string): boolean;
  getModelUsage(projectId: string, jobId: string): ModelUsageSummary;
  recordModelBillingObservation(lease: Lease, requestId: string, input: BillingObservationInput): BillingRequest;
  reconcileBillingObservation(requestId: string, input: BillingObservationInput): BillingRequest;
  beginBillingReconciliation(requestId: string, expectedConnectionRevision: number): BillingReconciliationTicket;
  finishBillingReconciliation(ticket: BillingReconciliationTicket, input: BillingObservationInput): BillingRequest;
  closeBillingReconciliation(ticket: BillingReconciliationTicket): void;
  getBillingRequest(requestId: string): BillingRequest;
  listBillingRequests(filters?: BillingFilters): BillingPage;
  getMaterialConnectionRecoveryEvidence(projectId: string, taskId: string): MaterialConnectionRecoveryEvidence;
  getBookCompletionConnectionRecoveryEvidence(projectId: string, taskId: string): BookCompletionConnectionRecoveryEvidence;
  installSkill(input: InstallSkillInput): SkillInstallation;
  getSkill(id: string): SkillInstallation;
  listSkills(): SkillInstallation[];
  upsertMcpServer(input: UpsertMcpServerInput): McpServerInstallation;
  getMcpServer(id: string): McpServerInstallation;
  listMcpServers(): McpServerInstallation[];
  /** Catalog changes affect only later job snapshots. */
  setExtensionEnabled(kind: ExtensionKind, id: string, enabled: boolean): void;
  /** null restores enabled global defaults; explicit empty arrays select no extensions. */
  setProjectExtensions(projectId: string, selection: ProjectExtensions | null): void;
  getProjectExtensions(projectId: string): ProjectExtensions | null;
  getJobExtensions(projectId: string, jobId: string): JobExtensions;
  beginExtensionCall(lease: Lease, input: ExtensionCallInput): ExtensionCallAdmission;
  /** Original lease identity may settle late, but cannot write candidates or canon. */
  finishExtensionCall(lease: Lease, callId: string, outcome: ExtensionCallOutcome): ExtensionCall;
  listExtensionCalls(projectId: string, jobId: string, options?: { offset?: number; limit?: number }): ExtensionCall[];
  listExtensionCallSummaries(projectId: string, jobId: string, options?: { before?: number; limit?: number }): ExtensionCallSummary[];
  readExtensionArtifact(projectId: string, jobId: string, artifactId: string, options?: { offset?: number; limit?: number }): ExtensionArtifactPage;
  close(): void;
}
