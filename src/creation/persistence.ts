import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { DomainError } from '../core/domain.js';
import type { Lease, NovelJob, Project } from '../core/types.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { hashCreationInput, prepareCreationSubmission, writerProjection, creationSubmissionConflicts } from './domain.js';
import type { ApprovedCreationDesign, CreationContext, CreationDesignRef, LegacyCreationDesignRef, CreationInputSnapshot, CreationState, CreationSubmission, JobCreation, CreationRestartExpected, CreationRestartInput, CreationRoundSummary } from './types.js';
import { validateCreationDesignRef, isUpdatedCreationDesignRef } from './design-ref.js';
import type { CanonReadScope } from '../canon/types.js';
import type { NarrativePlan } from '../narrative/types.js';
import { storedMaterialVersion, storedMaterialReceipts, storedMaterialText, storedDocumentExtraction, storedMaterialImageDeliveries, validateMaterialImageDelivery, evidenceAgainst } from '../materials/persistence.js';
import { planMaterialReads } from '../materials/read-plan.js';
import type { MaterialVersion, MaterialVersionRef, MaterialCreationBinding, MaterialReadScope, MaterialReadReceipt, MaterialEvidence, MaterialReadSeal } from '../materials/types.js';
import type { MaterialIntakeContext, MaterialIntakeSubmission, MaterialIntakeResult, MaterialIntakeGuide, MaterialConstraintConflict } from './types.js';
import { createIntakeWorkItems, creationInputWithMaterials, creationInputFromMaterialVersions, creationSourceFromMaterial, creationImageSourceFromMaterial, materialScopeSources, materialIntakeGuide, validateMaterialIntakeSubmission, validateMaterialInputCapacity, INTAKE_LIMITS, intakeBounded } from './intake.js';

