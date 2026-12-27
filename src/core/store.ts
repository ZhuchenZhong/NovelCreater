import { DatabaseSync } from 'node:sqlite';
import { BOOK_COMPLETION_SCHEMA } from '../book-closure/completion-schema.js';
import { BOOK_INTENT_SCHEMA } from '../book-closure/intent-schema.js';
import { migrateBookIntentPhases } from '../book-closure/intent-phase-migration.js';
import { migrateBookCompletionPublications } from '../book-closure/completion-schema.js';
import { BookIntentPersistence, isBookIntentWriter, readBookIntentSource } from '../book-closure/intent-persistence.js';
import type { BookIntentSubmission } from '../book-closure/intent-types.js';
import { BookIntentCapacityControl } from '../capacity/intent-control.js';
import { BookCompletionCapacityControl } from '../capacity/completion-control.js';
import { BookCompletionPersistence, assertBookCompletionChild, assertBookCompletionRequest, assertBookCompletionBudget, assertBookCompletionConnection } from '../book-closure/completion-persistence.js';
import type { CreateBookCompletion, BookCompletionExpectation, BookCompletionVerificationRetry, BookCompletionVerificationRetryState, BookCompletionCreationRestartInput, BookCompletionCreationRestartView, BookCompletionCreationRestartResult } from '../book-closure/completion-types.js';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { captureBookReadingManifest, readBookReadingUnit, verifyBookReadingManifest } from '../book-closure/reading-source.js';
import type { BookReadingLimits, BookReadingManifest } from '../book-closure/reading-types.js';
import { captureBookClosureSources } from '../book-closure/source-snapshot.js';
import { BOOK_REVIEW_SCHEMA } from '../book-closure/task-schema.js';
import { BookReviewPersistence } from '../book-closure/task-persistence.js';
import { migrateBookReviewExecution } from '../book-closure/execution-schema.js';
import { migrateBookReader } from '../book-closure/reader-schema.js';
import { BookReaderPersistence } from '../book-closure/reader-persistence.js';
import { BookReviewExecutionPersistence } from '../book-closure/execution-persistence.js';
import { migrateBookReviewSynthesis } from '../book-closure/synthesis-schema.js';
import { BookReviewSynthesisPersistence } from '../book-closure/synthesis-persistence.js';
import { readBookIssueVisualEvidence, type BookIssueVisualQuery } from '../book-closure/issue-visual-view.js';
import { BookIssueReviewPersistence } from '../book-closure/issue-review-persistence.js';
import { BookSourceReviewPersistence } from '../book-closure/source-review-persistence.js';
import { BookAggregateReviewPersistence } from '../book-closure/aggregate-review-persistence.js';
import { BookRepairPlanningPersistence, reopenCompletedBookStructurePlan } from '../book-closure/repair-planning-persistence.js';
import { getBookStructureRepairContext } from '../book-closure/book-structure-repair-context.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { BookRepairWorkPersistence, bookRepairWorkBaseStart, type BookRepairWorkStart, type StoredBookRepairWorkPass } from '../book-closure/repair-work-persistence.js';
import { getMaterialApplicationRepairContext } from '../book-closure/material-application-repair-context.js';
import { BookRepairTargetViews } from '../book-closure/repair-target-view.js';
import type { BookRepairTargetViewOwner, BookRepairTargetViewBinding, BookRepairTargetViewQuery, BookRepairTargetFieldQuery } from '../book-closure/repair-target-view-types.js';
import { BookRepairWorkExecutionPersistence, admitBookRepairWorkResult, type BookRepairWorkRequestBinding } from '../book-closure/repair-work-execution-persistence.js';
import { assertBookRepairWorkHistorical, validateStructureDraftRepairSeed } from '../book-closure/repair-work-history.js';
import { BOOK_REPAIR_WORK_SCHEMA } from '../book-closure/repair-work-schema.js';
import { migrateBookRepairWorkExecution } from '../book-closure/repair-work-execution-schema.js';
import { migrateBookRepairWorkAttempts } from '../book-closure/repair-work-attempt-migration.js';
import { BookRepairWorkCapacityChannels } from '../capacity/repair-work-channels.js';
import type { StartBookRepairWork } from '../book-closure/repair-work-store-api.js';
import type { BookRepairWorkStage, BookRepairWorkSubmission, BookRepairVerifyRetryExpectation, BookRepairWorkChapterBinding } from '../book-closure/repair-work-types.js';
import { BOOK_REPAIR_VERIFY_RETRY_LIMIT } from '../book-closure/repair-work-validation.js';
import type { BookRepairWorkActualWire, BookRepairWorkRawOutput } from '../book-closure/repair-work-transport-types.js';
import type { BookRepairPlanningSubmission } from '../book-closure/repair-planning-types.js';
import type { BookAggregateReviewSubmission } from '../book-closure/aggregate-review-types.js';
import type { BookSourceReviewSubmission } from '../book-closure/source-review-types.js';
import type { BookIssueReviewSubmission } from '../book-closure/issue-review-types.js';
import type { BookReviewSynthesisPageQuery } from '../book-closure/synthesis-persistence-types.js';
import { BOOK_REVIEW_CAPACITY_SCHEMA, BookReviewCapacityChannels } from '../capacity/book-review-channels.js';
import type { BookReviewExecutionStoreApi, BookReviewRequestTicket } from '../book-closure/execution-types.js';
import type { PreparedBookReviewDelivery } from '../book-closure/execution-admission.js';
import type { BookReviewLeafAssessment, BookReviewRawOutput } from '../book-closure/leaf-types.js';
import type { BookReviewLease, BookReviewPageQuery, BookReviewStoreApi, CreateBookReviewTask } from '../book-closure/task-types.js';
import type { BookReviewEvidenceRange, BookReviewEvidenceQuery } from '../book-closure/evidence-types.js';
import type { ClosureInventoryPageRequest } from '../book-closure/inventory-types.js';
import { DomainError, evaluateGate, hashPolicy, hashText, validateCandidateText, validateDelta, validateDeltaTargets, validatePolicy } from './domain.js';
import { readSelection, selectionPrefix, validSelectionText, type SelectionProposal } from './selection.js';
import { TEMPORAL_SCHEMA, TemporalPersistence } from '../temporal/persistence.js';
import { applyTemporalDelta, applyTemporalEffect, isTemporalDelta } from '../temporal/domain.js';
import type { StateDelta } from '../temporal/types.js';
import { NETWORK_SCHEMA, NetworkPersistence } from '../network/persistence.js';
import { applyNetworkDelta, isStoryStateDelta, normalizeStoryState, unwrapStateDelta } from '../network/domain.js';
import { NetworkBrowser } from '../network/query.js';
import { NetworkRevisionPersistence } from '../network/revision.js';
import { migrateNetworkRevisionSource, NETWORK_REVISION_SOURCE_COLUMN } from '../network/revision-migration.js';
import type { NetworkRevisionRequest } from '../network/revision-types.js';
import type { NetworkFilterOptionsRequest, NetworkQueryRequest, NetworkSourceRequest } from '../network/query-types.js';
import { DEFAULT_POLICY } from './types.js';
import type { AcceptedChapter, Candidate, CanonSnapshot, ChapterSummary, CheckReport, CommitResult, JobEvent, Lease, NovelJob, Project, QualityPolicy, RevisionScope, RunSnapshot, SourceSpan } from './types.js';
import type { NewCandidate, NewCheck, NewRevisionJob, NovelStoreApi } from './store-api.js';
import { DEFAULT_MODEL_BUDGET, normalizeModelOutcome, validateModelBudget, validateModelMetadata } from './model-usage.js';
import { emptyUsage, writingStage } from './model-usage.js';
import type { ModelBudget, ModelRequest, ModelRequestMetadata, ModelRequestOutcome, ModelUsageSummary, StageUsage, ModelRequestPreparation } from './model-usage.js';
import { BILLING_SCHEMA, BillingPersistence } from '../billing/persistence.js';
import type { BillingFilters, BillingObservationInput, BillingPage, BillingRequest } from '../billing/types.js';
import { readMaterialConnectionRecoveryEvidence, readBookCompletionConnectionRecoveryEvidence,
  type BookCompletionConnectionRecoveryEvidence, type MaterialConnectionRecoveryEvidence } from '../billing/material-connection-recovery.js';
import { NARRATIVE_SCHEMA, NarrativePersistence } from '../narrative/persistence.js';
import { PLANNING_COVERAGE_SCHEMA, PlanningCoveragePersistence } from '../narrative/planning-coverage-persistence.js';
import type { SavePlanningCoverageInput, SavedPlanningCoverage } from '../narrative/planning-coverage-types.js';
import { FuturePlanningPersistence } from '../narrative/future-planning-persistence.js';
import { StructureRevisionPersistence, readStructureRevisionWriterBinding, assertBookCompletionStructureExecution } from '../narrative/structure-revision-persistence.js';
import { withHistoryReplay } from './history-replay.js';
import { StructureWritingPersistence } from '../narrative/structure-writing-persistence.js';
import { STRUCTURE_WRITING_SCHEMA } from '../narrative/structure-writing-schema.js';
import { validateStructureWritingScopeBasis, resolveStructureWritingSource } from '../narrative/structure-writing-basis.js';
import type { StructureWritingInput, StructureSourceQuery, StructureWritingScope } from '../narrative/structure-writing-types.js';
import type { BookReviewActualWire } from '../book-closure/transport-types.js';
import { initializeStructureRevisionSchema } from '../narrative/structure-revision-schema.js';
import type { StructureRevisionProposal } from '../narrative/structure-revision-types.js';
import type { StructureRevisionHostReadQuery, StructureRevisionWriterInput, StructureRevisionWriterOptions } from '../narrative/structure-revision-persistence-types.js';
import type { SavePlanningAmendmentInput } from '../narrative/future-planning-types.js';
import type { NarrativePlan } from '../narrative/types.js';
import type { ChapterNarrativeContext, CompileChapterContextOptions, JobPlanBinding, NarrativeImpact, NarrativePlanDraft } from '../narrative/persistence-types.js';
import { EXTENSIONS_SCHEMA, ExtensionPersistence } from '../extensions/persistence.js';
import type { ExtensionArtifactPage, ExtensionCall, ExtensionCallAdmission, ExtensionCallInput, ExtensionCallOutcome, ExtensionCallSummary, ExtensionKind,
  InstallSkillInput, JobExtensions, McpServerInstallation, ProjectExtensions, SkillInstallation, UpsertMcpServerInput } from '../extensions/types.js';
import { BACKUP_SCHEMA, BackupPersistence } from '../backup/persistence.js';
import type { BackupFileOptions, ConfigureRestoredJob, RestoreOptions } from '../backup/types.js';
import { MANUSCRIPT_SCHEMA, ManuscriptPersistence } from '../manuscript/persistence.js';
import { MAX_ACCEPTED_EXPORT_BYTES } from '../manuscript/types.js';
import type { AcceptedExportSnapshot, ConfigureImportJob, CreateImportJob } from '../manuscript/types.js';
import { CANON_SCHEMA, CanonPersistence } from '../canon/persistence.js';
import type { BeginCanonReadScope, CanonQuery, CanonSourceQuery, CanonReadScope } from '../canon/types.js';
import { collectReadingSnapshot, validateReadingSnapshotOptions, verifyReadingSnapshot as verifySnapshotSources } from '../evaluation/reading-snapshot.js';
import type { ReadingSnapshot, ReadingSnapshotOptions, ReadingSnapshotReader } from '../evaluation/reading-snapshot.js';
import { CREATION_SCHEMA, CreationPersistence, migrateLegacyCreationJobs, selectCurrentCreativeDesignRef } from '../creation/persistence.js';
import { currentApprovedDesign, loadCreativeDesign } from '../creation/design-storage.js';
import { migrateCreationDesignBindings, migrateMaterialApplicationAdoptionState } from '../creation/design-binding-migration.js';
import { MATERIAL_APPLICATION_ADOPTION_SCHEMA } from '../creation/material-application-adoption-schema.js';
import { getMaterialApplicationWritingSource, loadMaterialApplicationAdoption, readMaterialApplicationAdoption, validateMaterialApplicationAdoption } from '../creation/material-application-adoption.js';
import type { MaterialApplicationAdoption, MaterialApplicationAdoptionV1, MaterialApplicationAdoptionV2, MaterialApplicationAdoptionStoreApi, MaterialApplicationPublicationV1 } from '../creation/material-application-adoption-types.js';
import type { MaterialApplicationPlanCheckpoint } from '../creation/material-application-plan-workflow-types.js';
import { assertMaterialApplicationChild, assertMaterialApplicationRequest, assertMaterialApplicationBudget, assertMaterialApplicationConnection, materialApplicationBilling } from '../creation/material-application-persistence.js';
import { MATERIAL_UPDATE_TASK_SCHEMA } from '../creation/material-update-task-schema.js';
import { MATERIAL_APPLICATION_SCHEMA } from '../creation/material-application-schema.js';
import { MATERIAL_APPLICATION_PLAN_SCHEMA } from '../creation/material-application-plan-schema.js';
import { migrateMaterialApplicationPlanLease } from '../creation/material-application-plan-migration.js';
import { MaterialApplicationPlanPersistence } from '../creation/material-application-plan-persistence.js';
import { createMaterialApplicationPlanReadHost, materialApplicationPlanBillingSnapshot } from '../creation/material-application-plan-store-host.js';
import type { MaterialApplicationPlanStoreApi } from '../creation/material-application-plan-store-api.js';
import type { MaterialApplicationPlanAdoptedWork } from '../creation/material-application-plan-types.js';
import { MaterialApplicationPlanCapacityChannels } from '../capacity/material-application-plan-channels.js';
import { StructurePlanCapacityChannels } from '../capacity/structure-plan-channels.js';
import { STRUCTURE_PLAN_SCHEMA } from '../narrative/structure-plan-schema.js';
import { StructurePlanPersistence } from '../narrative/structure-plan-persistence.js';
import { createStructurePlanReadHost } from '../narrative/structure-plan-store-host.js';
import { structurePlanBillingSnapshot } from '../narrative/structure-plan-billing.js';
import type { StructurePlanStoreApi } from '../narrative/structure-plan-store-api.js';
import type { StructurePlanAdoptedWork } from '../narrative/structure-plan-types.js';
import type { StructureRevisionPublication } from '../narrative/structure-revision-persistence-types.js';
import { assertStructurePlanChild, assertStructurePlanRequest, assertStructurePlanBudget, assertStructurePlanConnection } from '../narrative/structure-plan-child.js';
import { MaterialApplicationPersistence } from '../creation/material-application-persistence.js';
import type { MaterialApplicationVerificationRetry, MaterialApplicationVerificationRetryState } from '../creation/material-application-types.js';
import { compileMaterialImpactEvidence, replayMaterialImpactEvidence } from '../creation/material-impact-evidence.js';
import type { MaterialApplicationStoreApi } from '../creation/material-application-store-api.js';
import { MaterialApplicationCapacityControl } from '../capacity/material-application-control.js';
import { MaterialUpdateTaskPersistence } from '../creation/material-update-task-persistence.js';
import { createMaterialUpdateReadHost, prepareStoredMaterialUpdateInput } from '../creation/material-update-store-host.js';
import { loadMaterialUpdateDesignEvidence, loadMaterialUpdateIntakeEvidence } from '../creation/material-update-design.js';
import { prepareStoredMaterialUpdateApplication } from '../creation/material-update-application.js';
import type { MaterialUpdateStoreApi } from '../creation/material-update-store-api.js';
import type { MaterialUpdateAdoptedWork, MaterialUpdateTaskHost } from '../creation/material-update-task-types.js';
import { MATERIAL_UPDATE_CAPACITY_SCHEMA, MaterialUpdateCapacityChannels } from '../capacity/material-update-channels.js';
import type { CreationSubmission, MaterialIntakeSubmission, CreationRestartInput, CreationRestartView } from '../creation/types.js';
import { MATERIAL_SCHEMA, MaterialPersistence } from '../materials/persistence.js';
import type { PreparedDocumentMaterial } from '../materials/document-admission.js';
import type { PreparedImageMaterial } from '../materials/image-admission.js';
import type { SaveMaterialInput, MaterialVersionRef, MaterialListQuery, MaterialReadQuery, MaterialCreationBinding, MaterialEvidence, MaterialReadSeal, MaterialImageDeliveryInput } from '../materials/types.js';
import { ProjectCapacityMeter } from '../capacity/meter.js';
import { CAPACITY_CHANNEL_SCHEMA, CapacityChannels } from '../capacity/channels.js';
import { ProjectCapacityAdmission, type ProjectCapacityLimits } from '../capacity/admission.js';
import { CapacityJobControl } from '../capacity/job-control.js';
import { RECONCILIATION_SCHEMA, CapacityReconciliation, type BillingReconciliationTicket } from '../capacity/reconciliation.js';
import { RECEIVED_SUBMISSIONS_SCHEMA, SubmissionPersistence, assertSubmissionBasis } from '../submissions/persistence.js';
import { validateSubmissionBinding } from '../submissions/domain.js';
import type { ReceivedModelSubmissionCall, ReceivedModelSubmissionQuery } from '../submissions/types.js';
import { IMAGE_TASK_SCHEMA, ImagePersistence, storedImageOutput, imageOutputBytes } from '../images/persistence.js';
import { resolveImageTaskContext, resolveImageTarget, imageTargetCurrent, validateImageSceneSource, imageTaskReferences } from '../images/context.js';
import { imageTargetKey } from '../images/domain.js';
import { IMAGE_CAPACITY_SCHEMA, ImageCapacityChannels } from '../capacity/image-channels.js';
import type { ImageTaskInput, ImageTaskLease, ImageRequestTicket, BeginImageAttempt, ImageObservation, ImageBrief, ImageReview, ImageOutputQuery, ImageTaskQuery, ImageTargetSelector } from '../images/types.js';
import type { PreparedGeneratedImage, ImageReviewDeliveryCapability } from '../images/admission.js';
import { COVER_SCHEMA, CoverPersistence } from '../images/cover-persistence.js';
import type { CoverSourceSelection, CoverCompositionQuery } from '../images/cover-types.js';
import type { PreparedCoverComposition } from '../images/cover-admission.js';
import type { IllustratedExportSnapshot } from '../manuscript/illustrated-snapshot.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
export interface StoreOptions {
  /** Host-only reduced limits for boundary verification; cannot increase production limits. */
  capacityLimits?: Partial<ProjectCapacityLimits>;
  now?: () => number;
  /** Synchronous fault injection only; never passed to model tools or exposed by an API. */
  onCommitStage?: (stage: 'before-commit' | 'after-commit') => void;
  /** Synchronous read barrier for consistency tests; never exposed to models. */
  onSnapshotRead?: () => void;
  /** Synchronous rollback/kill boundary for project replacement tests only. */
  onRestoreStage?: (stage: 'before-commit' | 'after-commit') => void;
}
const json = (value: unknown): string => JSON.stringify(value);
function fail(code: string, message: string): never { throw new DomainError(code, message); }
function parse<T>(value: unknown): T {
  if (typeof value !== 'string') fail('CORRUPT_DATA', 'Stored JSON must be text.');
  return JSON.parse(value) as T;
}
const validText = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

