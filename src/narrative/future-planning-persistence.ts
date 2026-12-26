import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/domain.js';
import type { Lease, NovelJob, Project } from '../core/types.js';
import type { ApprovedCreationDesign } from '../creation/types.js';
import type { CanonReadManifest } from '../canon/types.js';
import { assertPlanIdentityTargets } from './identity-persistence.js';
import { hashNarrativeValue } from './planning.js';
import { PlanningCoveragePersistence, withPlanningPrefixReplay } from './planning-coverage-persistence.js';
import { MAX_PLANNING_COVERAGE_BYTES, MAX_PLANNING_COVERAGE_UNITS } from './planning-coverage-domain.js';
import { planningProtectionForPrefix } from './future-planning-protection.js';
import { prepareFuturePlanAmendment, validateFuturePlanAmendmentRequest } from './future-planning-domain.js';
import type { NarrativePlan, PlanNode, ScenePlan } from './types.js';
import type { PlanningCoverageReceipt, PlanningCoverageState } from './planning-coverage-types.js';
import type { FuturePlanAmendmentState, PlanningAmendmentDetail, PlanningAmendmentPage, PlanningAmendmentSummary, PlanningObservation, PreparedFutureAmendment, SavePlanningAmendmentInput } from './future-planning-types.js';

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hashNarrativeValue(a) === hashNarrativeValue(b);
function check(value: unknown, code = 'PLANNING_AMENDMENT_CHANGED'): asserts value {
  if (!value) throw new DomainError(code, 'The future-planning request or its immutable basis is unavailable.');
}
const unavailable = (): never => { throw new Error('Historical reconstruction cannot exercise live authority.'); };
const observationKey = (item: Pick<PlanningObservation, 'kind' | 'key'>) => `${item.kind}:${item.key}`;
const historyRows = (db: DatabaseSync, projectId: string) => db.prepare('SELECT payload FROM planning_coverage_receipts WHERE project_id=? ORDER BY sequence').all(projectId).map(row => parse<PlanningCoverageReceipt>(row.payload));
const planAt = (db: DatabaseSync, projectId: string, revision: number | null): NarrativePlan | null => revision === null ? null
  : parse<NarrativePlan>(db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, revision)?.payload);