export const CREATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS creation_projects (
 project_id TEXT PRIMARY KEY REFERENCES projects(id), input TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>=0), hash TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS creation_versions (
 project_id TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL CHECK(revision>0),
 job_id TEXT NOT NULL, payload TEXT NOT NULL, owner_token TEXT NOT NULL, owner_fence INTEGER NOT NULL, PRIMARY KEY(project_id,revision),
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS creation_jobs (
 job_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
 mode TEXT NOT NULL CHECK(mode IN ('required','legacy')), design_revision INTEGER, design_hash TEXT, design_ref TEXT,
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id),
 FOREIGN KEY(project_id,design_revision) REFERENCES creation_versions(project_id,revision),
 CHECK((design_revision IS NULL)=(design_hash IS NULL))
) STRICT;
`;
function fail(code: string, message: string): never { throw new DomainError(code, message); }
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown): boolean => hashNarrativeValue(a) === hashNarrativeValue(b);
const hashState = (state: Omit<CreationState, 'hash'>): CreationState => ({ ...state, hash: hashNarrativeValue(state) });
export function creationInput(project: Pick<Project, 'id' | 'title' | 'genres' | 'brief'>): CreationInputSnapshot {
  return { version: 'creation-input-v1', project: { id: project.id, title: project.title, genres: [...project.genres], brief: project.brief }, sources: [] };
}
export function initialCreationState(input: CreationInputSnapshot): CreationState {
  return hashState({ version: input.version === 'creation-input-v1' ? 'creation-state-v1' : 'creation-state-v2', projectId: input.project.id, input, inputHash: hashCreationInput(input),
    revision: 0, cycle: 1, stage: 'direction', status: 'pending', materials: [], attempts: [],
    ...(input.version !== 'creation-input-v1' ? { intake: { workItems: createIntakeWorkItems(input), completed: [], attempts: [], conflicts: [] } } : {}) });
}
export function creationContext(state: CreationState, project: Project, guides: MaterialIntakeGuide[] = []): CreationContext {
  if (state.intake && (state.intake.completed.length !== state.intake.workItems.length || !same(guides.map(x => x.ref), state.intake.completed))) fail('MATERIAL_INTAKE_REQUIRED', 'Organize every selected source range before starting design.');
  return { project: { ...project, ...state.input.project }, chapter: 1, canon: { revision: 0, entries: [] }, previousChapters: [],
    creation: { stage: state.stage, cycle: state.cycle, inputHash: state.inputHash, materials: state.materials,
      ...(state.review && state.cycle > 1 ? { previousReview: state.review } : {}),
      ...(state.input.version !== 'creation-input-v1' ? { input: {version:state.input.version,sources:state.input.sources}, intake: guides, conflicts: state.intake!.conflicts } : {}) } };
}
/** Deterministic stage replay. An unavailable review can be retried; two failed
 * revision cycles cannot be reset by cancelling and starting another job. */
export function advanceCreation(state: CreationState, value: CreationSubmission, project: Project, guides: MaterialIntakeGuide[] = []): CreationState {
  if (state.status !== 'pending') fail('CREATION_FINISHED', 'The design has reached its final decision.');
  const context = creationContext(state, project, guides);
  const { submission, material } = prepareCreationSubmission(value, context);
  if (submission.stage !== state.stage) fail('CREATION_STAGE_CONFLICT', 'Submit only the current design stage.');
  const { hash: _hash, ...body } = state;
  const next = { ...body, revision: state.revision + 1, ...(state.intake ? { intake: { ...state.intake, conflicts: creationSubmissionConflicts(context, submission) } } : {}) };
  if (material !== null) {
    return hashState({ ...next, materials: [...state.materials, material], status: 'pending',
      stage: submission.stage === 'direction' ? 'foundation' : submission.stage === 'foundation' ? 'architecture' : 'review' });
  }
  const review = submission.content;
  if (review.status === 'ready') return hashState({ ...next, review, status: 'ready' });
  if (review.status === 'revise' && state.cycle < 3) return hashState({ ...next, review, cycle: state.cycle + 1 as 2 | 3,
    stage: 'direction', materials: [], status: 'pending' });
  return review.status === 'unavailable' ? hashState({ ...next, review, status: 'pending' })
    : hashState({ ...next, review, status: 'blocked', blockReason: 'revision-limit' });
}
export function advanceCreationAttempt(state: CreationState): CreationState {
  if (state.status !== 'pending') fail('CREATION_FINISHED', 'The design is not awaiting another attempt.');
  if (state.intake && state.intake.completed.length !== state.intake.workItems.length) fail('MATERIAL_INTAKE_REQUIRED', 'Organize materials before starting a design attempt.');
  const { hash: _hash, ...body } = state;
  const previous = state.attempts.find(item => item.cycle === state.cycle && item.stage === state.stage);
  if ((previous?.count ?? 0) >= 3) return hashState({ ...body, revision: state.revision + 1, status: 'blocked', blockReason: 'attempt-limit' });
  const attempts = state.attempts.filter(item => item !== previous);
  attempts.push({ cycle: state.cycle, stage: state.stage, count: (previous?.count ?? 0) + 1 });
  return hashState({ ...body, revision: state.revision + 1, attempts });
}
export interface CreationTransition {
  version: 'creation-transition-v1' | 'creation-transition-v2' | 'creation-transition-v3'; projectId: string; jobId: string; revision: number;
  previousHash: string; hash: string; inputHash: string; cycle: number; kind: 'attempt' | 'submission' | 'intake-attempt' | 'intake-submission' | 'conflict-resolution' | 'restart';
  submission?: CreationSubmission; intakeSubmission?: MaterialIntakeSubmission; scopeId?: string;
  resolution?: { conflictId: string; decision: string; reason: string }; createdAt: number;
  restart?: { id: string; input: CreationInputSnapshot; expected: CreationRestartExpected };
}

export function advanceCreationRestart(state: CreationState, restart: NonNullable<CreationTransition['restart']>): CreationState {
  if (!(state.status === 'blocked' || state.version === 'creation-state-v3' && state.status === 'pending')
    || !restart || !same(Object.keys(restart).sort(), ['expected','id','input'])
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(restart.id)
    || !restart.expected || !same(Object.keys(restart.expected).sort(), ['fence','generation','hash','revision'])
    || restart.expected.revision !== state.revision || restart.expected.hash !== state.hash
    || !Number.isSafeInteger(restart.expected.fence) || restart.expected.fence < 0
    || !Number.isSafeInteger(restart.expected.generation) || restart.expected.generation < 0
    || restart.input?.project?.id !== state.projectId) fail('INVALID_CREATION_RESTART', 'Restart the exact exhausted or unfinished new design round with an explicit immutable input.');
  const { hash: _hash, ...fresh } = initialCreationState(restart.input);
  return hashState({ ...fresh, version: 'creation-state-v3', revision: state.revision + 1,
    round: { id: restart.id, number: (state.round?.number ?? 1) + 1, startRevision: state.revision + 1 } });
}
type Transition = CreationTransition;
export function nextIntakeWorkItem(state: CreationState) { return state.intake?.workItems.find(item => !state.intake!.completed.some(ref => ref.workItemId === item.id)); }
export function advanceMaterialIntakeAttempt(state: CreationState): CreationState {
  const work = nextIntakeWorkItem(state);
  if (!work || !state.intake || state.status !== 'pending') fail('MATERIAL_INTAKE_FINISHED', 'No pending intake work item.');
  const previous = state.intake.attempts.find(x => x.workItemId === work.id), count = previous?.count ?? 0;
  const { hash: _hash, ...body } = state;
  if (count >= INTAKE_LIMITS.attempts) return hashState({ ...body, revision: state.revision + 1, status: 'blocked', blockReason: 'intake-attempt-limit' });
  return hashState({ ...body, revision: state.revision + 1, intake: { ...state.intake,
    attempts: [...state.intake.attempts.filter(x => x !== previous), { workItemId: work.id, count: count + 1 }] } });
}
export function advanceMaterialIntake(state: CreationState, value: MaterialIntakeSubmission, project: Project, results: MaterialIntakeResult[]): { state: CreationState; result: MaterialIntakeResult } {
  const workItem = nextIntakeWorkItem(state);
  if (!workItem || !state.intake || state.status !== 'pending') fail('MATERIAL_INTAKE_FINISHED', 'No pending intake work item.');
  const context = { project: { ...project, ...state.input.project }, creation: { inputHash: state.inputHash, revision: state.revision, hash: state.hash, workItem,
    input: {version:state.input.version,sources:state.input.sources}, remaining:state.intake.workItems.length-state.intake.completed.length,
    completed: results.map(materialIntakeGuide), conflicts: state.intake.conflicts } } as MaterialIntakeContext;
  const submission = validateMaterialIntakeSubmission(value, context);
  const ref = { workItemId: workItem.id, hash: hashNarrativeValue({ inputHash: state.inputHash, workItem, submission }) };
  const result = { ref, workItem, submission };
  const conflicts: MaterialConstraintConflict[] = submission.conflicts.filter(x => x.hard).map(conflict => ({
    id: hashNarrativeValue({ ref, key: conflict.key }), intake: ref, description: conflict.description,
  }));
  const { hash: _hash, ...body } = state;
  const next = hashState({ ...body, revision: state.revision + 1, intake: { ...state.intake,
    completed: [...state.intake.completed, ref], conflicts: [...state.intake.conflicts, ...conflicts] } });
  // The last intake must leave a usable first design packet; never persist an un-runnable summary set.
  if (!nextIntakeWorkItem(next)) intakeBounded({ operation: 'design', context: creationContext(next, project, [...results, result].map(materialIntakeGuide)) }, 120000);
  return { state: next, result };
}
export function advanceMaterialConflictResolution(state: CreationState, resolution: NonNullable<Transition['resolution']>): CreationState {
  intakeBounded(resolution,2400);
  if (!state.intake || state.status === 'ready' || !resolution || !same(Object.keys(resolution).sort(), ['conflictId','decision','reason']) ||
    typeof resolution.decision !== 'string' || !resolution.decision.trim() || [...resolution.decision].length > 1000 || typeof resolution.reason !== 'string' || !resolution.reason.trim() || [...resolution.reason].length > 1000)
    fail('INVALID_MATERIAL_RESOLUTION', 'Provide an explicit user decision and reason.');
  const conflict = state.intake.conflicts.find(x => x.id === resolution.conflictId);
  if (!conflict || conflict.resolution) fail('INVALID_MATERIAL_RESOLUTION', 'Resolve an existing unresolved hard conflict only once.');
  const { hash: _hash, ...body } = state;
  const conflicts=state.intake.conflicts.map(x => x === conflict ? { ...x, resolution: { decision: resolution.decision, reason: resolution.reason } } : x);
  intakeBounded(conflicts,24000);
  return hashState({ ...body, revision: state.revision + 1, intake: { ...state.intake, conflicts } });
}
export function migrateLegacyCreationJobs(db: DatabaseSync): void {
  db.exec("INSERT OR IGNORE INTO creation_jobs(job_id,project_id,mode) SELECT id,project_id,'legacy' FROM jobs");
}
/** Pure deterministic replay; material storage proofs are checked by loadCreationState. */
export function replayCreationHistory(input: CreationInputSnapshot, project: Project, transitions: CreationTransition[]): { state: CreationState; results: MaterialIntakeResult[]; states: CreationState[] } {
  let state = initialCreationState(input); const states = [state], results: MaterialIntakeResult[] = [], restartIds = new Set<string>();
  let last: Transition | undefined, roundOwner: string | undefined;
  for (const transition of transitions) {
    const fields = transition.kind === 'restart' ? ['restart'] : transition.kind === 'submission' ? ['submission'] : transition.kind === 'intake-submission' ? ['intakeSubmission','scopeId'] : transition.kind === 'conflict-resolution' ? ['resolution'] : [];
    if (!same(Object.keys(transition).sort(), ['version','projectId','jobId','revision','previousHash','hash','inputHash','cycle','kind','createdAt', ...fields].sort())
      || transition.version !== (transition.kind === 'restart' || state.version === 'creation-state-v3' ? 'creation-transition-v3' : state.input.version === 'creation-input-v1' ? 'creation-transition-v1' : 'creation-transition-v2')
      || transition.projectId !== project.id || typeof transition.jobId !== 'string' || !transition.jobId
      || state.version === 'creation-state-v3' && transition.jobId !== roundOwner
      || transition.revision !== state.revision + 1 || transition.previousHash !== state.hash
      || transition.inputHash !== state.inputHash || transition.cycle !== state.cycle || !Number.isSafeInteger(transition.createdAt) || transition.createdAt < 0)
      fail('CREATION_CORRUPT', 'The design history is inconsistent.');
    if (transition.kind === 'restart') {
      if (!transition.restart || restartIds.has(transition.restart.id) || last?.jobId !== transition.jobId) fail('CREATION_CORRUPT', 'A restart must retain its original task and unique identifier.');
      state = advanceCreationRestart(state, transition.restart); roundOwner = transition.jobId; restartIds.add(transition.restart.id); results.length = 0;
    } else if (transition.kind === 'submission') {
      if (!last || last.kind !== 'attempt' || last.jobId !== transition.jobId || state.status !== 'pending' || !transition.submission) fail('CREATION_CORRUPT', 'A design submission lacks its admitted attempt.');
      state = advanceCreation(state, transition.submission, project, results.map(materialIntakeGuide));
    } else if (transition.kind === 'attempt') state = advanceCreationAttempt(state);
    else if (transition.kind === 'intake-attempt' && state.input.version !== 'creation-input-v1') state = advanceMaterialIntakeAttempt(state);
    else if (transition.kind === 'intake-submission' && state.input.version !== 'creation-input-v1') {
      if (!last || last.kind !== 'intake-attempt' || last.jobId !== transition.jobId || !transition.intakeSubmission || typeof transition.scopeId !== 'string' || !transition.scopeId) fail('CREATION_CORRUPT', 'An intake submission lacks its admitted attempt.');
      const advanced = advanceMaterialIntake(state, transition.intakeSubmission, project, results); state = advanced.state; results.push(advanced.result);
    } else if (transition.kind === 'conflict-resolution' && state.input.version !== 'creation-input-v1' && transition.resolution) {
      state = advanceMaterialConflictResolution(state, transition.resolution);
      if(!nextIntakeWorkItem(state)) intakeBounded({operation:'design',context:creationContext(state,project,results.map(materialIntakeGuide))},120000);
    }
    else fail('CREATION_CORRUPT', 'Unknown design transition.');
    if (transition.hash !== state.hash) fail('CREATION_CORRUPT', 'The design decision hash is inconsistent.');
    states.push(state); last = transition;
  }
  return { state, results, states };
}
export function materialCreationBinding(state: CreationState): MaterialCreationBinding {
  const work = nextIntakeWorkItem(state);
  const count = work ? state.intake!.attempts.find(x => x.workItemId === work.id)?.count : state.attempts.find(x => x.cycle === state.cycle && x.stage === state.stage)?.count;
  if (!count) fail('CREATION_ATTEMPT_REQUIRED', 'This material read requires an admitted attempt.');
  return { inputHash: state.inputHash, creationRevision: state.revision, creationHash: state.hash,
    attemptKey: work ? `intake:${work.id}:${count}` : `design:${state.cycle}:${state.stage}:${count}` };
}
export function validateIntakeReadCoverage(state: CreationState, reads: MaterialReadReceipt[]): void {
  const work = nextIntakeWorkItem(state); if (!work) fail('MATERIAL_INTAKE_FINISHED', 'No pending intake work item.');
  if (work.kind === 'image') {
    if (!reads.some(read=>read.result.kind==='image' && same(read.result.source,work.image.source) && read.result.artifactHash===work.image.image.artifactHash && same(read.result.view,work.image.image.view) && same(read.result.reference,work.image.reference)))
      fail('MATERIAL_COVERAGE','Read the current exact image view before submitting visual organization.');
    return;
  }
  for (const span of work.spans) {
    const ranges = reads.flatMap(read => read.result.kind === 'text' && same(read.result.source, span.source) && read.result.textHash === span.textHash
      ? [{ start: read.result.start, end: read.result.end }] : []).sort((a,b) => a.start - b.start);
    let reached = span.start;
    for (const range of ranges) { if (range.start > reached) break; reached = Math.max(reached, range.end); }
    if (reached < span.end) fail('MATERIAL_COVERAGE', 'Read every complete host-selected text range before submitting organization.');
  }
}
function storedHistory(db: DatabaseSync, project: Project, target: number): Transition[] {
  return db.prepare('SELECT revision,job_id,payload FROM creation_versions WHERE project_id=? AND revision<=? ORDER BY revision').all(project.id,target).map(record => {
    const transition = parse<Transition>(record.payload);
    if (transition.revision !== record.revision || transition.jobId !== record.job_id) fail('CREATION_CORRUPT','Design row identity mismatch.');
    return transition;
  });
}
// Keep at most one pure replay for a synchronous store operation. Look up the
// actual versions each time: a restore or a rewrite can reuse the same revision.
interface StoredReplay {
  project: Project;
  input: CreationInputSnapshot;
  transitions: Transition[];
  history: ReturnType<typeof replayCreationHistory>;
}
const replayScopes = new WeakMap<DatabaseSync, { last?: StoredReplay }>();
export function withCreationReplay<T>(db: DatabaseSync, operation: () => T): T {
  if (!db.isTransaction || replayScopes.has(db)) return operation();
  replayScopes.set(db, {});
  try { return operation(); }
  finally { replayScopes.delete(db); }
}

function replayStored(db: DatabaseSync, input: CreationInputSnapshot, project: Project, transitions: Transition[]) {
  const scope = replayScopes.get(db), last = scope?.last;
  if (last && isDeepStrictEqual(last.project, project) && isDeepStrictEqual(last.input, input)
    && isDeepStrictEqual(last.transitions, transitions)) return last.history;
  const history = replayCreationHistory(input, project, transitions);
  // input and transitions were parsed here. Only the project came from the caller.
  if (scope) scope.last = { project: structuredClone(project), input, transitions, history };
  return history;
}

function storedCreationReadPlan(db: DatabaseSync, version: MaterialVersion) {
  return planMaterialReads(version, storedMaterialText(db, version),
    version.extraction.recipe !== 'text-lf-bom-v1' && version.extraction.status === 'ready'
      ? storedDocumentExtraction(db, version.projectId, version.extraction.artifactHash).artifact : undefined);
}
/** Read/replay only immutable submissions; no authority is inferred from a mutable head. */
export function loadCreationState(db: DatabaseSync, project: Project, revision?: number): CreationState | null {
  const row = db.prepare('SELECT input,revision,hash FROM creation_projects WHERE project_id=?').get(project.id);
  if (!row) return null;
  const input = parse<CreationInputSnapshot>(row.input);
  const target = revision ?? Number(row.revision);
  if (!Number.isSafeInteger(target) || target < 0 || target > Number(row.revision)) fail('CREATION_CORRUPT', 'Invalid design revision.');
  const transitions = storedHistory(db,project,target), replay = replayStored(db,input,project,transitions), state = replay.state;
  if (state.revision !== target || target === Number(row.revision) && state.hash !== row.hash) fail('CREATION_CORRUPT', 'The design head is inconsistent.');
  // Old immutable inputs stay valid after an explicit restart. Only the latest
  // input must match today's project, never a historical round's request.
  const hasRestarts = !!db.prepare("SELECT 1 FROM creation_versions WHERE project_id=? AND json_extract(payload,'$.kind')='restart' LIMIT 1").get(project.id);
  const head = target === Number(row.revision) || !hasRestarts ? state : replayCreationHistory(input,project,storedHistory(db,project,Number(row.revision))).state;
  if (!same(head.input.project, creationInput(project).project)) fail('CREATION_INPUT_CHANGED', 'The project inputs no longer match the latest design round.');
  const inputs = new Map(replay.states.map(value => [value.inputHash, value.input]));
  for (const roundInput of inputs.values()) if (roundInput.version !== 'creation-input-v1') {
    for (const source of roundInput.sources) {
      const version = storedMaterialVersion(db,project.id,source.source);
      const expected = roundInput.version === 'creation-input-v4'
        ? 'kind' in source && source.kind==='image' ? creationImageSourceFromMaterial(version) : { kind:'text', ...creationSourceFromMaterial(version),readPlan:storedCreationReadPlan(db,version) }
        : { ...creationSourceFromMaterial(version), ...(roundInput.version === 'creation-input-v3' ? { readPlan: storedCreationReadPlan(db, version) } : {}) };
      if (!same(expected, source))
        fail('CREATION_INPUT_CHANGED','Pinned source does not match its immutable material version.');
    }
  }
  {
    const used = new Set<string>();
    for (const row of db.prepare('SELECT * FROM material_read_scopes WHERE project_id=?').iterate(project.id)) {
      const scope = parse<MaterialReadScope>(row.payload);
      if (scope.binding.creationRevision > target) continue;
      const admitted = replay.states[scope.binding.creationRevision], attempt = transitions[scope.binding.creationRevision - 1];
      if (!admitted || admitted.input.version === 'creation-input-v1' || admitted.status !== 'pending' || !attempt || attempt.kind !== 'intake-attempt' || attempt.jobId !== scope.jobId
        || !same(scope.binding,materialCreationBinding(admitted)) || scope.version!==(admitted.input.version==='creation-input-v4'?'material-read-v2':'material-read-v1')
        || !same(scope.sources,materialScopeSources(admitted.input,nextIntakeWorkItem(admitted)!))) fail('CREATION_SCOPE_CORRUPT','Material scope lacks its exact intake admission.');
      if (Number(row.sealed)) {
        const transition = transitions.find(x => x.revision === row.seal_revision);
        // Historical projection may predate this scope's later seal.
        if (Number(row.seal_revision) > target) continue;
        if (!transition || transition.kind !== 'intake-submission' || transition.scopeId !== scope.id || transition.hash !== row.seal_hash || transition.previousHash !== admitted.hash || used.has(scope.id))
          fail('CREATION_SCOPE_CORRUPT','Material scope seal does not match a unique intake submission.');
        const reads = storedMaterialReceipts(db,project.id,scope.id);
        const deliveries = scope.version==='material-read-v2' ? storedMaterialImageDeliveries(db,project.id,scope.id) : [];
        for (const delivery of deliveries) validateMaterialImageDelivery(db,scope,reads,delivery);
        validateIntakeReadCoverage(admitted,reads); evidenceAgainst(scope,reads,transition.intakeSubmission!.sourceUses,transition.intakeSubmission,deliveries);
        used.add(scope.id);
      }
    }
    for (const transition of transitions) if (transition.kind === 'intake-submission' && !used.has(transition.scopeId!)) fail('CREATION_SCOPE_CORRUPT','An intake submission is missing its sealed read scope.');
  }
  // Callers may change their copy. Never expose the transaction's shared state.
  return replayScopes.has(db) ? structuredClone(state) : state;
}
export function designFromState(state: CreationState): ApprovedCreationDesign & { ref: LegacyCreationDesignRef } {
  if (state.status !== 'ready' || !state.review || state.review.status !== 'ready') fail('CREATION_REQUIRED', 'Complete the opening design review before planning or drafting.');
  return { ref: { revision: state.revision, hash: state.hash, inputHash: state.inputHash }, input: state.input, materials: state.materials, review: state.review };
}
export function loadCreativeDesign(db: DatabaseSync, project: Project, ref: CreationDesignRef): ApprovedCreationDesign & { ref: LegacyCreationDesignRef } {
  validateCreationDesignRef(ref, 'CREATION_BINDING');
  // Candidate inspection has its own proof-replaying loader. Ordinary jobs
  // cannot inherit it until a durable activation/branch binding exists.
  if (isUpdatedCreationDesignRef(ref)) fail('CREATION_UPDATE_NOT_ACTIVATED', 'A reviewed material update is not yet an activated writing design.');
  const state = loadCreationState(db, project, ref.revision);
  if (!state || !same(designFromState(state).ref, ref)) fail('CREATION_BINDING', 'The design reference does not identify an approved revision.');
  return designFromState(state);
}
/** Navigation identity only. Selecting a published reference does not validate
 * adoption or grant execution authority; full readers must resolve it below. */
export function selectCurrentCreativeDesignRef(db: DatabaseSync, project: Project): CreationDesignRef | null {
  const row = db.prepare(`SELECT p.payload FROM narrative_heads h LEFT JOIN narrative_plans p
    ON p.project_id=h.project_id AND p.revision=h.revision WHERE h.project_id=?`).get(project.id);
  if (row) {
    if (typeof row.payload !== 'string') fail('CREATION_BINDING', 'The published narrative plan is missing.');
    const plan = parse<{ creationRef?: CreationDesignRef }>(row.payload);
    if (plan.creationRef) { validateCreationDesignRef(plan.creationRef, 'CREATION_BINDING'); return plan.creationRef; }
    // A ready initial design can outlive its cancelled opening job while an
    // unused legacy plan still awaits its first design-bound replacement.
    // Never infer this exception from a missing ref after writing or adoption.
    if (project.canonRevision !== 0 || project.acceptedChapterCount !== 0
      || db.prepare('SELECT 1 FROM narrative_contexts WHERE project_id=? LIMIT 1').get(project.id)
      || db.prepare('SELECT 1 FROM candidates WHERE project_id=? LIMIT 1').get(project.id)
      || db.prepare('SELECT 1 FROM material_application_adoptions WHERE project_id=? LIMIT 1').get(project.id)
      || db.prepare("SELECT 1 FROM narrative_plans WHERE project_id=? AND json_type(payload,'$.creationRef') IS NOT NULL LIMIT 1").get(project.id)) return null;
  }
  const state = loadCreationState(db, project);
  return state?.status === 'ready' ? designFromState(state).ref : null;
}
/** Select the published design without importing update-candidate replay into
 * this foundational module. Callers supply the authority-aware resolver. */
export function loadCurrentCreativeDesign(db: DatabaseSync, project: Project,
  resolve: (project: Project, ref: CreationDesignRef) => ApprovedCreationDesign): ApprovedCreationDesign | null {
  const ref = selectCurrentCreativeDesignRef(db, project);
  return ref ? resolve(project, ref) : null;
}
export function creationWriterContract(project: Project, design: ApprovedCreationDesign | null): string {
  return design ? `${project.title}\n题材：${project.genres.join('、')}\n${JSON.stringify(writerProjection(design.materials, design.ref.inputHash))}`
    : `${project.title}\n${project.brief}\n题材：${project.genres.join('、')}`;
}
/** The only replace-all opening exception: an unused pre-design plan at C0.
 * Archive replay may already contain later chapters, so inspect their actual
 * context dependencies instead of incorrectly requiring today's book empty. */
export function canInitializeCreativePlan(db: DatabaseSync, scope: CanonReadScope, previous: NarrativePlan | null): boolean {
  if (!previous || previous.creationRef || scope.operation !== 'plan' || scope.canonRevision !== 0 || scope.chapter !== 1 || scope.candidateId !== null) return false;
  const binding = db.prepare('SELECT mode,design_revision FROM creation_jobs WHERE project_id=? AND job_id=?').get(scope.projectId, scope.jobId);
  if (binding?.mode !== 'required' || binding.design_revision === null || binding.design_revision === undefined) return false;
  if (db.prepare('SELECT 1 FROM revision_jobs WHERE job_id=?').get(scope.jobId) || db.prepare('SELECT 1 FROM manuscript_import_jobs WHERE job_id=?').get(scope.jobId)) return false;
  if (db.prepare('SELECT 1 FROM narrative_contexts WHERE project_id=? AND plan_revision<=? LIMIT 1').get(scope.projectId, previous.revision)) return false;
  if (db.prepare(`SELECT 1 FROM candidates c LEFT JOIN candidate_contexts cc ON cc.candidate_id=c.id
    LEFT JOIN narrative_contexts nc ON nc.id=cc.context_id WHERE c.project_id=? AND (nc.id IS NULL OR nc.plan_revision<=?) LIMIT 1`).get(scope.projectId, previous.revision)) return false;
  return true;
}
interface Host {
  now(): number; project(id: string): Project; job(projectId: string, jobId: string): NovelJob; assertLease(lease: Lease): NovelJob;
  currentDesign(project: Project): ApprovedCreationDesign | null;
  resolveDesign(project: Project, ref: CreationDesignRef, jobId?: string): ApprovedCreationDesign;
  event(projectId: string, jobId: string, type: string, data: Record<string, unknown>): void;
  selectedMaterials?(projectId: string): MaterialVersion[];
  materialBegin?(lease: Lease, binding: MaterialCreationBinding): MaterialReadScope;
  materialManifest?(projectId: string, scopeId: string): MaterialReadReceipt[];
  materialSeal?(lease: Lease, scopeId: string, binding: MaterialCreationBinding, evidence: MaterialEvidence[], submission: unknown, target: MaterialReadSeal): void;
}
export class CreationPersistence {
  constructor(private readonly db: DatabaseSync, private readonly host: Host) {}
  project(projectId: string): CreationState | null { return loadCreationState(this.db, this.host.project(projectId)); }
  restartRecord(projectId: string, id: string): CreationTransition | null {
    const row = this.db.prepare("SELECT payload FROM creation_versions WHERE project_id=? AND json_extract(payload,'$.restart.id')=?").get(projectId,id);
    return row ? parse<CreationTransition>(row.payload) : null;
  }
  restartInput(projectId: string, request: CreationRestartInput): CreationInputSnapshot {
    const project = { id: projectId, ...structuredClone(request.project) };
    if (!Array.isArray(request.sources) || request.sources.length > 100) fail('INVALID_CREATION_RESTART', 'Choose at most 100 exact source versions.');
    const sources = request.sources.map(ref => storedMaterialVersion(this.db,projectId,ref));
    const input = sources.length ? creationInputFromMaterialVersions(project,sources,value => storedCreationReadPlan(this.db,value)) : creationInput(project);
    hashCreationInput(input);
    if (input.version !== 'creation-input-v1') validateMaterialInputCapacity({ ...this.host.project(projectId),...project },input);
    return input;
  }
  restart(job: NovelJob, state: CreationState, request: CreationRestartInput, input: CreationInputSnapshot): JobCreation {
    const restart = { id:request.requestId, input:structuredClone(input), expected:structuredClone(request.expected) };
    const next = advanceCreationRestart(state,restart);
    return this.append(job,{projectId:job.projectId,jobId:job.id,token:'human-restart',fence:request.expected.fence},state,next,undefined,{kind:'restart',restart});
  }
  rounds(projectId: string, query: { before?: number; limit?: number } = {}): { items: CreationRoundSummary[]; nextBefore: number | null } {
    const {before,limit=20}=query;
    if (Object.keys(query).some(key=>!['before','limit'].includes(key)) || !Number.isSafeInteger(limit) || limit<1 || limit>50
      || before!==undefined && (!Number.isSafeInteger(before)||before<0)) fail('INVALID_CREATION_ROUND','Invalid round page.');
    const state=this.project(projectId); if(!state)return {items:[],nextBefore:null};
    const root=parse<CreationInputSnapshot>(this.db.prepare('SELECT input FROM creation_projects WHERE project_id=?').get(projectId)!.input);
    const transitions=storedHistory(this.db,this.host.project(projectId),state.revision), replay=replayCreationHistory(root,this.host.project(projectId),transitions);
    const starts=[0,...transitions.filter(value=>value.kind==='restart').map(value=>value.revision)];
    const summaries=starts.map((start,index)=>{const end=starts[index+1]===undefined?state.revision:starts[index+1]!-1, exact=replay.states[end]!;
      return {number:index+1,id:exact.round?.id??null,startRevision:start,endRevision:end,status:exact.status,inputHash:exact.inputHash};
    }).reverse().filter(value=>before===undefined||value.startRevision<before);
    const items=summaries.slice(0,limit); return {items,nextBefore:summaries.length>limit?items.at(-1)!.startRevision:null};
  }
  round(projectId: string, revision: number): {state:CreationState;intake:MaterialIntakeResult[]} {
    const project=this.host.project(projectId),state=loadCreationState(this.db,project,revision);
    if(!state)fail('CREATION_REQUIRED','This project has no opening design.');
    const root=parse<CreationInputSnapshot>(this.db.prepare('SELECT input FROM creation_projects WHERE project_id=?').get(projectId)!.input);
    return {state,intake:replayCreationHistory(root,project,storedHistory(this.db,project,state.revision)).results};
  }
  initializeJob(projectId: string, jobId: string, required: boolean, inherited?: CreationDesignRef): void {
    const project = this.host.project(projectId); let state = this.project(projectId);
    if (state) this.assertRoundOwner(state, jobId);
    // The private compatibility switch cannot bypass an existing design workflow.
    if (!state && required) {
      if (project.acceptedChapterCount !== 0 || project.canonRevision !== 0) fail('CREATION_SCOPE', 'Opening design requires an unwritten project.');
      const sources = this.host.selectedMaterials?.(projectId) ?? [];
      state = initialCreationState(sources.length ? creationInputWithMaterials(creationInput(project).project, sources, value => storedCreationReadPlan(this.db, value)) : creationInput(project));
      if(state.input.version!=='creation-input-v1') validateMaterialInputCapacity(project,state.input);
      this.db.prepare('INSERT INTO creation_projects VALUES (?,?,?,?)').run(projectId, JSON.stringify(state.input), 0, state.hash);
    }
    const design = inherited ? this.host.resolveDesign(project, inherited, jobId) : this.host.currentDesign(project);
    const legacy = design && !isUpdatedCreationDesignRef(design.ref) ? design.ref : null;
    this.db.prepare('INSERT INTO creation_jobs(job_id,project_id,mode,design_revision,design_hash,design_ref) VALUES (?,?,?,?,?,?)')
      .run(jobId, projectId, state || design ? 'required' : 'legacy', legacy?.revision ?? null, legacy?.hash ?? null, design ? JSON.stringify(design.ref) : null);
  }
  bindMaterialApplicationJob(projectId: string, jobId: string, ref: CreationDesignRef): void {
    validateCreationDesignRef(ref, 'CREATION_BINDING');
    const job = this.host.job(projectId, jobId);
    if (!isUpdatedCreationDesignRef(ref) || job.kind !== 'revision' || job.status !== 'queued' || job.completedChapters !== 0
      || job.candidateId !== null || job.revision?.status !== 'staging'
      || this.db.prepare('SELECT 1 FROM model_requests WHERE project_id=? AND job_id=? LIMIT 1').get(projectId, jobId)
      || this.db.prepare('SELECT 1 FROM narrative_contexts WHERE project_id=? AND job_id=? LIMIT 1').get(projectId, jobId))
      fail('CREATION_BINDING', 'Only the exact unused revision job may receive a material application design.');
    const binding = this.job(projectId, jobId), current = this.host.currentDesign(this.host.project(projectId));
    if (!binding.design || !current || !same(binding.design, current.ref) || same(binding.design, ref))
      fail('CREATION_BINDING', 'The new revision job must still bind its exact published parent design.');
    const design = this.host.resolveDesign(this.host.project(projectId), ref, jobId);
    if (!same(design.ref, ref)) fail('CREATION_BINDING', 'The material application resolved a different design.');
    this.db.prepare("UPDATE creation_jobs SET mode='required',design_revision=NULL,design_hash=NULL,design_ref=? WHERE project_id=? AND job_id=?")
      .run(JSON.stringify(ref), projectId, jobId);
  }
  job(projectId: string, jobId: string): JobCreation {
    const job = this.host.job(projectId, jobId);
    const row = this.db.prepare('SELECT mode,design_revision,design_hash,design_ref FROM creation_jobs WHERE project_id=? AND job_id=?').get(projectId, jobId);
    if (!row) fail('CREATION_BINDING', 'The job is missing its creation binding.');
    if (row.mode === 'legacy') {
      if (row.design_ref !== null || row.design_revision !== null || row.design_hash !== null) fail('CREATION_BINDING', 'A legacy job cannot carry a design binding.');
      return { mode: 'legacy' };
    }
    const state = this.project(projectId);
    if (row.design_ref !== null) {
      const ref = parse<CreationDesignRef>(row.design_ref); validateCreationDesignRef(ref, 'CREATION_BINDING');
      if (isUpdatedCreationDesignRef(ref) ? row.design_revision !== null || row.design_hash !== null : row.design_revision !== ref.revision || row.design_hash !== ref.hash)
        fail('CREATION_BINDING', 'The complete design reference disagrees with its legacy columns.');
      const exact = this.host.resolveDesign(this.host.project(projectId), ref, jobId);
      const pinnedState = isUpdatedCreationDesignRef(ref) || state?.revision === ref.revision
        ? state : loadCreationState(this.db, this.host.project(projectId), ref.revision);
      return { mode: 'required', ...(pinnedState ? { state: pinnedState } : {}), design: exact.ref };
    }
    if (!state) fail('CREATION_BINDING', 'The design state is missing.');
    if (row.design_revision !== null) {
      const exact = state.revision === row.design_revision ? state
        : loadCreationState(this.db, this.host.project(projectId), Number(row.design_revision));
      if (!exact || exact.hash !== row.design_hash) fail('CREATION_BINDING', 'The pinned design is missing.');
      return { mode: 'required', state: exact, design: designFromState(exact).ref };
    }
    // An earlier cancelled job must not silently display a different job's
    // later request. A restart on this same job intentionally follows its head.
    if (job.status === 'cancelled') {
      const last = this.db.prepare('SELECT MAX(revision) AS revision FROM creation_versions WHERE project_id=? AND job_id=?').get(projectId,jobId);
      const boundary = this.db.prepare("SELECT revision FROM creation_versions WHERE project_id=? AND revision>? AND job_id<>? AND json_extract(payload,'$.kind')='restart' ORDER BY revision LIMIT 1")
        .get(projectId,Number(last?.revision??0),jobId);
      if (boundary) return {mode:'required',state:loadCreationState(this.db,this.host.project(projectId),Number(boundary.revision)-1)!};
    }
    return { mode: 'required', state };
  }
  design(projectId: string, jobId: string): ApprovedCreationDesign | null {
    const binding = this.job(projectId, jobId);
    return binding.design ? this.host.resolveDesign(this.host.project(projectId), binding.design, jobId) : null;
  }
  assertReady(projectId: string, jobId: string): ApprovedCreationDesign | null {
    const binding = this.job(projectId, jobId);
    if (binding.mode === 'required' && !binding.design) fail('CREATION_REQUIRED', 'Complete the opening design review before planning or drafting.');
    return binding.design ? this.host.resolveDesign(this.host.project(projectId), binding.design, jobId) : null;
  }
  private preparation(lease: Lease, expected: { revision: number; hash: string }): { job: NovelJob; project: Project; state: CreationState } {
    const job = this.host.assertLease(lease), project = this.host.project(lease.projectId), binding = this.job(project.id, job.id);
    if (job.kind !== 'append' || job.candidateId || job.completedChapters || project.acceptedChapterCount || project.canonRevision
      || binding.mode !== 'required' || binding.design) fail('CREATION_SCOPE', 'Only an unwritten creation job may submit a design.');
    const state = binding.state!;
    this.assertRoundOwner(state, job.id);
    if (!expected || !same(Object.keys(expected).sort(), ['hash', 'revision']) || expected.revision !== state.revision || expected.hash !== state.hash)
      fail('CREATION_CONFLICT', 'The design changed while this stage was being prepared.');
    return { job, project, state };
  }
  private assertRoundOwner(state: CreationState, jobId: string): void {
    if (!state.round || state.status === 'ready') return;
    const owner = this.db.prepare('SELECT job_id FROM creation_versions WHERE project_id=? AND revision=?')
      .get(state.projectId, state.round.startRevision)?.job_id;
    if (owner !== jobId) fail('CREATION_RESTART_OWNER', 'Continue or explicitly restart the original design job to retain its cumulative budget.');
  }
  private append(job: NovelJob, lease: Lease, state: CreationState, next: CreationState, submission?: CreationSubmission, extra?: Pick<Transition,'kind'|'intakeSubmission'|'scopeId'|'resolution'|'restart'>): JobCreation {
    const transition: Transition = { version: next.version === 'creation-state-v3' ? 'creation-transition-v3' : state.version === 'creation-state-v1' ? 'creation-transition-v1' : 'creation-transition-v2', projectId: job.projectId, jobId: job.id, revision: next.revision,
      previousHash: state.hash, hash: next.hash, inputHash: state.inputHash, cycle: state.cycle, kind: submission ? 'submission' : 'attempt',
      ...(submission ? { submission: structuredClone(submission) } : {}), ...extra, createdAt: this.host.now() };
    this.db.prepare('INSERT INTO creation_versions VALUES (?,?,?,?,?,?)').run(job.projectId, next.revision, job.id, JSON.stringify(transition), lease.token, lease.fence);
    this.db.prepare('UPDATE creation_projects SET revision=?,hash=? WHERE project_id=?').run(next.revision, next.hash, job.projectId);
    if (next.status === 'ready') this.db.prepare('UPDATE creation_jobs SET design_revision=?,design_hash=?,design_ref=? WHERE job_id=? AND project_id=?')
      .run(next.revision, next.hash, JSON.stringify(designFromState(next).ref), job.id, job.projectId);
    this.host.event(job.projectId, job.id, extra?.kind === 'restart' ? 'creation.restarted' : submission ? 'creation.submitted' : 'creation.attempted', { revision: next.revision, hash: next.hash, stage: state.stage, cycle: state.cycle, status: next.status });
    return this.job(job.projectId, job.id);
  }
  beginAttempt(lease: Lease, expected: { revision: number; hash: string }): JobCreation {
    const { job, state } = this.preparation(lease, expected);
    return this.append(job, lease, state, advanceCreationAttempt(state));
  }
  submit(lease: Lease, expected: { revision: number; hash: string }, submission: CreationSubmission): JobCreation {
    const { job, project, state } = this.preparation(lease, expected);
    const row = this.db.prepare('SELECT payload,owner_token,owner_fence FROM creation_versions WHERE project_id=? AND revision=?').get(project.id, state.revision);
    const admitted = row ? parse<Transition>(row.payload) : undefined;
    if (!admitted || admitted.kind !== 'attempt' || admitted.jobId !== job.id || state.status !== 'pending'
      || row?.owner_token !== lease.token || row?.owner_fence !== lease.fence) fail('CREATION_ATTEMPT_REQUIRED', 'Admit this stage attempt with the current lease before submitting its result.');
    return this.append(job, lease, state, advanceCreation(state, submission, project, this.getIntake(project.id,job.id).guides), submission);
  }
  getIntake(projectId: string, jobId: string): { state: CreationState | undefined; results: MaterialIntakeResult[]; guides: MaterialIntakeGuide[] } {
    const state = this.job(projectId,jobId).state;
    const root = state?.intake ? parse<CreationInputSnapshot>(this.db.prepare('SELECT input FROM creation_projects WHERE project_id=?').get(projectId)!.input) : undefined;
    const results = root ? replayCreationHistory(root,this.host.project(projectId),storedHistory(this.db,this.host.project(projectId),state!.revision)).results : [];
    return { state, results, guides: results.map(materialIntakeGuide) };
  }
  designContext(projectId: string, jobId: string): CreationContext {
    const { state, guides } = this.getIntake(projectId,jobId);
    if (!state) fail('CREATION_REQUIRED','This job has no creation design.');
    return creationContext(state,this.host.project(projectId),guides);
  }
  beginIntake(lease: Lease, expected: { revision: number; hash: string }): JobCreation {
    const { job,state } = this.preparation(lease,expected);
    return this.append(job,lease,state,advanceMaterialIntakeAttempt(state),undefined,{kind:'intake-attempt'});
  }
  assertMaterialScope(lease: Lease, binding: MaterialCreationBinding): MaterialVersionRef[] {
    const { job,state } = this.preparation(lease,{revision:binding.creationRevision,hash:binding.creationHash});
    const row = this.db.prepare('SELECT payload,owner_token,owner_fence FROM creation_versions WHERE project_id=? AND revision=?').get(job.projectId,state.revision);
    const transition = row ? parse<Transition>(row.payload) : undefined;
    if (state.input.version === 'creation-input-v1' || state.status !== 'pending' || !transition || transition.kind !== 'intake-attempt' || transition.jobId !== job.id
      || row?.owner_token !== lease.token || row.owner_fence !== lease.fence || !same(binding,materialCreationBinding(state))) fail('CREATION_ATTEMPT_REQUIRED','Material tools require the active admitted intake attempt.');
    return materialScopeSources(state.input,nextIntakeWorkItem(state)!);
  }
  assertMaterialScopeVersion(lease: Lease, binding: MaterialCreationBinding): MaterialReadScope['version'] {
    this.assertMaterialScope(lease,binding);
    return this.job(lease.projectId,lease.jobId).state!.input.version==='creation-input-v4'?'material-read-v2':'material-read-v1';
  }
  intakeContext(lease: Lease): MaterialIntakeContext {
    const { state,guides } = this.getIntake(lease.projectId,lease.jobId);
    const workItem = state && nextIntakeWorkItem(state);
    if (!state || state.input.version === 'creation-input-v1' || !workItem || !state.intake || !this.host.materialBegin) fail('MATERIAL_INTAKE_REQUIRED','No active material organization attempt.');
    const binding = materialCreationBinding(state); this.assertMaterialScope(lease,binding);
    return { project: { ...this.host.project(lease.projectId),...state.input.project }, chapter:1, canon:{revision:0,entries:[]}, previousChapters:[],
      materialScope:this.host.materialBegin(lease,binding), creation:{ inputHash:state.inputHash,revision:state.revision,hash:state.hash,
        input:{version:state.input.version,sources:state.input.sources},remaining:state.intake.workItems.length-state.intake.completed.length,
        workItem,completed:guides,conflicts:state.intake.conflicts } };
  }
  submitIntake(lease: Lease, expected: { revision: number; hash: string }, scopeId: string, submission: MaterialIntakeSubmission): JobCreation {
    const { job,project,state } = this.preparation(lease,expected), binding = materialCreationBinding(state);
    this.assertMaterialScope(lease,binding);
    if (!this.host.materialManifest || !this.host.materialSeal) fail('MATERIAL_INTAKE_REQUIRED','Material persistence is unavailable.');
    const results = this.getIntake(project.id,job.id).results;
    validateIntakeReadCoverage(state,this.host.materialManifest(project.id,scopeId));
    const next = advanceMaterialIntake(state,submission,project,results).state;
    this.host.materialSeal(lease,scopeId,binding,submission.sourceUses,submission,{revision:next.revision,hash:next.hash});
    return this.append(job,lease,state,next,undefined,{kind:'intake-submission',intakeSubmission:structuredClone(submission),scopeId});
  }
  /** Trusted user route only; the Store first checks that the project has no active job. */
  resolveConflict(projectId: string, expected: {revision:number;hash:string}, resolution: NonNullable<Transition['resolution']>): CreationState {
    if (this.db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND status IN ('queued','running') LIMIT 1").get(projectId)) fail('MATERIAL_RESOLUTION_BUSY','Pause the writing job before resolving its source conflict.');
    const state = this.project(projectId);
    if (!state || !same(expected,{revision:state.revision,hash:state.hash})) fail('CREATION_CONFLICT','The design changed before this resolution.');
    const row = this.db.prepare('SELECT job_id FROM creation_versions WHERE project_id=? ORDER BY revision DESC LIMIT 1').get(projectId);
    if (!row) fail('CREATION_CORRUPT','A conflict lacks its source job.');
    const next = advanceMaterialConflictResolution(state,resolution), job = this.host.job(projectId,String(row.job_id));
    if(!nextIntakeWorkItem(next)) intakeBounded({operation:'design',context:creationContext(next,this.host.project(projectId),this.getIntake(projectId,job.id).guides)},120000);
    this.append(job,{projectId,jobId:job.id,token:'human-resolution',fence:0} as Lease,state,next,undefined,{kind:'conflict-resolution',resolution:structuredClone(resolution)});
    return next;
  }
}
