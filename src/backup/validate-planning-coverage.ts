import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { CanonPersistence } from '../canon/persistence.js';
import type { CanonReadScope } from '../canon/types.js';
import { loadCreativeDesign, loadBoundCreativeDesign } from '../creation/design-storage.js';
import { creationArchiveProject } from './validate-creation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import type { NarrativePlan } from '../narrative/types.js';
import type { PlanningCoverageReceipt, SavePlanningCoverageInput } from '../narrative/planning-coverage-types.js';
import { PlanningCoveragePersistence, validateCoverageExpansion, withPlanningPrefixReplay } from '../narrative/planning-coverage-persistence.js';
import { makeAdaptivePlanningRequest, validatePlanningCoverageDecision, MAX_PLANNING_COVERAGE_UNITS, MAX_PLANNING_COVERAGE_BYTES } from '../narrative/planning-coverage-domain.js';
import { reconstructPlanningAmendmentState } from '../narrative/future-planning-persistence.js';
import { makeFuturePlanAmendmentRequest, prepareFuturePlanAmendment } from '../narrative/future-planning-domain.js';
import { assertPlanIdentityTargets } from '../narrative/identity-persistence.js';
import type { ScenePlan } from '../narrative/types.js';

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hashNarrativeValue(a) === hashNarrativeValue(b);
function check(value: unknown): asserts value { if (!value) throw new DomainError('INVALID_BACKUP', 'Planning coverage history is inconsistent.'); }
const exact = (value: object, fields: string[]) => check(value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)));

