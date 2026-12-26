import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { hashText, validateDelta, validateReport } from '../core/domain.js';
import type { Candidate, CanonEntry, CheckReport, Lease, NovelJob, RunSnapshot, SourceSpan } from '../core/types.js';
import type { ChapterNarrativeContext, NarrativePlanDraft } from '../narrative/persistence-types.js';
import type { NarrativePlan, PlanNode, PlanLink, ScenePlan } from '../narrative/types.js';
import type { FuturePlanReadBody } from '../narrative/future-planning-types.js';
import { planningProtectionForPrefix } from '../narrative/future-planning-protection.js';
import { completeFuturePlanFragments, futurePlanSearchPage } from './future-plan-search.js';
import { CANON_READ_LIMITS, MAX_CANON_SEED_UNITS, spanInWindows } from './types.js';
import type { BeginCanonReadScope, CanonAudience, CanonQuery, CanonReadDetail, CanonReadManifest, CanonReadPage, CanonReadScope, CanonReadSummary, CanonScopeSummary, CanonSourcePage, CanonSourceQuery, CanonSourceWindow } from './types.js';
import { canonPage, digest, exact, requireCanon as check, searchCanon, stable, units, validString, validateCanonQuery, validateCanonSourceQuery } from './search.js';
import { TemporalPersistence } from '../temporal/persistence.js';
import { assertionEvidence, historyPage, scopedHistory } from './history.js';
import type { TemporalInterpretation } from '../temporal/types.js';
import { planSearchPage, validatePlanReadAppend } from './plan-search.js';
import { canInitializeCreativePlan } from '../creation/persistence.js';
import { networkItemEvidence, networkSearchPage } from './network-search.js';
import { completeNetworkFragments } from './network-fragments.js';
import type { CanonNetworkItem, CanonNetworkReadBody } from './types.js';
import { validateNetworkReadAuthority } from './network-authority.js';
import type { NetworkRecord } from '../network/types.js';
import { sceneHolders, validatePlanActorBindings } from '../narrative/actor-identity.js';
import { assertPlanIdentityTargets } from '../narrative/identity-persistence.js';