/** All authoritative novel data lives in one database; exports are derived files. */
export class NovelStore implements NovelStoreApi {
  /** Internal host worker input; never a public HTTP field. */
  readonly databasePath: string | null;
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #hook: StoreOptions['onCommitStage'];
  readonly #readHook: StoreOptions['onSnapshotRead'];
  readonly #narrative: NarrativePersistence;
  readonly #structureRevision: StructureRevisionPersistence;
  readonly #structureWriting: StructureWritingPersistence;
  readonly #extensions: ExtensionPersistence;
  readonly #backup: BackupPersistence;
  readonly #manuscript: ManuscriptPersistence;
  readonly #canon: CanonPersistence;
  readonly #temporal: TemporalPersistence;
  readonly #network: NetworkPersistence;
  readonly #networkBrowser: NetworkBrowser;
  readonly #networkRevisions: NetworkRevisionPersistence;
  readonly #creation: CreationPersistence;
  readonly #materialUpdates: MaterialUpdateTaskPersistence;
  readonly #materialApplications: MaterialApplicationPersistence;
  #materialApplicationControl: MaterialApplicationCapacityControl | null = null;
  readonly #materialUpdateHost: MaterialUpdateTaskHost;
  #materialUpdateChannels: MaterialUpdateCapacityChannels | null = null;
  #materialApplicationPlanChannels: MaterialApplicationPlanCapacityChannels | null = null;
  #structurePlanChannels: StructurePlanCapacityChannels | null = null;
  readonly #materials: MaterialPersistence;
  readonly #billing: BillingPersistence;
  readonly #submissions: SubmissionPersistence;
  readonly #images: ImagePersistence;
  readonly #covers: CoverPersistence;
  readonly #planningCoverage: PlanningCoveragePersistence;
  readonly #futurePlanning: FuturePlanningPersistence;
  readonly #bookReview: BookReviewPersistence;
  readonly #bookExecution: BookReviewExecutionPersistence;
  readonly #bookReader: BookReaderPersistence;
  readonly #bookSynthesis: BookReviewSynthesisPersistence;
  readonly #bookIssues: BookIssueReviewPersistence;
  readonly #bookSources: BookSourceReviewPersistence;
  readonly #bookAggregate: BookAggregateReviewPersistence;
  #repairReplay: { projectId: string; runId: string; changes: number;
    source: ReturnType<BookAggregateReviewPersistence['repairSource']> } | null | undefined;
  readonly #bookRepairPlanning: BookRepairPlanningPersistence;
  readonly #bookRepairWork: BookRepairWorkPersistence;
  readonly #bookRepairExecution: BookRepairWorkExecutionPersistence;
  #bookRepairChannels: BookRepairWorkCapacityChannels | null = null;
  readonly #bookCompletion: BookCompletionPersistence;
  readonly #bookIntent: BookIntentPersistence;
  readonly #restoreHook: StoreOptions['onRestoreStage'];
  #capacity: ProjectCapacityMeter | null = null;
  #channels: CapacityChannels | null = null;
  #admission: ProjectCapacityAdmission | null = null;
  #reconciliation: CapacityReconciliation | null = null;
  #jobControl: CapacityJobControl | null = null;
  #imageChannels: ImageCapacityChannels | null = null;
  #bookReviewChannels: BookReviewCapacityChannels | null = null;
  #bookCompletionControl: BookCompletionCapacityControl | null = null;
  #bookIntentControl: BookIntentCapacityControl | null = null;
  readonly #capacityProjects = new Set<string>();
  #materialWritingSources: Map<string, { changes: number; adoptionHash: string;
    source: ReturnType<typeof getMaterialApplicationWritingSource> }> | null = null;
  constructor(filename: string, options: StoreOptions = {}) {
    this.databasePath = filename === ':memory:' ? null : resolve(filename);
    if (filename !== ':memory:') mkdirSync(dirname(resolve(filename)), { recursive: true });
    this.#db = new DatabaseSync(filename, { timeout: 5000 });
    try {
    this.#now = options.now ?? Date.now;
    this.#hook = options.onCommitStage;
    this.#readHook = options.onSnapshotRead;
    this.#restoreHook = options.onRestoreStage;
    this.#temporal = new TemporalPersistence(this.#db);
    this.#network = new NetworkPersistence(this.#db);
    this.#billing = new BillingPersistence(this.#db);
    this.#covers = new CoverPersistence(this.#db, { now: () => this.#now(), project: id => this.getProject(id),
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); }, generation: id => this.getRestorationState(id).generation });
    this.#images = new ImagePersistence(this.#db, {
      now: () => this.#now(), projectTitle: id => this.getProject(id).title,
      restorationGeneration: id => this.getRestorationState(id).generation,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); },
      resolveContext: (id, target, input) => resolveImageTaskContext(this.#db, this.getProject(id), target, input),
      targetCurrent: (id, target) => imageTargetCurrent(this.#db, this.getProject(id), target),
      validateScene: (id, target, scene) => validateImageSceneSource(this.#db, id, target, scene),
      reserveBilling: snapshot => { this.#billing.reserve(snapshot); },
      observeBilling: (id, input) => {
        const before = Number(this.#db.prepare('SELECT COUNT(*) AS n FROM billing_observations WHERE request_id=?').get(id)!.n);
        this.#billing.observe(id, input, this.#now());
        return Number(this.#db.prepare('SELECT COUNT(*) AS n FROM billing_observations WHERE request_id=?').get(id)!.n) > before;
      },
      settleBilling: (id, outcome, now) => { this.#billing.settle(id, outcome, now); },
      requestReserved: id => this.#imageChannels!.beginRequest(id),
      observationRecorded: (id, inserted) => this.#imageChannels!.observationRecorded(id, inserted),
      outputRecorded: id => this.#imageChannels!.refreshRequest(id),
      requestSettled: id => this.#imageChannels!.refreshRequest(id),
      accountingClosed: id => this.#imageChannels!.closeRequest(id, this.#now()),
    });
    this.#submissions = new SubmissionPersistence(this.#db, () => this.#now());
    this.#materialUpdateHost = {
      ...createMaterialUpdateReadHost(this.#db, { resolveDesign: (project, ref) => loadCreativeDesign(this.#db, project, ref) }), now: () => this.#now(),
      generation: id => this.getRestorationState(id).generation,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); },
      reserveBilling: snapshot => { this.#billing.reserve(snapshot); },
      observeBilling: (id, observation, now) => {
        const before = this.#billing.get(id).observationCount;
        return this.#billing.observe(id, observation, now).observationCount > before;
      },
      settleBilling: (id, outcome, now) => { this.#billing.settle(id, outcome, now); },
      requestReserved: id => this.#materialUpdateChannels!.beginRequest(id),
      outputRecorded: id => this.#materialUpdateChannels!.refreshRequest(id),
      observationRecorded: (id, inserted) => this.#materialUpdateChannels!.observationRecorded(id, inserted),
      requestSettled: id => this.#materialUpdateChannels!.refreshRequest(id),
      accountingClosed: id => this.#materialUpdateChannels!.closeRequest(id, this.#now()),
    };
    this.#materialUpdates = new MaterialUpdateTaskPersistence(this.#db, this.#materialUpdateHost);
    this.#bookReview = new BookReviewPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.getRestorationState(id).generation,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); },
      capture: (id, limits) => {
        const project = this.getProject(id);
        return { snapshot: captureBookClosureSources(this.#db, project, currentApprovedDesign(this.#db, project),
          this.getActivePlan(id), this.getRestorationState(id).generation, limits),
          intent: { projectId: id, title: project.title, genres: project.genres, brief: project.brief } };
      },
    });
    this.#bookExecution = new BookReviewExecutionPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.getRestorationState(id).generation, projectTitle: id => this.getProject(id).title,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); }, read: (id, taskId, readId) => this.#bookReview.read(id, taskId, readId),
      pause: (id, taskId, reason) => this.#bookReview.stop(id, taskId, 'paused', reason),
      task: (id, taskId) => this.#bookReview.get(id, taskId),
      issueInput: (lease, scopeId) => this.#bookIssues.input(lease, scopeId),
      sourceInput: (lease, scopeId) => this.#bookSources.input(lease, scopeId),
      aggregateInput: (lease, scopeId) => this.#bookAggregate.input(lease, scopeId),
      planningInput: (lease, scopeId) => this.#bookRepairPlanning.input(lease, scopeId),
      readerInput: (lease, scopeId) => this.#bookReader.input(lease, scopeId),
      requestReserved: id => this.#bookReviewChannels!.beginRequest(id),
      observationRecorded: (id, inserted) => this.#bookReviewChannels!.observationRecorded(id, inserted),
      outputRecorded: id => this.#bookReviewChannels!.refreshRequest(id), requestSettled: id => this.#bookReviewChannels!.refreshRequest(id),
      accountingClosed: id => this.#bookReviewChannels!.closeRequest(id, this.#now()),
    });
    this.#bookReader = new BookReaderPersistence(this.#db, {
      now: () => this.#now(), leaf: (lease, readId, historical) => this.#bookExecution.readerLeaf(lease, readId, historical),
      adoptionBinding: (lease, requestId, stage, submission, permit) => this.#bookExecution.readerAdoptionBinding(lease, requestId, stage, submission, permit),
      saveAssessment: (lease, requestId, assessment) => { this.#bookExecution.saveReaderAssessment(lease, requestId, assessment); },
      adopted: id => this.#bookReviewChannels!.refreshRequest(id),
    });
    this.#materialApplications = new MaterialApplicationPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.getRestorationState(id).generation,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); },
      prepare: (id, ref) => prepareStoredMaterialUpdateApplication(this.#db, this.getProject(id), ref, this.getRestorationState(id).generation),
      createReview: (id, applicationId, requestId, application) => this.#bookReview.createMaterialImpact(id, { requestId, applicationId, application }),
      stopReview: (id, childId, action, reason) => { this.#bookReview.stop(id, childId, action === 'cancel' ? 'cancelled' : 'paused', reason); },
      resumeReview: (id, childId) => { this.#bookReview.resume(id, childId); },
      stopWriter: (id, childId, action, reason) => { this.#stop(id, childId, action === 'cancel' ? 'cancelled' : 'paused', reason); },
      resumeWriter: (id, childId) => { this.#resumeJob(id, childId); },
      compileImpactEvidence: (id, applicationId) => compileMaterialImpactEvidence(this.#db, id, applicationId),
      replayImpactEvidence: evidence => replayMaterialImpactEvidence(this.#db, evidence),
    });
    this.#bookSynthesis = new BookReviewSynthesisPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.getRestorationState(id).generation,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); },
    });
    this.#bookIssues = new BookIssueReviewPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.getRestorationState(id).generation,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); },
      adopted: id => this.#bookReviewChannels!.refreshRequest(id),
    });
    this.#bookSources = new BookSourceReviewPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.getRestorationState(id).generation,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); },
      adopted: id => this.#bookReviewChannels!.refreshRequest(id),
    });
    this.#bookAggregate = new BookAggregateReviewPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.getRestorationState(id).generation,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); },
      adopted: id => this.#bookReviewChannels!.refreshRequest(id),
    });
    this.#bookRepairPlanning = new BookRepairPlanningPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.getRestorationState(id).generation,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); },
      adopted: id => this.#bookReviewChannels!.refreshRequest(id),
      source: (projectId, runId) => this.#repairSource(projectId, runId),
    });
    this.#bookIntent = new BookIntentPersistence(this.#db, {
      now: () => this.#now(), project: id => this.getProject(id), generation: id => this.getRestorationState(id).generation,
      design: (id, jobId) => this.#creation.design(id, jobId), plan: (id, jobId) => this.#narrative.getRunPlan(id, jobId),
      coverage: id => this.#planningCoverage.getView(id),
    });
    this.#bookCompletion = new BookCompletionPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.getRestorationState(id).generation,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); },
      createReview: (id, requestId, settings) => {
        const task = this.#bookReview.create(id, { requestId });
        this.#bookExecution.configure(id, task.id, { connectionId: settings.connectionId, budget: settings.budget,
          expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
        return task;
      },
      review: (id, taskId) => this.#bookReview.get(id, taskId), planning: this.#bookRepairPlanning,
      aggregate: {
        progress: (id, runId) => this.#bookAggregate.progress(id, runId),
        repairSource: (id, runId) => this.#repairSource(id, runId),
      },
      createAppend: (id, count, settings) => this.#createJob(id, count, { connectionId: settings.connectionId, budget: settings.budget }),
      createRevision: (id, input) => this.#createRevisionJob(id, input), job: (id, jobId) => this.getJob(id, jobId),
      createStructure: (projectId, reviewStep, descriptor, settings) => {
        const source = reopenCompletedBookStructurePlan(this.#db, projectId, descriptor.runId);
        if (!source || hashNarrativeValue(source.descriptor) !== hashNarrativeValue(descriptor))
          fail('BOOK_COMPLETION_REPAIR_SOURCE_CHANGED', 'Structural repair must preserve the complete paid planning result.');
        const { checkpoint, plan } = source, manifest = checkpoint.manifest;
        const completionOrigin = { completionTaskId: reviewStep.taskId, reviewStepId: reviewStep.id, reviewStepHash: reviewStep.hash,
          settingsHash: hashNarrativeValue(settings), reviewTaskId: reviewStep.childId, runId: descriptor.runId,
          finalResultId: descriptor.finalResultId, finalResultHash: descriptor.finalResultHash,
          planningHash: descriptor.resultSetHash, checkpointHash: descriptor.checkpointHash };
        const preparationId = `book-structure-${hashNarrativeValue(completionOrigin)}`;
        this.#structureRevision.adoptCompletionPlanned({ preparationId, projectId, instruction: plan.instruction,
          basis: checkpoint.basis, basisHash: checkpoint.basisHash, nodeNamespace: checkpoint.nodeNamespace,
          completionReads: checkpoint.reads, manifest, completionOrigin });
        const structure = { preparationId, manifestHash: manifest.hash, outputCount: manifest.outputs.length,
          finalChapterCount: manifest.finalChapterCount, execution: manifest.outputs.length ? 'writer' as const : 'direct-publication' as const };
        if (manifest.outputs.length) {
          const writer = this.#structureRevision.startCompletionWriter(projectId, preparationId, manifest.hash, completionOrigin,
            { connectionId: settings.connectionId, budget: settings.budget });
          return { kind: 'write', childId: writer.binding.jobId, structure };
        }
        const published = this.#structureRevision.publishCompletionZero(projectId, preparationId, manifest.hash, completionOrigin);
        return { kind: 'publication', childId: published.publication.id, structure };
      },
      assertStructure: (id, repair, childId, kind, live) => assertBookCompletionStructureExecution(this.#db, id, repair, childId, kind, live),
      writingBasis: id => this.#bookIntent.writingBasis(id),
      intentResult: (id, jobId) => readBookIntentSource(this.#db, id, jobId)?.result ?? null,
      intentCurrent: (id, jobId) => {
        try { return this.#bookIntent.resultCurrent(this.getJob(id, jobId)) !== null; }
        catch (error) { if (error instanceof DomainError && ['BOOK_INTENT_SCOPE_CHANGED', 'BOOK_INTENT_NOT_READY'].includes(error.code)) return false; throw error; }
      },
    });
    this.#bookRepairWork = new BookRepairWorkPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.getRestorationState(id).generation,
      assertLease: lease => this.#assertLease(lease),
      assertCurrent: (lease, start) => this.#assertBookRepairCurrent(lease, start),
      assertHistorical: start => assertBookRepairWorkHistorical(this.#db, start),
      context: (projectId, jobId, chapterBinding) => {
        const material = this.#materialRepairContext(projectId, jobId, chapterBinding);
        if (material) return material;
        const parent = this.#bookCompletion.repair(projectId, jobId);
        if (parent?.version === 'book-completion-repair-v3') return getBookStructureRepairContext(this.#db, projectId, jobId, parent, chapterBinding);
        if (parent?.version !== 'book-completion-repair-v2') fail('BOOK_REPAIR_WORK_NOT_ALLOWED', 'The job has no paged repair assignment.');
        const planned = this.#bookRepairPlanning.completedSource(projectId, parent.source.runId);
        if (!planned || planned.descriptor.version !== 'book-repair-planning-completion-v1') fail('BOOK_REPAIR_PLANNING_INCOMPLETE', 'Every target must have its adopted fixed-chapter plan.');
        return { parent, descriptor: planned.descriptor, plans: planned.plans, workSources: planned.workSources };
      },
      candidate: (projectId, id) => this.getCandidate(projectId, id),
      materialize: (lease, start, text) => this.#saveCandidate(lease, { text,
        baseCanonRevision: start.chapter.baseCanonRevision, policyHash: start.chapter.policyHash,
        ...(start.chapter.sourceCandidateId ? { parentId: start.chapter.sourceCandidateId } : {}),
        ...(start.chapter.contextId ? { contextId: start.chapter.contextId } : {}) }),
      admit: (projectId, jobId, input, requestId, submission) => admitBookRepairWorkResult(this.#db, projectId, jobId, input, requestId, submission),
      adopted: id => this.#bookRepairChannels!.refreshRequest(id),
    });
    this.#bookRepairExecution = new BookRepairWorkExecutionPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.getRestorationState(id).generation,
      assertLease: lease => this.#assertLease(lease), input: (lease, scopeId) => this.#bookRepairWork.input(lease, scopeId),
      beginModel: (lease, metadata, binding) => this.#beginModelRequest(lease, metadata, undefined, binding),
      reserved: id => this.#bookRepairChannels!.beginRequest(id), changed: id => this.#bookRepairChannels!.refreshRequest(id),
      closed: id => this.#bookRepairChannels!.closeRequest(id, this.#now()),
    });
    this.#materials = new MaterialPersistence(this.#db, { now: () => this.#now(), project: id => this.getProject(id),
      assertAvailable: id => this.#backup.assertAvailable(id), assertLease: lease => this.#assertChapterLease(lease),
      restorationGeneration: id => this.getRestorationState(id).generation,
      assertCreationScope: (lease, binding) => this.#creation.assertMaterialScope(lease, binding),
      creationScopeVersion: (lease, binding) => this.#creation.assertMaterialScopeVersion(lease, binding) });
    this.#creation = new CreationPersistence(this.#db, { now: () => this.#now(), project: id => this.getProject(id),
      currentDesign: project => currentApprovedDesign(this.#db, project),
      resolveDesign: (project, ref, jobId) => loadCreativeDesign(this.#db, project, ref, jobId),
      job: (projectId, jobId) => this.getJob(projectId, jobId), assertLease: lease => this.#assertChapterLease(lease),
      selectedMaterials: id => this.#materials.selected(id).map(ref => this.#materials.get(id, ref)),
      materialBegin: (lease, binding) => this.#materials.begin(lease, binding),
      materialManifest: (id, scopeId) => this.#materials.manifest(id, scopeId).reads,
      materialSeal: (lease, scopeId, binding, evidence, submission, target) => this.#materials.seal(lease, scopeId, binding, evidence, submission, target),
      event: (projectId, jobId, type, data) => this.#event(projectId, jobId, type, data) });
    this.#networkBrowser = new NetworkBrowser(this.#db, { project: id => this.getProject(id),
      job: (projectId, jobId) => this.getJob(projectId, jobId), generation: id => this.getRestorationState(id).generation });
    this.#networkRevisions = new NetworkRevisionPersistence(this.#db, { browser: this.#networkBrowser,
      createRevisionJob: (projectId, input) => this.#createRevisionJob(projectId, input),
      event: (projectId, jobId, type, data) => this.#event(projectId, jobId, type, data),
      job: (projectId, jobId) => this.getJob(projectId, jobId), assertAvailable: id => this.#backup.assertAvailable(id) });
    this.#narrative = new NarrativePersistence(this.#db, {
      now: () => this.#now(), assertLease: lease => this.#assertChapterLease(lease), project: id => this.getProject(id),
      job: (projectId, jobId) => this.getJob(projectId, jobId),
      runSnapshot: (projectId, jobId) => this.#runSnapshot(projectId, jobId, 0),
      acceptedRevision: (projectId, jobId, revisionId) => this.getRunAcceptedRevision(projectId, jobId, revisionId),
      event: (projectId, jobId, type, data) => this.#event(projectId, jobId, type, data),
      creativeDesign: (projectId, jobId) => this.#creation.assertReady(projectId, jobId),
    });
    this.#planningCoverage = new PlanningCoveragePersistence(this.#db, {
      now: () => this.#now(), assertLease: lease => this.#assertChapterLease(lease), project: id => this.getProject(id),
      plan: (id, jobId) => jobId ? this.#narrative.getRunPlan(id, jobId) : this.#narrative.getActivePlan(id),
      design: (id, jobId) => jobId ? this.#creation.design(id, jobId) : currentApprovedDesign(this.#db, this.getProject(id)),
      generation: id => this.getRestorationState(id).generation,
    });
    this.#futurePlanning = new FuturePlanningPersistence(this.#db, {
      now: () => this.#now(), assertLease: lease => this.#assertChapterLease(lease), project: id => this.getProject(id),
      coverage: lease => this.#planningCoverage.getState(lease),
      plan: (id, jobId) => jobId ? this.#narrative.getRunPlan(id, jobId) : this.#narrative.getActivePlan(id),
      design: (id, jobId) => this.#creation.design(id, jobId), generation: id => this.getRestorationState(id).generation,
    });
    this.#extensions = new ExtensionPersistence(this.#db, {
      now: () => this.#now(), assertLease: lease => this.#assertChapterLease(lease), project: id => this.getProject(id),
      job: (projectId, jobId) => this.getJob(projectId, jobId),
      event: (projectId, jobId, type, data) => this.#event(projectId, jobId, type, data),
      resolveMcpRuntime: (lease, serverId) => this.#backup.resolveJobMcpRuntime(lease, serverId),
    });
    this.#backup = new BackupPersistence(this.#db, {
      now: () => this.#now(), transaction: (operation, read, strict) => this.#transaction(operation, read ? 'read' : 'write', strict),
      assertRecoveryPointCapacity: projectId => { this.#flushCapacity(); this.#admission!.assertRecoveryPoint(projectId); },
      getJob: (projectId, jobId) => this.getJob(projectId, jobId), getJobExtensions: (projectId, jobId) => this.#extensions.getJobExtensions(projectId, jobId),
      getMcpServer: id => this.#extensions.getMcpServer(id), assertLease: lease => this.#assertLease(lease),
      event: (projectId, jobId, type, data) => this.#event(projectId, jobId, type, data),
      onRestoreStage: stage => this.#restoreHook?.(stage),
    });
    this.#manuscript = new ManuscriptPersistence(this.#db, {
      now: () => this.#now(), project: id => this.getProject(id), job: (projectId, jobId) => this.getJob(projectId, jobId),
      assertLease: lease => this.#assertLease(lease), assertAvailable: id => this.#backup.assertAvailable(id),
      assertFingerprint: (id, expected) => this.#backup.assertProjectFingerprint(id, expected),
      initializeJob: (projectId, jobId) => { this.#narrative.initializeJob(projectId, jobId, 'source'); this.#creation.initializeJob(projectId, jobId, false); this.#extensions.capture(projectId, jobId); },
      event: (projectId, jobId, type, data) => this.#event(projectId, jobId, type, data),
    });
    this.#structureRevision = new StructureRevisionPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.#backup.getRestorationState(id).generation,
      project: id => this.getProject(id), activePlan: id => this.#narrative.getActivePlan(id),
      assertAvailable: id => {
        this.#backup.assertAvailable(id);
        if (this.#db.prepare("SELECT id FROM jobs WHERE project_id=? AND status NOT IN ('completed','cancelled')").get(id))
          fail('JOB_EXISTS', 'Resume or cancel the existing novel job before structural editing.');
      },
      publishPlan: (id, source, draft, start, prefix, ref, targetDesignRef) => this.#narrative.publishStructurePlan(id, source, draft, start, prefix, ref, targetDesignRef),
      rebuildMemory: (id, canon) => this.#narrative.rebuildMemory(id, canon),
      createWriter: (id, input, options) => this.#createStructureWriter(id, input, options),
    });
    this.#structureWriting = new StructureWritingPersistence(this.#db, {
      now: () => this.#now(), generation: id => this.#backup.getRestorationState(id).generation,
      assertLease: lease => { this.#assertChapterLease(lease); },
      validate: (scope, live) => this.#validateStructureWritingScope(scope, live),
      source: (scope, id) => resolveStructureWritingSource(this.#db, scope, id),
    });
    this.#canon = new CanonPersistence(this.#db, { now: () => this.#now(), assertLease: lease => this.#assertChapterLease(lease),
      run: (projectId, jobId) => this.#runSnapshot(projectId, jobId, 0), plan: (projectId, jobId) => this.getRunPlan(projectId, jobId),
      context: (projectId, id) => this.getNarrativeContext(projectId, id), candidate: (projectId, id) => this.getCandidate(projectId, id),
      approvedDesign: (id, jobId) => !!this.#creation.design(id, jobId) });
    this.#db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    const version = Number(this.#db.prepare('PRAGMA user_version').get()?.user_version);
    if (version > 50) fail('SCHEMA_TOO_NEW', 'This database requires a newer NovelCreater version.');
    migrateBookCompletionPublications(this.#db);
    migrateBookIntentPhases(this.#db);
    migrateBookRepairWorkAttempts(this.#db);
    migrateNetworkRevisionSource(this.#db);
    migrateMaterialApplicationPlanLease(this.#db);
    migrateCreationDesignBindings(this.#db);
    migrateMaterialApplicationAdoptionState(this.#db);
    this.#transaction(() => { this.#db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, genres TEXT NOT NULL, brief TEXT NOT NULL,
        canon_revision INTEGER NOT NULL DEFAULT 0, chapter_count INTEGER NOT NULL DEFAULT 0,
        policy TEXT NOT NULL, policy_hash TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        status TEXT NOT NULL CHECK(status IN ('queued','running','paused','blocked','completed','cancelled')),
        phase TEXT NOT NULL CHECK(phase IN ('draft','check','revise','commit','done','intent')),
        start_chapter INTEGER NOT NULL, target_chapters INTEGER NOT NULL CHECK(target_chapters>0),
        completed_chapters INTEGER NOT NULL DEFAULT 0, candidate_id TEXT, reason TEXT,
        lease_token TEXT, lease_until INTEGER, fence INTEGER NOT NULL DEFAULT 0,
        UNIQUE(id, project_id),
        FOREIGN KEY(candidate_id,project_id) REFERENCES candidates(id,project_id)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS one_open_job_per_project ON jobs(project_id)
        WHERE status NOT IN ('completed','cancelled');
      CREATE TABLE IF NOT EXISTS candidates (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL,
        payload TEXT NOT NULL, UNIQUE(id,project_id),
        FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('continuity','state','style')), payload TEXT NOT NULL,
        UNIQUE(id,candidate_id), FOREIGN KEY(candidate_id,project_id) REFERENCES candidates(id,project_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS check_heads (
        candidate_id TEXT NOT NULL REFERENCES candidates(id), kind TEXT NOT NULL,
        report_id TEXT NOT NULL, PRIMARY KEY(candidate_id,kind),
        FOREIGN KEY(report_id,candidate_id) REFERENCES reports(id,candidate_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS accepted (
        project_id TEXT NOT NULL REFERENCES projects(id), chapter INTEGER NOT NULL,
        candidate_id TEXT NOT NULL UNIQUE, canon_revision INTEGER NOT NULL, committed_at INTEGER NOT NULL,
        PRIMARY KEY(project_id,chapter), FOREIGN KEY(candidate_id,project_id) REFERENCES candidates(id,project_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS snapshots (
        project_id TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL,
        entries TEXT NOT NULL, PRIMARY KEY(project_id,revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS receipts (
        project_id TEXT NOT NULL REFERENCES projects(id), operation_id TEXT NOT NULL,
        candidate_id TEXT NOT NULL, result TEXT NOT NULL,
        PRIMARY KEY(project_id,operation_id), FOREIGN KEY(candidate_id,project_id) REFERENCES candidates(id,project_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL,
        type TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL,
        FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_by_job ON events(project_id,job_id,sequence);
      CREATE TABLE IF NOT EXISTS model_budgets (
        job_id TEXT PRIMARY KEY REFERENCES jobs(id), payload TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS model_requests (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL,
        owner_token TEXT NOT NULL, owner_fence INTEGER NOT NULL,
        chapter INTEGER NOT NULL, candidate_id TEXT, phase TEXT NOT NULL CHECK(phase IN ('draft','check','revise','intent')),
        metadata TEXT NOT NULL, outcome TEXT, created_at INTEGER NOT NULL, finished_at INTEGER,
        FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id),
        FOREIGN KEY(candidate_id,project_id) REFERENCES candidates(id,project_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS model_requests_by_job ON model_requests(project_id,job_id);
      INSERT OR IGNORE INTO model_budgets(job_id,payload)
        SELECT id,'${json(DEFAULT_MODEL_BUDGET)}' FROM jobs;
      CREATE TABLE IF NOT EXISTS job_connections (
        job_id TEXT PRIMARY KEY REFERENCES jobs(id), connection_id TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS revision_jobs (
        job_id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
        target_chapter INTEGER NOT NULL, original_chapter_count INTEGER NOT NULL,
        expected_canon_revision INTEGER NOT NULL, expected_policy_hash TEXT NOT NULL,
        expected_plan_revision INTEGER, working_canon_revision INTEGER NOT NULL,
        instruction TEXT NOT NULL, replacement_text TEXT,
        status TEXT NOT NULL CHECK(status IN ('staging','published','discarded')),
        ${NETWORK_REVISION_SOURCE_COLUMN},
        FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id),
        FOREIGN KEY(project_id,working_canon_revision) REFERENCES snapshots(project_id,revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS revision_originals (
        job_id TEXT NOT NULL REFERENCES revision_jobs(job_id), project_id TEXT NOT NULL,
        chapter INTEGER NOT NULL, candidate_id TEXT NOT NULL, canon_revision INTEGER NOT NULL, committed_at INTEGER NOT NULL,
        PRIMARY KEY(job_id,chapter), FOREIGN KEY(candidate_id,project_id) REFERENCES candidates(id,project_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS revision_staged (
        job_id TEXT NOT NULL REFERENCES revision_jobs(job_id), project_id TEXT NOT NULL,
        chapter INTEGER NOT NULL, candidate_id TEXT NOT NULL UNIQUE, canon_revision INTEGER NOT NULL, committed_at INTEGER NOT NULL,
        PRIMARY KEY(job_id,chapter), FOREIGN KEY(candidate_id,project_id) REFERENCES candidates(id,project_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS chapter_versions (
        candidate_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, chapter INTEGER NOT NULL,
        canon_revision INTEGER NOT NULL, committed_at INTEGER NOT NULL, published INTEGER NOT NULL CHECK(published IN (0,1)),
        delta TEXT, report_ids TEXT,
        FOREIGN KEY(candidate_id,project_id) REFERENCES candidates(id,project_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS chapter_versions_by_chapter ON chapter_versions(project_id,chapter,published,canon_revision);
      INSERT OR IGNORE INTO chapter_versions(candidate_id,project_id,chapter,canon_revision,committed_at,published)
        SELECT candidate_id,project_id,chapter,canon_revision,committed_at,1 FROM accepted;
      ${NARRATIVE_SCHEMA}
      ${EXTENSIONS_SCHEMA}
      ${BACKUP_SCHEMA}
      ${MANUSCRIPT_SCHEMA}
      ${CANON_SCHEMA}
      ${TEMPORAL_SCHEMA}
      ${NETWORK_SCHEMA}
      ${CREATION_SCHEMA}
      ${MATERIAL_SCHEMA}
      ${BILLING_SCHEMA}
      ${RECEIVED_SUBMISSIONS_SCHEMA}
      ${CAPACITY_CHANNEL_SCHEMA}
      ${RECONCILIATION_SCHEMA}
      ${IMAGE_TASK_SCHEMA}
      ${IMAGE_CAPACITY_SCHEMA}
      ${COVER_SCHEMA}
      ${PLANNING_COVERAGE_SCHEMA}
      ${BOOK_REVIEW_SCHEMA}
      ${BOOK_REVIEW_CAPACITY_SCHEMA}
      ${BOOK_COMPLETION_SCHEMA}
      ${BOOK_INTENT_SCHEMA}
      ${MATERIAL_UPDATE_TASK_SCHEMA}
      ${MATERIAL_APPLICATION_SCHEMA}
      ${MATERIAL_APPLICATION_PLAN_SCHEMA}
      ${MATERIAL_APPLICATION_ADOPTION_SCHEMA}
      ${MATERIAL_UPDATE_CAPACITY_SCHEMA}
      ${STRUCTURE_PLAN_SCHEMA}
      PRAGMA user_version=50;
    `);
      initializeStructureRevisionSchema(this.#db);
      this.#db.exec(STRUCTURE_WRITING_SCHEMA);
      migrateBookReviewExecution(this.#db);
      migrateBookReader(this.#db);
      migrateBookReviewSynthesis(this.#db);
      this.#db.exec(BOOK_REPAIR_WORK_SCHEMA);
      migrateBookRepairWorkExecution(this.#db);
      if (version < 18 && !this.#db.prepare('PRAGMA table_info(material_reads)').all().some(row => row.name === 'request_anchor'))
        this.#db.exec('ALTER TABLE material_reads ADD COLUMN request_anchor TEXT;');
      if (version < 8) this.#narrative.migrateSourceMode();
      if (version < 13) migrateLegacyCreationJobs(this.#db);
      if (version < 14) this.#billing.migrateLegacy();
      if (version < 4) this.#narrative.migrateLegacy();
      if (version < 5) {
        // Old accepted rows were immutable in schema 4. Pin their winning reports now;
        // a missing legacy extraction remains explicitly unknown rather than invented.
        for (const row of this.#db.prepare('SELECT project_id,candidate_id FROM chapter_versions WHERE report_ids IS NULL').all()) {
          const reports = this.getChecks(String(row.project_id), String(row.candidate_id));
          const delta = reports.find(report => report.kind === 'state' && report.status === 'pass')?.proposedDelta;
          this.#db.prepare('UPDATE chapter_versions SET delta=?,report_ids=? WHERE candidate_id=?').run(delta ? json(delta) : null, json(reports.map(report => report.id)), row.candidate_id!);
        }
      }
      if (version < 6) this.#extensions.migrateLegacy();
      if (version < 7) {
        // Schemas 1–3 had no narrative dependency index. Rebuild only the
        // deterministic acceptance edges; no missing plans or reports are invented.
        for (const row of this.#db.prepare('SELECT c.payload FROM chapter_versions v JOIN candidates c ON c.id=v.candidate_id').iterate()) this.#narrative.acceptCandidate(parse<Candidate>(row.payload));
      }
      this.#capacity = new ProjectCapacityMeter(this.#db, { jobExtensions: (projectId, jobId) => this.#extensions.getJobExtensions(projectId, jobId) });
      this.#capacity.initialize();
      this.#channels = new CapacityChannels(this.#db, this.#capacity);
      this.#channels.initialize();
      this.#reconciliation = new CapacityReconciliation(this.#db, this.#capacity, {
        takeSlot: id => this.#channels!.takeReconciliationSlot(id) || this.#bookReviewChannels!.takeReconciliationSlot(id) || this.#materialUpdateChannels!.takeReconciliationSlot(id) || this.#materialApplicationPlanChannels!.takeReconciliationSlot(id) || this.#structurePlanChannels!.takeReconciliationSlot(id),
        returnSlot: id => { this.#channels!.returnReconciliationSlot(id); this.#bookReviewChannels!.returnReconciliationSlot(id); this.#materialUpdateChannels!.returnReconciliationSlot(id); this.#materialApplicationPlanChannels!.returnReconciliationSlot(id); this.#structurePlanChannels!.returnReconciliationSlot(id); },
      });
      this.#reconciliation.initialize();
      this.#jobControl = new CapacityJobControl(this.#db, this.#capacity);
      this.#jobControl.initialize();
      this.#imageChannels = new ImageCapacityChannels(this.#db, this.#capacity);
      this.#imageChannels.initialize();
      this.#bookReviewChannels = new BookReviewCapacityChannels(this.#db, this.#capacity);
      this.#bookReviewChannels.initialize();
      this.#bookRepairChannels = new BookRepairWorkCapacityChannels(this.#db, this.#capacity);
      this.#bookRepairChannels.initialize();
      this.#bookCompletionControl = new BookCompletionCapacityControl(this.#db, this.#capacity);
      this.#bookCompletionControl.initialize();
      this.#bookIntentControl = new BookIntentCapacityControl(this.#db, this.#capacity);
      this.#bookIntentControl.initialize();
      this.#materialUpdateChannels = new MaterialUpdateCapacityChannels(this.#db, this.#capacity);
      this.#materialUpdateChannels.initialize();
      this.#materialApplicationPlanChannels = new MaterialApplicationPlanCapacityChannels(this.#db, this.#capacity);
      this.#materialApplicationPlanChannels.initialize();
      this.#structurePlanChannels = new StructurePlanCapacityChannels(this.#db, this.#capacity);
      this.#structurePlanChannels.initialize();
      this.#materialApplicationControl = new MaterialApplicationCapacityControl(this.#db, this.#capacity);
      this.#materialApplicationControl.initialize();
      this.#admission = new ProjectCapacityAdmission(this.#db, this.#capacity, this.#channels, this.#jobControl, options.capacityLimits, this.#imageChannels, this.#bookReviewChannels, this.#bookCompletionControl, this.#bookIntentControl, this.#bookRepairChannels, this.#materialUpdateChannels, this.#materialApplicationControl, this.#materialApplicationPlanChannels, this.#structurePlanChannels);
      this.#admission.initialize();
    });
    } catch (error) { this.#capacity?.close(); this.#db.close(); throw error; }
  }

  #transaction<T>(operation: () => T, mode: 'write' | 'read' = 'write', strictCapacity = false): T {
    this.#capacityProjects.clear();
    this.#db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    this.#materialWritingSources = new Map();
    this.#repairReplay = null;
    try {
      const result = withHistoryReplay(this.#db, operation);
      if (mode === 'write' && this.#capacity) {
        this.#flushCapacity();
        this.#admission?.check([...this.#capacityProjects], strictCapacity);
      }
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    } finally { this.#capacityProjects.clear(); this.#materialWritingSources = null; this.#repairReplay = undefined; }
  }
  #flushCapacity(): void {
    this.#bookIntentControl?.flush();
    this.#bookCompletionControl?.flush();
    this.#jobControl?.flush();
    this.#imageChannels?.flush();
    this.#bookReviewChannels?.flush();
    this.#bookRepairChannels?.flush();
    this.#materialUpdateChannels?.flush();
    this.#materialApplicationPlanChannels?.flush();
    this.#structurePlanChannels?.flush();
    this.#materialApplicationControl?.flush();
    for (const id of this.#capacity?.flush().projects ?? []) this.#capacityProjects.add(id);
  }
  #project(row: Row): Project {
    return { id: String(row.id), title: String(row.title), genres: parse<string[]>(row.genres), brief: String(row.brief),
      canonRevision: Number(row.canon_revision), acceptedChapterCount: Number(row.chapter_count),
      policy: parse<QualityPolicy>(row.policy), policyHash: String(row.policy_hash) };
  }
  #job(row: Row): NovelJob {
    const completion = this.#db.prepare("SELECT task_id FROM book_completion_anchors WHERE project_id=? AND kind='write' AND child_id=?").get(row.project_id!, row.id!);
    const revisionRow = this.#db.prepare('SELECT * FROM revision_jobs WHERE job_id=?').get(row.id!);
    const writer = revisionRow ? readStructureRevisionWriterBinding(this.#db, String(row.project_id), String(row.id)) : null;
    const revision: RevisionScope | null = revisionRow ? {
      ...(String(revisionRow.instruction).startsWith(selectionPrefix) ? { selection: true } : {}),
      targetChapter: Number(revisionRow.target_chapter), originalChapterCount: Number(revisionRow.original_chapter_count),
      expectedOfficialCanonRevision: Number(revisionRow.expected_canon_revision), expectedPolicyHash: String(revisionRow.expected_policy_hash),
      expectedPlanRevision: revisionRow.expected_plan_revision === null ? null : Number(revisionRow.expected_plan_revision),
      workingCanonRevision: Number(revisionRow.working_canon_revision), status: revisionRow.status as RevisionScope['status'],
      ...(writer ? { structure: { preparationId: writer.preparationId, manifestHash: writer.manifestHash,
        finalChapterCount: Number(row.start_chapter) + Number(row.target_chapters) - 1, initialPlanRevision: writer.initialPlanRef.revision } } : {}),
    } : null;
    return { id: String(row.id), projectId: String(row.project_id), status: row.status as NovelJob['status'], phase: row.phase as NovelJob['phase'],
      ...(completion ? { bookCompletionTaskId: String(completion.task_id) } : {}),
      kind: revision ? 'revision' : this.#manuscript.isImportJob(String(row.id)) ? 'import' : 'append', revision,
      planningMode: this.#narrative.getJobPlan(String(row.project_id), String(row.id)).mode,
      startChapter: Number(row.start_chapter), targetChapters: Number(row.target_chapters), completedChapters: Number(row.completed_chapters),
      candidateId: row.candidate_id === null ? null : String(row.candidate_id), reason: row.reason === null ? null : String(row.reason),
      leaseToken: row.lease_token === null ? null : String(row.lease_token), leaseUntil: row.lease_until === null ? null : Number(row.lease_until), fence: Number(row.fence) };
  }
  #event(projectId: string, jobId: string, type: string, data: Record<string, unknown> = {}): void {
    this.#db.prepare('INSERT INTO events(project_id,job_id,type,data,created_at) VALUES (?,?,?,?,?)').run(projectId, jobId, type, json(data), this.#now());
  }
  #assertLease(lease: Lease, checkRevisionBasis = true): NovelJob {
    if (checkRevisionBasis) assertBookCompletionChild(this.#db, lease.projectId, 'write', lease.jobId);
    if (checkRevisionBasis) assertMaterialApplicationChild(this.#db, lease.projectId, 'write', lease.jobId);
    if (checkRevisionBasis) assertStructurePlanChild(this.#db, lease.projectId, lease.jobId);
    this.#backup.assertAvailable(lease.projectId);
    const job = this.getJob(lease.projectId, lease.jobId);
    if (job.status !== 'running' || job.leaseToken !== lease.token || job.fence !== lease.fence || job.leaseUntil === null || job.leaseUntil <= this.#now()) {
      fail('LEASE_LOST', 'This worker no longer owns the job.');
    }
    if (checkRevisionBasis) this.#assertRevisionBasis(job);
    return job;
  }
  #assertChapterLease(lease: Lease): NovelJob {
    const job = this.#assertLease(lease);
    if (job.phase === 'intent') fail('INVALID_PHASE', 'The published batch is awaiting a writing intent; chapter tools cannot change its sources.');
    return job;
  }
  #duration(ms: number): void {
    if (!Number.isSafeInteger(ms) || ms < 10 || ms > 3_600_000) fail('INVALID_LEASE', 'Lease duration must be 10..3600000 ms.');
  }
  getProject(projectId: string): Project {
    const row = this.#db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
    if (!row) fail('PROJECT_NOT_FOUND', 'The novel project does not exist.');
    return this.#project(row);
  }
  listProjects(): Project[] { return this.#db.prepare('SELECT * FROM projects ORDER BY rowid').all().map(row => this.#project(row)); }
  createProject(input: { title: string; brief: string; genres: string[]; policy?: QualityPolicy }): Project {
    if (!validText(input.title, 200) || !validText(input.brief, 100_000) || !Array.isArray(input.genres) || !input.genres.length ||
      input.genres.some(g => !validText(g, 100)) || new Set(input.genres).size !== input.genres.length) fail('INVALID_PROJECT', 'Provide a title, brief and distinct genres.');
    const policy = structuredClone(input.policy ?? DEFAULT_POLICY);
    validatePolicy(policy);
    return this.#transaction(() => {
      const id = randomUUID();
      this.#db.prepare('INSERT INTO projects(id,title,genres,brief,policy,policy_hash) VALUES (?,?,?,?,?,?)').run(id, input.title.trim(), json(input.genres), input.brief, json(policy), hashPolicy(policy));
      this.#db.prepare('INSERT INTO snapshots(project_id,revision,entries) VALUES (?,0,?)').run(id, '[]');
      this.#db.prepare('INSERT INTO policy_versions VALUES (?,?,?)').run(id, hashPolicy(policy), json(policy));
      return this.getProject(id);
    });
  }
  updatePolicy(projectId: string, policy: QualityPolicy): Project {
    validatePolicy(policy);
    return this.#transaction(() => {
      this.#backup.assertAvailable(projectId);
      this.#db.prepare('INSERT OR IGNORE INTO policy_versions VALUES (?,?,?)').run(projectId, hashPolicy(policy), json(policy));
      this.#db.prepare('UPDATE projects SET policy=?,policy_hash=? WHERE id=?').run(json(policy), hashPolicy(policy), projectId);
      return this.getProject(projectId);
    });
  }
  getCanon(projectId: string): CanonSnapshot {
    // Join head and snapshot in a single statement: readers cannot mix two commits.
    const row = this.#db.prepare('SELECT p.canon_revision AS revision,s.entries FROM projects p JOIN snapshots s ON s.project_id=p.id AND s.revision=p.canon_revision WHERE p.id=?').get(projectId);
    if (!row) fail('PROJECT_NOT_FOUND', 'The novel project does not exist.');
    return { revision: Number(row.revision), entries: parse<CanonSnapshot['entries']>(row.entries) };
  }
  getRunSnapshot(projectId: string, jobId: string, options: { acceptedLimit?: number } = {}): RunSnapshot {
    if (options.acceptedLimit !== undefined && (!Number.isSafeInteger(options.acceptedLimit) || options.acceptedLimit < 0)) fail('INVALID_INPUT', 'Accepted chapter limit must be a nonnegative integer.');
    return this.#transaction(() => this.#runSnapshot(projectId, jobId, options.acceptedLimit, true), 'read');
  }
  captureReadingSnapshot(projectId: string, options: ReadingSnapshotOptions): ReadingSnapshot {
    validateReadingSnapshotOptions(options);
    return this.#transaction(() => collectReadingSnapshot(this.#readingSnapshotReader(projectId), options, this.#now()), 'read');
  }
  captureBookReadingManifest(projectId: string, limits?: BookReadingLimits): BookReadingManifest {
    return this.#transaction(() => {
      const project = this.getProject(projectId); this.#readHook?.();
      return captureBookReadingManifest(this.#db, project, limits);
    }, 'read');
  }
  createBookReviewTask(projectId: string, input: CreateBookReviewTask) { return this.#transaction(() => this.#bookReview.create(projectId, input)); }
  getBookReviewTask(projectId: string, taskId: string) { return this.#transaction(() => this.#bookReview.get(projectId, taskId), 'read'); }
  listBookReviewTasks(projectId: string, query?: BookReviewPageQuery) { return this.#transaction(() => { this.getProject(projectId); return this.#bookReview.list(projectId, query); }, 'read'); }
  claimBookReviewTask(projectId: string, taskId: string, leaseMs?: number, expected?: { fence: number; restorationGeneration: number }): BookReviewLease {
    const result = this.#transaction(() => this.#bookReview.claim(projectId, taskId, leaseMs, expected));
    if (!result) fail('BOOK_REVIEW_SOURCE_CHANGED', 'The manuscript or its frozen writing intent changed. Start a new review.'); return result;
  }
  heartbeatBookReviewTask(lease: BookReviewLease, leaseMs?: number): void {
    if (!this.#transaction(() => this.#bookReview.heartbeat(lease, leaseMs))) fail('BOOK_REVIEW_SOURCE_CHANGED', 'The review sources changed.');
  }
  pauseBookReviewTask(projectId: string, taskId: string, reason = 'user-paused') { return this.#transaction(() => this.#bookReview.stop(projectId, taskId, 'paused', reason)); }
  cancelBookReviewTask(projectId: string, taskId: string) { return this.#transaction(() => this.#bookReview.stop(projectId, taskId, 'cancelled', 'user-cancelled')); }
  resumeBookReviewTask(projectId: string, taskId: string) { return this.#transaction(() => this.#bookReview.resume(projectId, taskId)); }
  listBookReviewUnits(projectId: string, taskId: string, query?: BookReviewPageQuery) { return this.#transaction(() => this.#bookReview.units(projectId, taskId, query), 'read'); }
  listBookReviewSources(projectId: string, taskId: string, query?: BookReviewPageQuery) { return this.#transaction(() => this.#bookReview.sources(projectId, taskId, query), 'read'); }
  readBookReviewInventory(projectId: string, taskId: string, query: ClosureInventoryPageRequest) { return this.#transaction(() => this.#bookReview.inventory(projectId, taskId, query), 'read'); }
  retrieveBookReviewUnit(lease: BookReviewLease, input: { callId: string; unitId: string }) {
    const result = this.#transaction(() => this.#bookReview.retrieve(lease, input));
    if (!result) fail('BOOK_REVIEW_SOURCE_CHANGED', 'The review sources changed.'); return result;
  }
  getBookReviewRead(projectId: string, taskId: string, readId: string) { return this.#transaction(() => this.#bookReview.read(projectId, taskId, readId), 'read'); }
  rereadBookReviewEvidence(lease: BookReviewLease, ranges: BookReviewEvidenceRange[]) { return this.#transaction(() => this.#bookReview.evidence(lease, ranges), 'read'); }
  searchBookReviewEvidence(lease: BookReviewLease, query: BookReviewEvidenceQuery) { return this.#transaction(() => this.#bookReview.searchEvidence(lease, query), 'read'); }
  rereadBookReaderEvidence(lease: BookReviewLease, input: Parameters<BookReviewStoreApi['rereadBookReaderEvidence']>[1]) { return this.#transaction(() => this.#bookReview.readerEvidence(lease, input), 'read'); }
  searchBookReaderEvidence(lease: BookReviewLease, input: Parameters<BookReviewStoreApi['searchBookReaderEvidence']>[1]) { return this.#transaction(() => this.#bookReview.searchReaderEvidence(lease, input), 'read'); }
  listBookReviewEvents(projectId: string, taskId: string, query?: BookReviewPageQuery) { return this.#transaction(() => this.#bookReview.events(projectId, taskId, query), 'read'); }
  configureBookReviewExecution(projectId: string, taskId: string, input: Parameters<BookReviewExecutionStoreApi['configureBookReviewExecution']>[2]) { return this.#transaction(() => this.#bookExecution.configure(projectId, taskId, input)); }
  pauseBookReviewLease(lease: BookReviewLease, reason: string) { return this.#transaction(() => this.#bookExecution.pause(lease, reason)); }
  pauseQueuedBookReviewTask(projectId: string, taskId: string, expectedFence: number, restorationGeneration: number, reason: string) { return this.#transaction(() => this.#bookExecution.pauseQueued(projectId, taskId, expectedFence, restorationGeneration, reason)); }
  getBookReviewRuntime(projectId: string, taskId: string) { return this.#transaction(() => this.#bookExecution.runtime(projectId, taskId), 'read'); }
  prepareBookReviewLeaf(lease: BookReviewLease, readId: string) { return this.#transaction(() => this.#bookExecution.leaf(lease, readId), 'read'); }
  prepareBookReader(lease: BookReviewLease, readId: string) { return this.#transaction(() => {
    const leaf = this.#bookExecution.leaf(lease, readId);
    if (this.#bookExecution.recoverable(lease, { unitId: leaf.unit.id }))
      fail('BOOK_REVIEW_ADOPTION_REQUIRED', 'Adopt the original paid leaf before starting reader navigation.');
    return this.#bookReader.prepare(lease, readId);
  }); }
  getBookReaderInput(lease: BookReviewLease, scopeId: string) { return this.#transaction(() => this.#bookReader.input(lease, scopeId), 'read'); }
  beginBookReaderRequest(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookReaderRequest']>[1]) { return this.#transaction(() => this.#bookExecution.beginReader(lease, input)); }
  saveBookReaderResult(lease: BookReviewLease, requestId: string, submission: Parameters<BookReviewExecutionStoreApi['saveBookReaderResult']>[2]) { return this.#transaction(() => this.#bookReader.adopt(lease, requestId, submission)); }
  beginBookReviewRequest(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookReviewRequest']>[1]) { return this.#transaction(() => this.#bookExecution.begin(lease, input)); }
  getBookReviewRecoverableResult(lease: BookReviewLease, target: Parameters<BookReviewExecutionStoreApi['getBookReviewRecoverableResult']>[1]) { return this.#transaction(() => this.#bookExecution.recoverable(lease, target), 'read'); }
  adoptRecoveredBookReviewResult(lease: BookReviewLease, target: Parameters<BookReviewExecutionStoreApi['adoptRecoveredBookReviewResult']>[1]) {
    return this.#transaction(() => this.#bookExecution.adoptRecovered(lease, target, (result, permit) => {
      if (result.kind === 'reader') this.#bookReader.adopt(lease, result.requestId, result.submission, permit);
      else if (result.kind === 'leaf') this.#bookExecution.save(lease, result.requestId, result.submission, permit);
      else if (result.kind === 'issue') this.#bookIssues.adopt(lease, result.requestId, result.submission, permit);
      else if (result.kind === 'source') this.#bookSources.adopt(lease, result.requestId, result.submission, permit);
      else if (result.kind === 'aggregate') this.#bookAggregate.adopt(lease, result.requestId, result.submission, permit);
      else this.#bookRepairPlanning.adopt(lease, result.requestId, result.submission, permit);
    }));
  }
  beginBookIssueReviewRequest(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookIssueReviewRequest']>[1]) { return this.#transaction(() => this.#bookExecution.beginModel(lease, input)); }
  beginBookSourceReviewRequest(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookSourceReviewRequest']>[1]) { return this.#transaction(() => this.#bookExecution.beginSource(lease, input)); }
  beginBookAggregateReviewRequest(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookAggregateReviewRequest']>[1]) { return this.#transaction(() => this.#bookExecution.beginAggregate(lease, input)); }
  beginBookRepairPlanningRequest(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookRepairPlanningRequest']>[1]) { return this.#transaction(() => this.#bookExecution.beginRepairPlanning(lease, input)); }
  recordBookReviewDelivery(ticket: BookReviewRequestTicket, capability: PreparedBookReviewDelivery) { this.#transaction(() => this.#bookExecution.delivery(ticket, capability)); }
  recordReceivedBookReviewOutput(ticket: BookReviewRequestTicket, raw: BookReviewRawOutput) { return this.#transaction(() => this.#bookExecution.received(ticket, raw)); }
  observeBookReviewRequest(ticket: BookReviewRequestTicket, observation: BillingObservationInput) { this.#transaction(() => this.#bookExecution.observe(ticket, observation)); }
  settleBookReviewRequest(ticket: BookReviewRequestTicket, outcome: ModelRequestOutcome) { this.#transaction(() => this.#bookExecution.settle(ticket, outcome)); }
  closeBookReviewRequest(ticket: BookReviewRequestTicket) { this.#transaction(() => this.#bookExecution.close(ticket)); }
  saveBookReviewAssessment(lease: BookReviewLease, requestId: string, assessment: BookReviewLeafAssessment) { return this.#transaction(() => this.#bookExecution.save(lease, requestId, assessment)); }
  getBookReviewRequest(projectId: string, requestId: string) { return this.#transaction(() => this.#bookExecution.request(projectId, requestId), 'read'); }
  listBookReviewRequests(projectId: string, taskId: string, query?: BookReviewPageQuery) { return this.#transaction(() => this.#bookExecution.requests(projectId, taskId, query), 'read'); }
  getReceivedBookReviewOutput(projectId: string, requestId: string) { return this.#transaction(() => this.#bookExecution.receivedOutput(projectId, requestId), 'read'); }
  getBookReviewAssessment(projectId: string, assessmentId: string) { return this.#transaction(() => this.#bookExecution.assessment(projectId, assessmentId), 'read'); }
  listBookReviewAssessments(projectId: string, taskId: string, query?: BookReviewPageQuery) { return this.#transaction(() => this.#bookExecution.assessments(projectId, taskId, query), 'read'); }
  getBookReviewExecutionProgress(projectId: string, taskId: string) { return this.#transaction(() => this.#bookExecution.progress(projectId, taskId), 'read'); }
  beginBookReviewSynthesis(lease: BookReviewLease) { return this.#transaction(() => this.#bookSynthesis.begin(lease)); }
  prepareNextBookIssueReview(lease: BookReviewLease, runId: string) { return this.#transaction(() => this.#bookIssues.prepare(lease, runId)); }
  saveBookIssueReview(lease: BookReviewLease, requestId: string, submission: BookIssueReviewSubmission) { return this.#transaction(() => this.#bookIssues.adopt(lease, requestId, submission)); }
  getBookIssueReviewProgress(projectId: string, runId: string) { return this.#transaction(() => this.#bookIssues.progress(projectId, runId), 'read'); }
  prepareNextBookSourceReview(lease: BookReviewLease, runId: string) { return this.#transaction(() => this.#bookSources.prepare(lease, runId)); }
  registerNextBookSourceCandidates(lease: BookReviewLease, runId: string) { return this.#transaction(() => this.#bookSources.registerNext(lease, runId)); }
  saveBookSourceReview(lease: BookReviewLease, requestId: string, submission: BookSourceReviewSubmission) { return this.#transaction(() => this.#bookSources.adopt(lease, requestId, submission)); }
  getBookSourceReviewProgress(projectId: string, runId: string) { return this.#transaction(() => this.#bookSources.progress(projectId, runId), 'read'); }
  prepareNextBookAggregateReview(lease: BookReviewLease, runId: string) { return this.#transaction(() => this.#bookAggregate.prepare(lease, runId)); }
  saveBookAggregateReview(lease: BookReviewLease, requestId: string, submission: BookAggregateReviewSubmission) { return this.#transaction(() => this.#bookAggregate.adopt(lease, requestId, submission)); }
  getBookAggregateReviewProgress(projectId: string, runId: string) { return this.#transaction(() => this.#bookAggregate.progress(projectId, runId), 'read'); }
  prepareNextBookRepairPlanning(lease: BookReviewLease, runId: string) { return this.#transaction(() => this.#bookRepairPlanning.prepare(lease, runId)); }
  saveBookRepairPlanning(lease: BookReviewLease, requestId: string, submission: BookRepairPlanningSubmission) { return this.#transaction(() => this.#bookRepairPlanning.adopt(lease, requestId, submission)); }
  getBookRepairPlanningProgress(projectId: string, runId: string) { return this.#transaction(() => this.#bookRepairPlanning.progress(projectId, runId), 'read'); }
  #repairTargetViews() { return new BookRepairTargetViews(this.#db, this.#bookAggregate, this.#bookRepairWork); }
  listBookRepairTargets(projectId: string, owner: BookRepairTargetViewOwner, query?: BookRepairTargetViewQuery) {
    return this.#transaction(() => this.#repairTargetViews().list(projectId, owner, query), 'read');
  }
  getBookRepairTarget(projectId: string, owner: BookRepairTargetViewOwner, index: number, binding: BookRepairTargetViewBinding) {
    return this.#transaction(() => this.#repairTargetViews().detail(projectId, owner, index, binding), 'read');
  }
  readBookRepairTargetField(projectId: string, owner: BookRepairTargetViewOwner, index: number, query: BookRepairTargetFieldQuery) {
    return this.#transaction(() => this.#repairTargetViews().field(projectId, owner, index, query), 'read');
  }
  listBookRepairTargetPlanning(projectId: string, owner: BookRepairTargetViewOwner, index: number, query: BookRepairTargetViewQuery & { binding: BookRepairTargetViewBinding }) {
    return this.#transaction(() => this.#repairTargetViews().plans(projectId, owner, index, query), 'read');
  }
  listBookRepairTargetWork(projectId: string, owner: BookRepairTargetViewOwner, index: number, query: BookRepairTargetViewQuery & { binding: BookRepairTargetViewBinding }) {
    return this.#transaction(() => this.#repairTargetViews().works(projectId, owner, index, query), 'read');
  }
  createBookCompletion(projectId: string, input: CreateBookCompletion) { return this.#transaction(() => this.#bookCompletion.create(projectId, input)); }
  getBookCompletion(projectId: string, taskId: string) { return this.#transaction(() => this.#bookCompletion.get(projectId, taskId), 'read'); }
  listBookCompletions(projectId: string) { return this.#transaction(() => this.#bookCompletion.list(projectId), 'read'); }
  advanceBookCompletion(projectId: string, taskId: string, expected: BookCompletionExpectation) { return this.#transaction(() => this.#bookCompletion.advance(projectId, taskId, expected)); }
  #stopCompletionChild(projectId: string, taskId: string, cancel: boolean) {
    const step = this.#bookCompletion.get(projectId, taskId).step; if (!step) return;
    if (step.kind === 'review') {
      const child = this.#bookReview.get(projectId, step.childId);
      if (!['cancelled', 'stale'].includes(child.status)) this.#bookReview.stop(projectId, child.id, cancel ? 'cancelled' : 'paused', 'book-completion-stopped');
    } else if (step.kind === 'write') {
      const child = this.getJob(projectId, step.childId);
      if (!['completed', 'cancelled'].includes(child.status)) this.#stop(projectId, child.id, cancel ? 'cancelled' : 'paused', 'book-completion-stopped');
    }
  }
  pauseBookCompletion(projectId: string, taskId: string, reason = 'user-paused', expected?: BookCompletionExpectation) { return this.#transaction(() => {
    const task = this.#bookCompletion.pause(projectId, taskId, reason, expected);
    if (task.status === 'paused') this.#stopCompletionChild(projectId, taskId, false); return task;
  }); }
  cancelBookCompletion(projectId: string, taskId: string) { return this.#transaction(() => {
    const task = this.#bookCompletion.cancel(projectId, taskId);
    if (task.status === 'cancelled') this.#stopCompletionChild(projectId, taskId, true); return task;
  }); }
  resumeBookCompletion(projectId: string, taskId: string) { return this.#transaction(() => {
    const task = this.#bookCompletion.get(projectId, taskId), step = task.step;
    if (task.status === 'paused' && step?.kind === 'write' && step.payload.purpose === 'initial-write'
      && this.#creation.job(projectId, step.childId).state?.status === 'blocked')
      fail('CREATION_RESTART_REQUIRED', 'The initial design exhausted its attempts. Explicitly prepare a new round under the same parent budget.');
    return this.#bookCompletion.resume(projectId, taskId);
  }); }
  getBookCompletionLocalPublicationReady(projectId: string, taskId: string): boolean {
    return this.#transaction(() => this.#bookCompletion.localPublicationReady(projectId, taskId), 'read');
  }
  getBookCompletionCreationRestart(projectId: string, taskId: string): BookCompletionCreationRestartView | null {
    return this.#transaction(() => {
      const target = this.#bookCompletion.creationRestartTarget(projectId, taskId);
      if (!target) return null;
      const restart = this.#creationRestartView(projectId, target.step.childId, taskId);
      if (!restart) return null;
      if (this.#bookCompletion.get(projectId, taskId).usage.pendingRequests > 0) {
        restart.allowed = false; restart.reason = '成书任务仍有请求尚未结算，请稍后刷新。';
      }
      return { expected: target.expected, restart };
    }, 'read');
  }
  restartBookCompletionCreation(projectId: string, taskId: string, input: BookCompletionCreationRestartInput): BookCompletionCreationRestartResult {
    if (!input || Object.keys(input).sort().join() !== 'expected,restart' || !input.expected
      || Object.keys(input.expected).sort().join() !== 'fence,generation,jobId,stepHash,stepId'
      || ![input.expected.fence,input.expected.generation].every(n => Number.isSafeInteger(n) && n >= 0)
      || !validText(input.expected.stepId, 200) || !validText(input.expected.jobId, 200)
      || typeof input.expected.stepHash !== 'string' || !/^[a-f0-9]{64}$/u.test(input.expected.stepHash))
      fail('INVALID_CREATION_RESTART', 'Choose the exact initial writing step and parent ownership.');
    this.#validateCreationRestartInput(input.restart);
    return this.#transaction(() => {
      this.#backup.assertAvailable(projectId);
      const task = this.#bookCompletion.get(projectId, taskId), expected = input.expected;
      if (task.generation !== expected.generation || this.getRestorationState(projectId).generation !== expected.generation
        || input.restart.expected.generation !== expected.generation)
        fail('BOOK_COMPLETION_RESTORED', 'The restoration generation changed.');
      const prior = this.#bookCompletion.creationRestartRecord(projectId, taskId, input.restart.requestId);
      if (prior) {
        if (hashNarrativeValue(prior.expected) !== hashNarrativeValue(expected))
          fail('CREATION_RESTART_CONFLICT', 'This restart identifier belongs to another parent expectation.');
        const result = this.#restartCreation(projectId, expected.jobId, input.restart, taskId);
        if (!result.replayed) fail('CREATION_RESTART_CONFLICT', 'The parent restart is missing its original design round.');
        return { task, ...result };
      }
      const target = this.#bookCompletion.creationRestartTarget(projectId, taskId, expected);
      if (!target) fail('CREATION_RESTART_UNAVAILABLE', 'Only the original initial writing task can restart its opening design.');
      if (task.usage.pendingRequests > 0) fail('BOOK_COMPLETION_SETTLEMENT_PENDING', 'Wait for the parent requests to finish accounting.');
      const result = this.#restartCreation(projectId, expected.jobId, input.restart, taskId);
      if (result.replayed) fail('CREATION_RESTART_CONFLICT', 'This design round has no matching parent authorization.');
      const state = result.creation.state!;
      const saved = this.#bookCompletion.recordCreationRestart(projectId, taskId, expected, input.restart.requestId, { revision: state.revision, hash: state.hash });
      return { task: saved, ...result };
    });
  }
  #retryExpectation(expected: BookCompletionVerificationRetry): BookRepairVerifyRetryExpectation {
    const fields = ['fence', 'generation', 'stepId', 'jobId', 'previousPassId', 'previousPassHash', 'previousResultSetHash', 'currentCandidateId', 'textHash'];
    if (!expected || typeof expected !== 'object' || Object.keys(expected).length !== fields.length || fields.some(key => !Object.hasOwn(expected, key))
      || !Number.isSafeInteger(expected.fence) || expected.fence < 0 || !Number.isSafeInteger(expected.generation) || expected.generation < 0
      || !validText(expected.stepId, 200) || !validText(expected.jobId, 200)) fail('BOOK_REPAIR_WORK_RETRY_CHANGED', 'Choose the current saved verification attempt.');
    return { previousPassId: expected.previousPassId, previousPassHash: expected.previousPassHash,
      previousResultSetHash: expected.previousResultSetHash, currentCandidateId: expected.currentCandidateId, textHash: expected.textHash };
  }
  #findCompletionRetry(projectId: string, taskId: string, expected: BookCompletionVerificationRetry) {
    const selection = this.#retryExpectation(expected), task = this.#bookCompletion.get(projectId, taskId);
    if (task.generation !== expected.generation) fail('BOOK_COMPLETION_RESTORED', 'The restoration generation changed.');
    const step = this.#db.prepare("SELECT child_id FROM book_completion_steps WHERE id=? AND project_id=? AND task_id=? AND kind='write'")
      .get(expected.stepId, projectId, taskId);
    if (!step || step.child_id !== expected.jobId) fail('BOOK_REPAIR_WORK_RETRY_CHANGED', 'The selected writer is not part of this parent task.');
    return this.#bookRepairWork.findVerifyRetry(projectId, expected.jobId, selection) ? task : null;
  }
  findBookCompletionVerificationRetry(projectId: string, taskId: string, expected: BookCompletionVerificationRetry) {
    return this.#transaction(() => this.#findCompletionRetry(projectId, taskId, expected), 'read');
  }
  #verificationRetryState(projectId: string, taskId: string): BookCompletionVerificationRetryState | null {
    const task = this.#bookCompletion.get(projectId, taskId), step = task.step;
    if (task.status !== 'paused' || !step || step.kind !== 'write'
      || !['book-completion-repair-v2', 'book-completion-repair-v3'].includes(step.payload.repair?.version ?? '')) return null;
    const job = this.getJob(projectId, step.childId);
    if (!['paused', 'blocked'].includes(job.status) || job.phase !== 'check' || !job.candidateId) return null;
    const chapter = job.startChapter + job.completedChapters, pass = this.#bookRepairWork.latest(projectId, job.id, chapter, 'verify');
    if (!pass || pass.start.currentCandidateId !== job.candidateId) return null;
    const progress = this.#bookRepairWork.progress(projectId, pass.id);
    if (!progress.complete || progress.status !== 'unavailable' || !progress.resultSetHash) return null;
    const budget = task.settings.budget, usage = task.usage, recovery = this.#backup.getJobRecovery(projectId, job.id);
    const reason = !task.current ? '稿本或设定已经变化，请先检查任务依据。'
      : recovery?.needsConfiguration ? '恢复后需先重新连接原模型与工具。'
      : pass.attempt >= BOOK_REPAIR_VERIFY_RETRY_LIMIT ? '这份候选稿的两次额外核验已用完。'
      : usage.pendingRequests > 0 ? '已有请求仍在结算，请稍后刷新。'
      : usage.totalRequests >= budget.maxRequests ? '整书任务的总请求预算已耗尽。'
      : budget.maxTotalTokens !== undefined && usage.knownInputTokens + usage.knownOutputTokens >= budget.maxTotalTokens ? '整书任务的 token 预算已耗尽。'
      : budget.unknownUsagePolicy === 'stop' && usage.unknownRequests > 0 ? '已有请求用量未知，需要先处理费用记录。' : null;
    return { available: reason === null, reason, chapter, candidateId: job.candidateId, attempt: pass.attempt, maxRetries: BOOK_REPAIR_VERIFY_RETRY_LIMIT,
      expected: { fence: task.fence, generation: task.generation, stepId: step.id, jobId: job.id,
        previousPassId: pass.id, previousPassHash: pass.hash, previousResultSetHash: progress.resultSetHash,
        currentCandidateId: job.candidateId, textHash: pass.start.initialScratch.textHash } };
  }
  getBookCompletionVerificationRetry(projectId: string, taskId: string) {
    return this.#transaction(() => this.#verificationRetryState(projectId, taskId), 'read');
  }
  retryBookCompletionVerification(projectId: string, taskId: string, expected: BookCompletionVerificationRetry) {
    return this.#transaction(() => {
      const old = this.#findCompletionRetry(projectId, taskId, expected); if (old) return old;
      const current = this.#verificationRetryState(projectId, taskId);
      if (!current || hashNarrativeValue(current.expected) !== hashNarrativeValue(expected)) fail('BOOK_REPAIR_WORK_RETRY_CHANGED', 'Refresh the current verification before retrying.');
      if (!current.available) fail('BOOK_REPAIR_WORK_RETRY_NOT_AVAILABLE', current.reason!);
      const jobId = expected.jobId;
      if (this.#db.prepare('SELECT 1 FROM model_requests WHERE job_id=? AND outcome IS NULL').get(jobId)
        || this.#db.prepare('SELECT 1 FROM book_repair_work_request_authorities WHERE job_id=? AND closed_at IS NULL').get(jobId))
        fail('BOOK_COMPLETION_SETTLEMENT_PENDING', 'Wait for the previous request to finish accounting.');
      for (const table of ['capacity_model_channels', 'capacity_output_channels']) {
        if (this.#db.prepare(`SELECT 1 FROM ${table} c JOIN model_requests r ON r.id=c.request_id WHERE r.job_id=? AND c.closed_at IS NULL`).get(jobId))
          fail('BOOK_COMPLETION_SETTLEMENT_PENDING', 'Wait for the previous model transport to close.');
      }
      if (this.#db.prepare('SELECT 1 FROM capacity_extension_channels c JOIN extension_calls r ON r.id=c.call_id WHERE r.job_id=?').get(jobId))
        fail('BOOK_COMPLETION_SETTLEMENT_PENDING', 'Wait for the previous tools to close.');
      // Preparation uses a genuine fenced claim within this same transaction.
      // It grants no model traffic; the ordinary runner claims fresh ownership.
      this.#bookCompletion.resume(projectId, taskId);
      this.#db.prepare("UPDATE jobs SET status='queued',reason=NULL WHERE id=?").run(jobId);
      this.#event(projectId, jobId, 'job.resumed');
      const lease = this.#claimJob(projectId, jobId, 30000);
      this.#bookRepairWork.retryVerify(lease, this.#retryExpectation(expected));
      this.#stop(projectId, jobId, 'paused', 'book-repair-verification-retry-prepared');
      return this.#bookCompletion.get(projectId, taskId);
    });
  }
  // Completion and planning both need the same historical final review. Only
  // reuse a successful replay inside this store operation, before any writes.
  // Current leases, repair steps and planning evidence are checked separately.
  #repairSource(projectId: string, runId: string) {
    const cached = this.#repairReplay;
    if (cached === undefined || !this.#db.isTransaction) return this.#bookAggregate.repairSource(projectId, runId);
    const changes = Number(this.#db.prepare('SELECT total_changes() AS n').get()!.n);
    if (cached && cached.projectId === projectId && cached.runId === runId && cached.changes === changes)
      return structuredClone(cached.source);
    const source = this.#bookAggregate.repairSource(projectId, runId);
    this.#repairReplay = { projectId, runId, changes, source: structuredClone(source) };
    return source;
  }
  getJobRepairContext(projectId: string, jobId: string) { return this.#transaction(() => this.#bookCompletion.repair(projectId, jobId), 'read'); }
  getBookCompletionLatestRepair(projectId: string, taskId: string) { return this.#transaction(() => {
    this.#bookCompletion.get(projectId, taskId);
    const row = this.#db.prepare("SELECT child_id,kind FROM book_completion_steps WHERE project_id=? AND task_id=? AND kind IN ('write','publication') AND json_type(payload,'$.repair')='object' ORDER BY ordinal DESC LIMIT 1").get(projectId, taskId);
    return row ? this.#bookCompletion.repair(projectId, String(row.child_id), row.kind as 'write' | 'publication') : null;
  }, 'read'); }
  getBookRepairWritingContext(lease: Lease) { return this.#transaction(() => {
    this.#assertLease(lease);
    return this.#materialRepairContext(lease.projectId, lease.jobId)?.parent
      ?? this.#bookCompletion.repair(lease.projectId, lease.jobId);
  }, 'read'); }
  #materialRepairContext(projectId: string, jobId: string, chapter?: BookRepairWorkChapterBinding) {
    return getMaterialApplicationRepairContext(this.#db, projectId, jobId, chapter, (db, pid, jid) => {
      if (!db.isTransaction || !this.#materialWritingSources) fail('MATERIAL_APPLICATION_TRANSACTION_REQUIRED', 'Material sources require the current transaction snapshot.');
      const row = db.prepare("SELECT application_id FROM material_application_adoptions WHERE project_id=? AND json_extract(payload,'$.writerJobId')=?").get(pid, jid);
      const adoption = row ? readMaterialApplicationAdoption(db, pid, String(row.application_id)) : null;
      if (!adoption || adoption.writerJobId !== jid) fail('MATERIAL_APPLICATION_WRITER_NOT_FOUND', 'The material writer must retain its exact adoption.');
      // Reuse only a fully replayed source in this unchanged SQLite snapshot.
      // Any write invalidates it; live leases and plan bindings remain fresh.
      const changes = Number(db.prepare('SELECT total_changes() AS value').get()!.value), key = json([pid, jid]);
      const previous = this.#materialWritingSources.get(key);
      if (previous?.changes === changes && previous.adoptionHash === adoption.hash) return structuredClone(previous.source);
      // A miss performs the full adoption and paid-source replay below. The
      // compact read above only identifies an already verified snapshot.
      const source = getMaterialApplicationWritingSource(db, pid, jid);
      this.#materialWritingSources.set(key, { changes, adoptionHash: adoption.hash, source: structuredClone(source) });
      return source;
    });
  }
  #requiresPagedRepair(projectId: string, jobId: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM material_application_adoptions WHERE project_id=? AND json_extract(payload,'$.writerJobId')=?").get(projectId, jobId)
      || ['book-completion-repair-v2', 'book-completion-repair-v3'].includes(this.#bookCompletion.repair(projectId, jobId)?.version ?? '');
  }
  #bookRepairStart(lease: Lease, input: StartBookRepairWork): Extract<BookRepairWorkStart, { version: 'book-repair-work-start-v1' }> {
    const job = this.#assertLease(lease), project = this.#runProject(job);
    if (!input || !['apply','verify'].includes(input.stage) || Object.keys(input).some(key => !['stage','initialText','contextId'].includes(key)))
      fail('BOOK_REPAIR_WORK_INVALID', 'Choose an authorized repair operation.');
    const frozenParent = this.#materialRepairContext(lease.projectId, lease.jobId)?.parent
      ?? this.#bookCompletion.repair(lease.projectId, lease.jobId);
    if (frozenParent?.version !== 'book-completion-repair-v2' && frozenParent?.version !== 'book-completion-repair-v3'
      && frozenParent?.version !== 'material-application-repair-v1' && frozenParent?.version !== 'material-application-repair-v2')
      fail('BOOK_REPAIR_WORK_NOT_ALLOWED', 'This writing job has no paged repair plan.');
    const candidate = job.candidateId ? this.getCandidate(lease.projectId, job.candidateId) : null;
    if (input.stage === 'verify' && !candidate) fail('BOOK_REPAIR_WORK_CANDIDATE_REQUIRED', 'Verification needs the actual saved candidate.');
    const revisionPass = input.stage === 'verify' ? candidate!.attempt : candidate ? candidate.attempt + 1 : 0;
    if (revisionPass > project.policy.maxRevisions) fail('REVISION_LIMIT', 'The configured revision limit has been reached.');
    const sourceCandidateId = input.stage === 'verify' ? candidate!.parentId : candidate?.id ?? null;
    const contextId = input.contextId ?? (candidate ? this.#db.prepare('SELECT context_id FROM candidate_contexts WHERE candidate_id=?').get(candidate.id)?.context_id as string | undefined : undefined);
    const context = this.#narrative.assertContext(lease, contextId), plan = this.#narrative.getRunPlan(lease.projectId, lease.jobId);
    const text = input.stage === 'verify' ? candidate!.text : input.initialText;
    if (typeof text !== 'string' || input.stage === 'verify' && input.initialText !== undefined && input.initialText !== text)
      fail('BOOK_REPAIR_WORK_TEXT_CHANGED', 'The operation must bind its exact chapter text.');
    validateCandidateText(text);
    const chapter: BookRepairWorkChapterBinding = { projectId: lease.projectId, jobId: lease.jobId, chapter: job.startChapter + job.completedChapters,
        authorizedRange: { startChapter: job.startChapter, endChapter: job.startChapter + job.targetChapters - 1 },
        baseCanonRevision: project.canonRevision, canonHash: hashNarrativeValue(this.#canonAt(lease.projectId, project.canonRevision)),
        policyHash: project.policyHash, planRevision: plan?.revision ?? null, planHash: plan ? hashNarrativeValue(plan) : null,
        contextId: context?.id ?? null, contextHash: context ? hashNarrativeValue(parse(this.#db.prepare('SELECT payload FROM narrative_contexts WHERE id=?').get(context.id)!.payload)) : null,
        revisionPass, sourceCandidateId };
    const parent = frozenParent.version === 'book-completion-repair-v3'
      ? getBookStructureRepairContext(this.#db, lease.projectId, lease.jobId, frozenParent, chapter).parent : frozenParent;
    return { version: 'book-repair-work-start-v1', parent, chapter, stage: input.stage, initialScratch: { text, textHash: hashText(text) },
      currentCandidateId: input.stage === 'verify' ? candidate!.id : null };
  }
  #assertBookRepairCurrent(lease: Lease, start: BookRepairWorkStart): void {
    const expected = this.#bookRepairStart(lease, { stage: start.stage, initialText: start.initialScratch.text,
      ...(start.chapter.contextId ? { contextId: start.chapter.contextId } : {}) });
    const baseline = bookRepairWorkBaseStart(start);
    if (hashNarrativeValue(expected) !== hashNarrativeValue(baseline)) fail('BOOK_REPAIR_WORK_SCOPE_CHANGED', 'The chapter repair basis changed.');
  }
  startBookRepairWork(lease: Lease, input: StartBookRepairWork) {
    return this.#transaction(() => this.#bookRepairWork.start(lease, this.#bookRepairStart(lease, input)));
  }
  retryBookRepairVerification(lease: Lease, expected: BookRepairVerifyRetryExpectation) {
    return this.#transaction(() => this.#bookRepairWork.retryVerify(lease, expected));
  }
  getLatestBookRepairWork(projectId: string, jobId: string, chapter: number, stage?: BookRepairWorkStage) {
    return this.#transaction(() => { this.getJob(projectId, jobId); return this.#bookRepairWork.latest(projectId, jobId, chapter, stage); }, 'read');
  }
  prepareNextBookRepairWork(lease: Lease, passId: string) { return this.#transaction(() => this.#bookRepairWork.prepare(lease, passId)); }
  getBookRepairWorkProgress(projectId: string, passId: string) { return this.#transaction(() => this.#bookRepairWork.progress(projectId, passId), 'read'); }
  saveBookRepairWork(lease: Lease, requestId: string, submission: BookRepairWorkSubmission) {
    return this.#transaction(() => this.#bookRepairWork.adopt(lease, requestId, submission));
  }
  getBookRepairWorkRecoverableResult(lease: Lease, scopeId: string) {
    return this.#transaction(() => this.#bookRepairExecution.recoverable(lease, scopeId), 'read');
  }
  adoptRecoveredBookRepairWork(lease: Lease, scopeId: string, requestId: string) {
    return this.#transaction(() => {
      const recovered = this.#bookRepairExecution.recoverable(lease, scopeId);
      if (recovered?.requestId !== requestId) fail('BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE', 'Only the exact closed paid result may be recovered.');
      return this.#bookRepairWork.recover(lease, scopeId, requestId);
    });
  }
  materializeBookRepairWork(lease: Lease, passId: string) { return this.#transaction(() => this.#bookRepairWork.materialize(lease, passId)); }
  beginBookRepairWorkRequest(lease: Lease, input: { scopeId: string; metadata: ModelRequestMetadata }) {
    return this.#transaction(() => this.#bookRepairExecution.begin(lease, input));
  }
  recordBookRepairWorkDelivery(lease: Lease, id: string, wire: BookRepairWorkActualWire) {
    this.#transaction(() => this.#bookRepairExecution.delivery(lease, id, wire));
  }
  recordBookRepairWorkRaw(lease: Lease, id: string, raw: BookRepairWorkRawOutput) {
    this.#transaction(() => this.#bookRepairExecution.received(lease, id, raw));
  }
  closeBookRepairWorkOutput(lease: Lease, id: string) { this.#transaction(() => this.#bookRepairExecution.close(lease, id)); }
  getBookCompletionWritingContext(projectId: string, jobId: string) { return this.#transaction(() => this.#bookCompletion.writing(projectId, jobId), 'read'); }
  getBookWritingContext(lease: Lease) { return this.#transaction(() => {
    this.#assertLease(lease); return this.#bookCompletion.writing(lease.projectId, lease.jobId);
  }, 'read'); }
  prepareBookIntent(lease: Lease) { return this.#transaction(() => {
    const job = this.#assertLease(lease), context = this.#bookIntent.prepare(job);
    this.#bookIntentControl!.reserve(context.intent.scopeId, lease); return context;
  }); }
  getBookIntentResult(projectId: string, jobId: string) { return this.#transaction(() => {
    this.getJob(projectId, jobId); return readBookIntentSource(this.#db, projectId, jobId)?.result ?? null;
  }, 'read'); }
  submitBookIntent(lease: Lease, scopeId: string, submission: BookIntentSubmission): NovelJob { return this.#transaction(() => {
    const job = this.#assertLease(lease); this.#bookIntentControl!.assertReserved(scopeId, lease);
    const result = this.#bookIntent.adopt(lease, job, scopeId, submission), unavailable = result.submission.action === 'unavailable';
    const reason = unavailable ? 'book-intent-unavailable' : null;
    this.#db.prepare('UPDATE jobs SET status=?,phase=?,reason=?,lease_token=NULL,lease_until=NULL,fence=fence+1 WHERE id=?')
      .run(unavailable ? 'blocked' : 'completed', unavailable ? 'intent' : 'done', reason, job.id);
    this.#event(job.projectId, job.id, unavailable ? 'job.blocked' : 'job.completed', {
      ...(reason ? { reason } : {}), intentResultId: result.id, intentAction: result.submission.action,
    });
    return this.getJob(job.projectId, job.id);
  }); }
  importNextBookReviewLeaf(lease: BookReviewLease, runId: string) { return this.#transaction(() => this.#bookSynthesis.importNext(lease, runId)); }
  getBookReviewSynthesis(projectId: string, taskId: string) { return this.#transaction(() => this.#bookSynthesis.get(projectId, taskId), 'read'); }
  getBookReviewSynthesisProgress(projectId: string, runId: string) { return this.#transaction(() => this.#bookSynthesis.progress(projectId, runId), 'read'); }
  listBookReviewIssueHeads(projectId: string, runId: string, query?: BookReviewSynthesisPageQuery) { return this.#transaction(() => this.#bookSynthesis.heads(projectId, runId, query), 'read'); }
  getBookIssueVisualEvidence(projectId: string, taskId: string, query: BookIssueVisualQuery) {
    return this.#transaction(() => readBookIssueVisualEvidence(this.#db, this.#bookReview.get(projectId, taskId), query), 'read');
  }
  listBookReviewIssueHistory(projectId: string, runId: string, issueId: string, query?: BookReviewSynthesisPageQuery) { return this.#transaction(() => this.#bookSynthesis.history(projectId, runId, issueId, query), 'read'); }
  listBookReviewLedgerRounds(projectId: string, runId: string, query?: BookReviewSynthesisPageQuery) { return this.#transaction(() => this.#bookSynthesis.rounds(projectId, runId, query), 'read'); }
  captureBookClosureSources(projectId: string, limits?: BookReadingLimits) {
    return this.#transaction(() => {
      const project = this.getProject(projectId); this.#readHook?.();
      return captureBookClosureSources(this.#db, project, currentApprovedDesign(this.#db, project),
        this.getActivePlan(projectId), this.getRestorationState(projectId).generation, limits);
    }, 'read');
  }
  readBookReadingUnit(projectId: string, manifest: BookReadingManifest, unitId: string) {
    return this.#transaction(() => { this.getProject(projectId); return readBookReadingUnit(this.#db, projectId, manifest, unitId); }, 'read');
  }
  verifyBookReadingManifest(projectId: string, manifest: BookReadingManifest, options: { current?: boolean } = {}): void {
    this.#transaction(() => verifyBookReadingManifest(this.#db, this.getProject(projectId), manifest, options.current ?? false), 'read');
  }
  verifyReadingSnapshot(projectId: string, snapshot: unknown): void {
    try {
      this.#transaction(() => verifySnapshotSources(this.#readingSnapshotReader(projectId), snapshot, candidateId => {
        const row = this.#db.prepare('SELECT v.*,c.payload FROM chapter_versions v JOIN candidates c ON c.id=v.candidate_id AND c.project_id=v.project_id WHERE v.project_id=? AND v.candidate_id=? AND v.published=1').get(projectId, candidateId);
        return row ? this.#acceptedRow(row) : undefined;
      }), 'read');
    } catch { fail('READING_SOURCE_MISMATCH', 'The reading materials do not match this project\'s published sources.'); }
  }
  #readingSnapshotReader(projectId: string): ReadingSnapshotReader {
    const project = this.getProject(projectId); this.#readHook?.();
    return {
        project: () => project,
        jobs: () => this.listJobs(projectId),
        accepted: chapter => this.getAcceptedChapter(projectId, chapter),
        candidate: id => this.getCandidate(projectId, id),
        version: revision => {
          const rows = this.#db.prepare('SELECT v.*,c.payload FROM chapter_versions v JOIN candidates c ON c.id=v.candidate_id AND c.project_id=v.project_id WHERE v.project_id=? AND v.canon_revision=?').all(projectId, revision);
          if (rows.length !== 1) return undefined;
          const row = rows[0]!, candidate = parse<Candidate>(row.payload);
          if (candidate.id !== row.candidate_id || candidate.projectId !== projectId || candidate.chapter !== row.chapter) fail('CORRUPT_READING_SNAPSHOT', 'Historical chapter metadata does not match its candidate.');
          return this.#acceptedRow(row);
        },
        policy: hash => {
          const row = this.#db.prepare('SELECT payload FROM policy_versions WHERE project_id=? AND hash=?').get(projectId, hash);
          if (!row) fail('CORRUPT_READING_SNAPSHOT', 'The original candidate policy is missing.');
          return parse<QualityPolicy>(row.payload);
        },
        checks: id => this.getChecks(projectId, id),
        context: id => this.#narrative.candidateContext(projectId, id),
        plan: revision => this.#narrative.getPlan(projectId, revision),
        job: id => this.getJob(projectId, id), budget: id => this.getModelBudget(projectId, id),
        usage: id => this.getModelUsage(projectId, id), requests: id => this.listModelRequests(projectId, id),
        extensions: id => this.#extensions.getJobExtensions(projectId, id),
    };
  }
  #canonAt(projectId: string, revision: number): CanonSnapshot {
    const row = this.#db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(projectId, revision);
    if (!row) fail('CORRUPT_DATA', 'The canonical snapshot is missing.');
    return { revision, entries: parse<CanonSnapshot['entries']>(row.entries) };
  }
  #runProject(job: NovelJob): Project {
    const project = this.getProject(job.projectId);
    return job.revision ? { ...project, canonRevision: job.revision.workingCanonRevision,
      acceptedChapterCount: job.revision.targetChapter - 1 + job.completedChapters } : project;
  }
  #runAccepted(job: NovelJob, limit?: number): AcceptedChapter[] {
    const query = job.revision ? `SELECT a.*,c.payload FROM (
      SELECT project_id,chapter,candidate_id,canon_revision,committed_at FROM revision_originals WHERE job_id=? AND chapter<?
      UNION ALL SELECT project_id,chapter,candidate_id,canon_revision,committed_at FROM revision_staged WHERE job_id=?
    ) a JOIN candidates c ON c.id=a.candidate_id ORDER BY a.chapter DESC LIMIT ?` :
      'SELECT a.*,c.payload FROM accepted a JOIN candidates c ON c.id=a.candidate_id WHERE a.project_id=? ORDER BY a.chapter DESC LIMIT ?';
    const rows = job.revision ? this.#db.prepare(query).all(job.id, job.revision.targetChapter, job.id, limit ?? -1) : this.#db.prepare(query).all(job.projectId, limit ?? -1);
    return rows.map(row => this.#acceptedRow(row)).reverse();
  }
  #runSnapshot(projectId: string, jobId: string, limit?: number, readHook = false): RunSnapshot {
    const job = this.getJob(projectId, jobId), project = this.#runProject(job);
    if (readHook) this.#readHook?.();
    const result: RunSnapshot = { project, job, canon: this.#canonAt(projectId, project.canonRevision), accepted: this.#runAccepted(job, limit) };
    if (job.revision && job.completedChapters < job.targetChapters) {
      if (job.revision.structure) {
        const writer = this.#structureRevision.getWriter(projectId, jobId);
        if (!writer) fail('STRUCTURE_REVISION_WRITER_MISSING', 'The structural writer binding is missing.');
        const output = writer.manifest.outputs[job.completedChapters];
        if (!output || output.chapter !== job.startChapter + job.completedChapters) fail('STRUCTURE_REVISION_WRITER_CHANGED', 'The structural output sequence changed.');
        result.revision = { version: 'structure-revision-run-v1', requestId: job.id, instruction: writer.preparation.instruction,
          targetChapter: job.startChapter, manifestRef: { preparationId: writer.binding.preparationId, hash: writer.binding.manifestHash }, output };
        return result;
      }
      const row = this.#db.prepare('SELECT a.*,c.payload FROM revision_originals a JOIN candidates c ON c.id=a.candidate_id WHERE a.job_id=? AND a.chapter=?').get(job.id, job.startChapter + job.completedChapters);
      const request = this.#db.prepare('SELECT instruction,replacement_text FROM revision_jobs WHERE job_id=?').get(job.id)!;
      if (!row) fail('CORRUPT_DATA', 'The original chapter is missing from this revision.');
      result.revision = { requestId: job.id, instruction: String(request.instruction), targetChapter: job.revision.targetChapter, original: this.#acceptedRow(row),
        ...(request.replacement_text !== null ? { replacementText: String(request.replacement_text) } : {}) };
    }
    return result;
  }
  #assertRevisionBasis(job: NovelJob): void {
    if (!job.revision) return;
    const scope = job.revision, official = this.getProject(job.projectId), plan = this.getActivePlan(job.projectId);
    if (scope.status !== 'staging' || official.canonRevision !== scope.expectedOfficialCanonRevision ||
      official.acceptedChapterCount !== scope.originalChapterCount || official.policyHash !== scope.expectedPolicyHash ||
      (plan?.revision ?? null) !== scope.expectedPlanRevision) fail('REVISION_CONFLICT', 'The official manuscript, plan or policy changed during revision.');
    if (scope.structure) this.#structureRevision.assertWriterBasis(job.projectId, job.id);
  }
  createJob(projectId: string, targetChapters: number, options: { connectionId?: string; budget?: ModelBudget; planningMode?: 'required' | 'legacy'; inceptionMode?: 'legacy'; stageModels?: boolean } = {}): NovelJob {
    return this.#transaction(() => this.#createJob(projectId, targetChapters, options));
  }
  #createJob(projectId: string, targetChapters: number, options: { connectionId?: string; budget?: ModelBudget; planningMode?: 'required' | 'legacy'; inceptionMode?: 'legacy'; stageModels?: boolean } = {}): NovelJob {
    if (!Number.isSafeInteger(targetChapters) || targetChapters < 1 || targetChapters > 10000) fail('INVALID_TARGET', 'Chapter target must be 1..10000.');
    if (options.connectionId !== undefined && !validText(options.connectionId, 200)) fail('INVALID_CONNECTION', 'Choose a model connection.');
    const planningMode = options.planningMode ?? 'required';
    if (!['required', 'legacy'].includes(planningMode)) fail('INVALID_INPUT', 'Unknown planning mode.');
    if (options.inceptionMode !== undefined && options.inceptionMode !== 'legacy') fail('INVALID_INPUT', 'Unknown creation compatibility mode.');
    const budget = options.budget ?? DEFAULT_MODEL_BUDGET;
    validateModelBudget(budget);
      this.#backup.assertAvailable(projectId);
      const project = this.getProject(projectId);
      if (this.#db.prepare("SELECT id FROM jobs WHERE project_id=? AND status NOT IN ('completed','cancelled')").get(projectId)) fail('JOB_EXISTS', 'Resume or cancel the existing novel job first.');
      const id = randomUUID();
      this.#db.prepare("INSERT INTO jobs(id,project_id,status,phase,start_chapter,target_chapters) VALUES (?,?,'queued','draft',?,?)").run(id, projectId, project.acceptedChapterCount + 1, targetChapters);
      this.#narrative.initializeJob(projectId, id, this.#creation.project(projectId) ? 'required' : planningMode);
      // A pre-design project may already have frozen writing inputs or failed
      // candidate attempts without an accepted chapter. Preserve that legacy
      // workflow; a saved, never-used outline alone does not waive inception.
      const legacyWriting = !!this.#db.prepare(`SELECT 1 FROM narrative_contexts WHERE project_id=?
        UNION ALL SELECT 1 FROM candidates WHERE project_id=? LIMIT 1`).get(projectId, projectId);
      this.#creation.initializeJob(projectId, id, planningMode === 'required' && options.inceptionMode !== 'legacy' && project.acceptedChapterCount === 0 && !legacyWriting);
      this.#extensions.capture(projectId, id);
      this.#db.prepare('INSERT INTO model_budgets(job_id,payload) VALUES (?,?)').run(id, json(budget));
      if (options.connectionId !== undefined) this.#db.prepare('INSERT INTO job_connections(job_id,connection_id) VALUES (?,?)').run(id, options.connectionId);
      this.#event(projectId, id, 'job.created', { targetChapters, creationMode: this.#creation.job(projectId, id).mode, ...(options.stageModels ? { stageModels: true } : {}) });
      return this.getJob(projectId, id);
  }
  createRevisionJob(projectId: string, input: NewRevisionJob): NovelJob {
    return this.#transaction(() => this.#createRevisionJob(projectId, input));
  }
  /** Trusted local editing host only. These reads do not attest model delivery;
   * no provider tool or HTTP route exposes this initial execution boundary. */
  createStructureRevision(projectId: string, input: { instruction: string; startChapter: number; version?: 'structure-revision-preparation-v2' }) {
    return this.#transaction(() => this.#structureRevision.create(projectId, input));
  }
  getStructureRevision(projectId: string, id: string) {
    return this.#transaction(() => this.#structureRevision.get(projectId, id), 'read');
  }
  listStructureRevisionDocuments(projectId: string, id: string, query: { offset: number; limit: number }) {
    return this.#transaction(() => this.#structureRevision.documents(projectId, id, query), 'read');
  }
  readStructureRevisionDocument(projectId: string, id: string, query: StructureRevisionHostReadQuery) {
    return this.#transaction(() => this.#structureRevision.read(projectId, id, query));
  }
  sealStructureRevision(projectId: string, id: string, proposal: StructureRevisionProposal) {
    return this.#transaction(() => this.#structureRevision.seal(projectId, id, proposal));
  }
  publishStructureRevision(projectId: string, id: string, manifestHash: string) {
    const result = this.#transaction(() => {
      const value = this.#structureRevision.publishZero(projectId, id, manifestHash);
      if (!value.replayed) this.#hook?.('before-commit');
      return value;
    });
    if (!result.replayed) this.#hook?.('after-commit');
    return result;
  }
  cancelStructureRevision(projectId: string, id: string) {
    return this.#transaction(() => this.#structureRevision.cancel(projectId, id));
  }
  startStructureRevisionWriter(projectId: string, id: string, manifestHash: string, options: StructureRevisionWriterOptions = {}) {
    return this.#transaction(() => this.#structureRevision.startWriter(projectId, id, manifestHash, options));
  }
  #structurePlanner() {
    return new StructurePlanPersistence(this.#db, {
      ...createStructurePlanReadHost(this.#db), now: () => this.#now(),
      generation: id => this.#backup.getRestorationState(id).generation,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); },
      handoff: (task, checkpoint, origin) => {
        const prepared = this.#structureRevision.adoptPlanned(task, checkpoint, origin);
        if (!checkpoint.manifest || prepared.manifestHash !== checkpoint.manifest.hash)
          fail('STRUCTURE_PLAN_HISTORY_MISSING', 'The sealed structure proposal differs from its paid checkpoint.');
        const result = { preparationId: prepared.id, manifestHash: checkpoint.manifest.hash };
        if (checkpoint.manifest.outputs.length === 0) {
          const published = this.#structureRevision.publishPlannedZero(task.projectId, prepared.id, result.manifestHash, origin);
          return { ...result, writer: null, publication: published.publication };
        }
        const written = this.#structureRevision.startPlannedWriter(task.projectId, prepared.id, result.manifestHash, origin,
          { connectionId: task.input.connectionId, budget: task.input.budget });
        return { ...result, writer: written.binding, publication: null };
      },
      stopWriter: (projectId, jobId, cancel) => {
        const job = this.getJob(projectId, jobId);
        if (!['completed', 'cancelled'].includes(job.status)) this.#stop(projectId, jobId, cancel ? 'cancelled' : 'paused', cancel ? 'user-cancelled' : 'user-paused');
      },
      writerState: (projectId, jobId) => {
        const job = this.getJob(projectId, jobId), binding = readStructureRevisionWriterBinding(this.#db, projectId, jobId);
        const row = binding ? this.#db.prepare('SELECT payload FROM structure_revision_publications WHERE project_id=? AND preparation_id=?').get(projectId, binding.preparationId) : null;
        return { status: job.status, publication: row ? parse<StructureRevisionPublication>(row.payload) : null };
      },
      reserveBilling: (binding, now) => { this.#billing.reserve(structurePlanBillingSnapshot(binding, now, this.getProject(binding.projectId).title)); },
      observeBilling: (id, observation, now) => {
        const before = this.#billing.get(id).observationCount;
        return this.#billing.observe(id, observation, now).observationCount > before;
      },
      settleBilling: (id, outcome, now) => { this.#billing.settle(id, outcome, now); },
      requestReserved: id => this.#structurePlanChannels!.beginRequest(id),
      outputRecorded: id => this.#structurePlanChannels!.refreshRequest(id),
      observationRecorded: (id, inserted) => this.#structurePlanChannels!.observationRecorded(id, inserted),
      requestSettled: id => this.#structurePlanChannels!.refreshRequest(id),
      accountingClosed: id => this.#structurePlanChannels!.closeRequest(id, this.#now()),
    });
  }
  createStructurePlan(...[projectId, input]: Parameters<StructurePlanStoreApi['createStructurePlan']>) {
    return this.#transaction(() => {
      const planner = this.#structurePlanner();
      if (!planner.find(projectId, input.requestId) && this.#db.prepare("SELECT id FROM jobs WHERE project_id=? AND status NOT IN ('completed','cancelled')").get(projectId))
        fail('JOB_EXISTS', 'Finish or cancel the existing writing job before structural planning.');
      return planner.create(projectId, input);
    });
  }
  getStructurePlan(...args: Parameters<StructurePlanStoreApi['getStructurePlan']>) { return this.#transaction(() => this.#structurePlanner().get(...args), 'read'); }
  getStructurePlanByRequestId(...args: Parameters<StructurePlanStoreApi['getStructurePlanByRequestId']>) { return this.#transaction(() => this.#structurePlanner().find(...args), 'read'); }
  listStructurePlans(...args: Parameters<StructurePlanStoreApi['listStructurePlans']>) { return this.#transaction(() => this.#structurePlanner().list(...args), 'read'); }
  getStructurePlanUsage(...args: Parameters<StructurePlanStoreApi['getStructurePlanUsage']>) { return this.#transaction(() => this.#structurePlanner().usage(...args), 'read'); }
  getStructurePlanAdoption(...args: Parameters<StructurePlanStoreApi['getStructurePlanAdoption']>) { return this.#transaction(() => this.#structurePlanner().adoption(...args), 'read'); }
  getStructurePlanTaskIdForWriter(projectId: string, jobId: string): string | null {
    const row = this.#db.prepare('SELECT task_id FROM structure_plan_adoptions WHERE project_id=? AND writer_job_id=?').get(projectId, jobId);
    return row ? String(row.task_id) : null;
  }
  resumeStructurePlan(...args: Parameters<StructurePlanStoreApi['resumeStructurePlan']>) { return this.#transaction(() => this.#structurePlanner().resume(...args)); }
  pauseStructurePlan(...args: Parameters<StructurePlanStoreApi['pauseStructurePlan']>) { return this.#transaction(() => this.#structurePlanner().pause(...args)); }
  cancelStructurePlan(...args: Parameters<StructurePlanStoreApi['cancelStructurePlan']>) { return this.#transaction(() => this.#structurePlanner().cancel(...args)); }
  claimStructurePlan(...args: Parameters<StructurePlanStoreApi['claimStructurePlan']>) { return this.#transaction(() => this.#structurePlanner().claim(...args)); }
  heartbeatStructurePlan(...args: Parameters<StructurePlanStoreApi['heartbeatStructurePlan']>) { return this.#transaction(() => this.#structurePlanner().heartbeat(...args)); }
  pauseOwnedStructurePlan(...args: Parameters<StructurePlanStoreApi['pauseOwnedStructurePlan']>) { return this.#transaction(() => this.#structurePlanner().pauseLease(...args)); }
  prepareStructurePlan(...args: Parameters<StructurePlanStoreApi['prepareStructurePlan']>) { return this.#transaction(() => this.#structurePlanner().prepare(...args)); }
  getStructurePlanProgress(...args: Parameters<StructurePlanStoreApi['getStructurePlanProgress']>) { return this.#transaction(() => this.#structurePlanner().progress(...args), 'read'); }
  getStructurePlanHistory(...args: Parameters<StructurePlanStoreApi['getStructurePlanHistory']>) { return this.#transaction(() => this.#structurePlanner().history(...args), 'read'); }
  getStructurePlanRecoverableResult(...args: Parameters<StructurePlanStoreApi['getStructurePlanRecoverableResult']>) { return this.#transaction(() => this.#structurePlanner().recoverableRequest(...args), 'read'); }
  getStructurePlanRequest(...args: Parameters<StructurePlanStoreApi['getStructurePlanRequest']>) { return this.#transaction(() => this.#structurePlanner().request(...args), 'read'); }
  recordStructurePlanDelivery(...args: Parameters<StructurePlanStoreApi['recordStructurePlanDelivery']>) { return this.#transaction(() => this.#structurePlanner().recordDelivery(...args)); }
  recordStructurePlanReceivedOutput(...args: Parameters<StructurePlanStoreApi['recordStructurePlanReceivedOutput']>) { return this.#transaction(() => this.#structurePlanner().receiveRaw(...args)); }
  getStructurePlanReceivedOutput(...args: Parameters<StructurePlanStoreApi['getStructurePlanReceivedOutput']>) { return this.#transaction(() => this.#structurePlanner().receivedOutput(...args), 'read'); }
  observeStructurePlanRequest(...args: Parameters<StructurePlanStoreApi['observeStructurePlanRequest']>) { return this.#transaction(() => this.#structurePlanner().observe(...args)); }
  settleStructurePlanRequest(...args: Parameters<StructurePlanStoreApi['settleStructurePlanRequest']>) { return this.#transaction(() => this.#structurePlanner().settle(...args)); }
  closeStructurePlanRequest(...args: Parameters<StructurePlanStoreApi['closeStructurePlanRequest']>) { return this.#transaction(() => this.#structurePlanner().close(...args)); }
  applyStructurePlan(...args: Parameters<StructurePlanStoreApi['applyStructurePlan']>) { return this.#transaction(() => this.#structurePlanner().apply(...args)); }
  syncStructurePlan(...args: Parameters<StructurePlanStoreApi['syncStructurePlan']>) { return this.#transaction(() => this.#structurePlanner().sync(...args)); }
  beginStructurePlanRequest(...[lease, scopeId, metadata]: Parameters<StructurePlanStoreApi['beginStructurePlanRequest']>) {
    return this.#transaction(() => this.#structurePlanner().beginRequest(lease, { scopeId, metadata }));
  }
  adoptStructurePlan(...[lease, scopeId, requestId, submission]: Parameters<StructurePlanStoreApi['adoptStructurePlan']>) {
    return this.#transaction(() => {
      const planner = this.#structurePlanner();
      if (planner.request(lease.projectId, requestId).binding.scopeId !== scopeId)
        fail('STRUCTURE_PLAN_REQUEST_MISMATCH', 'The result belongs to another planning step.');
      return planner.adopt(lease, requestId, submission);
    });
  }
  validateStructurePlanSubmission(...[lease, scopeId, value]: Parameters<StructurePlanStoreApi['validateStructurePlanSubmission']>) {
    return this.#transaction(() => {
      const planner = this.#structurePlanner(), scope = planner.input(lease, scopeId);
      const prior = planner.history(lease.projectId, lease.taskId).filter(work => work.result !== null && work.scope.ordinal < scope.ordinal) as StructurePlanAdoptedWork[];
      return planner.host.validateSubmission(planner.get(lease.projectId, lease.taskId), scope, value, prior);
    }, 'read');
  }
  #validateStructureWritingScope(scope: StructureWritingScope, live: boolean): void {
    validateStructureWritingScopeBasis(this.#db, scope);
    if (!live) return;
    const run = this.#runSnapshot(scope.projectId, scope.jobId, 0);
    this.#assertRevisionBasis(run.job);
    if (scope.generation !== this.#backup.getRestorationState(scope.projectId).generation)
      fail('STRUCTURE_WRITING_RESTORED', 'This original result belongs to an earlier restoration generation.');
    const context = scope.input.context as { project?: Project; canon?: CanonSnapshot; chapter?: number;
      narrative?: { contextId: string; planRevision: number; text: string }; retrieval?: { scopeId: string; planRevision: number | null } };
    if (hashNarrativeValue(scope.revision) !== hashNarrativeValue(run.revision)
      || scope.chapter !== run.job.startChapter + run.job.completedChapters || context.chapter !== scope.chapter
      || !context.project || context.project.id !== scope.projectId || context.project.canonRevision !== run.project.canonRevision
      || context.project.policyHash !== run.project.policyHash || context.canon?.revision !== run.canon.revision
      || (scope.input.candidate?.id ?? null) !== run.job.candidateId
      || context.retrieval?.planRevision !== this.getRunPlan(scope.projectId, scope.jobId)?.revision)
      fail('STRUCTURE_WRITING_CHANGED', 'The structural source scope no longer describes this private writing step.');
    if (context.narrative) {
      const saved = this.getNarrativeContext(scope.projectId, context.narrative.contextId);
      if (saved.jobId !== scope.jobId || saved.chapter !== scope.chapter || !saved.ready || saved.staleReason !== null
        || saved.text !== context.narrative.text || saved.planRevision !== context.narrative.planRevision
        || saved.canonRevision !== run.canon.revision || saved.policyHash !== run.project.policyHash)
        fail('STRUCTURE_WRITING_CHANGED', 'The structural draft must use its original frozen writing package.');
    }
  }
  prepareStructureWriting(lease: Lease, input: StructureWritingInput): StructureWritingScope {
    return this.#transaction(() => {
      this.#assertChapterLease(lease);
      this.#assertNoDetachedStructureDraft(lease);
      if (input.operation === 'draft' && this.#structureDraftRequests(lease).length)
        fail('STRUCTURE_WRITING_RECOVERY_REQUIRED', 'Adopt or resolve the existing structural draft before making another request.');
      return this.#structureWriting.create(lease, input);
    });
  }
  getStructureWritingScope(projectId: string, id: string): StructureWritingScope {
    return this.#transaction(() => this.#structureWriting.get(projectId, id), 'read');
  }
  readStructureWritingSource(lease: Lease, scopeId: string, query: StructureSourceQuery) {
    return this.#transaction(() => this.#structureWriting.read(lease, scopeId, query));
  }
  recordStructureWritingDelivery(lease: Lease, requestId: string, wire: BookReviewActualWire): void {
    this.#transaction(() => { this.#structureWriting.delivery(lease, requestId, wire); this.#channels!.consumeOutput(requestId); });
  }
  getStructureRevisionSeed(lease: Lease): string | null {
    return this.#transaction(() => {
      const job = this.#assertChapterLease(lease);
      if (!job.revision?.structure) return null;
      const writer = this.#structureRevision.getWriter(lease.projectId, lease.jobId)!;
      const output = writer.manifest.outputs[job.completedChapters];
      if (!output || output.seed !== 'reuse') return null;
      const source = output.sources[0], original = writer.preparation.basis.originals.find(item => item.candidateId === source?.revisionId);
      if (!source || output.sources.length !== 1 || !original || source.start !== 0 || source.end !== original.codePoints
        || source.textHash !== original.textHash) fail('STRUCTURE_SOURCE_FORBIDDEN', 'Reuse requires one complete frozen original.');
      const candidate = this.getCandidate(lease.projectId, original.candidateId);
      if (candidate.textHash !== original.textHash || hashText(candidate.text) !== original.textHash) fail('STRUCTURE_WRITING_CHANGED', 'The frozen source changed.');
      return candidate.text;
    }, 'read');
  }
  #structureDraftRequests(lease: Lease, scopeId?: string): Row[] {
    const job = this.getJob(lease.projectId, lease.jobId), chapter = job.startChapter + job.completedChapters;
    // Complete raw replies survive interruption in this execution history.
    // A backup replacement retains displaced history in its restore point;
    // the independent ledger guard below prevents silent repurchasing there.
    return this.#db.prepare(`SELECT m.id, m.outcome, r.binding, o.binding AS output_binding,
        COALESCE(json_extract(r.binding,'$.structureScopeId'),json_extract(o.binding,'$.structureScopeId')) AS scope_id
      FROM model_requests m LEFT JOIN received_model_submissions r ON r.request_id=m.id
      LEFT JOIN capacity_output_channels o ON o.request_id=m.id
      LEFT JOIN structure_writing_adoptions a ON a.request_id=m.id
      WHERE m.project_id=? AND m.job_id=? AND m.chapter=? AND a.request_id IS NULL
        AND COALESCE(json_extract(r.binding,'$.operation'),json_extract(o.binding,'$.operation'))='draft'
        AND COALESCE(json_extract(r.binding,'$.structureScopeId'),json_extract(o.binding,'$.structureScopeId')) IS NOT NULL
        AND (r.id IS NOT NULL OR m.outcome IS NULL OR (o.request_id IS NOT NULL AND o.closed_at IS NULL)
          OR EXISTS (SELECT 1 FROM capacity_model_channels accounting WHERE accounting.request_id=m.id AND accounting.closed_at IS NULL))
        AND (? IS NULL OR COALESCE(json_extract(r.binding,'$.structureScopeId'),json_extract(o.binding,'$.structureScopeId'))=?)
      ORDER BY m.created_at,m.id`).all(lease.projectId, lease.jobId, chapter, scopeId ?? null, scopeId ?? null);
  }
  #assertNoDetachedStructureDraft(lease: Lease): void {
    const job = this.getJob(lease.projectId, lease.jobId);
    if (!job.revision?.structure || job.candidateId) return;
    const detached = this.#db.prepare(`SELECT b.request_id FROM billing_requests b
      LEFT JOIN model_requests m ON m.id=b.request_id
      WHERE b.project_id=? AND json_extract(b.snapshot,'$.jobId')=?
        AND json_extract(b.snapshot,'$.chapter')=? AND json_extract(b.snapshot,'$.billing.activity.operation')='draft'
        AND (m.id IS NULL OR m.outcome IS NULL OR m.outcome<>b.outcome)
        AND (b.outcome IS NULL OR json_extract(b.outcome,'$.status')='succeeded') LIMIT 1`)
      .get(lease.projectId, lease.jobId, job.startChapter + job.completedChapters);
    if (detached) fail('STRUCTURE_WRITING_RECOVERY_UNAVAILABLE', 'A previous draft request is pending or its execution evidence is in the pre-restore snapshot. Settle or recover that history before purchasing another draft.');
  }
  recoverStructureDraft(lease: Lease): Candidate | null {
    return this.#transaction(() => {
      const job = this.#assertChapterLease(lease);
      if (!job.revision?.structure || job.candidateId) return null;
      this.#assertNoDetachedStructureDraft(lease);
      const rows = this.#structureDraftRequests(lease);
      if (!rows.length) return null;
      return this.#adoptStructureDraft(lease, String(rows[0]!.scope_id));
    });
  }
  adoptStructureDraft(lease: Lease, scopeId: string): Candidate {
    return this.#transaction(() => this.#adoptStructureDraft(lease, scopeId));
  }
  recoverStructureDraftRepair(lease: Lease): StoredBookRepairWorkPass | null {
    return this.#transaction(() => {
      const job = this.#assertChapterLease(lease);
      if (!job.revision?.structure || job.candidateId) return null;
      const saved = this.#bookRepairWork.latest(lease.projectId, lease.jobId, job.startChapter + job.completedChapters, 'apply');
      if (saved) {
        // Historical replay already distinguishes a paid draft seed (v3)
        // from a literal reuse seed (v1). Both can resume before materializing.
        this.#assertBookRepairCurrent(lease, saved.start);
        return saved;
      }
      this.#assertNoDetachedStructureDraft(lease);
      const rows = this.#structureDraftRequests(lease);
      if (!rows.length) return null;
      return this.#adoptStructureDraftRepair(lease, String(rows[0]!.scope_id));
    });
  }
  adoptStructureDraftRepair(lease: Lease, scopeId: string): StoredBookRepairWorkPass {
    return this.#transaction(() => this.#adoptStructureDraftRepair(lease, scopeId));
  }
  #adoptStructureDraftRepair(lease: Lease, scopeId: string): StoredBookRepairWorkPass {
    const job = this.#assertChapterLease(lease);
    if (job.candidateId || !job.revision?.structure || !this.#requiresPagedRepair(lease.projectId, lease.jobId))
      fail('STRUCTURE_WRITING_CHANGED', 'This job no longer needs an initial structural repair draft.');
    const rows = this.#structureDraftRequests(lease, scopeId);
    if (rows.length !== 1) fail('STRUCTURE_WRITING_RECOVERY_UNAVAILABLE', 'A structural scope needs exactly one complete original draft result.');
    const requestId = String(rows[0]!.id), { scope, text } = this.#structureWriting.received(lease.projectId, requestId);
    this.#validateStructureWritingScope(scope, true);
    const context = scope.input.context as { narrative?: { contextId: string }; retrieval?: { scopeId: string } };
    if (!context.narrative || !context.retrieval) fail('STRUCTURE_WRITING_RECOVERY_UNAVAILABLE', 'The draft lacks its frozen narrative and canon read scope.');
    const readScope = this.#canon.prepareRecoveredStructureDraft(lease, context.retrieval.scopeId);
    if (readScope.contextId !== context.narrative.contextId) fail('CANON_BINDING', 'The recovered draft changed its original context.');
    const start: Extract<BookRepairWorkStart, { version: 'book-repair-work-start-v3' }> = {
      ...this.#bookRepairStart(lease, { stage: 'apply', initialText: text, contextId: context.narrative.contextId }),
      version: 'book-repair-work-start-v3', stage: 'apply', currentCandidateId: null,
      structureDraft: { requestId, scopeId: scope.id, scopeHash: scope.hash } };
    validateStructureDraftRepairSeed(this.#db, start, true);
    return this.#bookRepairWork.start(lease, start);
  }
  #adoptStructureDraft(lease: Lease, scopeId: string): Candidate {
    const job = this.#assertChapterLease(lease);
    const adopted = this.#db.prepare('SELECT candidate_id FROM structure_writing_adoptions WHERE project_id=? AND job_id=? AND scope_id=?').get(lease.projectId, lease.jobId, scopeId);
    if (adopted) {
      if (job.candidateId !== adopted.candidate_id) fail('STRUCTURE_WRITING_CHANGED', 'This structural draft has already advanced.');
      return this.getCandidate(lease.projectId, String(adopted.candidate_id));
    }
    if (job.candidateId || !job.revision?.structure) fail('STRUCTURE_WRITING_CHANGED', 'A fresh structural draft is no longer required.');
    const rows = this.#structureDraftRequests(lease, scopeId);
    if (rows.length !== 1) fail('STRUCTURE_WRITING_RECOVERY_UNAVAILABLE', 'A structural scope needs exactly one complete original draft result.');
    const requestId = String(rows[0]!.id), { scope, text } = this.#structureWriting.received(lease.projectId, requestId);
    this.#validateStructureWritingScope(scope, true);
    const context = scope.input.context as { narrative?: { contextId: string }; retrieval?: { scopeId: string }; project: Project };
    if (!context.narrative || !context.retrieval) fail('STRUCTURE_WRITING_RECOVERY_UNAVAILABLE', 'The draft lacks its frozen narrative and canon read scope.');
    const readScope = this.#canon.prepareRecoveredStructureDraft(lease, context.retrieval.scopeId);
    if (readScope.contextId !== context.narrative.contextId) fail('CANON_BINDING', 'The recovered draft changed its original context.');
    const candidate = this.#saveCandidate(lease, { text, baseCanonRevision: context.project.canonRevision,
      policyHash: context.project.policyHash, contextId: context.narrative.contextId }, readScope);
    this.#structureWriting.adopted(lease.projectId, requestId, candidate.id);
    return candidate;
  }
  #createStructureWriter(projectId: string, input: StructureRevisionWriterInput, options: StructureRevisionWriterOptions) {
    if (options.connectionId !== undefined && !validText(options.connectionId, 200)) fail('INVALID_CONNECTION', 'Choose a model connection.');
    const budget = options.budget ?? DEFAULT_MODEL_BUDGET; validateModelBudget(budget);
    this.#backup.assertAvailable(projectId);
    if (this.#db.prepare("SELECT id FROM jobs WHERE project_id=? AND status NOT IN ('completed','cancelled')").get(projectId)) fail('JOB_EXISTS', 'Resume or cancel the existing novel job first.');
    const project = this.getProject(projectId), id = randomUUID();
    if (!Number.isSafeInteger(input.outputCount) || input.outputCount < 1 || input.outputCount > 10000) fail('INVALID_TARGET', 'A structural writer needs 1..10000 outputs.');
    this.#canonAt(projectId, input.prefixCanonRevision);
    this.#db.prepare("INSERT INTO jobs(id,project_id,status,phase,start_chapter,target_chapters) VALUES (?,?,'queued','draft',?,?)")
      .run(id, projectId, input.startChapter, input.outputCount);
    this.#db.prepare(`INSERT INTO revision_jobs(job_id,project_id,target_chapter,original_chapter_count,expected_canon_revision,expected_policy_hash,expected_plan_revision,working_canon_revision,instruction,replacement_text,status) VALUES (?,?,?,?,?,?,?,?,?,NULL,'staging')`)
      .run(id, projectId, input.startChapter, project.acceptedChapterCount, project.canonRevision, project.policyHash, input.basis.plan.revision, input.prefixCanonRevision, input.instruction);
    this.#db.prepare('INSERT INTO revision_originals SELECT ?,project_id,chapter,candidate_id,canon_revision,committed_at FROM accepted WHERE project_id=?').run(id, projectId);
    this.#narrative.initializeJob(projectId, id, 'required');
    this.#creation.initializeJob(projectId, id, false, input.basis.plan.creationRef);
    this.#extensions.capture(projectId, id);
    this.#db.prepare('INSERT INTO model_budgets(job_id,payload) VALUES (?,?)').run(id, json(budget));
    if (options.connectionId !== undefined) this.#db.prepare('INSERT INTO job_connections(job_id,connection_id) VALUES (?,?)').run(id, options.connectionId);
    const plan = this.#narrative.stageStructureRevisionPlan(projectId, id, input);
    this.#event(projectId, id, 'revision.structure-created', { preparationId: input.preparationId, manifestHash: input.manifestHash,
      chapter: input.startChapter, targetChapters: input.outputCount, expectedOfficialCanonRevision: project.canonRevision });
    return { jobId: id, plan };
  }
  #createRevisionJob(projectId: string, input: NewRevisionJob): NovelJob {
    if (!input || !Number.isSafeInteger(input.chapter) || input.chapter < 1 || !validText(input.expectedCandidateId, 200) || !validText(input.instruction, 100_000)) fail('INVALID_REVISION', 'Choose a chapter, its current version and a revision instruction.');
    if (input.replacementText !== undefined) validateCandidateText(input.replacementText);
    if (input.connectionId !== undefined && !validText(input.connectionId, 200)) fail('INVALID_CONNECTION', 'Choose a model connection.');
    const budget = input.budget ?? DEFAULT_MODEL_BUDGET;
    validateModelBudget(budget);
      this.#backup.assertAvailable(projectId);
      const project = this.getProject(projectId), original = this.getAcceptedChapter(projectId, input.chapter);
      if (original.candidateId !== input.expectedCandidateId) fail('REVISION_CONFLICT', 'This chapter version is no longer current.');
      if (this.#db.prepare("SELECT id FROM jobs WHERE project_id=? AND status NOT IN ('completed','cancelled')").get(projectId)) fail('JOB_EXISTS', 'Resume or cancel the existing novel job first.');
      const prefixRevision = input.chapter === 1 ? 0 : this.getAcceptedChapter(projectId, input.chapter - 1).canonRevision;
      this.#canonAt(projectId, prefixRevision);
      const plan = this.getActivePlan(projectId), id = randomUUID(), targetChapters = project.acceptedChapterCount - input.chapter + 1;
      this.#db.prepare("INSERT INTO jobs(id,project_id,status,phase,start_chapter,target_chapters) VALUES (?,?,'queued','draft',?,?)").run(id, projectId, input.chapter, targetChapters);
      this.#db.prepare(`INSERT INTO revision_jobs(job_id,project_id,target_chapter,original_chapter_count,expected_canon_revision,expected_policy_hash,expected_plan_revision,working_canon_revision,instruction,replacement_text,status) VALUES (?,?,?,?,?,?,?,?,?,?, 'staging')`).run(id, projectId, input.chapter, project.acceptedChapterCount,
        project.canonRevision, project.policyHash, plan?.revision ?? null, prefixRevision, input.instruction, input.replacementText ?? null);
      this.#db.prepare('INSERT INTO revision_originals SELECT ?,project_id,chapter,candidate_id,canon_revision,committed_at FROM accepted WHERE project_id=?').run(id, projectId);
      this.#narrative.initializeJob(projectId, id, 'required');
      this.#creation.initializeJob(projectId, id, false, plan?.creationRef);
      this.#extensions.capture(projectId, id);
      this.#db.prepare('INSERT INTO model_budgets(job_id,payload) VALUES (?,?)').run(id, json(budget));
      if (input.connectionId !== undefined) this.#db.prepare('INSERT INTO job_connections(job_id,connection_id) VALUES (?,?)').run(id, input.connectionId);
      this.#event(projectId, id, 'revision.created', { chapter: input.chapter, originalCandidateId: original.candidateId, targetChapters, expectedOfficialCanonRevision: project.canonRevision });
      return this.getJob(projectId, id);
  }
  createImportJob(projectId: string, input: CreateImportJob): NovelJob { return this.#transaction(() => {
    const creation = this.#creation.project(projectId);
    if (creation && creation.status !== 'ready') fail('CREATION_IN_PROGRESS', 'Finish this opening design or import the existing manuscript into another project.');
    return this.#manuscript.createImportJob(projectId, input);
  }); }
  getJobImport(projectId: string, jobId: string) { return this.#manuscript.getJobImport(projectId, jobId); }
  getImportChapter(lease: Lease) { return this.#transaction(() => this.#manuscript.getImportChapter(lease), 'read'); }
  configureImportJob(projectId: string, jobId: string, input: ConfigureImportJob): NovelJob { return this.#transaction(() => this.#manuscript.configureImportJob(projectId, jobId, input)); }
  listManuscriptSources(projectId: string) { return this.#manuscript.listManuscriptSources(projectId); }
  getManuscriptSource(projectId: string, sourceId: string) { return this.#transaction(() => this.#manuscript.getManuscriptSource(projectId, sourceId), 'read'); }
  getManuscriptSourceBytes(projectId: string, sourceId: string) { return this.#manuscript.getManuscriptSourceBytes(projectId, sourceId); }
  getAcceptedExportSnapshot(projectId: string): AcceptedExportSnapshot {
    return this.#transaction(() => this.#acceptedExportSnapshot(projectId), 'read');
  }
  #acceptedExportSnapshot(projectId: string): AcceptedExportSnapshot {
      const project = this.getProject(projectId); this.#readHook?.();
      const chapters: AcceptedExportSnapshot['chapters'] = []; let bytes = 0;
      for (const row of this.#db.prepare('SELECT a.*,c.payload FROM accepted a JOIN candidates c ON c.id=a.candidate_id WHERE a.project_id=? ORDER BY a.chapter').iterate(projectId)) {
        const chapter = this.#acceptedRow(row); bytes += Buffer.byteLength(chapter.text);
        if (bytes > MAX_ACCEPTED_EXPORT_BYTES) fail('EXPORT_TOO_LARGE', 'Accepted manuscript exceeds the 64 MiB text export limit.');
        // Revision originals preserve the lineage back to an imported chapter.
        const title = this.#db.prepare(`WITH RECURSIVE lineage(id) AS (
          SELECT ? UNION SELECT o.candidate_id FROM lineage l JOIN candidates c ON c.id=l.id
          JOIN revision_originals o ON o.job_id=c.job_id AND o.chapter=json_extract(c.payload,'$.chapter')
          WHERE NOT EXISTS (SELECT 1 FROM structure_revision_writers w WHERE w.job_id=c.job_id)
        ) SELECT s.title,m.format FROM lineage l JOIN manuscript_candidates b ON b.candidate_id=l.id
          JOIN manuscript_sections s ON s.source_id=b.source_id AND s.source_order=b.source_order
          JOIN manuscript_sources m ON m.id=s.source_id LIMIT 1`).get(chapter.candidateId);
        const structuralLineage = this.#db.prepare(`WITH RECURSIVE lineage(id) AS (
          SELECT ? UNION SELECT o.candidate_id FROM lineage l JOIN candidates c ON c.id=l.id
          JOIN revision_originals o ON o.job_id=c.job_id AND o.chapter=json_extract(c.payload,'$.chapter')
          WHERE NOT EXISTS (SELECT 1 FROM structure_revision_writers w WHERE w.job_id=c.job_id)
        ) SELECT 1 FROM lineage l JOIN candidates c ON c.id=l.id JOIN structure_revision_writers w ON w.job_id=c.job_id LIMIT 1`).get(chapter.candidateId);
        const plannedTitle = structuralLineage ? this.getActivePlan(projectId)?.nodes.find(node => node.kind === 'chapter' && node.chapter === chapter.chapter)?.title : undefined;
        chapters.push({ ...chapter, ...(plannedTitle ? { title: plannedTitle } : title ? { title: String(title.title), sourceFormat: title.format as 'txt' | 'md' } : {}) });
      }
      return { project: { id: project.id, title: project.title }, chapters, createdAt: this.#now() };
  }
  getIllustratedExportSnapshot(projectId: string): IllustratedExportSnapshot {
    return this.#transaction(() => {
      const manuscript = this.#acceptedExportSnapshot(projectId), illustrations: IllustratedExportSnapshot['illustrations'] = [];
      for (const chapter of manuscript.chapters) {
        const binding = this.#images.binding(projectId, `chapter:${chapter.chapter}`);
        if (!binding || binding.target.kind !== 'chapter' || binding.target.visibility !== 'official'
          || binding.target.candidateId !== chapter.candidateId || binding.target.textHash !== chapter.textHash) continue;
        const output = storedImageOutput(this.#db, projectId, binding.outputId);
        illustrations.push({ binding, view: { hash: output.artifact.view.hash, bytes: output.artifact.view.bytes } });
      }
      const cover = this.#covers.workspace(projectId);
      return { manuscript, illustrations, cover: cover.compositionCurrent ? cover.composition : null };
    }, 'read');
  }
  getJob(projectId: string, jobId: string): NovelJob {
    const row = this.#db.prepare('SELECT * FROM jobs WHERE project_id=? AND id=?').get(projectId, jobId);
    if (!row) fail('JOB_NOT_FOUND', 'The job does not belong to this project.');
    return this.#job(row);
  }
  listJobs(projectId: string): NovelJob[] {
    this.getProject(projectId);
    return this.#db.prepare('SELECT * FROM jobs WHERE project_id=? ORDER BY rowid DESC').all(projectId).map(row => this.#job(row));
  }
  getJobConnectionId(projectId: string, jobId: string): string | null {
    this.getJob(projectId, jobId);
    const row = this.#db.prepare('SELECT connection_id FROM job_connections WHERE job_id=?').get(jobId);
    return row ? String(row.connection_id) : null;
  }
  exportProjectBackup(projectId: string): string { return this.#backup.exportProjectBackup(projectId); }
  exportProjectBackupFile(projectId: string, destination: string, options: BackupFileOptions) { return this.#backup.exportProjectBackupFile(projectId, destination, options); }
  inspectProjectBackupFile(path: string, options: BackupFileOptions) { return this.#backup.inspectProjectBackupFile(path, options); }
  restoreProjectBackupFile(path: string, restore: RestoreOptions, options: BackupFileOptions) { return this.#backup.restoreProjectBackupFile(path, restore, options); }
  restoreProjectPointFile(projectId: string, pointId: string, restore: { expectedProjectFingerprint: string }, options: BackupFileOptions) { return this.#backup.restoreProjectPointFile(projectId, pointId, restore, options); }
  inspectProjectBackup(text: string) { return this.#backup.inspectProjectBackup(text); }
  restoreProjectBackup(text: string, options: RestoreOptions) { return this.#backup.restoreProjectBackup(text, options); }
  listRestorePoints(projectId: string) { return this.#backup.listRestorePoints(projectId); }
  restoreProjectPoint(projectId: string, pointId: string, options: { expectedProjectFingerprint: string }) { return this.#backup.restoreProjectPoint(projectId, pointId, options); }
  setProjectArchived(projectId: string, archived: boolean, expectedProjectFingerprint?: string) { return this.#backup.setProjectArchived(projectId, archived, expectedProjectFingerprint); }
  getProjectArchiveState(projectId: string) { return this.#backup.getProjectArchiveState(projectId); }
  getRestoration(projectId: string) { return this.#backup.getRestoration(projectId); }
  getRestorationState(projectId: string) { return this.#backup.getRestorationState(projectId); }
  getJobRecovery(projectId: string, jobId: string) { return this.#transaction(() => this.#backup.getJobRecovery(projectId, jobId), 'read'); }
  configureRestoredJob(projectId: string, jobId: string, input: ConfigureRestoredJob) {
    assertBookCompletionConnection(this.#db, projectId, 'write', jobId, input.connectionId);
    assertMaterialApplicationConnection(this.#db, projectId, 'write', jobId, input.connectionId);
    assertStructurePlanConnection(this.#db, projectId, jobId, input.connectionId);
    return this.#backup.configureRestoredJob(projectId, jobId, input);
  }
  resolveJobMcpRuntime(lease: Lease, historicalServerId: string) { return this.#transaction(() => this.#backup.resolveJobMcpRuntime(lease, historicalServerId), 'read'); }
  installSkill(input: InstallSkillInput): SkillInstallation { return this.#transaction(() => this.#extensions.installSkill(input)); }
  getSkill(id: string): SkillInstallation { return this.#transaction(() => this.#extensions.getSkill(id), 'read'); }
  listSkills(): SkillInstallation[] { return this.#transaction(() => this.#extensions.listSkills(), 'read'); }
  upsertMcpServer(input: UpsertMcpServerInput): McpServerInstallation { return this.#transaction(() => this.#extensions.upsertMcpServer(input)); }
  getMcpServer(id: string): McpServerInstallation { return this.#transaction(() => this.#extensions.getMcpServer(id), 'read'); }
  listMcpServers(): McpServerInstallation[] { return this.#transaction(() => this.#extensions.listMcpServers(), 'read'); }
  setExtensionEnabled(kind: ExtensionKind, id: string, enabled: boolean): void { this.#transaction(() => this.#extensions.setExtensionEnabled(kind, id, enabled)); }
  setProjectExtensions(projectId: string, selection: ProjectExtensions | null): void { this.#transaction(() => { this.#backup.assertAvailable(projectId); this.#extensions.setProjectExtensions(projectId, selection); }); }
  getProjectExtensions(projectId: string): ProjectExtensions | null { return this.#extensions.getProjectExtensions(projectId); }
  getJobExtensions(projectId: string, jobId: string): JobExtensions { return this.#transaction(() => this.#extensions.getJobExtensions(projectId, jobId), 'read'); }
  beginExtensionCall(lease: Lease, input: ExtensionCallInput): ExtensionCallAdmission { return this.#transaction(() => {
    const admission = this.#extensions.beginExtensionCall(lease, input);
    if (admission.execute) this.#channels!.beginExtension(admission.call.id, this.#extensions.getJobExtensions(lease.projectId, lease.jobId).limits.maxResultBytes);
    return admission;
  }); }
  finishExtensionCall(lease: Lease, callId: string, outcome: ExtensionCallOutcome): ExtensionCall { return this.#transaction(() => {
    const call = this.#extensions.finishExtensionCall(lease, callId, outcome);
    this.#channels!.finishExtension(callId); return call;
  }); }
  listExtensionCalls(projectId: string, jobId: string, options?: { offset?: number; limit?: number }): ExtensionCall[] { return this.#transaction(() => this.#extensions.listExtensionCalls(projectId, jobId, options), 'read'); }
  listExtensionCallSummaries(projectId: string, jobId: string, options?: { before?: number; limit?: number }): ExtensionCallSummary[] { return this.#transaction(() => this.#extensions.listExtensionCallSummaries(projectId, jobId, options), 'read'); }
  readExtensionArtifact(projectId: string, jobId: string, artifactId: string, options?: { offset?: number; limit?: number }): ExtensionArtifactPage { return this.#extensions.readExtensionArtifact(projectId, jobId, artifactId, options); }
  claimJob(projectId: string, jobId: string, leaseMs = 30000): Lease {
    this.#duration(leaseMs);
    return this.#transaction(() => this.#claimJob(projectId, jobId, leaseMs));
  }
  #claimJob(projectId: string, jobId: string, leaseMs: number): Lease {
    assertBookCompletionChild(this.#db, projectId, 'write', jobId);
    assertMaterialApplicationChild(this.#db, projectId, 'write', jobId);
    assertStructurePlanChild(this.#db, projectId, jobId);
    this.#backup.assertAvailable(projectId); this.#backup.assertRecovered(projectId, jobId); this.#manuscript.assertConfigured(projectId, jobId);
    this.#bookReview.assertWritingAvailable(projectId);
    const job = this.getJob(projectId, jobId);
    if (job.status !== 'queued' && !(job.status === 'running' && job.leaseUntil !== null && job.leaseUntil <= this.#now())) fail('JOB_NOT_CLAIMABLE', 'Job must be queued, or its previous worker lease must have expired.');
    const token = randomUUID(), fence = job.fence + 1;
    this.#db.prepare("UPDATE jobs SET status='running',lease_token=?,lease_until=?,fence=?,reason=NULL WHERE id=?").run(token, this.#now() + leaseMs, fence, jobId);
    this.#event(projectId, jobId, job.status === 'running' ? 'job.recovered' : 'job.claimed', { fence });
    return { projectId, jobId, token, fence };
  }
  heartbeat(lease: Lease, leaseMs = 30000): void {
    this.#duration(leaseMs);
    this.#transaction(() => {
      this.#assertLease(lease, false);
      this.#db.prepare('UPDATE jobs SET lease_until=? WHERE id=?').run(this.#now() + leaseMs, lease.jobId);
    });
  }
  #stop(projectId: string, jobId: string, status: 'paused' | 'cancelled' | 'blocked', reason: string): NovelJob {
    const job = this.getJob(projectId, jobId);
    if (['completed', 'cancelled'].includes(job.status)) fail('JOB_TERMINAL', 'This job has already ended.');
    if (job.status === status && job.reason === reason.slice(0, 2000)) return job;
    this.#db.prepare('UPDATE jobs SET status=?,reason=?,lease_token=NULL,lease_until=NULL,fence=fence+1 WHERE id=?').run(status, reason.slice(0, 2000), jobId);
    if (status === 'cancelled' && job.revision) this.#db.prepare("UPDATE revision_jobs SET status='discarded' WHERE job_id=? AND status='staging'").run(jobId);
    if (status === 'cancelled' && job.revision?.structure) this.#structureRevision.markWriterCancelled(projectId, jobId);
    this.#event(projectId, jobId, `job.${status}`, { reason: reason.slice(0, 2000) });
    return this.getJob(projectId, jobId);
  }
  pauseJob(projectId: string, jobId: string, reason = 'Paused by user'): NovelJob {
    return this.#transaction(() => this.#stop(projectId, jobId, 'paused', reason));
  }
  pauseOwnedJob(lease: Lease, reason = 'Worker stopped'): NovelJob {
    return this.#transaction(() => { this.#assertLease(lease, false); return this.#stop(lease.projectId, lease.jobId, 'paused', reason); });
  }
  /** Cleanup only: an expired owner can give up its unchanged claim, never
   * renew it or adopt work. Restore/archive and a replacement claim win. */
  pauseExpiredOwnedJob(lease: Lease, reason = 'worker-lease-expired'): NovelJob {
    return this.#transaction(() => {
      const job = this.getJob(lease.projectId, lease.jobId);
      if (this.#backup.getProjectArchiveState(lease.projectId).archived || job.status !== 'running'
        || job.leaseToken !== lease.token || job.fence !== lease.fence || job.leaseUntil === null || job.leaseUntil > this.#now()) return job;
      return this.#stop(lease.projectId, lease.jobId, 'paused', reason);
    });
  }
  pauseQueuedJob(projectId: string, jobId: string, expectedFence: number, reason = 'Unclaimed work stopped'): NovelJob {
    if (!Number.isSafeInteger(expectedFence) || expectedFence < 0) fail('INVALID_INPUT', 'A valid queue generation is required.');
    return this.#transaction(() => {
      const job = this.getJob(projectId, jobId);
      if (job.status !== 'queued' || job.fence !== expectedFence) return job;
      return this.#stop(projectId, jobId, 'paused', reason);
    });
  }
  cancelJob(projectId: string, jobId: string): NovelJob {
    return this.#transaction(() => this.#stop(projectId, jobId, 'cancelled', 'Cancelled by user'));
  }
  selectionProposal(projectId: string, jobId: string): SelectionProposal {
    const row = this.#db.prepare('SELECT instruction,target_chapter FROM revision_jobs WHERE project_id=? AND job_id=?').get(projectId, jobId);
    if (!row) fail('INVALID_PHASE', 'Missing suggestion.');
    const input = readSelection(String(row.instruction));
    if (input.chapter !== row.target_chapter) fail('INVALID_INPUT', 'Wrong suggestion basis.');
    const event = this.#db.prepare("SELECT data FROM events WHERE project_id=? AND job_id=? AND type='selection.ready' ORDER BY sequence DESC LIMIT 1").get(projectId, jobId);
    if (!event) return input;
    const { replacement } = parse<{ replacement: string }>(event.data);
    if (!validSelectionText(replacement, 12000)) fail('INVALID_INPUT', 'Invalid suggestion output.');
    return { ...input, replacement };
  }
  finishSelection(lease: Lease, replacement: string): NovelJob {
    return this.#transaction(() => {
      const job = this.#assertLease(lease);
      if (!job.revision?.selection || job.candidateId || job.completedChapters || job.phase !== 'draft')
        fail('INVALID_PHASE', 'Only a live preview can produce a suggestion.');
      const input = this.selectionProposal(job.projectId, job.id);
      if (input.replacement !== undefined || !validSelectionText(replacement, 12000))
        fail('INVALID_INPUT', 'Invalid suggestion.');
      // Release the whole private revision in the same transaction as its
      // result. Neither recovery nor resume can turn it into an accepted edit.
      const closed = this.#stop(job.projectId, job.id, 'cancelled', 'selection-ready');
      this.#event(job.projectId, job.id, 'selection.ready', { chapter: input.chapter, replacement });
      return closed;
    });
  }
  resumeJob(projectId: string, jobId: string): NovelJob {
    return this.#transaction(() => this.#resumeJob(projectId, jobId));
  }
  #resumeJob(projectId: string, jobId: string): NovelJob {
      this.#backup.assertAvailable(projectId); this.#backup.assertRecovered(projectId, jobId); this.#manuscript.assertConfigured(projectId, jobId);
      const job = this.getJob(projectId, jobId);
      if (!['paused', 'blocked'].includes(job.status)) fail('JOB_NOT_RESUMABLE', 'Only paused or blocked jobs can be resumed.');
      if (this.#creation.job(projectId,jobId).state?.status === 'blocked') fail('CREATION_RESTART_REQUIRED', 'Explicitly prepare a new opening design round before continuing.');
      this.#db.prepare("UPDATE jobs SET status='queued',reason=NULL WHERE id=?").run(jobId);
      this.#event(projectId, jobId, 'job.resumed');
      return this.getJob(projectId, jobId);
  }
  prepareJobResume(projectId: string, jobId: string, budget?: ModelBudget): NovelJob {
    if (budget !== undefined) validateModelBudget(budget);
    return this.#transaction(() => {
      assertBookCompletionChild(this.#db, projectId, 'write', jobId);
      assertMaterialApplicationChild(this.#db, projectId, 'write', jobId);
      assertStructurePlanChild(this.#db, projectId, jobId);
      if (budget !== undefined) assertBookCompletionBudget(this.#db, projectId, 'write', jobId, budget);
      if (budget !== undefined) assertMaterialApplicationBudget(this.#db, projectId, 'write', jobId, budget);
      if (budget !== undefined) assertStructurePlanBudget(this.#db, projectId, jobId, budget);
      this.#backup.assertAvailable(projectId); this.#backup.assertRecovered(projectId, jobId); this.#manuscript.assertConfigured(projectId, jobId);
      let job = this.getJob(projectId, jobId);
      if (job.status === 'running') {
        if (job.leaseUntil === null || job.leaseUntil > this.#now()) fail('JOB_BUSY', 'The previous writer lease is still active.');
        // The expiry check and fencing write share the same lock. A concurrent claim
        // either wins before this transaction and is rejected here, or waits for it.
        job = this.#stop(projectId, jobId, 'paused', 'recovered-after-interruption');
      }
      if (!['queued', 'paused', 'blocked'].includes(job.status)) fail('JOB_NOT_RESUMABLE', 'This job cannot be resumed.');
      if (this.#creation.job(projectId,jobId).state?.status === 'blocked') fail('CREATION_RESTART_REQUIRED', 'Explicitly prepare a new opening design round before continuing.');
      if (budget !== undefined) {
        this.#db.prepare('UPDATE model_budgets SET payload=? WHERE job_id=?').run(json(budget), jobId);
        this.#event(projectId, jobId, 'model.budget-changed', { budget });
      }
      if (job.status !== 'queued') {
        this.#db.prepare("UPDATE jobs SET status='queued',reason=NULL WHERE id=?").run(jobId);
        this.#event(projectId, jobId, 'job.resumed');
      }
      return this.getJob(projectId, jobId);
    });
  }
  blockJob(lease: Lease, reason: string): NovelJob {
    return this.#transaction(() => { this.#assertLease(lease, false); return this.#stop(lease.projectId, lease.jobId, 'blocked', reason); });
  }
  setPhase(lease: Lease, phase: 'draft' | 'check' | 'revise' | 'commit'): void {
    if (!['draft', 'check', 'revise', 'commit'].includes(phase)) fail('INVALID_PHASE', 'Unknown job phase.');
    this.#transaction(() => {
      const job = this.#assertLease(lease);
      if (job.phase === 'intent' || job.completedChapters >= job.targetChapters) fail('INVALID_PHASE', 'The published batch must finish its writing intent before any more chapters.');
      if ((phase === 'draft') !== (job.candidateId === null)) fail('INVALID_PHASE', 'A saved candidate must finish checks/revision before the next draft.');
      this.#db.prepare('UPDATE jobs SET phase=? WHERE id=?').run(phase, lease.jobId);
    });
  }
  saveCandidate(lease: Lease, input: NewCandidate): Candidate {
    return this.#transaction(() => {
      this.#assertLease(lease);
      if (this.#requiresPagedRepair(lease.projectId, lease.jobId))
        fail('BOOK_REPAIR_WORK_INCOMPLETE', 'This candidate must be materialized from its complete adopted repair pass.');
      return this.#saveCandidate(lease, input);
    });
  }
  #saveCandidate(lease: Lease, input: NewCandidate, recoveredReadScope?: CanonReadScope): Candidate {
    validateCandidateText(input.text);
      const job = this.#assertLease(lease), project = this.#runProject(job);
      if (job.revision?.selection) fail('INVALID_PHASE', 'Suggestions cannot create candidates.');
      if (job.phase === 'intent' || job.completedChapters >= job.targetChapters) fail('INVALID_PHASE', 'The published batch cannot add another candidate.');
      this.#creation.assertReady(lease.projectId, lease.jobId);
      const readScope = recoveredReadScope ?? (input.readScopeId ? this.#canon.prepareBinding(lease, input.readScopeId, 'candidate') : undefined);
      if (readScope && readScope.contextId !== (input.contextId ?? null)) fail('CANON_BINDING', 'Candidate context must match its canonical read scope.');
      if (input.baseCanonRevision !== project.canonRevision || input.policyHash !== project.policyHash) fail('STALE_BASIS', 'Regenerate or explicitly rebase against the current story and policy.');
      const narrativeContext = this.#narrative.assertContext(lease, input.contextId);
      let attempt = 0;
      if (job.candidateId) {
        if (input.parentId !== job.candidateId) fail('INVALID_PARENT', 'A revision must descend from the active candidate.');
        const parent = this.getCandidate(lease.projectId, job.candidateId);
        attempt = parent.attempt + 1;
        if (attempt > project.policy.maxRevisions) fail('REVISION_LIMIT', 'The configured revision limit has been reached.');
      } else if (input.parentId) fail('INVALID_PARENT', 'An initial draft cannot have a parent from another chapter.');
      const candidate: Candidate = { id: randomUUID(), projectId: lease.projectId, jobId: lease.jobId,
        chapter: job.startChapter + job.completedChapters, parentId: input.parentId ?? null, attempt,
        text: input.text, textHash: hashText(input.text), baseCanonRevision: input.baseCanonRevision,
        policyHash: input.policyHash, createdAt: this.#now() };
      if (candidate.chapter !== project.acceptedChapterCount + 1) fail('CHAPTER_ORDER', 'The job is not at the next accepted chapter.');
      this.#db.prepare('INSERT INTO candidates(id,project_id,job_id,payload) VALUES (?,?,?,?)').run(candidate.id, candidate.projectId, candidate.jobId, json(candidate));
      this.#manuscript.bindCandidate(lease, candidate);
      if (readScope) this.#canon.bind(readScope, 'candidate', candidate.id);
      this.#narrative.bindCandidate(candidate, narrativeContext);
      this.#db.prepare("UPDATE jobs SET candidate_id=?,phase='check' WHERE id=?").run(candidate.id, lease.jobId);
      this.#event(lease.projectId, lease.jobId, 'candidate.saved', { candidateId: candidate.id, chapter: candidate.chapter, attempt });
      return candidate;
  }
  getCandidate(projectId: string, candidateId: string): Candidate {
    const row = this.#db.prepare('SELECT payload FROM candidates WHERE id=? AND project_id=?').get(candidateId, projectId);
    if (!row) fail('CANDIDATE_NOT_FOUND', 'The candidate does not belong to this project.');
    return parse<Candidate>(row.payload);
  }
  // A later retry can replace check_heads without replacing the original
  // report. Resolve immutable event references within their own task.
  getWritingEntry(projectId: string, jobId: string, sequence: number) {
    const missing = (): never => fail('NOT_FOUND', 'Writing record unavailable.');
    if (!Number.isSafeInteger(sequence) || sequence <= 0) return missing();
    const event = this.#db.prepare('SELECT type,data FROM events WHERE project_id=? AND job_id=? AND sequence=?').get(projectId, jobId, sequence);
    if (!event || !['check.recorded', 'chapter.staged', 'chapter.committed', 'candidate.saved'].includes(String(event.type))) return missing();
    const data = parse<JobEvent['data']>(event.data);
    if (typeof data.candidateId !== 'string') return missing();
    const candidate = this.getCandidate(projectId, data.candidateId);
    if (candidate.jobId !== jobId || candidate.projectId !== projectId || candidate.id !== data.candidateId) return missing();
    let report: CheckReport | null = null;
    if (event.type === 'check.recorded') {
      if (typeof data.reportId !== 'string') return missing();
      const row = this.#db.prepare('SELECT payload FROM reports WHERE id=? AND project_id=? AND candidate_id=?').get(data.reportId, projectId, candidate.id);
      if (!row) return missing();
      report = parse<CheckReport>(row.payload);
      if (report.id !== data.reportId || report.candidateId !== candidate.id || report.projectId !== projectId || report.textHash !== candidate.textHash) return missing();
    }
    return { candidate, report, current: !!this.getAcceptedRevision(projectId, candidate.id) };
  }
  getChecks(projectId: string, candidateId: string): CheckReport[] {
    this.getCandidate(projectId, candidateId);
    return this.#db.prepare('SELECT r.payload FROM check_heads h JOIN reports r ON r.id=h.report_id WHERE r.project_id=? AND h.candidate_id=? ORDER BY r.kind').all(projectId, candidateId).map(row => parse<CheckReport>(row.payload));
  }
  recordCheck(lease: Lease, input: NewCheck, readScopeId?: string): CheckReport {
    return this.#transaction(() => {
      const job = this.#assertLease(lease);
      if (input.projectId !== lease.projectId || input.candidateId !== job.candidateId) fail('WRONG_CANDIDATE', 'Report must target this worker’s active candidate.');
      const candidate = this.getCandidate(lease.projectId, input.candidateId);
      this.#narrative.assertCandidate(lease, candidate.id);
      if (input.textHash !== candidate.textHash || input.baseCanonRevision !== candidate.baseCanonRevision || input.policyHash !== candidate.policyHash) fail('REPORT_BINDING', 'The report does not describe this text/context/policy.');
      if (!['continuity', 'state', 'style'].includes(input.kind) || !['pass', 'fail', 'unavailable'].includes(input.status) ||
        !Array.isArray(input.issues) || typeof input.summary !== 'string' || input.summary.length > 100_000) fail('INVALID_REPORT', 'Malformed check report.');
      const report: CheckReport = { ...structuredClone(input), id: randomUUID(), createdAt: this.#now() };
      const readScope = readScopeId ? this.#canon.prepareBinding(lease, readScopeId, 'report', report) : undefined;
      // Store failed observations too. Gate validates semantic structure and every source at commit.
      this.#db.prepare('INSERT INTO reports(id,project_id,candidate_id,kind,payload) VALUES (?,?,?,?,?)').run(report.id, report.projectId, report.candidateId, report.kind, json(report));
      if (readScope) this.#canon.bind(readScope, 'report', report.id);
      this.#db.prepare('INSERT INTO check_heads(candidate_id,kind,report_id) VALUES (?,?,?) ON CONFLICT(candidate_id,kind) DO UPDATE SET report_id=excluded.report_id').run(report.candidateId, report.kind, report.id);
      this.#event(lease.projectId, lease.jobId, 'check.recorded', { candidateId: report.candidateId, kind: report.kind, status: report.status, reportId: report.id });
      return report;
    });
  }
  #resolveSpan(candidate: Candidate, span: SourceSpan): boolean {
    const source = span.revisionId === candidate.id ? candidate : this.getRunAcceptedRevision(candidate.projectId, candidate.jobId, span.revisionId);
    if (!source || (span.revisionId !== candidate.id && source.chapter >= candidate.chapter)) return false;
    const chars = [...source.text];
    return Number.isSafeInteger(span.start) && Number.isSafeInteger(span.end) && span.start >= 0 && span.end > span.start && span.end <= chars.length && chars.slice(span.start, span.end).join('') === span.quote;
  }
  #acceptedRow(row: Row): AcceptedChapter {
    const candidate = parse<Candidate>(row.payload);
    return { projectId: String(row.project_id), chapter: Number(row.chapter), candidateId: candidate.id,
      canonRevision: Number(row.canon_revision), text: candidate.text, textHash: candidate.textHash, committedAt: Number(row.committed_at) };
  }
  validateStateProposal(lease: Lease, candidateId: string, delta: StateDelta): void {
    this.#transaction(() => {
      const job = this.#assertLease(lease), project = this.#runProject(job), candidate = this.getCandidate(project.id, candidateId);
      if (candidate.jobId !== job.id || job.candidateId !== candidate.id) fail('WRONG_CANDIDATE', 'Only the active candidate can propose state.');
      if (candidate.baseCanonRevision !== project.canonRevision) fail('STALE_CANON', 'The proposal must use its current branch prefix.');
      validateDelta(delta, span => this.#resolveSpan(candidate, span));
      const canon = this.#canonAt(project.id, project.canonRevision);
      this.#stateEffects(project.id, candidate, canon, delta);
    }, 'read');
  }
  /** Derive both indexes before any acceptance writes, against the same branch prefix. */
  #stateEffects(projectId: string, candidate: Candidate, canon: CanonSnapshot, delta: StateDelta) {
    const networkBefore = isStoryStateDelta(delta) ? this.#network.load(projectId, canon.revision) : { records: [] };
    const stateDelta = isStoryStateDelta(delta) ? normalizeStoryState(delta, candidate.id, networkBefore) : unwrapStateDelta(delta);
    const before = isTemporalDelta(stateDelta) || isStoryStateDelta(delta)
      ? this.#temporal.load(projectId, canon.revision) : { assertions: [], bindings: [], axes: [] };
    const temporal = isTemporalDelta(stateDelta) ? applyTemporalDelta(before, stateDelta, candidate.id, canon) : null;
    const projection = temporal?.projection ?? stateDelta as import('./types.js').CanonDelta;
    validateDeltaTargets(canon, projection);
    if (!isStoryStateDelta(delta)) return { projection, temporal, network: null };
    const changed = new Set([...projection.upsert, ...projection.remove].map(entry => entry.id));
    const after = temporal ? applyTemporalEffect(before, temporal)
      : { ...before, bindings: before.bindings.filter(binding => !changed.has(binding.entryId)) };
    const network = applyNetworkDelta(networkBefore, delta.network, candidate.id, candidate.chapter,
      { before, after, delta: stateDelta, ...(temporal ? { effect: temporal } : {}) });
    return { projection, temporal, network };
  }
  getStoryNetwork(projectId: string, canonRevision?: number) {
    return this.#transaction(() => {
      const project = this.getProject(projectId);
      return this.#network.load(projectId, canonRevision ?? project.canonRevision);
    }, 'read');
  }
  queryStoryNetwork(projectId: string, input: NetworkQueryRequest) {
    return this.#transaction(() => this.#networkBrowser.query(projectId, input), 'read');
  }
  queryStoryNetworkFilterOptions(projectId: string, input: NetworkFilterOptionsRequest) {
    return this.#transaction(() => this.#networkBrowser.filterOptions(projectId, input), 'read');
  }
  readStoryNetworkSource(projectId: string, input: NetworkSourceRequest) {
    return this.#transaction(() => this.#networkBrowser.source(projectId, input), 'read');
  }
  findNetworkRevision(projectId: string, input: NetworkRevisionRequest) {
    return this.#transaction(() => this.#networkRevisions.find(projectId, input), 'read');
  }
  createNetworkRevision(projectId: string, input: NetworkRevisionRequest) {
    return this.#transaction(() => this.#networkRevisions.create(projectId, input));
  }
  getNetworkRevisionSource(projectId: string, jobId: string) {
    return this.#transaction(() => { this.getJob(projectId, jobId); return this.#networkRevisions.source(projectId, jobId); }, 'read');
  }
  getNetworkRevisionSourceHash(projectId: string, jobId: string): string | null {
    return this.#transaction(() => { this.getJob(projectId, jobId);
      const row = this.#db.prepare('SELECT network_source_hash FROM revision_jobs WHERE project_id=? AND job_id=?').get(projectId, jobId);
      return row?.network_source_hash == null ? null : String(row.network_source_hash);
    }, 'read');
  }
  getNetworkRevisionSourceForLease(lease: Lease) {
    return this.#transaction(() => { this.#assertChapterLease(lease); return this.#networkRevisions.source(lease.projectId, lease.jobId); }, 'read');
  }
  commitCandidate(lease: Lease, input: { candidateId: string; operationId: string }): CommitResult {
    if (!validText(input.operationId, 200)) fail('INVALID_OPERATION', 'Provide a stable operation ID.');
    const result = this.#transaction(() => {
      const receipt = this.#db.prepare('SELECT candidate_id,result FROM receipts WHERE project_id=? AND operation_id=?').get(lease.projectId, input.operationId);
      if (receipt) {
        if (receipt.candidate_id !== input.candidateId) fail('IDEMPOTENCY_CONFLICT', 'This operation ID belongs to another candidate.');
        // After an uncertain acknowledgement, a finished job no longer has a lease; replay is read-only.
        const original = parse<AcceptedChapter>(receipt.result);
        const candidate = this.getCandidate(lease.projectId, input.candidateId);
        if (candidate.jobId !== lease.jobId) fail('WRONG_JOB', 'This receipt belongs to another job.');
        return { chapter: original, replayed: true };
      }
      const job = this.#assertLease(lease), project = this.#runProject(job);
      this.#creation.assertReady(lease.projectId, lease.jobId);
      if (job.revision?.selection) fail('INVALID_PHASE', 'Suggestions cannot be published.');
      if (job.candidateId !== input.candidateId) fail('WRONG_CANDIDATE', 'Only the active candidate can be committed.');
      const candidate = this.getCandidate(lease.projectId, input.candidateId);
      if (candidate.jobId !== lease.jobId || candidate.chapter !== project.acceptedChapterCount + 1) fail('CHAPTER_ORDER', 'Candidate does not match the next chapter.');
      // A compact repair plan is not evidence that this candidate satisfies its
      // targets. The paged work executor must establish that separate authority.
      if (this.#requiresPagedRepair(lease.projectId, lease.jobId)
        && !this.#bookRepairWork.commitCoverage(lease.projectId, lease.jobId, candidate.id))
        fail('BOOK_REPAIR_WORK_INCOMPLETE', 'The current candidate does not yet have complete adopted repair-work coverage.');
      this.#narrative.assertCandidate(lease, candidate.id);
      const reports = this.getChecks(lease.projectId, candidate.id);
      const gate = evaluateGate(candidate, reports, project.policy, project.canonRevision, project.policyHash, span => this.#resolveSpan(candidate, span));
      if (!gate.allowed || !gate.delta) fail('QUALITY_BLOCKED', gate.reasons.join('; ') || 'Required checks have not passed.');
      const canon = this.#canonAt(lease.projectId, project.canonRevision), entries = new Map(canon.entries.map(entry => [entry.id, entry]));
      const { temporal, projection, network } = this.#stateEffects(project.id, candidate, canon, gate.delta);
      for (const removal of projection.remove) {
        entries.delete(removal.id);
      }
      for (const entry of projection.upsert) {
        entries.set(entry.id, entry);
      }
      // Private branches retain immutable snapshots even after cancellation; never reuse their IDs.
      const nextRevision = Number(this.#db.prepare('SELECT MAX(revision)+1 AS revision FROM snapshots WHERE project_id=?').get(project.id)!.revision);
      const accepted: AcceptedChapter = { projectId: project.id, chapter: candidate.chapter, candidateId: candidate.id,
        canonRevision: nextRevision, text: candidate.text, textHash: candidate.textHash, committedAt: this.#now() };
      this.#db.prepare('INSERT INTO snapshots(project_id,revision,entries) VALUES (?,?,?)').run(project.id, nextRevision, json([...entries.values()]));
      this.#db.prepare('INSERT INTO chapter_versions VALUES (?,?,?,?,?,?,?,?)').run(candidate.id, project.id, candidate.chapter, nextRevision, accepted.committedAt,
        job.revision ? 0 : 1, json(gate.delta), json(reports.map(report => report.id)));
      if (temporal) this.#temporal.write(project.id, nextRevision, temporal);
      else this.#temporal.legacy(project.id, nextRevision, projection);
      if (network) this.#network.write(project.id, nextRevision, network);
      if (job.revision) {
        this.#db.prepare('INSERT INTO revision_staged VALUES (?,?,?,?,?,?)').run(job.id, project.id, candidate.chapter, candidate.id, nextRevision, accepted.committedAt);
        this.#db.prepare('UPDATE revision_jobs SET working_canon_revision=? WHERE job_id=?').run(nextRevision, job.id);
      } else {
        this.#db.prepare('INSERT INTO accepted(project_id,chapter,candidate_id,canon_revision,committed_at) VALUES (?,?,?,?,?)').run(project.id, candidate.chapter, candidate.id, nextRevision, accepted.committedAt);
        this.#narrative.updateMemory(project.id, projection);
        this.#db.prepare('UPDATE projects SET canon_revision=?,chapter_count=? WHERE id=?').run(nextRevision, candidate.chapter, project.id);
      }
      this.#narrative.acceptCandidate(candidate);
      const completed = job.completedChapters + 1, done = completed === job.targetChapters;
      if (job.revision && done) {
        this.#assertRevisionBasis(job);
        const count = Number(this.#db.prepare('SELECT COUNT(*) AS count FROM revision_staged WHERE job_id=?').get(job.id)!.count);
        if (count !== job.targetChapters) fail('REVISION_INCOMPLETE', 'Every chapter in the suffix must be reviewed before publication.');
        this.#db.prepare('DELETE FROM accepted WHERE project_id=? AND chapter>=?').run(project.id, job.startChapter);
        this.#db.prepare('INSERT INTO accepted SELECT project_id,chapter,candidate_id,canon_revision,committed_at FROM revision_staged WHERE job_id=?').run(job.id);
        this.#db.prepare('UPDATE chapter_versions SET published=1 WHERE candidate_id IN (SELECT candidate_id FROM revision_staged WHERE job_id=?)').run(job.id);
        this.#db.prepare('UPDATE projects SET canon_revision=?,chapter_count=? WHERE id=?')
          .run(nextRevision, job.revision.structure?.finalChapterCount ?? job.revision.originalChapterCount, project.id);
        this.#narrative.publishRevision(project.id, job.id);
        this.#narrative.rebuildMemory(project.id, { revision: nextRevision, entries: [...entries.values()] });
        this.#db.prepare("UPDATE revision_jobs SET status='published' WHERE job_id=?").run(job.id);
        if (job.revision.structure) this.#structureRevision.recordWriterPublication(project.id, job.id);
        const materialOwner = this.#db.prepare('SELECT application_id FROM material_application_adoptions WHERE project_id=? AND json_extract(payload,\'$.writerJobId\')=?').get(project.id, job.id);
        if (materialOwner) {
          const record = loadMaterialApplicationAdoption(this.#db, project.id, String(materialOwner.application_id));
          if (!record) fail('MATERIAL_APPLICATION_ADOPTION_CHANGED', 'The private material writer lost its adoption.');
          this.#publishMaterialApplication(record.adoption);
        }
        this.#event(project.id, job.id, 'revision.published', { targetChapter: job.startChapter, originalCanonRevision: job.revision.expectedOfficialCanonRevision, canonRevision: nextRevision });
      }
      const intent = done && isBookIntentWriter(this.#db, job.projectId, job.id), terminal = done && !intent;
      this.#db.prepare('UPDATE jobs SET completed_chapters=?,candidate_id=NULL,phase=?,status=?,lease_token=?,lease_until=? WHERE id=?').run(completed,
        intent ? 'intent' : done ? 'done' : 'draft', terminal ? 'completed' : 'running', terminal ? null : job.leaseToken, terminal ? null : job.leaseUntil, job.id);
      this.#event(project.id, job.id, job.revision ? 'chapter.staged' : 'chapter.committed', { candidateId: candidate.id, chapter: candidate.chapter, canonRevision: nextRevision, operationId: input.operationId });
      if (done) this.#event(project.id, job.id, intent ? 'job.awaiting-book-intent' : 'job.completed');
      this.#db.prepare('INSERT INTO receipts(project_id,operation_id,candidate_id,result) VALUES (?,?,?,?)').run(project.id, input.operationId, candidate.id, json(accepted));
      this.#hook?.('before-commit');
      return { chapter: accepted, replayed: false };
    });
    if (!result.replayed) this.#hook?.('after-commit');
    return result;
  }
  listAccepted(projectId: string): AcceptedChapter[] {
    this.getProject(projectId);
    return this.#db.prepare('SELECT a.*,c.payload FROM accepted a JOIN candidates c ON c.id=a.candidate_id WHERE a.project_id=? ORDER BY a.chapter').all(projectId).map(row => this.#acceptedRow(row));
  }
  listChapterSummaries(projectId: string): ChapterSummary[] {
    this.getProject(projectId);
    return this.#db.prepare(`SELECT a.*,json_extract(c.payload,'$.textHash') AS text_hash,length(json_extract(c.payload,'$.text')) AS characters
      FROM accepted a JOIN candidates c ON c.id=a.candidate_id WHERE a.project_id=? ORDER BY a.chapter`).all(projectId).map(row => ({
      projectId, chapter: Number(row.chapter), candidateId: String(row.candidate_id), canonRevision: Number(row.canon_revision),
      textHash: String(row.text_hash), committedAt: Number(row.committed_at), characters: Number(row.characters),
    }));
  }
  getAcceptedChapter(projectId: string, chapter: number): AcceptedChapter {
    const row = this.#db.prepare('SELECT a.*,c.payload FROM accepted a JOIN candidates c ON c.id=a.candidate_id WHERE a.project_id=? AND a.chapter=?').get(projectId, chapter);
    if (!row) fail('CHAPTER_NOT_FOUND', 'The accepted chapter does not exist.');
    return this.#acceptedRow(row);
  }
  getAcceptedRevision(projectId: string, revisionId: string): AcceptedChapter | undefined {
    const row = this.#db.prepare('SELECT a.*,c.payload FROM accepted a JOIN candidates c ON c.id=a.candidate_id WHERE a.project_id=? AND a.candidate_id=?').get(projectId, revisionId);
    return row ? this.#acceptedRow(row) : undefined;
  }
  listChapterVersions(projectId: string, chapter: number): AcceptedChapter[] {
    this.getProject(projectId);
    if (!Number.isSafeInteger(chapter) || chapter < 1) fail('INVALID_INPUT', 'Choose a chapter number.');
    return this.#db.prepare('SELECT a.*,c.payload FROM chapter_versions a JOIN candidates c ON c.id=a.candidate_id WHERE a.project_id=? AND a.chapter=? AND a.published=1 ORDER BY a.canon_revision DESC')
      .all(projectId, chapter).map(row => this.#acceptedRow(row));
  }
  getRunAcceptedRevision(projectId: string, jobId: string, revisionId: string): AcceptedChapter | undefined {
    const job = this.getJob(projectId, jobId);
    if (!job.revision) return this.getAcceptedRevision(projectId, revisionId);
    const row = this.#db.prepare(`SELECT a.*,c.payload FROM (
      SELECT project_id,chapter,candidate_id,canon_revision,committed_at FROM revision_originals WHERE job_id=? AND chapter<? AND candidate_id=?
      UNION ALL SELECT project_id,chapter,candidate_id,canon_revision,committed_at FROM revision_staged WHERE job_id=? AND candidate_id=?
    ) a JOIN candidates c ON c.id=a.candidate_id`).get(jobId, job.revision.targetChapter, revisionId, jobId, revisionId);
    return row ? this.#acceptedRow(row) : undefined;
  }
  getJobAcceptedChapter(projectId: string, jobId: string, chapter: number): AcceptedChapter {
    const job = this.getJob(projectId, jobId);
    const row = job.revision ? this.#db.prepare(`SELECT a.*,c.payload FROM (
      SELECT project_id,chapter,candidate_id,canon_revision,committed_at FROM revision_originals WHERE job_id=? AND chapter<? AND chapter=?
      UNION ALL SELECT project_id,chapter,candidate_id,canon_revision,committed_at FROM revision_staged WHERE job_id=? AND chapter=?
    ) a JOIN candidates c ON c.id=a.candidate_id`).get(jobId, job.revision.targetChapter, chapter, jobId, chapter) :
      this.#db.prepare('SELECT a.*,c.payload FROM chapter_versions a JOIN candidates c ON c.id=a.candidate_id WHERE a.project_id=? AND c.job_id=? AND a.chapter=? AND a.published=1 ORDER BY a.canon_revision DESC LIMIT 1').get(projectId, jobId, chapter);
    if (!row) fail('CHAPTER_NOT_FOUND', 'This chapter has not been accepted in the job.');
    return this.#acceptedRow(row);
  }
  getActivePlan(projectId: string): NarrativePlan | null { return this.#narrative.getActivePlan(projectId); }
  getRunPlan(projectId: string, jobId: string): NarrativePlan | null { return this.#narrative.getRunPlan(projectId, jobId); }
  getPlan(projectId: string, revision: number): NarrativePlan { return this.#narrative.getPlan(projectId, revision); }
  getJobPlan(projectId: string, jobId: string): JobPlanBinding { return this.#narrative.getJobPlan(projectId, jobId); }
  prepareMaterialUpdateInput(...args: Parameters<MaterialUpdateStoreApi['prepareMaterialUpdateInput']>) {
    return this.#transaction(() => prepareStoredMaterialUpdateInput(this.#db, ...args, (project, ref) => loadCreativeDesign(this.#db, project, ref)), 'read');
  }
  createMaterialUpdateTask(...args: Parameters<MaterialUpdateStoreApi['createMaterialUpdateTask']>) { return this.#transaction(() => this.#materialUpdates.create(...args)); }
  findMaterialUpdateTask(...args: Parameters<MaterialUpdateStoreApi['findMaterialUpdateTask']>) { return this.#transaction(() => this.#materialUpdates.find(...args), 'read'); }
  getMaterialUpdateTask(...args: Parameters<MaterialUpdateStoreApi['getMaterialUpdateTask']>) { return this.#transaction(() => this.#materialUpdates.get(...args), 'read'); }
  getMaterialUpdateTaskByRequestId(...args: Parameters<MaterialUpdateStoreApi['getMaterialUpdateTaskByRequestId']>) { return this.#transaction(() => this.#materialUpdates.byRequestId(...args), 'read'); }
  listMaterialUpdateTasks(...args: Parameters<MaterialUpdateStoreApi['listMaterialUpdateTasks']>) { return this.#transaction(() => this.#materialUpdates.list(...args), 'read'); }
  claimMaterialUpdateTask(...args: Parameters<MaterialUpdateStoreApi['claimMaterialUpdateTask']>) { return this.#transaction(() => this.#materialUpdates.claim(...args)); }
  heartbeatMaterialUpdateTask(...args: Parameters<MaterialUpdateStoreApi['heartbeatMaterialUpdateTask']>) { return this.#transaction(() => this.#materialUpdates.heartbeat(...args)); }
  pauseMaterialUpdateTask(...args: Parameters<MaterialUpdateStoreApi['pauseMaterialUpdateTask']>) { return this.#transaction(() => {
    const task = this.#materialUpdates.pause(...args);
    const application = this.#db.prepare('SELECT id FROM material_applications WHERE project_id=? AND parent_task_id=?').get(args[0], args[1]);
    if (application) this.#materialApplications.pause(args[0], String(application.id), args[2] ?? 'user-paused');
    return task;
  }); }
  pauseOwnedMaterialUpdateTask(...args: Parameters<MaterialUpdateStoreApi['pauseOwnedMaterialUpdateTask']>) { return this.#transaction(() => this.#materialUpdates.pauseLease(...args)); }
  resumeMaterialUpdateTask(...args: Parameters<MaterialUpdateStoreApi['resumeMaterialUpdateTask']>) { return this.#transaction(() => this.#materialUpdates.resume(...args)); }
  cancelMaterialUpdateTask(...args: Parameters<MaterialUpdateStoreApi['cancelMaterialUpdateTask']>) { return this.#transaction(() => {
    const task = this.#materialUpdates.cancel(...args);
    const application = this.#db.prepare('SELECT id FROM material_applications WHERE project_id=? AND parent_task_id=?').get(args[0], args[1]);
    if (application) this.#materialApplications.cancel(args[0], String(application.id));
    return task;
  }); }
  prepareMaterialUpdateWork(...args: Parameters<MaterialUpdateStoreApi['prepareMaterialUpdateWork']>) { return this.#transaction(() => this.#materialUpdates.prepare(...args)); }
  getMaterialUpdateWork(...args: Parameters<MaterialUpdateStoreApi['getMaterialUpdateWork']>) { return this.#transaction(() => this.#materialUpdates.input(...args), 'read'); }
  getMaterialUpdateHistory(...args: Parameters<MaterialUpdateStoreApi['getMaterialUpdateHistory']>) { return this.#transaction(() => this.#materialUpdates.history(...args), 'read'); }
  resolveMaterialUpdateConflict(...args: Parameters<MaterialUpdateStoreApi['resolveMaterialUpdateConflict']>) { return this.#transaction(() => this.#materialUpdates.resolveConflict(...args)); }
  beginMaterialUpdateRequest(...args: Parameters<MaterialUpdateStoreApi['beginMaterialUpdateRequest']>) { return this.#transaction(() => this.#materialUpdates.beginRequest(...args)); }
  recordMaterialUpdateDelivery(...args: Parameters<MaterialUpdateStoreApi['recordMaterialUpdateDelivery']>) { return this.#transaction(() => this.#materialUpdates.recordDelivery(...args)); }
  recordReceivedMaterialUpdateOutput(...args: Parameters<MaterialUpdateStoreApi['recordReceivedMaterialUpdateOutput']>) { return this.#transaction(() => this.#materialUpdates.receiveRaw(...args)); }
  observeMaterialUpdateRequest(...args: Parameters<MaterialUpdateStoreApi['observeMaterialUpdateRequest']>) { return this.#transaction(() => this.#materialUpdates.observe(...args)); }
  settleMaterialUpdateRequest(...args: Parameters<MaterialUpdateStoreApi['settleMaterialUpdateRequest']>) { return this.#transaction(() => this.#materialUpdates.settle(...args)); }
  closeMaterialUpdateRequest(...args: Parameters<MaterialUpdateStoreApi['closeMaterialUpdateRequest']>) { return this.#transaction(() => this.#materialUpdates.close(...args)); }
  getRecoverableMaterialUpdateRequest(...args: Parameters<MaterialUpdateStoreApi['getRecoverableMaterialUpdateRequest']>) { return this.#transaction(() => this.#materialUpdates.recoverableRequest(...args), 'read'); }
  adoptMaterialUpdateResult(...args: Parameters<MaterialUpdateStoreApi['adoptMaterialUpdateResult']>) { return this.#transaction(() => this.#materialUpdates.adopt(...args)); }
  getMaterialUpdateCandidate(...args: Parameters<MaterialUpdateStoreApi['getMaterialUpdateCandidate']>) { return this.#transaction(() => this.#materialUpdates.candidate(...args), 'read'); }
  getMaterialUpdateDesignEvidence(...[projectId, ref]: Parameters<MaterialUpdateStoreApi['getMaterialUpdateDesignEvidence']>) {
    return this.#transaction(() => loadMaterialUpdateDesignEvidence(this.#db, this.getProject(projectId), ref), 'read');
  }
  getMaterialUpdateIntakeEvidence(projectId: string, taskId: string) {
    return this.#transaction(() => loadMaterialUpdateIntakeEvidence(this.#db, this.getProject(projectId), taskId), 'read');
  }
  prepareMaterialUpdateApplication(...[projectId, ref]: Parameters<MaterialUpdateStoreApi['prepareMaterialUpdateApplication']>) {
    return this.#transaction(() => prepareStoredMaterialUpdateApplication(this.#db, this.getProject(projectId), ref,
      this.getRestorationState(projectId).generation), 'read');
  }
  /** One immutable-source memo per Store call, never across owner mutations. */
  #materialApplicationPlanner() {
    return new MaterialApplicationPlanPersistence(this.#db, {
      ...createMaterialApplicationPlanReadHost(this.#db), now: () => this.#now(),
      generation: id => this.getRestorationState(id).generation,
      assertAvailable: id => { this.getProject(id); this.#backup.assertAvailable(id); },
      reserveBilling: (binding, createdAt) => { this.#billing.reserve(materialApplicationPlanBillingSnapshot(binding, createdAt, this.getProject(binding.projectId).title)); },
      observeBilling: (id, observation, now) => {
        const before = this.#billing.get(id).observationCount;
        return this.#billing.observe(id, observation, now).observationCount > before;
      },
      settleBilling: (id, outcome, now) => { this.#billing.settle(id, outcome, now); },
      requestReserved: id => this.#materialApplicationPlanChannels!.beginRequest(id),
      outputRecorded: id => this.#materialApplicationPlanChannels!.refreshRequest(id),
      observationRecorded: (id, inserted) => this.#materialApplicationPlanChannels!.observationRecorded(id, inserted),
      requestSettled: id => this.#materialApplicationPlanChannels!.refreshRequest(id),
      accountingClosed: id => this.#materialApplicationPlanChannels!.closeRequest(id, this.#now()),
    });
  }
  claimMaterialApplicationPlan(...args: Parameters<MaterialApplicationPlanStoreApi['claimMaterialApplicationPlan']>) { return this.#transaction(() => this.#materialApplicationPlanner().claim(...args)); }
  heartbeatMaterialApplicationPlan(...args: Parameters<MaterialApplicationPlanStoreApi['heartbeatMaterialApplicationPlan']>) { return this.#transaction(() => this.#materialApplicationPlanner().heartbeat(...args)); }
  pauseOwnedMaterialApplicationPlan(...args: Parameters<MaterialApplicationPlanStoreApi['pauseOwnedMaterialApplicationPlan']>) { return this.#transaction(() => this.#materialApplicationPlanner().pauseLease(...args)); }
  prepareMaterialApplicationPlan(...args: Parameters<MaterialApplicationPlanStoreApi['prepareMaterialApplicationPlan']>) { return this.#transaction(() => this.#materialApplicationPlanner().prepare(...args)); }
  getMaterialApplicationPlanProgress(...args: Parameters<MaterialApplicationPlanStoreApi['getMaterialApplicationPlanProgress']>) { return this.#transaction(() => this.#materialApplicationPlanner().progress(...args), 'read'); }
  getMaterialApplicationPlanHistory(...args: Parameters<MaterialApplicationPlanStoreApi['getMaterialApplicationPlanHistory']>) { return this.#transaction(() => this.#materialApplicationPlanner().history(...args), 'read'); }
  getMaterialApplicationPlanRecoverableResult(...args: Parameters<MaterialApplicationPlanStoreApi['getMaterialApplicationPlanRecoverableResult']>) { return this.#transaction(() => this.#materialApplicationPlanner().recoverableRequest(...args), 'read'); }
  getMaterialApplicationPlanRequest(...args: Parameters<MaterialApplicationPlanStoreApi['getMaterialApplicationPlanRequest']>) { return this.#transaction(() => this.#materialApplicationPlanner().request(...args), 'read'); }
  recordMaterialApplicationPlanDelivery(...args: Parameters<MaterialApplicationPlanStoreApi['recordMaterialApplicationPlanDelivery']>) { return this.#transaction(() => this.#materialApplicationPlanner().recordDelivery(...args)); }
  recordMaterialApplicationPlanReceivedOutput(...args: Parameters<MaterialApplicationPlanStoreApi['recordMaterialApplicationPlanReceivedOutput']>) { return this.#transaction(() => this.#materialApplicationPlanner().receiveRaw(...args)); }
  getMaterialApplicationPlanReceivedOutput(...args: Parameters<MaterialApplicationPlanStoreApi['getMaterialApplicationPlanReceivedOutput']>) { return this.#transaction(() => this.#materialApplicationPlanner().receivedOutput(...args), 'read'); }
  observeMaterialApplicationPlanRequest(...args: Parameters<MaterialApplicationPlanStoreApi['observeMaterialApplicationPlanRequest']>) { return this.#transaction(() => this.#materialApplicationPlanner().observe(...args)); }
  settleMaterialApplicationPlanRequest(...args: Parameters<MaterialApplicationPlanStoreApi['settleMaterialApplicationPlanRequest']>) { return this.#transaction(() => this.#materialApplicationPlanner().settle(...args)); }
  closeMaterialApplicationPlanRequest(...args: Parameters<MaterialApplicationPlanStoreApi['closeMaterialApplicationPlanRequest']>) { return this.#transaction(() => this.#materialApplicationPlanner().close(...args)); }
  beginMaterialApplicationPlanRequest(...[lease, scopeId, metadata]: Parameters<MaterialApplicationPlanStoreApi['beginMaterialApplicationPlanRequest']>) {
    return this.#transaction(() => this.#materialApplicationPlanner().beginRequest(lease, { scopeId, metadata }));
  }
  adoptMaterialApplicationPlan(...[lease, scopeId, requestId, submission]: Parameters<MaterialApplicationPlanStoreApi['adoptMaterialApplicationPlan']>) {
    return this.#transaction(() => {
      const planner = this.#materialApplicationPlanner(), request = planner.request(lease.projectId, requestId);
      if (request.binding.scopeId !== scopeId) fail('MATERIAL_APPLICATION_PLAN_REQUEST_MISMATCH', 'The planning response belongs to another scope.');
      return planner.adopt(lease, requestId, submission);
    });
  }
  validateMaterialApplicationPlanSubmission(...[lease, scopeId, value]: Parameters<MaterialApplicationPlanStoreApi['validateMaterialApplicationPlanSubmission']>) {
    return this.#transaction(() => {
      const planner = this.#materialApplicationPlanner(), scope = planner.input(lease, scopeId);
      const prior = planner.history(lease.projectId, lease.applicationId).filter(work => work.result !== null && work.scope.ordinal < scope.ordinal) as MaterialApplicationPlanAdoptedWork[];
      return planner.host.validateSubmission(planner.host.application(lease.projectId, lease.applicationId), scope, value, prior);
    }, 'read');
  }
  createMaterialApplication(...args: Parameters<MaterialApplicationStoreApi['createMaterialApplication']>) {
    return this.#transaction(() => {
      const application = this.#materialApplications.create(...args);
      if (application.status === 'running' && application.phase === 'impact-review' && application.step?.kind === 'review') {
        const child = this.#bookReview.get(application.projectId, application.step.childId);
        this.#bookExecution.configure(application.projectId, child.id, { connectionId: application.header.parent.connectionId,
          budget: application.header.parent.policy.budget, expectedFence: child.fence, restorationGeneration: child.restorationGeneration });
      }
      return application;
    });
  }
  applyMaterialApplication(...[projectId, applicationId, expected]: Parameters<MaterialApplicationAdoptionStoreApi['applyMaterialApplication']>) {
    return this.#transaction(() => {
      this.#backup.assertAvailable(projectId);
      const application = this.#materialApplications.get(projectId, applicationId);
      if (!expected || Object.keys(expected).sort().join() !== 'fence,restorationGeneration'
        || expected.fence !== application.fence || expected.restorationGeneration !== application.restorationGeneration
        || application.restorationGeneration !== this.getRestorationState(projectId).generation)
        fail('MATERIAL_APPLICATION_OWNER_CHANGED', 'Use the current material application ownership.');
      const existing = loadMaterialApplicationAdoption(this.#db, projectId, applicationId);
      if (existing) return { adoption: existing.adoption, job: existing.adoption.writerJobId ? this.getJob(projectId, existing.adoption.writerJobId) : null };
      this.#materialApplications.assertApplyReady(projectId, applicationId, expected);
      const progress = this.#materialApplicationPlanner().progress(projectId, applicationId), checkpoint = progress.checkpoint as MaterialApplicationPlanCheckpoint | null;
      if (checkpoint?.status !== 'prepared' || !checkpoint.draft || !application.impactEvidence)
        fail('MATERIAL_APPLICATION_PLAN_INCOMPLETE', 'Complete the actual material planning workflow before adopting it.');
      const source = application.source;
      if (checkpoint.version === 'material-application-plan-checkpoint-v2' && checkpoint.structure) {
        const structure = checkpoint.structure, manifest = structure.manifest;
        const materialOrigin = { applicationId, parentTaskId: application.parentTaskId, headerHash: hashNarrativeValue(application.header),
          applicationHash: source.applicationHash, evidenceHash: application.impactEvidence.hash,
          checkpointHash: checkpoint.hash, workHash: progress.workHash, draftHash: checkpoint.draft.hash };
        const preparationId = `material-structure-${hashNarrativeValue(materialOrigin)}`;
        this.#structureRevision.adoptMaterialPlanned({ preparationId, projectId,
          instruction: '按已完成的材料更新规划重组并修订正文，保留指定起始章之前的正式稿，逐项核验新章与材料要求后整批发布。',
          basis: structure.basis, basisHash: structure.basisHash, nodeNamespace: structure.nodeNamespace,
          materialReads: structure.reads, manifest, targetDesignRef: source.candidateRef, materialOrigin });
        const writer = manifest.outputs.length ? this.#structureRevision.startMaterialWriter(projectId, preparationId, manifest.hash, materialOrigin,
          { connectionId: application.header.parent.connectionId, budget: application.header.parent.policy.budget }) : null;
        const direct = !writer ? this.#structureRevision.publishMaterialZero(projectId, preparationId, manifest.hash, materialOrigin) : null;
        const initialPlan = writer?.binding.initialPlanRef ?? direct!.publication.planRef;
        const body: Omit<MaterialApplicationAdoptionV2, 'hash'> = { version: 'material-application-adoption-v2', projectId,
          applicationId, parentTaskId: application.parentTaskId, applicationHash: source.applicationHash,
          evidenceHash: application.impactEvidence.hash, checkpointHash: checkpoint.hash, workHash: progress.workHash,
          draftHash: checkpoint.draft.hash, candidateRef: structuredClone(source.candidateRef), parentRef: structuredClone(source.parentRef),
          source: structuredClone(source), initialPlan, writerJobId: writer?.binding.jobId ?? null, createdAt: this.#now(),
          structure: { preparationId, manifestHash: manifest.hash, outputCount: manifest.outputs.length,
            finalChapterCount: manifest.finalChapterCount, execution: writer ? 'writer' : 'direct-publication' } };
        const adoption: MaterialApplicationAdoptionV2 = { ...body, hash: hashNarrativeValue(body) }; validateMaterialApplicationAdoption(adoption);
        this.#db.prepare('INSERT INTO material_application_adoptions VALUES (?,?,?,?,?)').run(applicationId, projectId, json(adoption), adoption.hash, adoption.createdAt);
        if (writer) {
          this.#materialApplications.beginWriting(projectId, applicationId, writer.binding.jobId, adoption.hash, expected);
          this.#creation.bindMaterialApplicationJob(projectId, writer.binding.jobId, adoption.candidateRef);
          this.#event(projectId, writer.binding.jobId, 'material-application.staged', { applicationId, adoptionHash: adoption.hash,
            planRevision: initialPlan.revision, preparationId, manifestHash: manifest.hash });
        } else this.#publishMaterialApplication(adoption);
        return { adoption, job: writer ? this.getJob(projectId, writer.binding.jobId) : null };
      }
      let job: NovelJob | null = null;
      if (source.scope.kind === 'rewrite-from' && source.chapterCount > 0) {
        const original = this.getAcceptedChapter(projectId, source.scope.chapter);
        job = this.#createRevisionJob(projectId, { chapter: source.scope.chapter, expectedCandidateId: original.candidateId,
          instruction: '按已完成的材料更新规划逐章修订，保留指定起始章之前的正式稿；每章核验新计划与材料要求后才可发布。',
          connectionId: application.header.parent.connectionId, budget: application.header.parent.policy.budget });
      } else if (this.#db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND status NOT IN ('completed','cancelled')").get(projectId))
        fail('JOB_EXISTS', 'Finish or cancel the existing novel job before changing its future design.');
      const plan = this.#narrative.stageMaterialApplicationPlan(projectId, job?.id ?? null, checkpoint, source);
      const body: Omit<MaterialApplicationAdoptionV1, 'hash'> = { version: 'material-application-adoption-v1', projectId,
        applicationId, parentTaskId: application.parentTaskId, applicationHash: source.applicationHash, evidenceHash: application.impactEvidence.hash,
        checkpointHash: checkpoint.hash, workHash: progress.workHash, draftHash: checkpoint.draft.hash,
        candidateRef: structuredClone(source.candidateRef), parentRef: structuredClone(source.parentRef), source: structuredClone(source),
        initialPlan: { id: plan.id, revision: plan.revision, hash: hashNarrativeValue(plan) }, writerJobId: job?.id ?? null, createdAt: this.#now() };
      const adoption: MaterialApplicationAdoption = { ...body, hash: hashNarrativeValue(body) }; validateMaterialApplicationAdoption(adoption);
      this.#db.prepare('INSERT INTO material_application_adoptions VALUES (?,?,?,?,?)').run(applicationId, projectId, json(adoption), adoption.hash, adoption.createdAt);
      if (job) {
        this.#materialApplications.beginWriting(projectId, applicationId, job.id, adoption.hash, expected);
        this.#creation.bindMaterialApplicationJob(projectId, job.id, adoption.candidateRef);
        this.#event(projectId, job.id, 'material-application.staged', { applicationId, adoptionHash: adoption.hash, planRevision: plan.revision });
      } else {
        this.#narrative.publishMaterialApplicationPlan(projectId, plan.revision, source);
        this.#publishMaterialApplication(adoption);
      }
      return { adoption, job: job ? this.getJob(projectId, job.id) : null };
    });
  }
  getMaterialApplicationAdoption(...args: Parameters<MaterialApplicationAdoptionStoreApi['getMaterialApplicationAdoption']>) {
    return this.#transaction(() => loadMaterialApplicationAdoption(this.#db, ...args), 'read');
  }
  #publishMaterialApplication(adoption: MaterialApplicationAdoption): void {
    const project = this.getProject(adoption.projectId), plan = this.getActivePlan(project.id);
    if (!plan || hashNarrativeValue(plan.creationRef) !== hashNarrativeValue(adoption.candidateRef))
      fail('MATERIAL_APPLICATION_ADOPTION_CHANGED', 'The official plan must publish the exact adopted design.');
    const body: Omit<MaterialApplicationPublicationV1, 'hash'> = { version: 'material-application-publication-v1', projectId: project.id,
      applicationId: adoption.applicationId, adoptionHash: adoption.hash, planRef: { id: plan.id, revision: plan.revision, hash: hashNarrativeValue(plan) },
      canonRevision: project.canonRevision, chapterCount: project.acceptedChapterCount, writerJobId: adoption.writerJobId, createdAt: this.#now() };
    const structural = adoption.version === 'material-application-adoption-v2'
      ? this.#db.prepare('SELECT id,hash FROM structure_revision_publications WHERE project_id=? AND preparation_id=?')
        .get(project.id, adoption.structure.preparationId) : null;
    if (adoption.version === 'material-application-adoption-v2' && !structural)
      fail('MATERIAL_APPLICATION_PUBLICATION_REQUIRED', 'The structural manuscript and new design must publish together.');
    const published = structural ? { ...body, version: 'material-application-publication-v2' as const,
      structurePublication: { id: String(structural.id), hash: String(structural.hash) } } : body;
    const publication = { ...published, hash: hashNarrativeValue(published) };
    this.#db.prepare('INSERT INTO material_application_publications VALUES (?,?,?,?,?)').run(adoption.applicationId, project.id, json(publication), publication.hash, publication.createdAt);
    loadMaterialApplicationAdoption(this.#db, project.id, adoption.applicationId);
    this.#materialApplications.markApplied(project.id, adoption.applicationId);
  }
  getMaterialApplication(...args: Parameters<MaterialApplicationStoreApi['getMaterialApplication']>) { return this.#transaction(() => this.#materialApplications.get(...args), 'read'); }
  listMaterialApplications(...args: Parameters<MaterialApplicationStoreApi['listMaterialApplications']>) { return this.#transaction(() => this.#materialApplications.list(...args), 'read'); }
  findMaterialApplication(...args: Parameters<MaterialApplicationStoreApi['findMaterialApplication']>) { return this.#transaction(() => this.#materialApplications.find(...args), 'read'); }
  getMaterialApplicationHistory(...args: Parameters<MaterialApplicationStoreApi['getMaterialApplicationHistory']>) { return this.#transaction(() => this.#materialApplications.history(...args), 'read'); }
  sealMaterialApplicationImpact(...args: Parameters<MaterialApplicationStoreApi['sealMaterialApplicationImpact']>) { return this.#transaction(() => this.#materialApplications.sealImpact(...args)); }
  pauseMaterialApplication(...args: Parameters<MaterialApplicationStoreApi['pauseMaterialApplication']>) { return this.#transaction(() => this.#materialApplications.pause(...args)); }
  resumeMaterialApplication(...args: Parameters<MaterialApplicationStoreApi['resumeMaterialApplication']>) {
    return this.#transaction(() => {
      const application = this.#materialApplications.get(args[0], args[1]);
      const parent = this.#materialUpdates.get(args[0], application.parentTaskId);
      if (parent.status === 'paused' && parent.reason === 'backup-restored') {
        // Restore revoked execution, not the already-paid candidate. Reopen its
        // full request/raw/delivery/billing history before deriving ready again.
        const candidate = this.#materialUpdates.candidate(args[0], parent.id);
        if (!candidate || candidate.hash !== application.header.candidateRef.hash
          || candidate.inputHash !== application.header.candidateRef.inputHash)
          fail('MATERIAL_APPLICATION_PARENT_NOT_READY', 'The restored material candidate is incomplete.');
        this.#materialUpdates.resume(args[0], parent.id, { connectionId: application.header.parent.connectionId,
          expected: { fence: parent.fence, restorationGeneration: parent.restorationGeneration } });
        const lease = this.#materialUpdates.claim(args[0], parent.id);
        if (this.#materialUpdates.prepare(lease) !== null || this.#materialUpdates.get(args[0], parent.id).status !== 'ready')
          fail('MATERIAL_APPLICATION_PARENT_NOT_READY', 'The restored material candidate still needs work.');
      }
      return this.#materialApplications.resume(...args);
    });
  }
  cancelMaterialApplication(...args: Parameters<MaterialApplicationStoreApi['cancelMaterialApplication']>) { return this.#transaction(() => this.#materialApplications.cancel(...args)); }
  #materialRetryExpectation(expected: MaterialApplicationVerificationRetry): BookRepairVerifyRetryExpectation {
    const fields = ['task', 'application', 'stepId', 'jobId', 'previousPassId', 'previousPassHash', 'previousResultSetHash', 'currentCandidateId', 'textHash'];
    const owner = (value: unknown, application: boolean) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const part = value as Record<string, unknown>, keys = application ? ['id', 'fence', 'restorationGeneration'] : ['fence', 'restorationGeneration'];
      return Object.keys(part).length === keys.length && keys.every(key => Object.hasOwn(part, key))
        && [part.fence, part.restorationGeneration].every(n => Number.isSafeInteger(n) && Number(n) >= 0)
        && (!application || validText(part.id, 200));
    };
    if (!expected || typeof expected !== 'object' || Object.keys(expected).length !== fields.length || fields.some(key => !Object.hasOwn(expected, key))
      || !owner(expected.task, false) || !owner(expected.application, true) || !validText(expected.stepId, 200) || !validText(expected.jobId, 200)
      || !validText(expected.previousPassId, 200) || !validText(expected.currentCandidateId, 200)
      || ![expected.previousPassHash, expected.previousResultSetHash, expected.textHash].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)))
      fail('BOOK_REPAIR_WORK_RETRY_CHANGED', 'Choose the current saved material verification attempt.');
    return { previousPassId: expected.previousPassId, previousPassHash: expected.previousPassHash,
      previousResultSetHash: expected.previousResultSetHash, currentCandidateId: expected.currentCandidateId, textHash: expected.textHash };
  }
  #findMaterialApplicationRetry(projectId: string, taskId: string, expected: MaterialApplicationVerificationRetry) {
    const selection = this.#materialRetryExpectation(expected), task = this.#materialUpdates.get(projectId, taskId);
    const application = this.#materialApplications.find(projectId, taskId);
    if (task.restorationGeneration !== expected.task.restorationGeneration) fail('MATERIAL_UPDATE_RESTORED', 'The restoration generation changed.');
    if (!application || application.id !== expected.application.id) fail('BOOK_REPAIR_WORK_RETRY_CHANGED', 'The selected application is not part of this material update.');
    if (application.restorationGeneration !== expected.application.restorationGeneration) fail('MATERIAL_APPLICATION_RESTORED', 'The restoration generation changed.');
    const step = this.#materialApplications.history(projectId, application.id).find(item => item.id === expected.stepId);
    if (!step || step.kind !== 'write' || step.childId !== expected.jobId) fail('BOOK_REPAIR_WORK_RETRY_CHANGED', 'The selected writer is not part of this material update.');
    const next = this.#bookRepairWork.findVerifyRetry(projectId, expected.jobId, selection);
    if (next && (!['material-application-repair-v1', 'material-application-repair-v2'].includes(next.start.parent.version) || !('applicationId' in next.start.parent) || next.start.parent.applicationId !== application.id
      || next.start.parent.parentTaskId !== taskId || next.start.parent.adoptionHash !== step.payload.basisHash))
      fail('BOOK_REPAIR_WORK_RETRY_CHANGED', 'The retry must retain its actual material adoption.');
    return next ? application : null;
  }
  findMaterialApplicationVerificationRetry(projectId: string, taskId: string, expected: MaterialApplicationVerificationRetry) {
    return this.#transaction(() => this.#findMaterialApplicationRetry(projectId, taskId, expected), 'read');
  }
  #materialVerificationUnclosed(jobId: string): boolean {
    if (this.#db.prepare('SELECT 1 FROM model_requests WHERE job_id=? AND outcome IS NULL').get(jobId)
      || this.#db.prepare('SELECT 1 FROM book_repair_work_request_authorities WHERE job_id=? AND closed_at IS NULL').get(jobId)) return true;
    for (const table of ['capacity_model_channels', 'capacity_output_channels', 'capacity_book_repair_work_channels']) {
      if (this.#db.prepare(`SELECT 1 FROM ${table} c JOIN model_requests r ON r.id=c.request_id WHERE r.job_id=? AND c.closed_at IS NULL`).get(jobId)) return true;
    }
    return !!this.#db.prepare('SELECT 1 FROM capacity_extension_channels c JOIN extension_calls r ON r.id=c.call_id WHERE r.job_id=?').get(jobId);
  }
  #materialVerificationRetryState(projectId: string, taskId: string): MaterialApplicationVerificationRetryState | null {
    const task = this.#materialUpdates.get(projectId, taskId), application = this.#materialApplications.find(projectId, taskId), step = application?.step;
    if (!application || application.status !== 'paused' || application.publication || !step || step.kind !== 'write') return null;
    const job = this.getJob(projectId, step.childId);
    if (!['paused', 'blocked'].includes(job.status) || job.phase !== 'check' || !job.candidateId) return null;
    const chapter = job.startChapter + job.completedChapters, pass = this.#bookRepairWork.latest(projectId, job.id, chapter, 'verify');
    if (!pass || pass.start.currentCandidateId !== job.candidateId) return null;
    const parent = pass.start.parent;
    if ((parent.version !== 'material-application-repair-v1' && parent.version !== 'material-application-repair-v2') || parent.applicationId !== application.id || parent.parentTaskId !== taskId
      || parent.adoptionHash !== step.payload.basisHash) fail('MATERIAL_APPLICATION_HISTORY_MISSING', 'The verification must retain its actual material adoption.');
    const progress = this.#bookRepairWork.progress(projectId, pass.id);
    if (!progress.complete || progress.status !== 'unavailable' || !progress.resultSetHash) return null;
    const budget = application.header.parent.policy.budget, usage = application.usage, recovery = this.#backup.getJobRecovery(projectId, job.id);
    const reason = this.#backup.getProjectArchiveState(projectId).archived ? '本书已归档，只能查看原核验记录。'
      : recovery?.needsConfiguration ? '恢复后需先在修订稿中重新连接原模型与工具。'
      : !application.current ? task.status === 'paused' && task.reason === 'backup-restored'
        ? '请先继续更新以恢复已有材料记录，再重新核验；普通继续不会新增核验尝试。'
        : '稿本或设定已经变化，请先检查任务依据。'
      : pass.attempt >= BOOK_REPAIR_VERIFY_RETRY_LIMIT ? '这份候选稿的两次额外核验已用完。'
      : usage.pendingRequests > 0 || this.#materialVerificationUnclosed(job.id) ? '已有请求、原始响应或工具尚未完全结束，请稍后刷新。'
      : usage.totalRequests >= budget.maxRequests ? '本次材料更新的总请求预算已耗尽。'
      : budget.maxTotalTokens !== undefined && usage.knownInputTokens + usage.knownOutputTokens >= budget.maxTotalTokens ? '本次材料更新的 token 预算已耗尽。'
      : budget.unknownUsagePolicy === 'stop' && usage.unknownRequests > 0 ? '已有请求用量未知，需要先处理费用记录。' : null;
    return { available: reason === null, reason, chapter, candidateId: job.candidateId, attempt: pass.attempt, maxRetries: BOOK_REPAIR_VERIFY_RETRY_LIMIT,
      expected: { task: { fence: task.fence, restorationGeneration: task.restorationGeneration },
        application: { id: application.id, fence: application.fence, restorationGeneration: application.restorationGeneration }, stepId: step.id, jobId: job.id,
        previousPassId: pass.id, previousPassHash: pass.hash, previousResultSetHash: progress.resultSetHash,
        currentCandidateId: job.candidateId, textHash: pass.start.initialScratch.textHash } };
  }
  getMaterialApplicationVerificationRetry(projectId: string, taskId: string) {
    return this.#transaction(() => this.#materialVerificationRetryState(projectId, taskId), 'read');
  }
  retryMaterialApplicationVerification(projectId: string, taskId: string, expected: MaterialApplicationVerificationRetry) {
    return this.#transaction(() => {
      const old = this.#findMaterialApplicationRetry(projectId, taskId, expected); if (old) return old;
      const current = this.#materialVerificationRetryState(projectId, taskId);
      if (!current || hashNarrativeValue(current.expected) !== hashNarrativeValue(expected)) fail('BOOK_REPAIR_WORK_RETRY_CHANGED', 'Refresh the current material verification before retrying.');
      if (!current.available) fail('BOOK_REPAIR_WORK_RETRY_NOT_AVAILABLE', current.reason!);
      // No new budget, candidate, plan or transport authority is supplied. The
      // ordinary material parent and genuine child claim authorize this intent.
      const application = this.#materialApplications.resume(projectId, expected.application.id,
        { fence: expected.application.fence, restorationGeneration: expected.application.restorationGeneration });
      assertMaterialApplicationRequest(this.#db, projectId, 'write', expected.jobId, application.header.parent.connectionId);
      const lease = this.#claimJob(projectId, expected.jobId, 30000);
      this.#bookRepairWork.retryVerify(lease, this.#materialRetryExpectation(expected));
      this.#stop(projectId, expected.jobId, 'paused', 'book-repair-verification-retry-prepared');
      return this.#materialApplications.get(projectId, application.id);
    });
  }
  getMaterialUpdateProgress(...args: Parameters<MaterialUpdateStoreApi['getMaterialUpdateProgress']>) { return this.#transaction(() => this.#materialUpdates.progress(...args), 'read'); }
  listMaterialUpdateRequests(...args: Parameters<MaterialUpdateStoreApi['listMaterialUpdateRequests']>) { return this.#transaction(() => this.#materialUpdates.requests(...args), 'read'); }
  getReceivedMaterialUpdateOutput(...args: Parameters<MaterialUpdateStoreApi['getReceivedMaterialUpdateOutput']>) { return this.#transaction(() => this.#materialUpdates.receivedOutput(...args), 'read'); }
  pauseQueuedMaterialUpdateTask(...[projectId, taskId, expectedFence, generation, reason]: Parameters<MaterialUpdateStoreApi['pauseQueuedMaterialUpdateTask']>) {
    return this.#transaction(() => {
      const task = this.#materialUpdates.get(projectId, taskId);
      if (task.status !== 'queued' || task.fence !== expectedFence || task.restorationGeneration !== generation
        || this.getRestorationState(projectId).generation !== generation) return null;
      return this.#materialUpdates.pause(projectId, taskId, reason, { fence: expectedFence, restorationGeneration: generation });
    });
  }
  validateMaterialUpdateSubmission(...[lease, scopeId, value]: Parameters<MaterialUpdateStoreApi['validateMaterialUpdateSubmission']>) {
    return this.#transaction(() => {
      const scope = this.#materialUpdates.input(lease, scopeId), task = this.#materialUpdates.get(lease.projectId, lease.taskId);
      const prior = this.#materialUpdates.history(lease.projectId, lease.taskId).filter(work => work.kind === 'control' || work.result !== null) as MaterialUpdateAdoptedWork[];
      return this.#materialUpdateHost.validateSubmission(task, scope, value, prior);
    }, 'read');
  }
  getProjectCreation(projectId: string) { return this.#transaction(() => this.#creation.project(projectId), 'read'); }
  getCreationRestart(projectId: string, jobId: string): CreationRestartView | null {
    return this.#transaction(() => this.#creationRestartView(projectId,jobId), 'read');
  }
  #creationRestartManaged(projectId: string, jobId: string, parentTaskId?: string): boolean {
    const parents = this.#db.prepare("SELECT task_id FROM book_completion_anchors WHERE project_id=? AND kind='write' AND child_id=? UNION SELECT task_id FROM book_completion_steps WHERE project_id=? AND kind='write' AND child_id=?").all(projectId,jobId,projectId,jobId);
    return parents.some(parent => parent.task_id !== parentTaskId) || !!materialApplicationBilling(this.#db,projectId,'write',jobId);
  }
  #creationRestartView(projectId: string, jobId: string, parentTaskId?: string): CreationRestartView | null {
    const job=this.getJob(projectId,jobId), project=this.getProject(projectId), binding=this.#creation.job(projectId,jobId), state=binding.state;
    if(!state || binding.mode!=='required')return null;
    const reason=this.getProjectArchiveState(projectId).archived ? '请先恢复已归档的小说。'
      : binding.design || !(state.status==='blocked' || state.version==='creation-state-v3' && state.status==='pending') ? '只有已耗尽尝试或尚未完成的新一轮开书设计可以重新开始。'
      : job.kind!=='append' || !['paused','blocked','cancelled'].includes(job.status) ? '先停止当前写作任务，再重新设计。'
      : this.#db.prepare('SELECT job_id FROM creation_versions WHERE project_id=? ORDER BY revision DESC LIMIT 1').get(projectId)?.job_id!==jobId ? '请在原开书任务重新设计，不能另建任务重置预算。'
      : project.acceptedChapterCount!==0 || project.canonRevision!==0 || job.completedChapters!==0 || job.candidateId!==null
        || !!this.#db.prepare('SELECT 1 FROM candidates WHERE project_id=? LIMIT 1').get(projectId)
        || !!this.#db.prepare('SELECT 1 FROM narrative_contexts WHERE project_id=? LIMIT 1').get(projectId) ? '已有正文或写作上下文，不能重新执行初始开书。'
      : !!this.#db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND id<>? AND status NOT IN ('completed','cancelled') LIMIT 1").get(projectId,jobId) ? '请先取消另一个未完成的写作任务。'
      : this.#creationRestartManaged(projectId,jobId,parentTaskId) ? '此任务由持续成书或材料更新管理，需要从父任务处理。'
      : this.getModelUsage(projectId,jobId).pendingRequests>0 || this.#materialVerificationUnclosed(jobId) ? '已有请求、原始响应或工具尚未完全结束，请稍后刷新。'
      : null;
    return {allowed:reason===null,reason,expected:{revision:state.revision,hash:state.hash,fence:job.fence,generation:this.getRestorationState(projectId).generation},
      input:state.input,selectedSources:state.input.sources.map(source=>source.source),round:state.round?.number??1};
  }
  restartCreation(projectId: string, jobId: string, input: CreationRestartInput) {
    this.#validateCreationRestartInput(input);
    return this.#transaction(() => this.#restartCreation(projectId,jobId,input));
  }
  #validateCreationRestartInput(input: CreationRestartInput) {
    if(!input || Object.keys(input).sort().join()!=='expected,project,requestId,sources'
      || typeof input.requestId!=='string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.requestId)
      || !input.expected || Object.keys(input.expected).sort().join()!=='fence,generation,hash,revision'
      || ![input.expected.revision,input.expected.fence,input.expected.generation].every(n=>Number.isSafeInteger(n)&&n>=0)
      || typeof input.expected.hash!=='string' || !/^[a-f0-9]{64}$/u.test(input.expected.hash)
      || !input.project || Object.keys(input.project).sort().join()!=='brief,genres,title'
      || !validText(input.project.title,200) || !validText(input.project.brief,100000) || !Array.isArray(input.project.genres) || !input.project.genres.length
      || input.project.genres.some(value=>!validText(value,100)) || new Set(input.project.genres).size!==input.project.genres.length || !Array.isArray(input.sources))
      fail('INVALID_CREATION_RESTART','Provide an exact design expectation and a complete new project request.');
  }
  #restartCreation(projectId: string, jobId: string, input: CreationRestartInput, parentTaskId?: string) {
      this.#backup.assertAvailable(projectId);
      const job=this.getJob(projectId,jobId), generation=this.getRestorationState(projectId).generation;
      if(generation!==input.expected.generation)fail('CREATION_RESTART_CONFLICT','The project was restored after this request was prepared.');
      if(this.#creationRestartManaged(projectId,jobId,parentTaskId))fail('CREATION_RESTART_UNAVAILABLE','Restart this managed writing job through its original parent task.');
      const previous=this.#creation.restartRecord(projectId,input.requestId);
      if(previous) {
        const restart=previous.restart!;
        if(previous.jobId!==jobId || hashNarrativeValue(restart.expected)!==hashNarrativeValue(input.expected)
          || hashNarrativeValue(restart.input.project)!==hashNarrativeValue({id:projectId,...input.project})
          || hashNarrativeValue(restart.input.sources.map(source=>source.source))!==hashNarrativeValue(input.sources))
          fail('CREATION_RESTART_CONFLICT','This restart identifier already belongs to a different request.');
        return {job,creation:this.#creation.job(projectId,jobId),replayed:true};
      }
      const view=this.#creationRestartView(projectId,jobId,parentTaskId);
      if(!view || hashNarrativeValue(view.expected)!==hashNarrativeValue(input.expected))fail('CREATION_RESTART_CONFLICT','The opening design or job changed. Refresh before restarting.');
      if(!view.allowed)fail('CREATION_RESTART_UNAVAILABLE',view.reason!);
      const state=this.#creation.project(projectId)!, frozen=this.#creation.restartInput(projectId,input);
      this.#db.prepare('UPDATE projects SET title=?,genres=?,brief=? WHERE id=?').run(frozen.project.title,json(frozen.project.genres),frozen.project.brief,projectId);
      this.#creation.restart(job,state,input,frozen);
      // Explicit author restart is the only reopening of a cancelled initial
      // job. Its budget, history and request ownership are never recreated.
      if(job.status==='cancelled') {
        this.#db.prepare("UPDATE jobs SET status='paused',reason='creation-restart-prepared',lease_token=NULL,lease_until=NULL,fence=fence+1 WHERE id=?").run(jobId);
        this.#event(projectId,jobId,'job.reopened-for-creation');
      } else this.#stop(projectId,jobId,'paused','creation-restart-prepared');
      const paused=this.getJob(projectId,jobId);
      return {job:paused,creation:this.#creation.job(projectId,jobId),replayed:false};
  }
  listCreationRounds(projectId: string, query?: {before?:number;limit?:number}) { return this.#transaction(()=>this.#creation.rounds(projectId,query),'read'); }
  getCreationRound(projectId: string, revision: number) { return this.#transaction(()=>this.#creation.round(projectId,revision),'read'); }
  getImageTarget(projectId: string, selector: ImageTargetSelector) { return this.#transaction(() => {
    const target = resolveImageTarget(this.#db, this.getProject(projectId), selector);
    return { target, binding: this.#images.binding(projectId, imageTargetKey(target)) };
  }, 'read'); }
  createImageTask(projectId: string, input: ImageTaskInput) { return this.#transaction(() => this.#images.create(projectId, input)); }
  getImageTask(projectId: string, taskId: string) { return this.#transaction(() => this.#images.get(projectId, taskId), 'read'); }
  listImageTasks(projectId: string) { return this.#transaction(() => { this.getProject(projectId); return this.#images.list(projectId); }, 'read'); }
  listImageTaskSummaries(projectId: string, query?: ImageTaskQuery) { return this.#transaction(() => { this.getProject(projectId); return this.#images.summaries(projectId, query); }, 'read'); }
  getImageTaskHistory(projectId: string, taskId: string) { return this.#transaction(() => this.#images.history(projectId, taskId), 'read'); }
  getImageTaskProgress(projectId: string, taskId: string) { return this.#transaction(() => this.#images.progress(projectId, taskId), 'read'); }
  getImageRepairContext(projectId: string, taskId: string, reviewId: string) { return this.#transaction(() => this.#images.repairContext(projectId, taskId, reviewId), 'read'); }
  getImageTaskReferences(projectId: string, taskId: string) { return this.#transaction(() => imageTaskReferences(this.#db, projectId, this.#images.get(projectId, taskId).context), 'read'); }
  listImageOutputs(projectId: string, query?: ImageOutputQuery) { return this.#transaction(() => { this.getProject(projectId); return this.#images.outputs(projectId, query); }, 'read'); }
  claimImageTask(projectId: string, taskId: string, leaseMs?: number) { return this.#transaction(() => this.#images.claim(projectId, taskId, leaseMs)); }
  heartbeatImageTask(lease: ImageTaskLease, leaseMs?: number) { this.#transaction(() => this.#images.heartbeat(lease, leaseMs)); }
  pauseImageTask(projectId: string, taskId: string, reason?: string) { return this.#transaction(() => this.#images.pause(projectId, taskId, reason)); }
  pauseOwnedImageTask(lease: ImageTaskLease, reason: string) { return this.#transaction(() => this.#images.pauseOwned(lease, reason)); }
  cancelImageTask(projectId: string, taskId: string) { return this.#transaction(() => this.#images.cancel(projectId, taskId)); }
  blockImageTask(lease: ImageTaskLease, reason: string) { return this.#transaction(() => this.#images.block(lease, reason)); }
  resumeImageTask(projectId: string, taskId: string) { return this.#transaction(() => this.#images.resume(projectId, taskId)); }
  beginImageRequest(lease: ImageTaskLease, input: BeginImageAttempt) { return this.#transaction(() => this.#images.beginRequest(lease, input)); }
  observeImageRequest(ticket: ImageRequestTicket, input: ImageObservation) { this.#transaction(() => this.#images.observe(ticket, input)); }
  settleImageRequest(ticket: ImageRequestTicket, outcome: ModelRequestOutcome) { this.#transaction(() => this.#images.settle(ticket, outcome)); }
  closeImageRequest(ticket: ImageRequestTicket) { this.#transaction(() => this.#images.close(ticket)); }
  getImageAttempt(projectId: string, requestId: string) { return this.#transaction(() => this.#images.getAttempt(projectId, requestId), 'read'); }
  getImageBrief(projectId: string, briefId: string) { return this.#transaction(() => this.#images.getBrief(projectId, briefId), 'read'); }
  saveImageBrief(lease: ImageTaskLease, requestId: string, brief: ImageBrief) { return this.#transaction(() => this.#images.saveBrief(lease, requestId, brief)); }
  recordReceivedImage(ticket: ImageRequestTicket, image: PreparedGeneratedImage) { return this.#transaction(() => this.#images.recordReceived(ticket, image)); }
  getImageOutput(projectId: string, outputId: string) { return this.#transaction(() => storedImageOutput(this.#db, projectId, outputId), 'read'); }
  getImageOutputBytes(projectId: string, outputId: string, role: 'raw' | 'view') { return this.#transaction(() => imageOutputBytes(this.#db, projectId, outputId, role), 'read'); }
  getImageReviewBytes(ticket: ImageRequestTicket) { return this.#transaction(() => this.#images.reviewImage(ticket), 'read'); }
  recordImageReviewDelivery(ticket: ImageRequestTicket, capability: ImageReviewDeliveryCapability) { this.#transaction(() => this.#images.recordDelivery(ticket, capability)); }
  saveImageReview(lease: ImageTaskLease, requestId: string, review: ImageReview) { return this.#transaction(() => this.#images.saveReview(lease, requestId, review)); }
  getImageBinding(projectId: string, targetKey: string) { return this.#transaction(() => this.#images.binding(projectId, targetKey), 'read'); }
  adoptImage(lease: ImageTaskLease, input: { outputId: string; reviewId: string; expectedBindingRevision: number; mode: 'automatic' | 'manual' }) { return this.#transaction(() => this.#images.adopt(lease, input)); }
  saveMaterial(projectId: string, input: SaveMaterialInput) { return this.#transaction(() => this.#materials.save(projectId, input)); }
  savePreparedMaterial(projectId: string, input: SaveMaterialInput, prepared: PreparedDocumentMaterial) { return this.#transaction(() => this.#materials.savePrepared(projectId, input, prepared)); }
  savePreparedImageMaterial(projectId: string, input: SaveMaterialInput, prepared: PreparedImageMaterial) { return this.#transaction(() => this.#materials.savePreparedImage(projectId, input, prepared)); }
  listMaterials(projectId: string, query?: MaterialListQuery) { return this.#transaction(() => this.#materials.list(projectId, query), 'read'); }
  getMaterialVersion(projectId: string, source: MaterialVersionRef) { return this.#transaction(() => this.#materials.get(projectId, source), 'read'); }
  readMaterialText(projectId: string, source: MaterialVersionRef, offset: number, limit?: number) { return this.#transaction(() => this.#materials.text(projectId, source, offset, limit), 'read'); }
  getMaterialBytes(projectId: string, source: MaterialVersionRef) { return this.#transaction(() => this.#materials.original(projectId, source), 'read'); }
  getMaterialImage(projectId: string, source: MaterialVersionRef) { return this.#transaction(() => this.#materials.image(projectId, source), 'read'); }
  getMaterialImageBytes(projectId: string, source: MaterialVersionRef) { return this.#transaction(() => this.#materials.imageBytes(projectId, source), 'read'); }
  getSelectedMaterials(projectId: string) { return this.#transaction(() => this.#materials.selected(projectId).map(ref => this.#materials.get(projectId, ref)), 'read'); }
  beginMaterialReadScope(lease: Lease, binding: MaterialCreationBinding) { return this.#transaction(() => this.#materials.begin(lease, binding)); }
  readCreationMaterial(lease: Lease, scopeId: string, callId: string, query: MaterialReadQuery) { return this.#transaction(() => this.#materials.read(lease, scopeId, callId, query)); }
  getMaterialReadScope(projectId: string, scopeId: string) { return this.#transaction(() => this.#materials.scope(projectId, scopeId), 'read'); }
  getMaterialReadManifest(projectId: string, scopeId: string) { return this.#transaction(() => this.#materials.manifest(projectId, scopeId), 'read'); }
  getMaterialImageForRead(lease: Lease, scopeId: string, readId: string) { return this.#transaction(() => this.#materials.imageForRead(lease, scopeId, readId), 'read'); }
  recordMaterialImageDelivery(lease: Lease, scopeId: string, input: MaterialImageDeliveryInput) { return this.#transaction(() => {
    const previous = this.#db.prepare('SELECT id FROM material_image_deliveries WHERE request_id=? AND read_id=? AND scope_id=?').get(input.requestId, input.readId, scopeId);
    const value = this.#materials.recordImageDelivery(lease, scopeId, input);
    this.#channels!.consumeImage(input.requestId, { scopeId, readId: input.readId, viewHash: input.viewHash }, !previous);
    return value;
  }); }
  validateMaterialEvidence(lease: Lease, scopeId: string, evidence: MaterialEvidence[], submission: unknown) { return this.#transaction(() => this.#materials.validateEvidence(lease, scopeId, evidence, submission), 'read'); }
  sealMaterialReadScope(lease: Lease, scopeId: string, binding: MaterialCreationBinding, evidence: MaterialEvidence[], submission: unknown, target: MaterialReadSeal) { return this.#transaction(() => this.#materials.seal(lease, scopeId, binding, evidence, submission, target)); }
  getMaterialIntake(projectId: string, jobId: string) { return this.#transaction(() => this.#creation.getIntake(projectId, jobId), 'read'); }
  getProjectMaterialIntake(projectId: string) {
    return this.#transaction(() => {
      const state = this.#creation.project(projectId);
      return state ? this.#creation.round(projectId, state.revision).intake : [];
    }, 'read');
  }
  beginMaterialIntake(lease: Lease, expected: { revision: number; hash: string }) { return this.#transaction(() => this.#creation.beginIntake(lease, expected)); }
  getMaterialIntakeContext(lease: Lease) { return this.#transaction(() => this.#creation.intakeContext(lease)); }
  submitMaterialIntake(lease: Lease, expected: { revision: number; hash: string }, scopeId: string, submission: MaterialIntakeSubmission) { return this.#transaction(() => this.#creation.submitIntake(lease, expected, scopeId, submission)); }
  getCreationContext(projectId: string, jobId: string) { return this.#transaction(() => this.#creation.designContext(projectId, jobId), 'read'); }
  resolveMaterialConflict(projectId: string, expected: { revision: number; hash: string }, input: { conflictId: string; decision: string; reason: string }) {
    return this.#transaction(() => { this.#backup.assertAvailable(projectId); return this.#creation.resolveConflict(projectId, expected, input); });
  }
  getJobCreation(projectId: string, jobId: string) { return this.#transaction(() => this.#creation.job(projectId, jobId), 'read'); }
  getCurrentApprovedCreationDesign(projectId: string) { return this.#transaction(() => currentApprovedDesign(this.#db, this.getProject(projectId)), 'read'); }
  getCurrentCreationDesignRef(projectId: string) { return this.#transaction(() => selectCurrentCreativeDesignRef(this.#db, this.getProject(projectId)), 'read'); }
  getMaterialUpdateTaskIdForChild(projectId: string, kind: 'review' | 'write', childId: string): string | null {
    return this.#transaction(() => {
      if (kind === 'review') this.#bookReview.get(projectId, childId);
      else if (kind === 'write') this.getJob(projectId, childId);
      else throw new DomainError('INVALID_INPUT', 'Unknown material application child kind.');
      return materialApplicationBilling(this.#db, projectId, kind, childId)?.taskId ?? null;
    }, 'read');
  }
  getRunCreativeDesign(projectId: string, jobId: string) { return this.#transaction(() => this.#creation.design(projectId, jobId), 'read'); }
  beginCreationAttempt(lease: Lease, expected: { revision: number; hash: string }) {
    return this.#transaction(() => this.#creation.beginAttempt(lease, expected));
  }
  submitCreation(lease: Lease, expected: { revision: number; hash: string }, submission: CreationSubmission) {
    return this.#transaction(() => this.#creation.submit(lease, expected, submission));
  }
  getPlanningCoverageState(lease: Lease) { return this.#transaction(() => this.#planningCoverage.getState(lease), 'read'); }
  getPlanningCoverageView(projectId: string) { return this.#transaction(() => this.#planningCoverage.getView(projectId), 'read'); }
  getPlanningAmendmentState(lease: Lease) { return this.#transaction(() => this.#futurePlanning.getState(lease), 'read'); }
  listPlanningAmendments(projectId: string, query: { before?: number; limit?: number } = {}) { return this.#transaction(() => this.#futurePlanning.list(projectId, query), 'read'); }
  getPlanningAmendment(projectId: string, id: string) { return this.#transaction(() => this.#futurePlanning.get(projectId, id), 'read'); }
  savePlanningAmendment(lease: Lease, scopeId: string, input: SavePlanningAmendmentInput): SavedPlanningCoverage { return this.#transaction(() => {
    const manifest = this.#canon.prepareAmendment(lease, scopeId), prepared = this.#futurePlanning.prepare(lease, manifest, input);
    let plan = this.#narrative.getRunPlan(lease.projectId, lease.jobId)!;
    if (prepared.changed) {
      plan = this.#narrative.savePlan(lease, { ...prepared.plan, baseCanonRevision: manifest.scope.canonRevision, expectedRevision: manifest.scope.planRevision }, true);
      this.#canon.bind(manifest.scope, 'plan', plan.revision);
    }
    const receipt = this.#futurePlanning.write(lease, scopeId, input, prepared, plan);
    if (!prepared.changed) this.#canon.sealCoverage(manifest.scope);
    this.#event(lease.projectId, lease.jobId, input.submission.status === 'applied' ? 'plan.amendment-applied' : 'plan.amendment-unavailable', {
      receiptId: receipt.id, sourcePlanRevision: receipt.basis.planRevision, resultPlanRevision: receipt.resultPlanRevision,
      originReceiptId: input.request.originReceiptId, attempt: input.request.attempt,
    });
    return { plan, receipt };
  }); }
  savePlanningCoverage(lease: Lease, scopeId: string, input: SavePlanningCoverageInput): SavedPlanningCoverage { return this.#transaction(() => {
    const manifest = this.#canon.prepareCoverage(lease, scopeId), source = this.#narrative.getRunPlan(lease.projectId, lease.jobId);
    const design = this.#creation.assertReady(lease.projectId, lease.jobId);
    const preview: NarrativePlan | null = input.plan ? { id: source?.id ?? 'planning-preview', projectId: lease.projectId,
      revision: (source?.revision ?? 0) + 1, createdAgainstCanonRevision: manifest.scope.canonRevision,
      ...input.plan, ...(design ? { creationRef: design.ref } : {}) } : source;
    this.#planningCoverage.prepare(lease, input, manifest, preview);
    let plan = source;
    if (input.decision.action === 'extend') {
      const draft: NarrativePlanDraft = { ...input.plan!, baseCanonRevision: manifest.scope.canonRevision, expectedRevision: manifest.scope.planRevision };
      const scope = this.#canon.prepareBinding(lease, scopeId, 'plan', draft, 'plan');
      plan = this.#narrative.savePlan(lease, draft, true); this.#canon.bind(scope, 'plan', plan.revision);
    }
    const receipt = this.#planningCoverage.write(lease, input, scopeId, plan);
    if (input.decision.action !== 'extend') this.#canon.sealCoverage(manifest.scope);
    this.#event(lease.projectId, lease.jobId, 'planning.coverage-recorded', { receiptId: receipt.id, planRevision: receipt.resultPlanRevision, action: receipt.decision.action });
    return { plan, receipt };
  }); }
  savePlan(lease: Lease, draft: NarrativePlanDraft, readScopeId?: string): NarrativePlan { return this.#transaction(() => {
    const scope = readScopeId ? this.#canon.prepareBinding(lease, readScopeId, 'plan', draft, 'plan') : undefined;
    if (scope && scope.operation !== 'plan') fail('CANON_BINDING', 'A plan needs its own planning read scope.');
    if (scope && ['canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion)) fail('CANON_BINDING', 'Adaptive planning must save its plan and coverage receipt together.');
    const plan = this.#narrative.savePlan(lease, draft, !!scope); if (scope) this.#canon.bind(scope, 'plan', plan.revision); return plan;
  }); }
  hasChapterReplan(projectId: string, jobId: string, chapter: number, planRevision?: number): boolean { return this.#narrative.hasChapterReplan(projectId, jobId, chapter, planRevision); }
  saveRevisionChapterPlan(lease: Lease, draft: NarrativePlanDraft, readScopeId?: string): NarrativePlan { return this.#transaction(() => {
    const scope = readScopeId ? this.#canon.prepareBinding(lease, readScopeId, 'plan', draft, 'replan') : undefined;
    if (scope && scope.operation !== 'replan') fail('CANON_BINDING', 'A revision plan needs its own replanning read scope.');
    const plan = this.#narrative.saveRevisionChapterPlan(lease, draft, !!scope); if (scope) this.#canon.bind(scope, 'plan', plan.revision); return plan;
  }); }
  saveTemporalChapterPlan(lease: Lease, draft: NarrativePlanDraft, readScopeId: string): NarrativePlan { return this.#transaction(() => {
    if (!validText(readScopeId, 256)) fail('CANON_BINDING', 'Scene preparation requires its own author read scope.');
    const scope = this.#canon.prepareBinding(lease, readScopeId, 'plan', draft, 'replan');
    if (scope.operation !== 'replan' || scope.audience.kind !== 'author') fail('CANON_BINDING', 'Scene preparation requires an author replanning scope.');
    const plan = this.#narrative.saveTemporalChapterPlan(lease, draft);
    this.#canon.bind(scope, 'plan', plan.revision); return plan;
  }); }
  countTemporalPlanRecoveryAttempts(projectId: string, jobId: string, chapter: number): number {
    return this.#narrative.countTemporalPlanRecoveryAttempts(projectId, jobId, chapter);
  }
  getChapterPreparation(projectId: string, jobId: string, chapter: number) {
    return this.#transaction(() => this.#narrative.getChapterPreparation(projectId, jobId, chapter), 'read');
  }
  beginCanonReadScope(lease: Lease, input: BeginCanonReadScope) { return this.#transaction(() => {
    this.#creation.assertReady(lease.projectId, lease.jobId); const scope = this.#canon.begin(lease, input);
    if (scope.recipeVersion === 'canon-read-v7') this.#event(lease.projectId, lease.jobId, 'plan.amendment-started', { ...scope.planningAmendment! });
    return scope;
  }); }
  readCanon(lease: Lease, scopeId: string, query: CanonQuery) { return this.#transaction(() => this.#canon.read(lease, scopeId, query)); }
  readCanonSource(lease: Lease, scopeId: string, query: CanonSourceQuery) { return this.#transaction(() => this.#canon.source(lease, scopeId, query)); }
  getCanonReadManifest(projectId: string, scopeId: string) { return this.#transaction(() => this.#canon.manifest(projectId, scopeId), 'read'); }
  listCanonReadSummaries(projectId: string, jobId: string, options?: { before?: number; limit?: number }) { this.getJob(projectId, jobId); return this.#canon.summaries(projectId, jobId, options); }
  listCanonReadScopes(projectId: string, jobId: string, options?: { before?: number; limit?: number }) { this.getJob(projectId, jobId); return this.#canon.scopes(projectId, jobId, options); }
  compileChapterContext(lease: Lease, options: CompileChapterContextOptions): ChapterNarrativeContext { return this.#transaction(() => this.#narrative.compileChapterContext(lease, options)); }
  getNarrativeContext(projectId: string, contextId: string): ChapterNarrativeContext { return this.#narrative.context(projectId, contextId); }
  getCandidateContext(projectId: string, candidateId: string): ChapterNarrativeContext | null { this.getCandidate(projectId, candidateId); return this.#narrative.candidateContext(projectId, candidateId); }
  getNarrativeImpact(projectId: string, changedDependencyIds: string[]): NarrativeImpact { return this.#transaction(() => this.#narrative.impact(projectId, changedDependencyIds), 'read'); }
  getEvents(projectId: string, jobId: string): JobEvent[] {
    this.getJob(projectId, jobId);
    return this.#db.prepare('SELECT * FROM events WHERE project_id=? AND job_id=? ORDER BY sequence').all(projectId, jobId).map(row => ({
      sequence: Number(row.sequence), projectId, jobId, type: String(row.type), data: parse<Record<string, unknown>>(row.data), createdAt: Number(row.created_at),
    }));
  }
  #modelRequest(row: Row): ModelRequest {
    return { ...parse<ModelRequestMetadata>(row.metadata), id: String(row.id), projectId: String(row.project_id), jobId: String(row.job_id),
      chapter: Number(row.chapter), candidateId: row.candidate_id === null ? null : String(row.candidate_id), phase: row.phase as ModelRequest['phase'],
      status: row.outcome === null ? 'pending' : 'settled', outcome: row.outcome === null ? null : parse<ModelRequestOutcome>(row.outcome),
      createdAt: Number(row.created_at), finishedAt: row.finished_at === null ? null : Number(row.finished_at) };
  }
  setModelBudget(projectId: string, jobId: string, budget: ModelBudget): void {
    validateModelBudget(budget);
    this.#transaction(() => {
      assertBookCompletionBudget(this.#db, projectId, 'write', jobId, budget);
      assertMaterialApplicationBudget(this.#db, projectId, 'write', jobId, budget);
      assertStructurePlanBudget(this.#db, projectId, jobId, budget);
      this.#backup.assertAvailable(projectId);
      const job = this.getJob(projectId, jobId);
      if (!['queued', 'paused', 'blocked'].includes(job.status)) fail('MODEL_BUDGET_LOCKED', 'Pause the job before changing its request budget.');
      this.#db.prepare('UPDATE model_budgets SET payload=? WHERE job_id=?').run(json(budget), jobId);
      this.#event(projectId, jobId, 'model.budget-changed', { budget });
    });
  }
  getModelBudget(projectId: string, jobId: string): ModelBudget {
    this.getJob(projectId, jobId);
    const row = this.#db.prepare('SELECT payload FROM model_budgets WHERE job_id=?').get(jobId);
    if (!row) fail('CORRUPT_DATA', 'The job has no model budget.');
    return parse<ModelBudget>(row.payload);
  }
  beginModelRequest(lease: Lease, metadata: ModelRequestMetadata, preparation?: ModelRequestPreparation): ModelRequest {
    return this.#transaction(() => this.#beginModelRequest(lease, metadata, preparation));
  }
  #beginModelRequest(lease: Lease, metadata: ModelRequestMetadata, preparation?: ModelRequestPreparation,
    repairBinding?: (id: string) => BookRepairWorkRequestBinding): ModelRequest {
    validateModelMetadata(metadata);
    if (preparation !== undefined && (!preparation || typeof preparation !== 'object' || Array.isArray(preparation)
      || Object.keys(preparation).some(key => !['image','output'].includes(key)) || preparation.image !== undefined && (!preparation.image || typeof preparation.image !== 'object'
        || Object.keys(preparation.image).sort().join(',') !== 'readId,scopeId,viewHash'
        || !validText(preparation.image.scopeId, 120) || !validText(preparation.image.readId, 120) || !/^[a-f0-9]{64}$/u.test(preparation.image.viewHash))))
      fail('INVALID_REQUEST_PREPARATION', 'The final outbound image preparation is invalid.');
    if (preparation?.output !== undefined) validateSubmissionBinding(preparation.output);
      const job = this.#assertLease(lease);
      assertBookCompletionRequest(this.#db, lease.projectId, 'write', lease.jobId, metadata.connectionId);
      assertMaterialApplicationRequest(this.#db, lease.projectId, 'write', lease.jobId, metadata.connectionId);
      assertStructurePlanRequest(this.#db, lease.projectId, lease.jobId, metadata.connectionId);
      const recovery = this.#backup.getJobRecovery(lease.projectId, lease.jobId);
      if (recovery && (recovery.needsConfiguration || recovery.connectionId !== metadata.connectionId)) fail('RESTORATION_REQUIRED', 'Use the explicitly selected restored-task model connection.');
      if (!['draft', 'check', 'revise', 'intent'].includes(job.phase)) fail('INVALID_PHASE', 'This phase cannot issue a model request.');
      if (preparation?.output?.structureScopeId) {
        if (!job.revision?.structure || metadata.billing?.activity?.operation !== preparation.output.operation)
          fail('INVALID_REQUEST_PREPARATION', 'Structural request billing must retain the exact host operation.');
        this.#assertNoDetachedStructureDraft(lease);
      }
      if ((job.phase === 'intent') !== (preparation?.output?.operation === 'book-intent')
        || (job.phase === 'intent') !== (metadata.billing?.activity?.operation === 'book-intent'))
        fail('INVALID_REQUEST_PREPARATION', 'Writing intent has a separate operation, response scope and billing activity.');
      if (job.phase === 'intent') {
        this.#bookIntent.assertRequest(job, preparation!.output!);
        this.#bookIntentControl!.assertReserved(preparation!.output!.intentScopeId!, lease);
      }
      const budget = this.getModelBudget(lease.projectId, lease.jobId), usage = this.getModelUsage(lease.projectId, lease.jobId);
      if (usage.totalRequests >= budget.maxRequests) fail('MODEL_REQUEST_LIMIT', 'The job has reached its request limit.');
      if (budget.unknownUsagePolicy === 'stop' && usage.pendingRequests + usage.unknownRequests > 0) fail('MODEL_USAGE_UNKNOWN', 'Previous request usage is unknown. Review the budget before continuing.');
      if (budget.maxTotalTokens !== undefined && usage.knownInputTokens + usage.knownOutputTokens >= budget.maxTotalTokens) fail('MODEL_TOKEN_LIMIT', 'Observed token usage has reached the configured threshold.');
      const id = randomUUID();
      const createdAt = this.#now();
      this.#db.prepare('INSERT INTO model_requests(id,project_id,job_id,owner_token,owner_fence,chapter,candidate_id,phase,metadata,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id, lease.projectId, lease.jobId, lease.token, lease.fence, job.startChapter + job.completedChapters, job.candidateId, job.phase, json(metadata), createdAt);
      const repair = repairBinding?.(id);
      this.#billing.reserve({ ...(repair ? repair.input.scope.version === 'book-repair-work-scope-v2'
        ? { version: 'billing-request-v8' as const, repair: { stage: 'verify' as const, scopeId: repair.scopeId,
          scopeHash: repair.scopeHash, bindingHash: hashNarrativeValue(repair), retry: repair.input.scope.retry } }
        : { version: 'billing-request-v7' as const, repair: { stage: repair.input.scope.stage,
          scopeId: repair.scopeId, scopeHash: repair.scopeHash, bindingHash: hashNarrativeValue(repair) } } : { version: 'billing-request-v1' as const }),
        id, projectId: lease.projectId, projectTitle: this.getProject(lease.projectId).title, jobId: lease.jobId,
        connectionId: metadata.connectionId, modelId: metadata.modelId, protocol: metadata.protocol, chapter: job.startChapter + job.completedChapters,
        candidateId: job.candidateId, phase: job.phase as 'draft' | 'check' | 'revise' | 'intent', createdAt,
        billing: metadata.billing ?? { source: 'legacy', mode: 'unknown', displayName: '历史连接（计费来源未记录）', revision: null } });
      const requestOrdinal = Number(this.#db.prepare("SELECT COUNT(*) AS count FROM events WHERE project_id=? AND job_id=? AND type='model.request-started'").get(lease.projectId, lease.jobId)!.count) + 1;
      this.#event(lease.projectId, lease.jobId, 'model.request-started', { requestId: id, requestOrdinal });
      let image;
      if (preparation?.image) {
        const { scopeId, readId, viewHash } = preparation.image;
        const bytes = this.#materials.imageForRead(lease, scopeId, readId);
        const read = this.#materials.manifest(lease.projectId, scopeId).reads.find(item => item.id === readId);
        if (bytes.hash !== viewHash || !read?.requestAnchor || requestOrdinal <= read.requestAnchor.ordinal)
          fail('INVALID_REQUEST_PREPARATION', 'The image must match an earlier read in this job.');
        image = { scopeId, readId, viewHash, requestAnchor: read.requestAnchor, requestOrdinal };
      }
      this.#channels!.beginModel(id, image);
      if (preparation?.output) {
        const current = this.#runProject(job);
        if (preparation.output.canonRevision !== current.canonRevision || preparation.output.policyHash !== current.policyHash)
          fail('INVALID_REQUEST_PREPARATION','The creative output basis changed before the request.');
        assertSubmissionBasis(this.#db,this.#db.prepare('SELECT * FROM model_requests WHERE id=?').get(id)!,preparation.output,lease);
        this.#channels!.beginOutput(id,preparation.output);
      }
      return this.#modelRequest(this.#db.prepare('SELECT * FROM model_requests WHERE id=?').get(id)!);
  }
  finishModelRequest(lease: Lease, requestId: string, outcome: ModelRequestOutcome): ModelRequest {
    const normalized = normalizeModelOutcome(outcome);
    return this.#transaction(() => {
      const row = this.#db.prepare('SELECT * FROM model_requests WHERE id=? AND project_id=? AND job_id=?').get(requestId, lease.projectId, lease.jobId);
      if (!row || row.owner_token !== lease.token || Number(row.owner_fence) !== lease.fence) {
        if (!this.#bookRepairExecution.hasAuthority(requestId)) fail('MODEL_REQUEST_OWNER', 'The request must be settled by its original owner.');
        const binding = this.#bookRepairExecution.accountingOwner(lease, requestId, true);
        this.#billing.settle(requestId, normalized, this.#now()); this.#bookRepairChannels!.refreshRequest(requestId);
        const bill = this.#billing.get(requestId), snapshot = bill.snapshot;
        if (snapshot.version !== 'billing-request-v7' && snapshot.version !== 'billing-request-v8') fail('BOOK_REPAIR_WORK_REQUEST_INVALID', 'Repair accounting lost its immutable writing binding.');
        // A restored request remains interrupted. Late accounting cannot adopt
        // its old page or change a current job/candidate, even after a new claim.
        return { ...binding.metadata, id: requestId, projectId: lease.projectId, jobId: lease.jobId,
          chapter: snapshot.chapter, candidateId: snapshot.candidateId, phase: snapshot.phase,
          status: 'settled', outcome: bill.outcome, createdAt: snapshot.createdAt, finishedAt: bill.finishedAt };
      }
      if (row.outcome !== null) {
        if (row.outcome !== json(normalized)) fail('MODEL_REQUEST_CONFLICT', 'A settled request cannot be overwritten by a different outcome.');
        return this.#modelRequest(row);
      }
      // Late accounting is allowed after a pause, cancellation or ownership change.
      // This transaction deliberately never changes novel content or job progress.
      this.#db.prepare('UPDATE model_requests SET outcome=?,finished_at=? WHERE id=?').run(json(normalized), this.#now(), requestId);
      this.#billing.settle(requestId, normalized, this.#now());
      this.#event(lease.projectId, lease.jobId, 'model.request-settled', { requestId, status: normalized.status, usageStatus: normalized.usage.status });
      this.#channels!.refreshModel(requestId);
      return this.#modelRequest(this.#db.prepare('SELECT * FROM model_requests WHERE id=?').get(requestId)!);
    });
  }
  listModelRequests(projectId: string, jobId: string): ModelRequest[] {
    this.getJob(projectId, jobId);
    return this.#db.prepare('SELECT * FROM model_requests WHERE project_id=? AND job_id=? ORDER BY rowid').all(projectId, jobId).map(row => this.#modelRequest(row));
  }
  hasWritingRoute(projectId: string, jobId: string): boolean {
    const created = this.#db.prepare("SELECT json_extract(data,'$.stageModels') AS routed FROM events WHERE project_id=? AND job_id=? AND type='job.created' ORDER BY sequence LIMIT 1").get(projectId, jobId);
    return created?.routed === 1;
  }
  activeModel(projectId: string, jobId: string) {
    const active = this.#db.prepare("SELECT json_extract(metadata,'$.modelId') AS model, json_extract(metadata,'$.billing.activity.operation') AS operation FROM model_requests WHERE project_id=? AND job_id=? AND outcome IS NULL ORDER BY rowid DESC LIMIT 1").get(projectId, jobId);
    return active ? { modelId: String(active.model), stage: writingStage(active.operation) } : null;
  }
  getStageUsage(projectId: string, jobId: string): StageUsage {
    return this.#modelUsage(projectId, jobId, true);
  }
  getModelUsage(projectId: string, jobId: string): ModelUsageSummary {
    return this.#modelUsage(projectId, jobId, false).other ?? emptyUsage();
  }
  #modelUsage(projectId: string, jobId: string, byStage: boolean): StageUsage {
    const stages: StageUsage = {};
    const bucket = (operation?: unknown) => stages[byStage ? writingStage(operation) : 'other'] ??= emptyUsage();
    const structural = this.getJob(projectId, jobId).revision?.structure !== undefined;
    const rows = this.#db.prepare(`SELECT ${byStage ? "json_extract(metadata,'$.billing.activity.operation')" : 'NULL'} AS operation, COUNT(*) AS total,
      COALESCE(SUM(outcome IS NULL),0) AS pending,
      COALESCE(SUM(json_extract(outcome,'$.usage.status')='unknown'),0) AS unknown,
      COALESCE(SUM(CASE WHEN json_extract(outcome,'$.usage.status')='known' THEN json_extract(outcome,'$.usage.inputTokens') ELSE 0 END),0) AS input,
      COALESCE(SUM(CASE WHEN json_extract(outcome,'$.usage.status')='known' THEN json_extract(outcome,'$.usage.outputTokens') ELSE 0 END),0) AS output
      FROM model_requests m WHERE project_id=? AND job_id=? AND NOT EXISTS (
        SELECT 1 FROM billing_requests b WHERE b.request_id=m.id AND b.project_id=m.project_id
          AND (?=1 OR json_extract(b.snapshot,'$.version') IN ('billing-request-v7','billing-request-v8'))) ${byStage ? 'GROUP BY operation' : ''}`)
      .all(projectId, jobId, structural ? 1 : 0);
    for (const row of rows) {
      const usage = bucket(row.operation);
      usage.totalRequests += Number(row.total); usage.pendingRequests += Number(row.pending); usage.unknownRequests += Number(row.unknown);
      usage.knownInputTokens += Number(row.input); usage.knownOutputTokens += Number(row.output);
    }
    // Restored work requests keep their interrupted model outcome. Their
    // independent ledger remains authoritative for late costs and usage,
    // including requests removed by an older backup. Count each bill once;
    // clearing an unknown charge never restores the old adoption authority.
    for (const request of this.#db.prepare(`SELECT request_id FROM billing_requests WHERE project_id=?
      AND (?=1 OR json_extract(snapshot,'$.version') IN ('billing-request-v7','billing-request-v8')) AND json_extract(snapshot,'$.jobId')=?`).iterate(projectId, structural ? 1 : 0, jobId)) {
      const bill = this.#billing.get(String(request.request_id)), usage = bucket(bill.activity?.operation); usage.totalRequests++;
      if (bill.status === 'pending') usage.pendingRequests++;
      if (bill.usage.status === 'unknown') usage.unknownRequests++;
      else { usage.knownInputTokens += bill.usage.inputTokens; usage.knownOutputTokens += bill.usage.outputTokens; }
    }
    return stages;
  }
  recordModelBillingObservation(lease: Lease, requestId: string, input: BillingObservationInput): BillingRequest {
    return this.#transaction(() => {
      const row = this.#db.prepare('SELECT owner_token,owner_fence FROM model_requests WHERE id=? AND project_id=? AND job_id=?').get(requestId, lease.projectId, lease.jobId);
      if (!row || row.owner_token !== lease.token || Number(row.owner_fence) !== lease.fence) {
        if (!this.#bookRepairExecution.hasAuthority(requestId)) fail('MODEL_REQUEST_OWNER', 'Only the original request owner can report billing.');
        this.#bookRepairExecution.accountingOwner(lease, requestId);
        const value = this.#billing.observe(requestId, input, this.#now()); this.#bookRepairChannels!.refreshRequest(requestId); return value;
      }
      const previous = Number(this.#db.prepare('SELECT COUNT(*) AS n FROM billing_observations WHERE request_id=?').get(requestId)!.n);
      const value = this.#billing.observe(requestId, input, this.#now());
      this.#channels!.consumeObservation(requestId, value.observationCount > previous); return value;
    });
  }
  reconcileBillingObservation(requestId: string, input: BillingObservationInput): BillingRequest {
    return this.#transaction(() => {
      const previous = Number(this.#db.prepare('SELECT COUNT(*) AS n FROM billing_observations WHERE request_id=?').get(requestId)!.n);
      const value = this.#billing.observe(requestId, input, this.#now(), true);
      this.#channels!.reconciled(requestId, value.observationCount > previous); return value;
    });
  }
  beginBillingReconciliation(requestId: string, expectedConnectionRevision: number): BillingReconciliationTicket {
    return this.#transaction(() => this.#reconciliation!.begin(requestId, expectedConnectionRevision, this.#now()));
  }
  finishBillingReconciliation(ticket: BillingReconciliationTicket, input: BillingObservationInput): BillingRequest {
    return this.#transaction(() => this.#reconciliation!.finish(ticket, input, this.#now()));
  }
  closeBillingReconciliation(ticket: BillingReconciliationTicket): void {
    this.#transaction(() => this.#reconciliation!.close(ticket, this.#now()));
  }
  /** Local emitters have joined; this says nothing about remote billing stopping. */
  closeModelRequestAccounting(lease: Lease, requestId: string): void { this.#transaction(() => {
    const row = this.#db.prepare('SELECT owner_token,owner_fence FROM model_requests WHERE id=? AND project_id=? AND job_id=?').get(requestId, lease.projectId, lease.jobId);
    if (!row || row.owner_token !== lease.token || Number(row.owner_fence) !== lease.fence) {
      if (!this.#bookRepairExecution.hasAuthority(requestId)) fail('MODEL_REQUEST_OWNER', 'Only the original owner can close request accounting.');
      this.#bookRepairExecution.accountingOwner(lease, requestId, true);
      if (this.#billing.get(requestId).status === 'pending') fail('MODEL_ACCOUNTING_PENDING', 'The original request has not settled.');
      this.#bookRepairChannels!.refreshRequest(requestId); return;
    }
    this.#channels!.closeModel(requestId, this.#now());
  }); }
  /** Complete terminal payload is saved before downstream domain adoption. */
  recordReceivedModelSubmission(lease:Lease,requestId:string,calls:ReceivedModelSubmissionCall[]) { return this.#transaction(() => {
    const receipt=this.#submissions.record(lease,requestId,calls);this.#channels!.consumeOutput(requestId);return receipt;
  }); }
  closeModelRequestOutput(lease:Lease,requestId:string):void { this.#transaction(() => {
    this.#submissions.owner(lease,requestId);this.#channels!.closeOutput(requestId,this.#now());
  }); }
  listReceivedModelSubmissions(projectId:string,query?:ReceivedModelSubmissionQuery) { return this.#transaction(() => {
    this.getProject(projectId);return this.#submissions.list(projectId,query);
  },'read'); }
  getReceivedModelSubmission(projectId:string,id:string) { return this.#transaction(() => {
    this.getProject(projectId);return this.#submissions.get(projectId,id);
  },'read'); }
  getProjectCapacityReservations(projectId: string) { return this.#transaction(() => {
    this.getProject(projectId); return this.#channels!.measure(projectId);
  }, 'read'); }
  getBillingRequest(requestId: string): BillingRequest { return this.#transaction(() => this.#billing.get(requestId), 'read'); }
  listBillingRequests(filters: BillingFilters = {}): BillingPage { return this.#transaction(() => this.#billing.list(filters), 'read'); }
  getMaterialConnectionRecoveryEvidence(projectId: string, taskId: string): MaterialConnectionRecoveryEvidence {
    return this.#transaction(() => {
      this.getProject(projectId);
      const task = this.#materialUpdates.get(projectId, taskId), application = this.#materialApplications.find(projectId, taskId);
      if (application && (application.projectId !== projectId || application.parentTaskId !== task.id
        || application.header.projectId !== projectId || application.header.taskId !== task.id
        || application.header.candidateRef.taskId !== task.id || application.header.candidateRef.inputHash !== task.input.inputHash
        || application.header.parent.requestHash !== task.requestHash || application.header.parent.policyHash !== task.policyHash
        || hashNarrativeValue(application.header.parent.policy) !== hashNarrativeValue(task.policy)
        || application.header.parent.connectionId !== task.connectionId))
        fail('MATERIAL_APPLICATION_PARENT_CHANGED', 'The material application no longer matches its original parent task.');
      return readMaterialConnectionRecoveryEvidence(this.#db, projectId, taskId, application?.header.parent.connectionId ?? task.connectionId);
    }, 'read');
  }
  getBookCompletionConnectionRecoveryEvidence(projectId: string, taskId: string): BookCompletionConnectionRecoveryEvidence {
    return this.#transaction(() => {
      this.getProject(projectId);
      const targetConnectionId = this.#bookCompletion.connectionRecoveryTarget(projectId, taskId);
      return readBookCompletionConnectionRecoveryEvidence(this.#db, projectId, taskId, targetConnectionId);
    }, 'read');
  }
  /** Derived measurements only. This is not a quota or paid-result reservation. */
  getProjectCapacity(projectId: string) { return this.#transaction(() => {
    this.#flushCapacity(); return this.#capacity!.measure(projectId);
  }); }
  getProjectCapacityUsage(projectId: string) { return this.#transaction(() => {
    this.#flushCapacity(); return this.#admission!.measure(projectId);
  }); }
  close(): void { this.#capacity?.close(); if (this.#db.isOpen) this.#db.close(); }
  getCoverWorkspace(projectId: string) { return this.#transaction(() => this.#covers.workspace(projectId), 'read'); }
  prepareCoverSource(projectId: string, input: CoverSourceSelection) { return this.#transaction(() => this.#covers.prepare(projectId, input), 'read'); }
  savePreparedCover(projectId: string, input: PreparedCoverComposition) { return this.#transaction(() => this.#covers.save(projectId, input)); }
  getCoverComposition(projectId: string, id: string) { return this.#transaction(() => this.#covers.get(projectId, id), 'read'); }
  listCoverCompositions(projectId: string, query?: CoverCompositionQuery) { return this.#transaction(() => this.#covers.list(projectId, query), 'read'); }
  getCoverCompositionBytes(projectId: string, id: string) { return this.#transaction(() => this.#covers.bytes(projectId, id), 'read'); }
  adoptCover(projectId: string, input: { compositionId: string; expectedRevision: number; expectedGeneration: number }) { return this.#transaction(() => this.#covers.adopt(projectId, input)); }
}
