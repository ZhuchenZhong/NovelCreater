import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { DomainError, hashText } from '../core/domain.js';
import type { Candidate, Lease, NovelJob, Project } from '../core/types.js';
import type { ApprovedCreationDesign } from '../creation/types.js';
import { canonAncestors } from '../canon/persistence.js';
import type { CanonReadManifest, CanonReadScope } from '../canon/types.js';
import { hashNarrativeValue, validateNarrativePlan } from './planning.js';
import type { NarrativePlan } from './types.js';
import type { PlanningAcceptedPrefix, PlanningCoverageReceipt, PlanningCoverageState, PlanningCoverageView, SavePlanningCoverageInput } from './planning-coverage-types.js';
import { evaluatePlanningCoverage, validatePlanningCoverageDecision, validatePlanningCoverageRequest, MAX_PLANNING_COVERAGE_UNITS, MAX_PLANNING_COVERAGE_BYTES } from './planning-coverage-domain.js';
import { chapterPreparation, validateChapterPreparationPlan } from './identity-persistence.js';

export const PLANNING_COVERAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS planning_coverage_receipts (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), job_id TEXT NOT NULL,
 sequence INTEGER NOT NULL, scope_id TEXT NOT NULL UNIQUE, source_plan_revision INTEGER, result_plan_revision INTEGER,
 canon_revision INTEGER NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(project_id,sequence), FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id),
 FOREIGN KEY(scope_id,project_id) REFERENCES canon_read_scopes(id,project_id),
 FOREIGN KEY(project_id,source_plan_revision) REFERENCES narrative_plans(project_id,revision),
 FOREIGN KEY(project_id,result_plan_revision) REFERENCES narrative_plans(project_id,revision),
 FOREIGN KEY(project_id,canon_revision) REFERENCES snapshots(project_id,revision)
) STRICT;
`;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
function check(value: unknown, code = 'PLANNING_COVERAGE_CHANGED'): asserts value {
  if (!value) throw new DomainError(code, 'The planning coverage basis or receipt is inconsistent.');
}
const same = (a: unknown, b: unknown) => hashNarrativeValue(a) === hashNarrativeValue(b);

interface PrefixReplay {
  projectId: string;
  prefixes: Map<number, Map<number | undefined, PlanningAcceptedPrefix>>;
}
// This carries only a synchronous replay's private state, not a Store cache.
const prefixReplays = new WeakMap<DatabaseSync, PrefixReplay>();
/** Internal synchronous, read-only replay boundary. The callback must not write
 * or end its transaction. No memo can be supplied or survive this operation. */
export function withPlanningPrefixReplay<T>(db: DatabaseSync, projectId: string, operation: () => T): T {
  const run = () => {
    const result = operation();
    if (result && (typeof result === 'object' || typeof result === 'function') && 'then' in result && typeof result.then === 'function') {
      void Promise.resolve(result).catch(() => {});
      throw new DomainError('PLANNING_REPLAY_ASYNC', 'Planning prefix replay must finish synchronously.');
    }
    return result;
  };
  if (!db.isTransaction) return run();
  const previous = prefixReplays.get(db);
  if (previous?.projectId === projectId) return run();
  prefixReplays.set(db, { projectId, prefixes: new Map() });
  try { return run(); }
  finally { if (previous) prefixReplays.set(db, previous); else prefixReplays.delete(db); }
}

/** Reproducible ancestry metrics. Process one manuscript at a time; retain only tiny identity records. */
export function planningAcceptedPrefix(db: DatabaseSync, projectId: string, canonRevision: number, count?: number): PlanningAcceptedPrefix {
  const replay = db.isTransaction ? prefixReplays.get(db) : undefined;
  const cache = replay?.projectId === projectId ? replay.prefixes : undefined;
  const cached = cache?.get(canonRevision)?.get(count);
  if (cached) return { ...cached };
  const ids = canonAncestors(db, projectId, canonRevision), items: { chapter: number; candidateId: string; textHash: string; canonRevision: number; codePoints: number; hanCharacters: number }[] = [];
  const statement = db.prepare('SELECT c.payload,v.canon_revision FROM candidates c JOIN chapter_versions v ON v.candidate_id=c.id WHERE c.project_id=? AND c.id=?');
  for (const id of ids) {
    const row = statement.get(projectId, id); check(row, 'CORRUPT_DATA'); const candidate = parse<Candidate>(row.payload);
    if (count !== undefined && candidate.chapter > count) continue;
    check(hashText(candidate.text) === candidate.textHash, 'CORRUPT_DATA');
    let codePoints = 0, hanCharacters = 0;
    for (const point of candidate.text) { codePoints++; if (/\p{Script=Han}/u.test(point)) hanCharacters++; }
    items.push({ chapter: candidate.chapter, candidateId: candidate.id, textHash: candidate.textHash, canonRevision: Number(row.canon_revision), codePoints, hanCharacters });
  }
  items.sort((a, b) => a.chapter - b.chapter);
  check(items.every((item, i) => item.chapter === i + 1) && (count === undefined || items.length === count), 'CORRUPT_DATA');
  const identity = items.map(({ codePoints: _c, hanCharacters: _h, ...item }) => item);
  const result = { chapterCount: items.length, hash: hashNarrativeValue(identity), codePoints: items.reduce((n, item) => n + item.codePoints, 0), hanCharacters: items.reduce((n, item) => n + item.hanCharacters, 0) };
  if (cache) {
    const revision = cache.get(canonRevision) ?? new Map<number | undefined, PlanningAcceptedPrefix>();
    revision.set(count, result); cache.set(canonRevision, revision);
  }
  return { ...result };
}

/** Only the dedicated, validated scene-preparation lineage may carry an assessment forward. */
function compatiblePlan(db: DatabaseSync, projectId: string, previous: number | null, current: number | null): boolean {
  const seen = new Set<number>();
  while (current !== previous) {
    if (current === null || seen.has(current)) return false; seen.add(current);
    const rows = db.prepare("SELECT data FROM events WHERE project_id=? AND type='plan.temporal-recovered' AND json_extract(data,'$.planRevision')=?").all(projectId, current);
    if (rows.length !== 1) return false;
    const event = parse<{ previousPlanRevision: number }>(rows[0]!.data);
    if (!Number.isSafeInteger(event.previousPlanRevision) || event.previousPlanRevision < 1 || event.previousPlanRevision >= current) return false;
    // An event is only a lookup hint. The bound scope and the two immutable
    // plans must independently prove this exact narrow preparation transition.
    const binding = db.prepare(`SELECT s.payload,s.sealed FROM canon_plan_reads p JOIN canon_read_scopes s ON s.id=p.scope_id AND s.project_id=p.project_id
      WHERE p.project_id=? AND p.plan_revision=?`).get(projectId, current);
    if (!binding || binding.sealed !== 1) return false;
    const scope = parse<CanonReadScope>(binding.payload);
    if (scope.operation !== 'replan' || scope.planRevision !== event.previousPlanRevision || scope.revisionJobId !== null || scope.candidateId !== null
      || scope.audience.kind !== 'author' || scope.recipeVersion !== 'canon-read-v5'
      || !db.prepare('SELECT 1 FROM jobs WHERE project_id=? AND id=?').get(projectId, scope.jobId)
      || db.prepare('SELECT 1 FROM revision_jobs WHERE project_id=? AND job_id=?').get(projectId, scope.jobId)
      || db.prepare('SELECT 1 FROM manuscript_import_jobs WHERE project_id=? AND job_id=?').get(projectId, scope.jobId)) return false;
    const before = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, event.previousPlanRevision);
    const after = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, current);
    if (!before || !after) return false;
    try {
      const prior = parse<NarrativePlan>(before.payload), next = parse<NarrativePlan>(after.payload);
      if (prior.id !== next.id || !same(prior.creationRef ?? null, next.creationRef ?? null) || next.createdAgainstCanonRevision !== scope.canonRevision) return false;
      validateChapterPreparationPlan(prior, next, chapterPreparation(db, projectId, scope.jobId, scope.chapter, scope.canonRevision, prior));
    } catch { return false; }
    current = event.previousPlanRevision;
  }
  return true;
}
interface Host {
  now(): number; assertLease(lease: Lease): NovelJob; project(id: string): Project;
  plan(projectId: string, jobId?: string): NarrativePlan | null;
  design(projectId: string, jobId?: string): ApprovedCreationDesign | null;
  generation(projectId: string): number;
}
/** Every operation is called inside the store's existing transaction. */
export class PlanningCoveragePersistence {
  constructor(private readonly db: DatabaseSync, private readonly host: Host) {}
  latest(projectId: string): PlanningCoverageReceipt | null {
    const row = this.db.prepare('SELECT payload FROM planning_coverage_receipts WHERE project_id=? ORDER BY sequence DESC LIMIT 1').get(projectId);
    return row ? parse<PlanningCoverageReceipt>(row.payload) : null;
  }
  /** Also reconstructs an immutable historical state for archive replay. */
  state(project: Project, jobId: string, plan: NarrativePlan | null, design: ApprovedCreationDesign,
    previous = this.latest(project.id), generation = this.host.generation(project.id)): PlanningCoverageState {
    const accepted = planningAcceptedPrefix(this.db, project.id, project.canonRevision);
    const previousUsable = !!previous && same(previous.basis.creationRef, design.ref)
      && previous.basis.accepted.chapterCount <= accepted.chapterCount
      && same(previous.basis.accepted, planningAcceptedPrefix(this.db, project.id, project.canonRevision, previous.basis.accepted.chapterCount))
      && compatiblePlan(this.db, project.id, previous.resultPlanRevision, plan?.revision ?? null);
    const chapters = plan?.nodes.filter(node => node.kind === 'chapter') ?? [], chapter = accepted.chapterCount + 1;
    const plannedThroughChapter = chapters.reduce((n, node) => Math.max(n, node.chapter), 0);
    const remainingPlannedCodePoints = chapters.filter(node => node.chapter >= chapter).reduce((n, node) => n + node.targetCharacters, 0);
    const since = previousUsable ? accepted.codePoints - previous!.basis.accepted.codePoints : 0;
    const plannedSince = previousUsable ? chapters.filter(node => node.chapter > previous!.basis.accepted.chapterCount && node.chapter <= accepted.chapterCount).reduce((n, node) => n + node.targetCharacters, 0) : 0;
    return { basis: { projectId: project.id, jobId, chapter, creationRef: structuredClone(design.ref), canonRevision: project.canonRevision,
      planRevision: plan?.revision ?? null, restorationGeneration: generation, accepted, previousReceiptId: previous?.id ?? null },
      previous, previousUsable, plannedThroughChapter, appendFromChapter: Math.max(chapter, plannedThroughChapter + 1), remainingPlannedCodePoints,
      acceptedCodePointsSinceReview: since, recentLengthRatio: plannedSince > 0 ? since / plannedSince : null };
  }
  getState(lease: Lease): PlanningCoverageState {
    const job = this.host.assertLease(lease), design = this.host.design(lease.projectId, lease.jobId);
    check(job.kind === 'append' && job.candidateId === null && design, 'PLANNING_COVERAGE_UNAVAILABLE');
    const state = this.state(this.host.project(lease.projectId), job.id, this.host.plan(lease.projectId, lease.jobId), design);
    check(state.basis.chapter === job.startChapter + job.completedChapters); return state;
  }
  getView(projectId: string): PlanningCoverageView | null {
    const project = this.host.project(projectId), design = this.host.design(projectId); if (!design) return null;
    const plan = this.host.plan(projectId), state = this.state(project, '', plan, design);
    const direction = design.materials.find(item => item.stage === 'direction'), architecture = design.materials.find(item => item.stage === 'architecture');
    return { currentChapter: state.basis.chapter, accepted: state.basis.accepted, target: direction?.stage === 'direction' ? direction.content.length : null,
      plannedThroughChapter: state.plannedThroughChapter, remainingPlannedCodePoints: state.remainingPlannedCodePoints, latest: state.previous, usable: state.previousUsable,
      due: evaluatePlanningCoverage(state, design, plan), phaseLabels: architecture?.stage === 'architecture' ? architecture.content.phases.map(({ key, title }) => ({ key, title })) : [],
      setupLabels: architecture?.stage === 'architecture' ? architecture.content.setups.map(({ key, seed }) => ({ key, seed })) : [] };
  }
  prepare(lease: Lease, input: SavePlanningCoverageInput, manifest: CanonReadManifest, resultPlan: NarrativePlan | null): PlanningCoverageState {
    const state = this.getState(lease), design = this.host.design(lease.projectId, lease.jobId)!;
    check(same(input.request.basis, state.basis));
    const sourcePlan = this.host.plan(lease.projectId, lease.jobId);
    validatePlanningCoverageRequest(input.request, state, design, sourcePlan);
    validateCoverageExpansion(input, sourcePlan, resultPlan);
    validatePlanningCoverageDecision(input.decision, { design, plan: resultPlan, request: input.request, windows: manifest.windows, providedPlanNodes: manifest.planNodes ?? [], sourcePlan });
    check(input.decision.action === 'extend' ? !!input.plan : input.plan === undefined, 'INVALID_PLANNING_COVERAGE');
    check(manifest.scope.projectId === lease.projectId && manifest.scope.jobId === lease.jobId && manifest.scope.recipeVersion === 'canon-read-v6'
      && manifest.scope.planningRequestHash === hashNarrativeValue(input.request)
      && manifest.scope.operation === 'plan' && manifest.scope.audience.kind === 'author' && manifest.scope.chapter === state.basis.chapter
      && manifest.scope.canonRevision === state.basis.canonRevision && manifest.scope.planRevision === state.basis.planRevision, 'CANON_BINDING');
    return state;
  }
  write(lease: Lease, input: SavePlanningCoverageInput, scopeId: string, resultPlan: NarrativePlan | null): PlanningCoverageReceipt {
    const receipt: PlanningCoverageReceipt = { version: 1, id: randomUUID(), projectId: lease.projectId, jobId: lease.jobId, createdAt: this.host.now(),
      basis: structuredClone(input.request.basis), scopeId, resultPlanRevision: resultPlan?.revision ?? null, triggers: structuredClone(input.request.triggers), decision: structuredClone(input.decision) };
    const payload = JSON.stringify(receipt);
    check([...payload].length <= MAX_PLANNING_COVERAGE_UNITS && Buffer.byteLength(payload) <= MAX_PLANNING_COVERAGE_BYTES, 'PLANNING_COVERAGE_OVER_BUDGET');
    const sequence = Number(this.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 n FROM planning_coverage_receipts WHERE project_id=?').get(lease.projectId)!.n);
    this.db.prepare('INSERT INTO planning_coverage_receipts VALUES (?,?,?,?,?,?,?,?,?,?)').run(receipt.id, receipt.projectId, receipt.jobId, sequence, scopeId, receipt.basis.planRevision,
      receipt.resultPlanRevision, receipt.basis.canonRevision, payload, receipt.createdAt);
    return receipt;
  }
}

/** Repeated by live writes and backup replay; caller-supplied merged plans do not bypass output bounds. */
export function validateCoverageExpansion(input: SavePlanningCoverageInput, source: NarrativePlan | null, result: NarrativePlan | null): void {
  check(input.decision.action === 'extend' ? !!input.plan && !!result : input.plan === undefined && same(source, result), 'INVALID_PLANNING_COVERAGE');
  if (input.decision.action !== 'extend') return;
  validateNarrativePlan(result!, input.request.basis.projectId);
  const old = new Set(source?.nodes.map(node => node.id) ?? []), oldLinks = new Set(source?.links.map(link => hashNarrativeValue(link)) ?? []);
  const nodes = result!.nodes.filter(node => !old.has(node.id)), links = result!.links.filter(link => !oldLinks.has(hashNarrativeValue(link)));
  const chapters = nodes.filter(node => node.kind === 'chapter').sort((a, b) => a.chapter - b.chapter);
  check(chapters.length > 0 && chapters.length <= input.request.append.maxAddedChapters
    && chapters.every((node, i) => node.chapter === input.request.append.fromChapter + i && node.targetCharacters <= 20_000
      && nodes.some(scene => scene.kind === 'scene' && scene.parentId === node.id))
    && nodes.length <= input.request.limits.maxNodes && links.length <= input.request.limits.maxLinks, 'INVALID_PLANNING_COVERAGE');
  const encoded = JSON.stringify({ nodes, links, coverage: input.decision });
  check([...encoded].length <= input.request.limits.maxResponseCodePoints && Buffer.byteLength(encoded) <= input.request.limits.maxResponseBytes, 'PLANNING_COVERAGE_OVER_BUDGET');
}