/** Live and archive replay share the same observation lineage. A needs-replan omission is a challenge, not a retraction. */
export function reconstructPlanningAmendmentState(db: DatabaseSync, coverage: PlanningCoverageState, source: NarrativePlan, project: Project,
  design: ApprovedCreationDesign, history = historyRows(db, project.id), attemptsUsed?: number): FuturePlanAmendmentState {
  return withPlanningPrefixReplay(db, project.id, () => reconstructAmendmentState(db, coverage, source, project, design, history, attemptsUsed));
}
function reconstructAmendmentState(db: DatabaseSync, coverage: PlanningCoverageState, source: NarrativePlan, project: Project,
  design: ApprovedCreationDesign, history: PlanningCoverageReceipt[], attemptsUsed?: number): FuturePlanAmendmentState {
  const latest = coverage.previous;
  check(latest && coverage.previousUsable && latest.decision.action === 'needs-replan' && source.id, 'PLANNING_AMENDMENT_UNAVAILABLE');
  const replay = new PlanningCoveragePersistence(db, { now: unavailable, assertLease: unavailable, project: unavailable, plan: unavailable, design: unavailable, generation: unavailable });
  let previous: PlanningCoverageReceipt | null = null, origin: PlanningCoverageReceipt | null = null;
  const inherited = new Map<string, PlanningObservation>(), challenged = new Set<string>();
  let found = false;
  for (const receipt of history) {
    const compatible = same(receipt.basis.creationRef, design.ref) && replay.state({ ...project, canonRevision: receipt.basis.canonRevision }, receipt.jobId,
      planAt(db, project.id, receipt.basis.planRevision), design, previous, receipt.basis.restorationGeneration).previousUsable;
    if (!compatible) { inherited.clear(); challenged.clear(); origin = null; }
    if (receipt.version === 2) for (const retraction of receipt.amendment.observationRetractions) {
      const key = observationKey(retraction); inherited.delete(key); challenged.delete(key);
    }
    const observed = new Set(receipt.decision.observations.map(observationKey));
    if (receipt.decision.action === 'needs-replan') {
      for (const [key, item] of inherited) if (!observed.has(key) && receipt.decision.pending.some(pending => pending.key === item.key)) challenged.add(key);
      if (!origin || !same(origin.basis.accepted, receipt.basis.accepted)) origin = receipt;
      if (receipt.version === 2) check(receipt.amendment.originReceiptId === origin.id);
    } else { inherited.clear(); challenged.clear(); origin = null; }
    for (const item of receipt.decision.observations) { const key = observationKey(item); inherited.set(key, structuredClone(item));
      if (receipt.version !== 2 || receipt.amendment.status !== 'unavailable') challenged.delete(key); }
    previous = receipt;
    if (receipt.id === latest.id) { found = true; break; }
  }
  check(found && origin);
  const count = attemptsUsed ?? Number(db.prepare(`SELECT COUNT(*) n FROM canon_read_scopes WHERE project_id=?
    AND json_extract(payload,'$.recipeVersion')='canon-read-v7' AND json_extract(payload,'$.planningAmendment.originReceiptId')=?`).get(project.id, origin.id)!.n);
  return { coverage, originReceipt: origin, sourcePlanHash: hashNarrativeValue(source), protection: planningProtectionForPrefix(db, project.id, coverage.basis.canonRevision, source),
    inheritedObservations: [...inherited].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, item]) => item),
    challengedObservationKeys: [...challenged].sort(), attemptsUsed: count };
}