export const CANON_SCHEMA = `
CREATE TABLE IF NOT EXISTS canon_read_scopes (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), job_id TEXT NOT NULL REFERENCES jobs(id),
 owner_token TEXT NOT NULL, owner_fence INTEGER NOT NULL, payload TEXT NOT NULL, sealed INTEGER NOT NULL CHECK(sealed IN(0,1)), created_at INTEGER NOT NULL,
 UNIQUE(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS canon_reads (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id), scope_id TEXT NOT NULL,
 call_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN('search','source')), query TEXT NOT NULL, result TEXT NOT NULL,
 result_units INTEGER NOT NULL, result_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(scope_id,call_id), FOREIGN KEY(scope_id,project_id) REFERENCES canon_read_scopes(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS canon_candidate_reads (
 candidate_id TEXT PRIMARY KEY REFERENCES candidates(id), project_id TEXT NOT NULL, scope_id TEXT NOT NULL UNIQUE,
 FOREIGN KEY(scope_id,project_id) REFERENCES canon_read_scopes(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS canon_report_reads (
 report_id TEXT PRIMARY KEY REFERENCES reports(id), project_id TEXT NOT NULL, scope_id TEXT NOT NULL UNIQUE,
 FOREIGN KEY(scope_id,project_id) REFERENCES canon_read_scopes(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS canon_plan_reads (
 project_id TEXT NOT NULL, plan_revision INTEGER NOT NULL, scope_id TEXT NOT NULL UNIQUE,
 PRIMARY KEY(project_id,plan_revision), FOREIGN KEY(project_id,plan_revision) REFERENCES narrative_plans(project_id,revision),
 FOREIGN KEY(scope_id,project_id) REFERENCES canon_read_scopes(id,project_id)
) STRICT;
CREATE INDEX IF NOT EXISTS canon_reads_by_job ON canon_reads(project_id,job_id);
CREATE INDEX IF NOT EXISTS canon_scopes_by_job ON canon_read_scopes(project_id,job_id);
`;
type Row = Record<string, unknown>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const operations = ['plan', 'replan', 'draft', 'review', 'revise'];
const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const integer = (value: unknown, low = 0, high = Number.MAX_SAFE_INTEGER): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= low && value <= high;
interface Host {
  now(): number; assertLease(lease: Lease): NovelJob; run(projectId: string, jobId: string): RunSnapshot;
  plan(projectId: string, jobId: string): NarrativePlan | null;
  context(projectId: string, contextId: string): ChapterNarrativeContext;
  candidate(projectId: string, candidateId: string): Candidate;
  approvedDesign(projectId: string, jobId: string): boolean;
}
export function scopeHash(scope: Omit<CanonReadScope, 'basisHash'> | CanonReadScope): string {
  const { basisHash: _hash, sealed: _sealed, ...immutable } = scope as CanonReadScope;
  return digest(immutable);
}
/** Immutable snapshot ancestry, not global revision ordering or today's accepted pointers. */
export function canonAncestors(db: DatabaseSync, projectId: string, revision: number): Set<string> {
  const ids = new Set<string>(), seen = new Set<number>();
  while (revision !== 0) {
    check(!seen.has(revision), 'CORRUPT_DATA'); seen.add(revision);
    const row = db.prepare('SELECT c.payload FROM chapter_versions v JOIN candidates c ON c.id=v.candidate_id WHERE v.project_id=? AND v.canon_revision=?').get(projectId, revision);
    check(row, 'CORRUPT_DATA'); const candidate = parse<Candidate>(row.payload);
    check(candidate.projectId === projectId && candidate.baseCanonRevision < revision, 'CORRUPT_DATA'); ids.add(candidate.id); revision = candidate.baseCanonRevision;
  }
  return ids;
}
export function canonicalSource(db: DatabaseSync, scope: CanonReadScope, revisionId: string, ancestors = canonAncestors(db, scope.projectId, scope.canonRevision)): Candidate {
  check(ancestors.has(revisionId), 'CANON_SOURCE_NOT_ALLOWED');
  const row = db.prepare('SELECT payload FROM candidates WHERE id=? AND project_id=?').get(revisionId, scope.projectId);
  check(row, 'CANON_SOURCE_NOT_ALLOWED'); const source = parse<Candidate>(row.payload);
  check(source.chapter < scope.chapter && hashText(source.text) === source.textHash, 'CANON_SOURCE_NOT_ALLOWED'); return source;
}
function evidenceWindow(db: DatabaseSync, scope: CanonReadScope, span: SourceSpan, ancestors?: Set<string>): CanonSourceWindow {
  exact(span, ['revisionId', 'start', 'end', 'quote']); check(validString(span.revisionId) && integer(span.start) && integer(span.end, span.start + 1) && typeof span.quote === 'string');
  const source = canonicalSource(db, scope, span.revisionId, ancestors), points = [...source.text];
  check(span.end <= points.length && points.slice(span.start, span.end).join('') === span.quote, 'INVALID_EVIDENCE');
  return { revisionId: span.revisionId, chapter: source.chapter, textHash: source.textHash, start: span.start, end: span.end, text: span.quote };
}
export function scopeScenes(db: DatabaseSync, scope: CanonReadScope): ScenePlan[] {
  if (scope.audience.kind === 'author') return [];
  const row = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(scope.projectId, scope.planRevision!); check(row);
  const plan = parse<NarrativePlan>(row.payload), chapter = plan.nodes.find(n => n.kind === 'chapter' && n.chapter === scope.chapter);
  const scenes = plan.nodes.filter((n): n is ScenePlan => n.kind === 'scene' && n.parentId === chapter?.id && scope.audience.kind === 'scenes' && scope.audience.sceneIds.includes(n.id));
  check(scenes.length === scope.audience.sceneIds.length); return scenes;
}
export function eligible(entry: CanonEntry, audience: CanonAudience, scenes: ScenePlan[], identityMode?: 'stable-v1'): boolean {
  return audience.kind === 'author' || entry.holder === undefined || scenes.some(scene => sceneHolders(scene, identityMode).has(entry.holder!));
}
/** All calls join the store's transaction. No external I/O or mutable model authority. */
export class CanonPersistence {
  constructor(private readonly db: DatabaseSync, private readonly host: Host) {}
  private scope(projectId: string, id: string): CanonReadScope {
    const row = this.db.prepare('SELECT payload,sealed FROM canon_read_scopes WHERE project_id=? AND id=?').get(projectId, id); check(row, 'CANON_SCOPE_NOT_FOUND');
    return { ...parse<CanonReadScope>(row.payload), sealed: !!row.sealed };
  }
  private current(lease: Lease, id: string, recoveredDraft = false): CanonReadScope {
    const job = this.host.assertLease(lease), row = this.db.prepare('SELECT owner_token,owner_fence FROM canon_read_scopes WHERE id=? AND project_id=? AND job_id=?').get(id, lease.projectId, lease.jobId);
    check(row && (recoveredDraft || row.owner_token === lease.token && row.owner_fence === lease.fence), 'CANON_SCOPE_OWNER');
    const scope = this.scope(lease.projectId, id), run = this.host.run(lease.projectId, lease.jobId), plan = this.host.plan(lease.projectId, lease.jobId);
    if (recoveredDraft) check(job.revision?.structure && scope.operation === 'draft' && scope.candidateId === null, 'CANON_SCOPE_CHANGED');
    check(!scope.sealed && scope.chapter === job.startChapter + job.completedChapters && scope.canonRevision === run.canon.revision && scope.policyHash === run.project.policyHash && scope.planRevision === (plan?.revision ?? null)
      && scope.candidateId === job.candidateId && scope.revisionJobId === (job.revision ? job.id : null), 'CANON_SCOPE_CHANGED');
    check(job.phase === (scope.operation === 'review' ? 'check' : scope.operation === 'revise' ? 'revise' : 'draft'), 'CANON_SCOPE_CHANGED');
    if (scope.candidateId) check(this.host.candidate(scope.projectId, scope.candidateId).textHash === scope.candidateTextHash, 'CANON_SCOPE_CHANGED');
    if (scope.contextId) { const context = this.host.context(scope.projectId, scope.contextId); check(context.ready && context.staleReason === null && context.jobId === job.id && context.chapter === scope.chapter && context.planRevision === scope.planRevision && context.canonRevision === scope.canonRevision && context.policyHash === scope.policyHash, 'CANON_SCOPE_CHANGED'); }
    return scope;
  }
  begin(lease: Lease, input: BeginCanonReadScope): CanonReadScope {
    exact(input, ['operation', 'chapter', 'canonRevision', 'policyHash', 'seed', 'inputHash'], ['checkKind', 'planRevision', 'candidateId', 'candidateTextHash', 'contextId', 'providedSources', 'audience', 'planningFrontier', 'planningRequestHash', 'planningAmendment']);
    check(operations.includes(input.operation) && integer(input.chapter, 1) && integer(input.canonRevision) && hash(input.policyHash) && hash(input.inputHash) && Array.isArray(input.seed));
    check(input.operation === 'review' ? ['continuity', 'state', 'style'].includes(input.checkKind ?? '') : input.checkKind === undefined);
    const job = this.host.assertLease(lease), run = this.host.run(lease.projectId, lease.jobId), plan = this.host.plan(lease.projectId, lease.jobId);
    const candidateId = input.candidateId ?? null, candidate = candidateId ? this.host.candidate(lease.projectId, candidateId) : null;
    check(input.chapter === job.startChapter + job.completedChapters && input.canonRevision === run.canon.revision && input.policyHash === run.project.policyHash && (input.planRevision ?? null) === (plan?.revision ?? null)
      && candidateId === job.candidateId && (input.candidateTextHash ?? null) === (candidate?.textHash ?? null), 'CANON_SCOPE_CHANGED');
    check(['review', 'revise'].includes(input.operation) ? !!candidate : !candidate, 'CANON_SCOPE_CHANGED');
    check(job.phase === (input.operation === 'review' ? 'check' : input.operation === 'revise' ? 'revise' : 'draft'), 'CANON_SCOPE_CHANGED');
    let audience: CanonAudience = { kind: 'author' };
    let recipeVersion: CanonReadScope['recipeVersion'] = 'canon-read-v5';
    if (input.contextId) {
      const context = this.host.context(lease.projectId, input.contextId);
      check(context.jobId === job.id && context.chapter === input.chapter && context.ready && context.staleReason === null && context.planRevision === plan?.revision && context.canonRevision === input.canonRevision && context.policyHash === input.policyHash, 'CANON_SCOPE_CHANGED');
      if (input.operation === 'draft' || input.operation === 'revise') {
        audience = { kind: 'scenes', sceneIds: context.manifest.sceneManifests.map(scene => scene.sceneId).sort() };
        const modern = context.manifest.sceneManifests.every(scene => scene.version === 'scene-context-v3');
        check(modern || context.manifest.sceneManifests.every(scene => ['scene-context-v1', 'scene-context-v2'].includes(scene.version)), 'CANON_CONTEXT_REQUIRED');
        recipeVersion = modern ? 'canon-read-v5' : 'canon-read-v4';
      }
    } else if (job.planningMode === 'required' && ['draft', 'revise'].includes(input.operation)) check(false, 'CANON_CONTEXT_REQUIRED');
    if (input.audience !== undefined) check(stable(input.audience) === stable(audience), 'CANON_AUDIENCE');
    if (input.planningFrontier !== undefined) {
      check(['future-tail-v1', 'future-amend-v1'].includes(input.planningFrontier) && input.operation === 'plan' && audience.kind === 'author'
        && input.contextId == null && job.kind === 'append' && this.host.approvedDesign(lease.projectId, lease.jobId) && hash(input.planningRequestHash), 'CANON_PLAN_NOT_ALLOWED');
      recipeVersion = input.planningFrontier === 'future-amend-v1' ? 'canon-read-v7' : 'canon-read-v6';
      if (recipeVersion === 'canon-read-v7') {
        check(plan && input.planningAmendment, 'CANON_PLAN_NOT_ALLOWED');
        exact(input.planningAmendment, ['originReceiptId', 'attempt']);
        const admission = input.planningAmendment;
        check(validString(admission.originReceiptId) && integer(admission.attempt, 1) && admission.attempt <= 2, 'FUTURE_PLAN_ATTEMPT_LIMIT');
        const origin = this.db.prepare('SELECT payload FROM planning_coverage_receipts WHERE project_id=? AND id=?').get(lease.projectId, admission.originReceiptId);
        check(origin && parse<{ decision: { action: string } }>(origin.payload).decision.action === 'needs-replan', 'CANON_PLAN_NOT_ALLOWED');
        const used = Number(this.db.prepare("SELECT COUNT(*) n FROM canon_read_scopes WHERE project_id=? AND json_extract(payload,'$.recipeVersion')='canon-read-v7' AND json_extract(payload,'$.planningAmendment.originReceiptId')=?").get(lease.projectId, admission.originReceiptId)!.n);
        check(admission.attempt === used + 1 && used < 2, 'FUTURE_PLAN_ATTEMPT_LIMIT');
      } else check(input.planningAmendment === undefined, 'CANON_PLAN_NOT_ALLOWED');
    } else check(input.planningRequestHash === undefined && input.planningAmendment === undefined, 'CANON_PLAN_NOT_ALLOWED');
    check(units(input.seed) <= MAX_CANON_SEED_UNITS && units(input.providedSources ?? []) <= 48000, 'CANON_READ_BUDGET');
    const scope: CanonReadScope = { id: randomUUID(), projectId: lease.projectId, jobId: lease.jobId, operation: input.operation, checkKind: input.checkKind ?? null,
      chapter: input.chapter, canonRevision: input.canonRevision, policyHash: input.policyHash, planRevision: input.planRevision ?? null, candidateId, candidateTextHash: candidate?.textHash ?? null,
      contextId: input.contextId ?? null, seed: structuredClone(input.seed), providedSources: structuredClone(input.providedSources ?? []), inputHash: input.inputHash, audience,
      basisHash: '', revisionJobId: job.revision ? job.id : null, recipeVersion,
      ...(['canon-read-v6', 'canon-read-v7'].includes(recipeVersion) ? { planningRequestHash: input.planningRequestHash! } : {}),
      ...(recipeVersion === 'canon-read-v7' ? { planningAmendment: structuredClone(input.planningAmendment!) } : {}),
      createdAt: this.host.now(), sealed: false, limits: { ...CANON_READ_LIMITS } };
    const ancestors = canonAncestors(this.db, scope.projectId, scope.canonRevision), scenes = scopeScenes(this.db, scope), entries = new Map(run.canon.entries.map(entry => [entry.id, entry]));
    if (scenes.some(scene => scene.timeFrame)) check(scope.seed.length === 0, 'CANON_SEED_MISMATCH');
    validateDelta({ upsert: scope.seed, remove: [] }, span => { evidenceWindow(this.db, scope, span, ancestors); return true; });
    for (const entry of scope.seed) check(stable(entry) === stable(entries.get(entry.id)) && eligible(entry, audience, scenes, ['canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) ? 'stable-v1' : undefined), 'CANON_SEED_MISMATCH');
    check(Array.isArray(scope.providedSources)); for (const span of scope.providedSources) evidenceWindow(this.db, scope, span, ancestors);
    // Scene-mode initial prose is restricted to compiled evidence and the two actual
    // recent prefix chapters; arbitrary caller declarations cannot grant a whole book.
    if (audience.kind === 'scenes') {
      const compiled = this.host.context(scope.projectId, scope.contextId!).manifest.sceneManifests.flatMap(scene => scene.selected.flatMap(item => item.evidence));
      const recent = [...ancestors].map(id => this.host.candidate(scope.projectId, id)).sort((a, b) => b.chapter - a.chapter).slice(0, 2);
      const temporal = scenes.some(scene => scene.timeFrame);
      for (const span of scope.providedSources) check(compiled.some(item => stable(item) === stable(span)) || !temporal && recent.some(item => item.id === span.revisionId), 'CANON_SOURCE_NOT_ALLOWED');
    }
    scope.basisHash = scopeHash(scope);
    this.db.prepare('INSERT INTO canon_read_scopes VALUES (?,?,?,?,?,?,0,?)').run(scope.id, scope.projectId, scope.jobId, lease.token, lease.fence, JSON.stringify(scope), scope.createdAt);
    return scope;
  }
  private previous(scope: CanonReadScope, kind: string, request: { callId: string }): unknown | undefined {
    check(validString(request.callId));
    const row = this.db.prepare('SELECT * FROM canon_reads WHERE scope_id=? AND call_id=?').get(scope.id, request.callId);
    if (!row) return undefined;
    check(row.kind === kind && row.query === stable(request), 'CANON_READ_CONFLICT'); return parse(row.result);
  }
  private save(scope: CanonReadScope, kind: 'search' | 'source', request: { callId: string }, body: Record<string, unknown>): Record<string, unknown> {
    const used = this.db.prepare('SELECT COUNT(*) AS calls,COALESCE(SUM(result_units),0) AS units FROM canon_reads WHERE scope_id=?').get(scope.id)!;
    const result = { readId: randomUUID(), scopeId: scope.id, basisHash: scope.basisHash, ...body, resultHash: '' };
    result.resultHash = digest(Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'resultHash')));
    const size = units(result); check(Number(used.calls) < scope.limits.maxCalls && size <= scope.limits.maxPageUnits && Number(used.units) + size <= scope.limits.maxTotalUnits, 'CANON_READ_BUDGET');
    this.db.prepare('INSERT INTO canon_reads VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(result.readId, scope.projectId, scope.jobId, scope.id, request.callId, kind, stable(request), JSON.stringify(result), size, result.resultHash, this.host.now());
    return result;
  }
  read(lease: Lease, id: string, request: CanonQuery): CanonReadPage {
    validateCanonQuery(request);
    // Optional host fields may be explicitly undefined; durable JSON must match
    // the canonical request seen on replay and portable backup validation.
    request = Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined)) as unknown as CanonQuery;
    const scope = this.current(lease, id), previous = this.previous(scope, 'search', request); if (previous) return previous as CanonReadPage;
    if (request.view === 'plan-edit') {
      check(scope.recipeVersion === 'canon-read-v7' && scope.operation === 'plan' && scope.audience.kind === 'author' && scope.planRevision !== null, 'CANON_PLAN_NOT_ALLOWED');
      const row = this.db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(scope.projectId, scope.planRevision); check(row, 'CORRUPT_DATA');
      const plan = parse<NarrativePlan>(row.payload);
      check(plan.projectId === scope.projectId && plan.revision === scope.planRevision, 'CORRUPT_DATA');
      return this.save(scope, 'search', request, futurePlanSearchPage(scope.id, scope.chapter, plan, planningProtectionForPrefix(this.db, scope.projectId, scope.canonRevision, plan), request)) as unknown as CanonReadPage;
    }
    if (request.view === 'plan') {
      check(['canon-read-v3', 'canon-read-v4', 'canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) && scope.operation === 'plan' && scope.audience.kind === 'author', 'CANON_PLAN_NOT_ALLOWED');
      let plan: NarrativePlan | null = null;
      if (scope.planRevision !== null) {
        const row = this.db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(scope.projectId, scope.planRevision);
        check(row, 'CORRUPT_DATA'); plan = parse<NarrativePlan>(row.payload);
        check(plan.projectId === scope.projectId && plan.revision === scope.planRevision, 'CORRUPT_DATA');
      }
      return this.save(scope, 'search', request, planSearchPage(scope.id, scope.chapter, plan, request, ['canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion))) as unknown as CanonReadPage;
    }
    if (request.view === 'network') {
      check(['canon-read-v4', 'canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) && ['plan', 'replan', 'review'].includes(scope.operation) && scope.audience.kind === 'author', 'CANON_NETWORK_NOT_ALLOWED');
      const body = networkSearchPage(this.db, scope, request), ancestors = canonAncestors(this.db, scope.projectId, scope.canonRevision);
      for (const item of body.network!.items) for (const span of networkItemEvidence(item)) evidenceWindow(this.db, scope, span, ancestors);
      return this.save(scope, 'search', request, body) as unknown as CanonReadPage;
    }
    if (request.view === 'history') return this.history(scope, request);
    let scenes = scopeScenes(this.db, scope);
    if (request.sceneId) { check(scope.audience.kind === 'scenes' && scope.audience.sceneIds.includes(request.sceneId), 'CANON_AUDIENCE'); scenes = scenes.filter(scene => scene.id === request.sceneId); }
    check(!scenes.some(scene => scene.timeFrame), 'CANON_TEMPORAL_QUERY_REQUIRED');
    const row = this.db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(scope.projectId, scope.canonRevision)!;
    const entries = searchCanon(parse<CanonEntry[]>(row.entries).filter(entry => eligible(entry, scope.audience, scenes, ['canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) ? 'stable-v1' : undefined)), request);
    const { callId: _call, cursor: _cursor, ...query } = request, queryHash = digest({ scopeId: scope.id, query }); let offset = 0;
    if (request.cursor !== undefined) {
      check(validString(request.cursor, 1000)); let cursor: unknown; try { cursor = JSON.parse(Buffer.from(request.cursor, 'base64url').toString()); } catch { check(false); }
      exact(cursor, ['queryHash', 'offset']); check(cursor.queryHash === queryHash && integer(cursor.offset) && cursor.offset <= entries.length, 'CANON_CURSOR'); offset = cursor.offset;
    }
    const { entries: selected, skipped, next } = canonPage(entries, offset, request.limit ?? 8);
    const ancestors = canonAncestors(this.db, scope.projectId, scope.canonRevision);
    for (const entry of selected) for (const span of entry.evidence) evidenceWindow(this.db, scope, span, ancestors);
    const truncated = next < entries.length;
    return this.save(scope, 'search', request, { entries: selected, skipped, incomplete: skipped.length > 0, truncated, nextCursor: truncated ? Buffer.from(JSON.stringify({ queryHash, offset: next })).toString('base64url') : null }) as unknown as CanonReadPage;
  }
  private history(scope: CanonReadScope, request: CanonQuery): CanonReadPage {
    check(scope.recipeVersion !== 'canon-read-v1', 'INVALID_CANON_READ');
    const state = new TemporalPersistence(this.db).load(scope.projectId, scope.canonRevision);
    const active = parse<CanonEntry[]>(this.db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(scope.projectId, scope.canonRevision)!.entries);
    const { found, effective } = scopedHistory(state, active, request, scope.audience, scopeScenes(this.db, scope), ['canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) ? 'stable-v1' : undefined);
    const { callId: _call, cursor: _cursor, ...query } = request, queryHash = digest({ scopeId: scope.id, query }); let offset = 0;
    if (request.cursor !== undefined) {
      let cursor: unknown; try { cursor = JSON.parse(Buffer.from(request.cursor, 'base64url').toString()); } catch { check(false); }
      exact(cursor, ['queryHash', 'offset']); check(cursor.queryHash === queryHash && integer(cursor.offset) && cursor.offset <= found.items.length, 'CANON_CURSOR'); offset = cursor.offset;
    }
    const { history, skipped, next } = historyPage(found, effective, offset), ancestors = canonAncestors(this.db, scope.projectId, scope.canonRevision);
    for (const item of history.items) for (const span of assertionEvidence(item.interpretation)) evidenceWindow(this.db, scope, span, ancestors);
    const truncated = next < found.items.length;
    return this.save(scope, 'search', request, { entries: [], history, skipped, incomplete: skipped.length > 0 || history.unannotatedLegacyCount > 0 || history.unresolvedCount > 0,
      truncated, nextCursor: truncated ? Buffer.from(JSON.stringify({ queryHash, offset: next })).toString('base64url') : null }) as unknown as CanonReadPage;
  }
  source(lease: Lease, id: string, request: CanonSourceQuery): CanonSourcePage {
    validateCanonSourceQuery(request);
    const scope = this.current(lease, id), previous = this.previous(scope, 'source', request); if (previous) return previous as CanonSourcePage;
    const source = canonicalSource(this.db, scope, request.revisionId), points = [...source.text]; check(request.start < points.length);
    const end = Math.min(points.length, request.start + request.limit), text = points.slice(request.start, end).join('');
    if (scope.audience.kind === 'scenes') check(spanInWindows({ revisionId: source.id, start: request.start, end, quote: text }, this.manifest(scope.projectId, scope.id).windows), 'CANON_SOURCE_NOT_ALLOWED');
    return this.save(scope, 'source', request, { revisionId: source.id, chapter: source.chapter, textHash: source.textHash, start: request.start, end, text }) as unknown as CanonSourcePage;
  }
  manifest(projectId: string, id: string): CanonReadManifest {
    const scope = this.scope(projectId, id), entries = new Map(scope.seed.map(entry => [entry.id, entry])), windows = new Map<string, CanonSourceWindow>(), ancestors = canonAncestors(this.db, projectId, scope.canonRevision);
    const assertions = new Map<string, TemporalInterpretation>(), planNodes = new Map<string, PlanNode>(), networkRecords = new Map<string, NetworkRecord>();
    const planLinks = new Map<string, PlanLink>(), futureBodies: FuturePlanReadBody[] = [], networkBodies: CanonNetworkReadBody[] = [];
    const add = (window: CanonSourceWindow) => windows.set(digest(window), window);
    const addNetwork = (item: CanonNetworkItem) => {
      networkRecords.set(`${item.record.id}@${item.record.version}@${item.record.hash}`, item.record);
      if (item.support.interpretation) {
        const support = item.support.interpretation;
        assertions.set(`${support.assertionId}@${support.interpretationVersion}`, support);
      }
      for (const span of networkItemEvidence(item)) add(evidenceWindow(this.db, scope, span, ancestors));
    };
    for (const span of scope.providedSources) add(evidenceWindow(this.db, scope, span, ancestors));
    for (const row of this.db.prepare('SELECT * FROM canon_reads WHERE project_id=? AND scope_id=? ORDER BY rowid').all(projectId, id)) {
      if (row.kind === 'search') {
        const page = parse<CanonReadPage>(row.result);
        for (const entry of page.entries) entries.set(entry.id, entry);
        for (const item of page.history?.items ?? []) assertions.set(`${item.interpretation.assertionId}@${item.interpretation.interpretationVersion}`, item.interpretation);
        for (const node of page.plan?.nodes ?? []) planNodes.set(node.id, node);
        if (page.futurePlan) {
          futureBodies.push(page.futurePlan);
          for (const item of page.futurePlan.nodes) planNodes.set(item.node.id, item.node);
          for (const item of page.futurePlan.links) planLinks.set(stable(item.link), item.link);
        }
        if (page.network) networkBodies.push(page.network);
        for (const item of page.network?.items ?? []) addNetwork(item);
      }
      else { const { revisionId, chapter, textHash, start, end, text } = parse<CanonSourcePage>(row.result); add({ revisionId, chapter, textHash, start, end, text }); }
    }
    for (const node of completeFuturePlanFragments(futureBodies)) planNodes.set(node.id, node);
    for (const item of completeNetworkFragments(networkBodies)) addNetwork(item);
    for (const entry of entries.values()) for (const span of entry.evidence) add(evidenceWindow(this.db, scope, span, ancestors));
    for (const item of assertions.values()) for (const span of assertionEvidence(item)) add(evidenceWindow(this.db, scope, span, ancestors));
    const reads = this.db.prepare('SELECT rowid AS sequence,* FROM canon_reads WHERE project_id=? AND scope_id=? ORDER BY rowid').all(projectId, id).map((row): CanonReadDetail => {
      const summary = this.summary(row, scope);
      if (row.kind === 'search') {
        const page = parse<CanonReadPage>(row.result), fragment = page.futurePlan?.fragment;
        const { items: _items, ...history } = page.history ?? { items: [] };
        return { ...summary, kind: 'search', query: parse<CanonQuery>(row.query), returnedEntries: page.entries.length,
          ...(page.history ? { returnedAssertions: page.history.items.length, history: history as Omit<NonNullable<CanonReadPage['history']>, 'items'> } : {}),
          ...(page.plan ? { returnedPlanNodes: page.plan.nodes.length, planRevision: page.plan.revision } : {}),
          ...(page.futurePlan ? { returnedPlanNodes: page.futurePlan.nodes.length, returnedPlanLinks: page.futurePlan.links.length, planRevision: page.futurePlan.revision,
            ...(fragment ? { planFragment: { nodeId: fragment.nodeId, start: fragment.start, end: fragment.end, total: fragment.total } } : {}) } : {}),
          ...(page.network ? { returnedNetworkRecords: page.network.items.length, returnedAssertions: page.network.items.filter(item => !!item.support.interpretation).length } : {}),
          ...(page.network?.version === 2 ? { networkFragment: (({ text: _text, ...fragment }) => fragment)(page.network.fragment) } : {}),
          skipped: page.skipped, incomplete: page.incomplete, nextCursor: page.nextCursor, truncated: page.truncated };
      }
      const page = parse<CanonSourcePage>(row.result); return { ...summary, kind: 'source', query: parse<CanonSourceQuery>(row.query), start: page.start, end: page.end };
    });
    const totalEntries = Number(this.db.prepare('SELECT json_array_length(entries) AS total FROM snapshots WHERE project_id=? AND revision=?').get(projectId, scope.canonRevision)?.total);
    return { scope, ...(scope.recipeVersion === 'canon-read-v7' ? { planLinks: [...planLinks.values()] } : {}), totalEntries, entries: [...entries.values()], windows: [...windows.values()], reads, ...(scope.recipeVersion !== 'canon-read-v1' ? { assertions: [...assertions.values()] } : {}), ...(['canon-read-v3', 'canon-read-v4', 'canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) ? { planNodes: [...planNodes.values()] } : {}), ...(['canon-read-v4', 'canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) ? { networkRecords: [...networkRecords.values()] } : {}) };
  }
  private summary(row: Row, scope: CanonReadScope): CanonReadSummary { return { sequence: Number(row.sequence), id: String(row.id), scopeId: scope.id, kind: row.kind as CanonReadSummary['kind'], operation: scope.operation, chapter: scope.chapter, createdAt: Number(row.created_at), resultUnits: Number(row.result_units), resultHash: String(row.result_hash) }; }
  summaries(projectId: string, jobId: string, options: { before?: number; limit?: number } = {}): CanonReadSummary[] {
    exact(options, [], ['before', 'limit']); check(integer(options.before ?? Number.MAX_SAFE_INTEGER, 1) && integer(options.limit ?? 50, 1, 200));
    return this.db.prepare("SELECT r.rowid AS sequence,r.id,r.scope_id,r.kind,r.created_at,r.result_units,r.result_hash,json_extract(s.payload,'$.operation') AS operation,json_extract(s.payload,'$.chapter') AS chapter FROM canon_reads r JOIN canon_read_scopes s ON s.id=r.scope_id WHERE r.project_id=? AND r.job_id=? AND r.rowid<? ORDER BY r.rowid DESC LIMIT ?").all(projectId, jobId, options.before ?? Number.MAX_SAFE_INTEGER, options.limit ?? 50).map(row => this.summary(row, { id: row.scope_id, operation: row.operation, chapter: row.chapter } as CanonReadScope));
  }
  scopes(projectId: string, jobId: string, options: { before?: number; limit?: number } = {}): CanonScopeSummary[] {
    exact(options, [], ['before', 'limit']); check(integer(options.before ?? Number.MAX_SAFE_INTEGER, 1) && integer(options.limit ?? 50, 1, 200));
    const rows = this.db.prepare(`SELECT s.rowid AS sequence,s.id,s.sealed,s.created_at,
      json_extract(s.payload,'$.operation') AS operation,json_extract(s.payload,'$.checkKind') AS check_kind,json_extract(s.payload,'$.recipeVersion') AS recipe_version,
      json_extract(s.payload,'$.chapter') AS chapter,json_extract(s.payload,'$.canonRevision') AS canon_revision,
      json_array_length(s.payload,'$.seed') AS seed_count,
      (SELECT COUNT(*) FROM canon_reads r WHERE r.scope_id=s.id) AS read_count,
      (SELECT COALESCE(SUM(result_units),0) FROM canon_reads r WHERE r.scope_id=s.id) AS result_units,
      (SELECT COUNT(DISTINCT assertion_key) FROM (
        SELECT json_extract(j.value,'$.interpretation.assertionId') || '@' || json_extract(j.value,'$.interpretation.interpretationVersion') AS assertion_key
          FROM canon_reads r,json_each(r.result,'$.history.items') j WHERE r.scope_id=s.id AND r.kind='search'
        UNION ALL SELECT json_extract(j.value,'$.support.interpretation.assertionId') || '@' || json_extract(j.value,'$.support.interpretation.interpretationVersion')
          FROM canon_reads r,json_each(r.result,'$.network.items') j WHERE r.scope_id=s.id AND r.kind='search')) AS assertion_count,
      (SELECT COUNT(DISTINCT json_extract(j.value,'$.id'))
        FROM canon_reads r,json_each(r.result,'$.plan.nodes') j WHERE r.scope_id=s.id AND r.kind='search') AS plan_node_count,
      (SELECT COUNT(DISTINCT json_extract(j.value,'$.record.id') || '@' || json_extract(j.value,'$.record.version') || '@' || json_extract(j.value,'$.record.hash'))
        FROM canon_reads r,json_each(r.result,'$.network.items') j WHERE r.scope_id=s.id AND r.kind='search') AS network_record_count,
      (SELECT COUNT(DISTINCT entry_id) FROM (
        SELECT json_extract(value,'$.id') AS entry_id FROM json_each(s.payload,'$.seed')
        UNION ALL SELECT json_extract(j.value,'$.id') FROM canon_reads r,json_each(r.result,'$.entries') j WHERE r.scope_id=s.id AND r.kind='search')) AS provided_count
      FROM canon_read_scopes s WHERE s.project_id=? AND s.job_id=? AND s.rowid<? ORDER BY s.rowid DESC LIMIT ?`).all(projectId, jobId, options.before ?? Number.MAX_SAFE_INTEGER, options.limit ?? 50);
    return rows.map(row => {
      const binding = this.db.prepare("SELECT 'coverage' AS kind,id FROM planning_coverage_receipts WHERE scope_id=? UNION ALL SELECT 'candidate',candidate_id FROM canon_candidate_reads WHERE scope_id=? UNION ALL SELECT 'report',report_id FROM canon_report_reads WHERE scope_id=? UNION ALL SELECT 'plan',plan_revision FROM canon_plan_reads WHERE scope_id=?").get(row.id!, row.id!, row.id!, row.id!);
      let planNodeCount = Number(row.plan_node_count), planLinkCount: number | undefined;
      let networkRecordCount = Number(row.network_record_count), assertionCount = Number(row.assertion_count);
      const pages = ['canon-read-v4', 'canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(String(row.recipe_version))
        ? this.db.prepare("SELECT result FROM canon_reads WHERE scope_id=? AND kind='search' ORDER BY rowid").all(row.id!).map(item => parse<CanonReadPage>(item.result)) : [];
      if (pages.some(page => page.network?.version === 2)) {
        const items = [...pages.flatMap(page => page.network?.items ?? []), ...completeNetworkFragments(pages.flatMap(page => page.network ? [page.network] : []))];
        networkRecordCount = new Set(items.map(item => `${item.record.id}@${item.record.version}@${item.record.hash}`)).size;
        assertionCount = new Set([...pages.flatMap(page => (page.history?.items ?? []).map(item => item.interpretation)),
          ...items.flatMap(item => item.support.interpretation ? [item.support.interpretation] : [])]
          .map(item => `${item.assertionId}@${item.interpretationVersion}`)).size;
      }
      if (row.recipe_version === 'canon-read-v7') {
        // At most the scope's bounded 24 calls / 48k returned code points;
        // do not rebuild prose ancestry merely to render an audit count.
        const bodies = pages.flatMap(page => page.futurePlan ? [page.futurePlan] : []);
        const ids = new Set(pages.flatMap(page => [...(page.plan?.nodes ?? []).map(node => node.id), ...(page.futurePlan?.nodes ?? []).map(item => item.node.id)]));
        for (const node of completeFuturePlanFragments(bodies)) ids.add(node.id);
        planNodeCount = ids.size; planLinkCount = new Set(bodies.flatMap(body => body.links.map(item => stable(item.link)))).size;
      }
      return { id: String(row.id), sequence: Number(row.sequence), operation: row.operation as CanonScopeSummary['operation'], checkKind: row.check_kind as CanonScopeSummary['checkKind'], chapter: Number(row.chapter), canonRevision: Number(row.canon_revision), createdAt: Number(row.created_at), sealed: !!row.sealed,
        seedCount: Number(row.seed_count), readCount: Number(row.read_count), providedEntryCount: Number(row.provided_count), providedAssertionCount: assertionCount, providedPlanNodeCount: planNodeCount,
        ...(planLinkCount !== undefined ? { providedPlanLinkCount: planLinkCount } : {}), providedNetworkRecordCount: networkRecordCount, resultUnits: Number(row.result_units), ...(binding ? { binding: { kind: binding.kind as 'candidate' | 'report' | 'plan' | 'coverage', id: binding.id as string | number } } : {}) };
    });
  }
  prepareBinding(lease: Lease, id: string, kind: 'candidate' | 'report' | 'plan', artifact?: CheckReport | NarrativePlanDraft, expectedOperation?: CanonReadScope['operation']): CanonReadScope {
    const scope = this.current(lease, id), manifest = this.manifest(lease.projectId, id);
    check(expectedOperation === undefined || scope.operation === expectedOperation, 'CANON_BINDING');
    check(kind === 'candidate' ? ['draft', 'revise'].includes(scope.operation) : kind === 'report' ? scope.operation === 'review' : ['plan', 'replan'].includes(scope.operation), 'CANON_BINDING');
    if (kind === 'report') {
      const report = artifact as CheckReport; check(report.kind === scope.checkKind && report.candidateId === scope.candidateId, 'CANON_BINDING');
      const candidate = this.host.candidate(scope.projectId, scope.candidateId!);
      validateReport(report, span => span.revisionId === candidate.id ? spanInWindows(span, [{ revisionId: candidate.id, chapter: candidate.chapter, textHash: candidate.textHash, start: 0, end: [...candidate.text].length, text: candidate.text }]) : spanInWindows(span, manifest.windows));
      if (['canon-read-v4', 'canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) && report.kind === 'state' && report.status === 'pass') check(report.proposedDelta && 'version' in report.proposedDelta && report.proposedDelta.version === 3, 'NETWORK_DELTA_REQUIRED');
      // A mutable recipe label must not make an unread v3 target authoritative.
      if (report.proposedDelta) validateNetworkReadAuthority(report.proposedDelta, manifest.networkRecords ?? [], manifest.assertions ?? []);
    }
    if (kind === 'plan') {
      const draft = artifact as NarrativePlanDraft, previous = this.host.plan(scope.projectId, scope.jobId);
      const current = canInitializeCreativePlan(this.db, scope, previous) ? null : previous;
      const old = new Set(current?.nodes.map(node => node.id) ?? []), provided = new Set(manifest.entries.map(entry => entry.id));
      check(draft.expectedRevision === scope.planRevision, scope.operation === 'plan' ? 'CANON_SCOPE_CHANGED' : 'PLAN_CONFLICT');
      if (scope.operation === 'plan') validatePlanReadAppend(current, draft, scope.chapter, manifest.planNodes, { allowLegacySeedParents: ['canon-read-v1', 'canon-read-v2'].includes(scope.recipeVersion) });
      const chapter = draft.nodes.find(node => node.kind === 'chapter' && node.chapter === scope.chapter);
      const scenes = draft.nodes.filter((node): node is ScenePlan => node.kind === 'scene' && (scope.operation === 'replan' ? node.parentId === chapter?.id : !old.has(node.id)));
      const identityScenes = ['canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) ? scenes : scenes.map(scene => ({ ...scene, actors: scene.actors.filter(actor => actor.identity) }));
      validatePlanActorBindings(current, { nodes: identityScenes }, manifest.networkRecords ?? [], identityScenes.map(scene => scene.id));
      assertPlanIdentityTargets(this.db, scope.projectId, scope.canonRevision, scenes);
      for (const node of scenes) {
        check(node.requiredMemoryIds.every(id => provided.has(id)), 'CANON_MEMORY_NOT_PROVIDED');
        check((node.requiredAssertions ?? []).every(target => manifest.assertions?.some(item => item.status === 'asserted' && item.assertionId === target.assertionId &&
          item.interpretationVersion === target.interpretationVersion && item.interpretationHash === target.interpretationHash)), 'CANON_MEMORY_NOT_PROVIDED');
      }
    }
    return scope;
  }
  /** Host-only adoption of a separately verified paid structural draft. This
   * does not transfer ownership or allow further reads on the original scope. */
  prepareRecoveredStructureDraft(lease: Lease, id: string): CanonReadScope {
    const scope = this.current(lease, id, true); this.manifest(lease.projectId, id); return scope;
  }
  bind(scope: CanonReadScope, kind: 'candidate' | 'report' | 'plan', id: string | number): void {
    if (kind === 'plan') this.db.prepare('INSERT INTO canon_plan_reads VALUES (?,?,?)').run(scope.projectId, id, scope.id);
    else this.db.prepare(`INSERT INTO canon_${kind}_reads VALUES (?,?,?)`).run(id, scope.projectId, scope.id);
    this.db.prepare('UPDATE canon_read_scopes SET sealed=1 WHERE id=?').run(scope.id);
  }
  /** Coverage-only decisions consume the same author read authority without inventing a plan revision. */
  prepareCoverage(lease: Lease, id: string): CanonReadManifest {
    const scope = this.current(lease, id);
    check(scope.operation === 'plan' && scope.recipeVersion === 'canon-read-v6' && scope.audience.kind === 'author', 'CANON_BINDING');
    return this.manifest(lease.projectId, id);
  }
  prepareAmendment(lease: Lease, id: string): CanonReadManifest {
    const scope = this.current(lease, id);
    check(scope.operation === 'plan' && scope.recipeVersion === 'canon-read-v7' && scope.audience.kind === 'author' && scope.planningAmendment, 'CANON_BINDING');
    return this.manifest(lease.projectId, id);
  }
  sealCoverage(scope: CanonReadScope): void {
    this.db.prepare('UPDATE canon_read_scopes SET sealed=1 WHERE id=? AND sealed=0').run(scope.id);
  }
}