/** Replay chronological assessments, so inherited observations must originate in a previously validated read. */
export function validatePlanningCoverageArchive(db: DatabaseSync, projectId: string, schema = 22): void {
  withPlanningPrefixReplay(db, projectId, () => validatePlanningCoverageHistory(db, projectId, schema));
}
function validatePlanningCoverageHistory(db: DatabaseSync, projectId: string, schema: number): void {
  try {
    const project = creationArchiveProject(db, projectId);
    const unavailable = (): never => { throw new Error('Archive replay cannot exercise live authority.'); };
    const persistence = new PlanningCoveragePersistence(db, { now: unavailable, assertLease: unavailable, project: unavailable, plan: unavailable, design: unavailable, generation: unavailable });
    const canon = new CanonPersistence(db, { now: unavailable, assertLease: unavailable, run: unavailable, plan: unavailable, context: unavailable, candidate: unavailable, approvedDesign: unavailable });
    const planAt = (revision: number | null): NarrativePlan | null => {
      if (revision === null) return null;
      check(Number.isSafeInteger(revision) && revision > 0);
      const row = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, revision); check(row); return parse(row.payload);
    };
    if (schema < 22) check(!db.prepare("SELECT 1 FROM canon_read_scopes WHERE project_id=? AND json_extract(payload,'$.recipeVersion')='canon-read-v7' LIMIT 1").get(projectId));
    let previous: PlanningCoverageReceipt | null = null, sequence = 0;
    const history: PlanningCoverageReceipt[] = [];
    for (const row of db.prepare('SELECT * FROM planning_coverage_receipts WHERE project_id=? ORDER BY sequence').iterate(projectId)) {
      check(row.sequence === ++sequence && typeof row.payload === 'string' && [...row.payload].length <= MAX_PLANNING_COVERAGE_UNITS && Buffer.byteLength(row.payload) <= MAX_PLANNING_COVERAGE_BYTES);
      const receipt = parse<PlanningCoverageReceipt>(row.payload);
      exact(receipt, ['version', 'id', 'projectId', 'jobId', 'createdAt', 'basis', 'scopeId', 'resultPlanRevision', 'triggers', 'decision', ...(receipt.version === 2 ? ['amendment'] : [])]);
      check((receipt.version === 1 || receipt.version === 2 && schema >= 22) && receipt.id === row.id && receipt.projectId === projectId && receipt.jobId === row.job_id && receipt.scopeId === row.scope_id && receipt.createdAt === row.created_at
        && Number.isSafeInteger(receipt.createdAt) && receipt.createdAt >= 0 && receipt.basis.projectId === projectId && receipt.basis.jobId === receipt.jobId
        && receipt.basis.canonRevision === row.canon_revision && receipt.basis.planRevision === row.source_plan_revision && receipt.resultPlanRevision === row.result_plan_revision
        && Number.isSafeInteger(receipt.basis.restorationGeneration) && receipt.basis.restorationGeneration >= 0);
      const scopeRow = db.prepare('SELECT rowid AS ordinal,payload,sealed FROM canon_read_scopes WHERE project_id=? AND id=? AND job_id=?').get(projectId, receipt.scopeId, receipt.jobId); check(scopeRow?.sealed === 1);
      const scope = parse<CanonReadScope>(scopeRow.payload);
      check(scope.recipeVersion === (receipt.version === 1 ? 'canon-read-v6' : 'canon-read-v7') && scope.operation === 'plan' && scope.audience.kind === 'author' && scope.candidateId === null && scope.revisionJobId === null
        && scope.planRevision === receipt.basis.planRevision && scope.canonRevision === receipt.basis.canonRevision && scope.chapter === receipt.basis.chapter);
      const design = loadCreativeDesign(db, project, receipt.basis.creationRef, receipt.jobId), source = planAt(receipt.basis.planRevision), result = planAt(receipt.resultPlanRevision);
      const binding = loadBoundCreativeDesign(db, project, receipt.jobId);
      check(same(binding?.ref ?? null, design.ref));
      const state = persistence.state({ ...project, canonRevision: receipt.basis.canonRevision }, receipt.jobId, source, design, previous, receipt.basis.restorationGeneration);
      check(same(state.basis, receipt.basis));
      const manifest = canon.manifest(projectId, receipt.scopeId);
      if (receipt.version === 1) {
        const request = makeAdaptivePlanningRequest(state, design, source); check(same(request.triggers, receipt.triggers) && scope.planningRequestHash === hashNarrativeValue(request));
        const input: SavePlanningCoverageInput = { request, decision: receipt.decision,
          ...(receipt.decision.action === 'extend' && result ? { plan: { nodes: result.nodes, links: result.links } } : {}) };
        validateCoverageExpansion(input, source, result);
        validatePlanningCoverageDecision(receipt.decision, { design, plan: result, request, windows: manifest.windows, providedPlanNodes: manifest.planNodes ?? [], sourcePlan: source });
        if (receipt.decision.action === 'extend') check(result && same(result.creationRef, design.ref) && result.createdAgainstCanonRevision === receipt.basis.canonRevision && result.revision > (source?.revision ?? 0));
      } else {
        const proof = receipt.amendment;
        exact(proof, ['version', 'originReceiptId', 'attempt', 'sourcePlanHash', 'protectionHash', 'status', 'rationale', 'patch', 'observationRetractions']);
        check(proof.version === 1 && source && result && scope.planningAmendment?.originReceiptId === proof.originReceiptId && scope.planningAmendment.attempt === proof.attempt);
        const earlierScopes = Number(db.prepare(`SELECT COUNT(*) n FROM canon_read_scopes WHERE project_id=? AND rowid<?
          AND json_extract(payload,'$.recipeVersion')='canon-read-v7' AND json_extract(payload,'$.planningAmendment.originReceiptId')=?`).get(projectId, scopeRow.ordinal!, proof.originReceiptId)!.n);
        check(proof.attempt === earlierScopes + 1 && proof.attempt <= 2);
        const futureState = reconstructPlanningAmendmentState(db, state, source, project, design, history, earlierScopes);
        const request = makeFuturePlanAmendmentRequest(futureState, design, source);
        check(same(request.coverage.triggers, receipt.triggers) && scope.planningRequestHash === hashNarrativeValue(request)
          && proof.originReceiptId === request.originReceiptId && proof.sourcePlanHash === request.sourcePlanHash && proof.protectionHash === request.protection.hash);
        const prepared = prepareFuturePlanAmendment(request, { status: proof.status, rationale: proof.rationale, patch: proof.patch,
          coverage: receipt.decision, observationRetractions: proof.observationRetractions }, source, design, { nodes: manifest.planNodes ?? [], links: manifest.planLinks ?? [],
          entries: manifest.entries, assertions: manifest.assertions ?? [], networkRecords: manifest.networkRecords ?? [], windows: manifest.windows }, futureState.protection);
        check(same(prepared.plan, { nodes: result.nodes, links: result.links }) && same(prepared.decision, receipt.decision));
        if (prepared.changed) check(result.id === source.id && result.revision > source.revision && same(result.creationRef, design.ref) && result.createdAgainstCanonRevision === receipt.basis.canonRevision);
        else check(same(source, result));
        const old = new Map(source.nodes.map(node => [node.id, node]));
        assertPlanIdentityTargets(db, projectId, receipt.basis.canonRevision, result.nodes.filter((node): node is ScenePlan => node.kind === 'scene' && !same(old.get(node.id) ?? null, node)));
      }
      previous = receipt; history.push(receipt);
    }
  } catch { check(false); }
}