interface Host {
  now(): number; assertLease(lease: Lease): NovelJob; project(id: string): Project;
  coverage(lease: Lease): PlanningCoverageState; plan(projectId: string, jobId?: string): NarrativePlan | null;
  design(projectId: string, jobId: string): ApprovedCreationDesign | null; generation(projectId: string): number;
}
export class FuturePlanningPersistence {
  constructor(private readonly db: DatabaseSync, private readonly host: Host) {}
  getState(lease: Lease): FuturePlanAmendmentState {
    const job = this.host.assertLease(lease), source = this.host.plan(lease.projectId, lease.jobId), active = this.host.plan(lease.projectId), design = this.host.design(lease.projectId, lease.jobId);
    check(job.kind === 'append' && job.candidateId === null && source && design && source.revision === active?.revision, 'PLANNING_AMENDMENT_UNAVAILABLE');
    return reconstructPlanningAmendmentState(this.db, this.host.coverage(lease), source, this.host.project(lease.projectId), design);
  }
  prepare(lease: Lease, manifest: CanonReadManifest, input: SavePlanningAmendmentInput): PreparedFutureAmendment {
    const state = this.getState(lease), scope = manifest.scope, source = this.host.plan(lease.projectId, lease.jobId)!, design = this.host.design(lease.projectId, lease.jobId)!;
    check(scope.recipeVersion === 'canon-read-v7' && scope.operation === 'plan' && scope.audience.kind === 'author'
      && scope.projectId === lease.projectId && scope.jobId === lease.jobId && scope.planningAmendment?.originReceiptId === state.originReceipt.id
      && scope.planningAmendment.attempt === input.request.attempt && scope.planningRequestHash === hashNarrativeValue(input.request));
    check(state.attemptsUsed === input.request.attempt && state.attemptsUsed <= 2, 'PLANNING_AMENDMENT_ATTEMPT_LIMIT');
    validateFuturePlanAmendmentRequest(input.request, state, design, source, input.request.attempt);
    const prepared = prepareFuturePlanAmendment(input.request, input.submission, source, design, {
      nodes: manifest.planNodes ?? [], links: manifest.planLinks ?? [], entries: manifest.entries, assertions: manifest.assertions ?? [],
      networkRecords: manifest.networkRecords ?? [], windows: manifest.windows,
    }, state.protection);
    const old = new Map(source.nodes.map(node => [node.id, node]));
    assertPlanIdentityTargets(this.db, lease.projectId, state.coverage.basis.canonRevision,
      prepared.plan.nodes.filter((node): node is ScenePlan => node.kind === 'scene' && !same(old.get(node.id) ?? null, node)));
    return prepared;
  }
  write(lease: Lease, scopeId: string, input: SavePlanningAmendmentInput, prepared: PreparedFutureAmendment, plan: NarrativePlan): PlanningCoverageReceipt {
    const request = input.request, submission = input.submission;
    const receipt: PlanningCoverageReceipt = { version: 2, id: randomUUID(), projectId: lease.projectId, jobId: lease.jobId, createdAt: this.host.now(),
      basis: structuredClone(request.coverage.basis), scopeId, resultPlanRevision: plan.revision, triggers: structuredClone(request.coverage.triggers), decision: prepared.decision,
      amendment: { version: 1, originReceiptId: request.originReceiptId, attempt: request.attempt, sourcePlanHash: request.sourcePlanHash, protectionHash: request.protection.hash,
        status: submission.status, rationale: submission.rationale, patch: structuredClone(submission.patch), observationRetractions: structuredClone(submission.observationRetractions) } };
    const payload = JSON.stringify(receipt); check([...payload].length <= MAX_PLANNING_COVERAGE_UNITS && Buffer.byteLength(payload) <= MAX_PLANNING_COVERAGE_BYTES, 'PLANNING_COVERAGE_OVER_BUDGET');
    const sequence = Number(this.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 n FROM planning_coverage_receipts WHERE project_id=?').get(lease.projectId)!.n);
    this.db.prepare('INSERT INTO planning_coverage_receipts VALUES (?,?,?,?,?,?,?,?,?,?)').run(receipt.id, receipt.projectId, receipt.jobId, sequence, scopeId,
      receipt.basis.planRevision, receipt.resultPlanRevision, receipt.basis.canonRevision, payload, receipt.createdAt);
    return receipt;
  }
  list(projectId: string, query: { before?: number; limit?: number } = {}): PlanningAmendmentPage {
    this.host.project(projectId); check(query && typeof query === 'object' && !Array.isArray(query)
      && Object.keys(query).every(key => ['before', 'limit'].includes(key)) && (query.before === undefined || Number.isSafeInteger(query.before) && query.before > 0)
      && (query.limit === undefined || Number.isSafeInteger(query.limit) && query.limit >= 1 && query.limit <= 100), 'INVALID_INPUT');
    const limit = query.limit ?? 20, rows = this.db.prepare(`SELECT sequence,payload FROM planning_coverage_receipts WHERE project_id=? AND sequence<?
      AND json_extract(payload,'$.version')=2 ORDER BY sequence DESC LIMIT ?`).all(projectId, query.before ?? Number.MAX_SAFE_INTEGER, limit + 1);
    const items = rows.slice(0, limit).map(row => this.detailFor(parse(row.payload), Number(row.sequence), false).summary);
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.sequence : null };
  }
  get(projectId: string, id: string): PlanningAmendmentDetail {
    this.host.project(projectId); const row = this.db.prepare("SELECT sequence,payload FROM planning_coverage_receipts WHERE project_id=? AND id=? AND json_extract(payload,'$.version')=2").get(projectId, id);
    check(row, 'PLANNING_AMENDMENT_NOT_FOUND'); return this.detailFor(parse(row.payload), Number(row.sequence));
  }
  private detailFor(receipt: PlanningCoverageReceipt, sequence: number, includeProtection = true): PlanningAmendmentDetail {
    check(receipt.version === 2 && receipt.basis.planRevision !== null && receipt.resultPlanRevision !== null);
    const before = planAt(this.db, receipt.projectId, receipt.basis.planRevision)!, after = planAt(this.db, receipt.projectId, receipt.resultPlanRevision)!;
    const old = new Map(before.nodes.map(node => [node.id, node])), next = new Map(after.nodes.map(node => [node.id, node]));
    const chapter = (node: PlanNode | undefined, map: Map<string, PlanNode>): number | null => !node ? null : node.kind === 'chapter' ? node.chapter
      : node.kind === 'scene' ? chapter(map.get(node.parentId!), map) : null;
    const nodes = [...new Set([...old.keys(), ...next.keys()])].sort().flatMap(id => {
      const a = old.get(id), b = next.get(id); if (same(a ?? null, b ?? null)) return [];
      return [{ id, before: a ?? null, after: b ?? null, beforeChapter: chapter(a, old), afterChapter: chapter(b, next),
        changedFields: [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].filter(key => !same((a as unknown as Record<string, unknown> | undefined)?.[key] ?? null,
          (b as unknown as Record<string, unknown> | undefined)?.[key] ?? null)).sort() }];
    });
    const oldLinks = new Set(before.links.map(hashNarrativeValue)), newLinks = new Set(after.links.map(hashNarrativeValue));
    const addedLinks = after.links.filter(link => !oldLinks.has(hashNarrativeValue(link))), removedLinks = before.links.filter(link => !newLinks.has(hashNarrativeValue(link)));
    const affectedChapters = new Set(nodes.flatMap(node => [node.beforeChapter, node.afterChapter].filter((n): n is number => n !== null)));
    for (const changed of nodes) for (const [node, map] of [[changed.before, old], [changed.after, next]] as const)
      if (node?.kind === 'volume') for (const child of map.values()) if (child.kind === 'chapter' && child.parentId === node.id) affectedChapters.add(child.chapter);
    const endpoints = [...new Set([...addedLinks, ...removedLinks].flatMap(link => [link.from, link.to]))].sort();
    for (const id of endpoints) for (const n of [chapter(old.get(id), old), chapter(next.get(id), next)]) if (n !== null) affectedChapters.add(n);
    const summary: PlanningAmendmentSummary = { id: receipt.id, sequence, jobId: receipt.jobId, createdAt: receipt.createdAt, originReceiptId: receipt.amendment.originReceiptId,
      sourcePlanRevision: before.revision, resultPlanRevision: after.revision, status: receipt.amendment.status, rationale: receipt.amendment.rationale,
      attempt: receipt.amendment.attempt, affectedChapters: [...affectedChapters].sort((a, b) => a - b), changedNodes: nodes.length, changedLinks: addedLinks.length + removedLinks.length };
    const latest = this.db.prepare('SELECT id FROM planning_coverage_receipts WHERE project_id=? ORDER BY sequence DESC LIMIT 1').get(receipt.projectId);
    return { summary, receipt, current: latest?.id === receipt.id && this.host.plan(receipt.projectId)?.revision === after.revision
      && this.host.project(receipt.projectId).canonRevision === receipt.basis.canonRevision && this.host.generation(receipt.projectId) === receipt.basis.restorationGeneration,
      nodes, addedLinks, removedLinks, linkNodes: endpoints.map(id => ({ id,
        before: old.has(id) ? { title: old.get(id)!.title, chapter: chapter(old.get(id), old) } : null,
        after: next.has(id) ? { title: next.get(id)!.title, chapter: chapter(next.get(id), next) } : null })),
      protected: includeProtection ? planningProtectionForPrefix(this.db, receipt.projectId, receipt.basis.canonRevision, before).map(item => ({ ...item, title: old.get(item.nodeId)?.title ?? item.nodeId })) : [] };
  }
}
