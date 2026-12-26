import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText, validateDelta, validateReport } from '../core/domain.js';
import type { Candidate, CanonEntry, CheckReport, SourceSpan } from '../core/types.js';
import type { ChapterNarrativeContext } from '../narrative/persistence-types.js';
import type { NarrativePlan, PlanNode, ScenePlan } from '../narrative/types.js';
import { canonAncestors, canonicalSource, eligible, scopeHash, scopeScenes } from '../canon/persistence.js';
import { canonPage, digest, exact, searchCanon, stable, units, validateCanonQuery, validateCanonSourceQuery } from '../canon/search.js';
import { CANON_READ_LIMITS, MAX_CANON_SEED_UNITS, spanInWindows } from '../canon/types.js';
import type { CanonQuery, CanonReadPage, CanonReadScope, CanonSourcePage, CanonSourceQuery, CanonSourceWindow } from '../canon/types.js';
import { TemporalPersistence } from '../temporal/persistence.js';
import { assertionEvidence, scopedHistory, historyPage } from '../canon/history.js';
import type { TemporalInterpretation } from '../temporal/types.js';
import { validateTemporalChapterPlan } from '../narrative/persistence.js';
import { planSearchPage, validatePlanReadAppend } from '../canon/plan-search.js';
import { networkItemEvidence, networkSearchPage } from '../canon/network-search.js';
import { completeNetworkFragments } from '../canon/network-fragments.js';
import type { CanonNetworkReadBody } from '../canon/types.js';
import { validateNetworkReadAuthority } from '../canon/network-authority.js';
import type { NetworkRecord } from '../network/types.js';
import { validatePlanActorBindings } from '../narrative/actor-identity.js';
import { assertPlanIdentityTargets, chapterPreparation, validateChapterPreparationPlan } from '../narrative/identity-persistence.js';
import { canInitializeCreativePlan } from '../creation/persistence.js';
import { futurePlanSearchPage } from '../canon/future-plan-search.js';
import { planningProtectionForPrefix } from '../narrative/future-planning-protection.js';

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
function check(value: unknown): asserts value { if (!value) throw new DomainError('INVALID_BACKUP', 'Canonical retrieval history is inconsistent.'); }
const same = (a: unknown, b: unknown) => stable(a) === stable(b);
const safe = (value: unknown, min = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;

/** Verifies historical scopes against immutable snapshot ancestry, never today's head. */
export function validateCanonArchive(db: DatabaseSync, projectId: string): void {
  for (const row of db.prepare('SELECT rowid AS ordinal,* FROM canon_read_scopes WHERE project_id=? ORDER BY rowid').iterate(projectId)) {
    const scope = parse<CanonReadScope>(row.payload);
    exact(scope, ['id', 'projectId', 'jobId', 'operation', 'checkKind', 'chapter', 'canonRevision', 'policyHash', 'planRevision', 'candidateId', 'candidateTextHash', 'contextId', 'seed', 'providedSources', 'inputHash', 'audience', 'basisHash', 'revisionJobId', 'recipeVersion', 'createdAt', 'sealed', 'limits', ...(['canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) ? ['planningRequestHash'] : []), ...(scope.recipeVersion === 'canon-read-v7' ? ['planningAmendment'] : [])]);
    check(scope.id === row.id && scope.projectId === projectId && scope.jobId === row.job_id && scope.createdAt === row.created_at && scope.sealed === false && scope.basisHash === scopeHash(scope));
    check(['canon-read-v1', 'canon-read-v2', 'canon-read-v3', 'canon-read-v4', 'canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) && same(scope.limits, CANON_READ_LIMITS) && ['plan', 'replan', 'draft', 'review', 'revise'].includes(scope.operation));
    if (scope.recipeVersion === 'canon-read-v3') check(scope.operation === 'plan');
    check(scope.operation === 'review' ? ['continuity', 'state', 'style'].includes(scope.checkKind ?? '') : scope.checkKind === null);
    check(safe(scope.chapter, 1) && safe(scope.canonRevision) && /^[a-f0-9]{64}$/u.test(scope.policyHash) && /^[a-f0-9]{64}$/u.test(scope.inputHash));
    check(db.prepare('SELECT 1 FROM policy_versions WHERE project_id=? AND hash=?').get(projectId, scope.policyHash));
    const job = db.prepare('SELECT * FROM jobs WHERE project_id=? AND id=?').get(projectId, scope.jobId); check(job && scope.chapter >= Number(job.start_chapter) && scope.chapter < Number(job.start_chapter) + Number(job.target_chapters));
    const revision = db.prepare('SELECT * FROM revision_jobs WHERE project_id=? AND job_id=?').get(projectId, scope.jobId);
    check(scope.revisionJobId === (revision ? scope.jobId : null));
    const snapshot = db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(projectId, scope.canonRevision); check(snapshot);
    const all = parse<CanonEntry[]>(snapshot.entries), ancestors = canonAncestors(db, projectId, scope.canonRevision);
    // validateContent already proves unique IDs for every snapshot. Keep exact
    // entry equality while avoiding serialization of the whole prefix per seed.
    const entriesById = new Map(all.map(entry => [entry.id, entry]));
    check(ancestors.size === scope.chapter - 1);
    if (revision) {
      const bases = db.prepare('SELECT canon_revision FROM revision_originals WHERE job_id=? AND chapter=? UNION ALL SELECT canon_revision FROM revision_staged WHERE job_id=? AND chapter=?').all(scope.jobId, scope.chapter - 1, scope.jobId, scope.chapter - 1);
      if (scope.chapter === Number(revision.target_chapter)) check(scope.canonRevision === (scope.chapter === 1 ? 0 : Number(bases[0]?.canon_revision)));
      else check(db.prepare('SELECT 1 FROM revision_staged WHERE job_id=? AND chapter=? AND canon_revision=?').get(scope.jobId, scope.chapter - 1, scope.canonRevision));
    }
    if (scope.candidateId !== null) {
      const candidate = parse<Candidate>(db.prepare('SELECT payload FROM candidates WHERE project_id=? AND id=?').get(projectId, scope.candidateId)?.payload);
      check(candidate.jobId === scope.jobId && candidate.chapter === scope.chapter && candidate.baseCanonRevision === scope.canonRevision && candidate.policyHash === scope.policyHash && candidate.textHash === scope.candidateTextHash && ['review', 'revise'].includes(scope.operation));
    } else check(scope.candidateTextHash === null && !['review', 'revise'].includes(scope.operation));
    let plan: NarrativePlan | null = null;
    if (scope.planRevision !== null) { check(safe(scope.planRevision, 1)); plan = parse<NarrativePlan>(db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, scope.planRevision)?.payload); }
    let context: ChapterNarrativeContext | null = null;
    if (scope.contextId !== null) {
      context = parse<ChapterNarrativeContext>(db.prepare('SELECT payload FROM narrative_contexts WHERE project_id=? AND id=?').get(projectId, scope.contextId)?.payload);
      check(context.jobId === scope.jobId && context.chapter === scope.chapter && context.canonRevision === scope.canonRevision && context.policyHash === scope.policyHash && context.planRevision === scope.planRevision && context.ready);
    }
    const expectedAudience = context && ['draft', 'revise'].includes(scope.operation) ? { kind: 'scenes', sceneIds: context.manifest.sceneManifests.map(item => item.sceneId).sort() } : { kind: 'author' };
    check(same(scope.audience, expectedAudience)); const scenes = scopeScenes(db, scope);
    if (['canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion)) {
      check(typeof scope.planningRequestHash === 'string' && /^[a-f0-9]{64}$/u.test(scope.planningRequestHash));
      check(scope.operation === 'plan' && scope.audience.kind === 'author' && scope.contextId === null && !revision
        && !db.prepare('SELECT 1 FROM manuscript_import_jobs WHERE job_id=?').get(scope.jobId));
      check(db.prepare("SELECT 1 FROM creation_jobs WHERE project_id=? AND job_id=? AND mode='required' AND (design_revision IS NOT NULL OR design_ref IS NOT NULL)").get(projectId, scope.jobId));
      if (scope.recipeVersion === 'canon-read-v7') {
        const amendment = scope.planningAmendment; exact(amendment, ['originReceiptId', 'attempt']);
        check(plan && typeof amendment.originReceiptId === 'string' && safe(amendment.attempt, 1) && amendment.attempt <= 2);
        const earlier = Number(db.prepare(`SELECT COUNT(*) n FROM canon_read_scopes WHERE project_id=? AND rowid<?
          AND json_extract(payload,'$.recipeVersion')='canon-read-v7' AND json_extract(payload,'$.planningAmendment.originReceiptId')=?`).get(projectId, row.ordinal!, amendment.originReceiptId)!.n);
        check(amendment.attempt === earlier + 1);
        const origin = db.prepare('SELECT payload FROM planning_coverage_receipts WHERE project_id=? AND id=?').get(projectId, amendment.originReceiptId); check(origin);
        check(parse<import('../narrative/planning-coverage-types.js').PlanningCoverageReceipt>(origin.payload).decision.action === 'needs-replan');
      }
    }
    if (scope.audience.kind === 'scenes') {
      check(context && context.manifest.sceneManifests.every(scene => ['canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion)
        ? scene.version === 'scene-context-v3' : ['scene-context-v1', 'scene-context-v2'].includes(scene.version)));
    }
    if (scope.recipeVersion !== 'canon-read-v1' && scenes.some(scene => scene.timeFrame)) check(scope.seed.length === 0);
    const window = (span: SourceSpan): CanonSourceWindow => {
      exact(span, ['revisionId', 'start', 'end', 'quote']);
      const source = canonicalSource(db, scope, span.revisionId, ancestors), points = [...source.text];
      check(safe(span.start) && safe(span.end, span.start + 1) && span.end <= points.length && points.slice(span.start, span.end).join('') === span.quote);
      return { revisionId: source.id, chapter: source.chapter, textHash: source.textHash, start: span.start, end: span.end, text: span.quote };
    };
    check(Array.isArray(scope.seed) && units(scope.seed) <= MAX_CANON_SEED_UNITS && Array.isArray(scope.providedSources) && units(scope.providedSources) <= 48000);
    validateDelta({ upsert: scope.seed, remove: [] }, span => { window(span); return true; });
    for (const entry of scope.seed) { const archived = entriesById.get(entry.id); check(archived && same(archived, entry) && eligible(entry, scope.audience, scenes, ['canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) ? 'stable-v1' : undefined)); }
    const provided = new Map(scope.seed.map(entry => [entry.id, entry])), windows = [...scope.seed.flatMap(entry => entry.evidence), ...scope.providedSources].map(window);
    const providedAssertions: TemporalInterpretation[] = [], providedPlanNodes: PlanNode[] = [], providedNetworkRecords: NetworkRecord[] = [], networkBodies: CanonNetworkReadBody[] = [];
    if (scope.audience.kind === 'scenes') {
      const compiled = context!.manifest.sceneManifests.flatMap(item => item.selected.flatMap(entry => entry.evidence));
      const recent = [...ancestors].map(id => canonicalSource(db, scope, id, ancestors)).sort((a, b) => b.chapter - a.chapter).slice(0, 2);
      const temporal = scope.recipeVersion !== 'canon-read-v1' && scenes.some(scene => scene.timeFrame);
      for (const span of scope.providedSources) check(compiled.some(item => same(item, span)) || !temporal && recent.some(item => item.id === span.revisionId));
    }
    const reads = db.prepare('SELECT * FROM canon_reads WHERE scope_id=? ORDER BY rowid').all(scope.id); check(reads.length <= scope.limits.maxCalls); let total = 0;
    for (const read of reads) {
      const result = parse<CanonReadPage | CanonSourcePage>(read.result), request = parse<CanonQuery | CanonSourceQuery>(read.query);
      const { resultHash, ...body } = result;
      check(read.project_id === projectId && read.job_id === scope.jobId && result.readId === read.id && result.scopeId === scope.id && result.basisHash === scope.basisHash && read.call_id === request.callId && read.query === stable(request));
      check(resultHash === digest(body) && read.result_hash === resultHash && units(result) === read.result_units && Number(read.result_units) <= scope.limits.maxPageUnits);
      total += Number(read.result_units);
      if (read.kind === 'search') {
        const query = request as CanonQuery, page = result as CanonReadPage;
        validateCanonQuery(query); exact(page, ['readId', 'scopeId', 'basisHash', 'entries', 'skipped', 'incomplete', 'truncated', 'nextCursor', 'resultHash', ...(query.view === 'history' ? ['history'] : query.view === 'plan' ? ['plan'] : query.view === 'plan-edit' ? ['futurePlan'] : query.view === 'network' ? ['network'] : [])]);
        if (scope.recipeVersion === 'canon-read-v1') check(query.view === undefined && query.point === undefined && query.assertionIds === undefined);
        if (query.view === 'plan-edit') {
          check(scope.recipeVersion === 'canon-read-v7' && scope.operation === 'plan' && scope.audience.kind === 'author' && plan);
          const expected = futurePlanSearchPage(scope.id, scope.chapter, plan, planningProtectionForPrefix(db, projectId, scope.canonRevision, plan), query);
          check(same({ entries: page.entries, futurePlan: page.futurePlan, skipped: page.skipped, incomplete: page.incomplete, truncated: page.truncated, nextCursor: page.nextCursor }, expected));
          continue;
        }
        if (query.view === 'plan') {
          check(['canon-read-v3', 'canon-read-v4', 'canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) && scope.operation === 'plan' && scope.audience.kind === 'author');
          const expected = planSearchPage(scope.id, scope.chapter, plan, query, ['canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion));
          check(same({ entries: page.entries, plan: page.plan, skipped: page.skipped, incomplete: page.incomplete, truncated: page.truncated, nextCursor: page.nextCursor }, expected));
          providedPlanNodes.push(...page.plan!.nodes);
          continue;
        }
        if (query.view === 'network') {
          check(['canon-read-v4', 'canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) && ['plan', 'replan', 'review'].includes(scope.operation) && scope.audience.kind === 'author');
          const expected = networkSearchPage(db, scope, query);
          check(same({ entries: page.entries, network: page.network, skipped: page.skipped, incomplete: page.incomplete, truncated: page.truncated, nextCursor: page.nextCursor }, expected));
          networkBodies.push(page.network!);
          for (const item of page.network!.items) {
            providedNetworkRecords.push(item.record);
            if (item.support.interpretation) providedAssertions.push(item.support.interpretation);
            for (const span of networkItemEvidence(item)) windows.push(window(span));
          }
          continue;
        }
        if (query.view === 'history') {
          check(scope.recipeVersion !== 'canon-read-v1');
          const { found, effective } = scopedHistory(new TemporalPersistence(db).load(projectId, scope.canonRevision), all, query, scope.audience, scenes, ['canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) ? 'stable-v1' : undefined);
          const { callId: _call, cursor: _cursor, ...base } = query, queryHash = digest({ scopeId: scope.id, query: base }); let offset = 0;
          if (query.cursor !== undefined) { const cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString()); exact(cursor, ['offset', 'queryHash']); check(cursor.queryHash === queryHash && safe(cursor.offset) && cursor.offset <= found.items.length); offset = cursor.offset; }
          const expected = historyPage(found, effective, offset), truncated = expected.next < found.items.length;
          const incomplete = expected.skipped.length > 0 || expected.history.unannotatedLegacyCount > 0 || expected.history.unresolvedCount > 0;
          check(same(page.entries, []) && same(page.history, expected.history) && same(page.skipped, expected.skipped) && page.incomplete === incomplete && page.truncated === truncated &&
            page.nextCursor === (truncated ? Buffer.from(JSON.stringify({ queryHash, offset: expected.next })).toString('base64url') : null));
          for (const item of page.history!.items) { providedAssertions.push(item.interpretation); for (const span of assertionEvidence(item.interpretation)) windows.push(window(span)); }
          continue;
        }
        let selectedScenes = scenes;
        if (query.sceneId) { check(scope.audience.kind === 'scenes' && scope.audience.sceneIds.includes(query.sceneId)); selectedScenes = scenes.filter(scene => scene.id === query.sceneId); }
        if (scope.recipeVersion !== 'canon-read-v1') check(!selectedScenes.some(scene => scene.timeFrame));
        const found = searchCanon(all.filter(entry => eligible(entry, scope.audience, selectedScenes, ['canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) ? 'stable-v1' : undefined)), query), { callId: _call, cursor: _cursor, ...base } = query, queryHash = digest({ scopeId: scope.id, query: base });
        let offset = 0;
        if (query.cursor) { const cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString()) as { offset: number; queryHash: string }; exact(cursor, ['offset', 'queryHash']); check(cursor.queryHash === queryHash && safe(cursor.offset) && cursor.offset <= found.length); offset = cursor.offset; }
        const expected = canonPage(found, offset, query.limit ?? 8), truncated = expected.next < found.length;
        check(same(page.entries, expected.entries) && same(page.skipped, expected.skipped) && page.incomplete === (expected.skipped.length > 0) && page.truncated === truncated && page.nextCursor === (truncated ? Buffer.from(JSON.stringify({ queryHash, offset: expected.next })).toString('base64url') : null));
        for (const entry of page.entries) { provided.set(entry.id, entry); for (const span of entry.evidence) windows.push(window(span)); }
      } else {
        const query = request as CanonSourceQuery, page = result as CanonSourcePage;
        validateCanonSourceQuery(query); exact(page, ['readId', 'scopeId', 'basisHash', 'revisionId', 'chapter', 'textHash', 'start', 'end', 'text', 'resultHash']);
        const source = canonicalSource(db, scope, query.revisionId, ancestors);
        check(safe(query.start) && safe(query.limit, 1) && query.limit <= scope.limits.maxSourceUnits && query.start < [...source.text].length);
        const end = Math.min([...source.text].length, query.start + query.limit), span = { revisionId: query.revisionId, start: query.start, end, quote: [...source.text].slice(query.start, end).join('') };
        check(page.revisionId === source.id && page.chapter === source.chapter && page.textHash === source.textHash && page.start === span.start && page.end === span.end && page.text === span.quote);
        if (scope.audience.kind === 'scenes') check(spanInWindows(span, windows)); windows.push(window(span));
      }
    }
    check(total <= scope.limits.maxTotalUnits);
    // Only after every receipt was independently reopened against the frozen
    // ancestry may complete fragments contribute record/support authority.
    for (const item of completeNetworkFragments(networkBodies)) {
      providedNetworkRecords.push(item.record);
      if (item.support.interpretation) providedAssertions.push(item.support.interpretation);
      for (const span of networkItemEvidence(item)) windows.push(window(span));
    }
    const candidateBinding = db.prepare('SELECT candidate_id FROM canon_candidate_reads WHERE scope_id=?').get(scope.id), reportBinding = db.prepare('SELECT report_id FROM canon_report_reads WHERE scope_id=?').get(scope.id), planBinding = db.prepare('SELECT plan_revision FROM canon_plan_reads WHERE scope_id=?').get(scope.id);
    const coverage = db.prepare('SELECT source_plan_revision,result_plan_revision,payload FROM planning_coverage_receipts WHERE scope_id=? AND project_id=?').get(scope.id, projectId);
    if (['canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) && row.sealed) check(coverage);
    if (coverage) {
      const receipt = parse<import('../narrative/planning-coverage-types.js').PlanningCoverageReceipt>(coverage.payload);
      check(scope.recipeVersion === (receipt.version === 2 ? 'canon-read-v7' : 'canon-read-v6') && scope.operation === 'plan' && receipt.basis.planRevision === scope.planRevision);
      check((receipt.version === 2 ? coverage.result_plan_revision !== coverage.source_plan_revision : receipt.decision.action === 'extend')
        ? !!planBinding && planBinding.plan_revision === coverage.result_plan_revision : !planBinding && coverage.result_plan_revision === coverage.source_plan_revision);
    }
    check(Number(!!candidateBinding) + Number(!!reportBinding) + Number(!!planBinding) + Number(!!coverage && !planBinding) === Number(row.sealed));
    if (candidateBinding) {
      const c = parse<Candidate>(db.prepare('SELECT payload FROM candidates WHERE id=? AND project_id=?').get(candidateBinding.candidate_id!, projectId)?.payload);
      check(['draft', 'revise'].includes(scope.operation) && c.jobId === scope.jobId && c.chapter === scope.chapter && c.baseCanonRevision === scope.canonRevision && c.policyHash === scope.policyHash && c.parentId === scope.candidateId);
      const linkedContext = db.prepare('SELECT context_id FROM candidate_contexts WHERE candidate_id=?').get(c.id)?.context_id ?? null;
      check(linkedContext === scope.contextId);
    }
    if (reportBinding) {
      const report = parse<CheckReport>(db.prepare('SELECT payload FROM reports WHERE id=? AND project_id=?').get(reportBinding.report_id!, projectId)?.payload), c = parse<Candidate>(db.prepare('SELECT payload FROM candidates WHERE id=?').get(scope.candidateId!)?.payload);
      check(scope.operation === 'review' && report.candidateId === scope.candidateId && report.kind === scope.checkKind && report.baseCanonRevision === scope.canonRevision && report.policyHash === scope.policyHash && report.textHash === scope.candidateTextHash);
      validateReport(report, span => spanInWindows(span, span.revisionId === c.id ? [{ revisionId: c.id, chapter: c.chapter, textHash: c.textHash, start: 0, end: [...c.text].length, text: c.text }] : windows));
      if (['canon-read-v4', 'canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) && report.kind === 'state' && report.status === 'pass') check(report.proposedDelta && 'version' in report.proposedDelta && report.proposedDelta.version === 3);
      // Apply actual-read authority to every bound v3 report. Changing a recipe
      // label cannot turn an omitted record or target into model-provided input.
      if (report.proposedDelta) validateNetworkReadAuthority(report.proposedDelta, providedNetworkRecords, providedAssertions);
    }
    if (planBinding) {
      check(['plan', 'replan'].includes(scope.operation)); const next = parse<NarrativePlan>(db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, planBinding.plan_revision!)?.payload);
      check(next.createdAgainstCanonRevision === scope.canonRevision && next.revision > (scope.planRevision ?? 0));
      // Historical legacy jobs could declare a null run-plan scope while saving
      // against the active plan. Only their recorded activation may supply that
      // missing basis; v3/v4 must carry their exact basis in the scope itself.
      if (scope.operation === 'plan' && ['canon-read-v1', 'canon-read-v2'].includes(scope.recipeVersion) && plan === null) {
        const events = db.prepare(`SELECT data FROM events WHERE project_id=? AND job_id=? AND type IN ('plan.activated','plan.staged')
          AND json_extract(data,'$.revision')=? AND json_type(data,'$.previousRevision') IS NOT NULL`).all(projectId, scope.jobId, next.revision);
        if (events.length) {
          check(events.length === 1); const event = parse<{ planId: unknown; previousRevision: unknown }>(events[0]!.data);
          check(event.planId === next.id && safe(event.previousRevision, 1) && event.previousRevision < next.revision);
          const prior = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, event.previousRevision); check(prior);
          plan = parse<NarrativePlan>(prior.payload); check(plan.id === next.id);
        }
      }
      // The scope's editable JSON is not sufficient proof of an empty/older
      // basis. Rebuild its minimum adopted plan from this exact canon ancestry,
      // never from a global maximum that could include another revision branch.
      const adopted = thisPlanAncestors(db, projectId, ancestors);
      if (revision?.expected_plan_revision !== null && revision?.expected_plan_revision !== undefined) {
        const official = parse<NarrativePlan>(db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, revision.expected_plan_revision!)?.payload);
        adopted.push({ planId: official.id, revision: official.revision });
      }
      for (const basis of adopted) check(plan && plan.id === basis.planId && plan.revision >= basis.revision);
      if (plan) check(next.id === plan.id);
      // v7 cannot use the legacy append/replan authority. Its whole local patch,
      // source reads and protected prefix are independently replayed after this
      // scope/read validation by validatePlanningCoverageArchive.
      if (scope.recipeVersion === 'canon-read-v7') { check(coverage && plan); continue; }
      // A new approved opening design can replace an entirely unused C0 legacy
      // plan. Retain the exact old scope/CAS, but authorize every new actor and
      // dependency as a fresh plan instead of inheriting an unread old slot.
      const authorityPlan = canInitializeCreativePlan(db, scope, plan) ? null : plan;
      // Every recipe used the same two-chapter planning seed. A mutable recipe
      // label must not erase that append boundary; only v3/v4 can add read nodes.
      if (scope.operation === 'plan') validatePlanReadAppend(authorityPlan, next, scope.chapter, providedPlanNodes, { allowLegacySeedParents: ['canon-read-v1', 'canon-read-v2'].includes(scope.recipeVersion) });
      if (scope.operation === 'replan' && !revision) {
        check(plan && scope.audience.kind === 'author' && scope.candidateId === null && !db.prepare('SELECT 1 FROM manuscript_import_jobs WHERE job_id=?').get(scope.jobId));
        let changed: Set<string>;
        if (['canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion)) {
          const preparation = chapterPreparation(db, projectId, scope.jobId, scope.chapter, scope.canonRevision, plan);
          changed = new Set(validateChapterPreparationPlan(plan, next, preparation));
        } else {
          check(new TemporalPersistence(db).load(projectId, scope.canonRevision).assertions.length);
          changed = new Set(validateTemporalChapterPlan(plan, next, scope.chapter));
        }
        // A future scene can be a causal prerequisite of an earlier narrated chapter.
        // Reconstruct those actual prefix reads, instead of trusting a mutable stale flag.
        for (const row of db.prepare(`SELECT nc.payload FROM narrative_contexts nc JOIN candidate_contexts cc ON cc.context_id=nc.id
          WHERE nc.project_id=? AND cc.candidate_id IN (SELECT value FROM json_each(?))`).iterate(projectId, JSON.stringify([...ancestors]))) {
          const earlier = parse<ChapterNarrativeContext>(row.payload);
          check(earlier.planId !== plan.id || earlier.manifest.sceneManifests.every(scene => scene.planReads.every(read => !changed.has(read.id))));
        }
      }
      const old = new Set(authorityPlan?.nodes.map(node => node.id) ?? []), chapter = next.nodes.find(node => node.kind === 'chapter' && node.chapter === scope.chapter);
      const identityScenes = next.nodes.filter((node): node is ScenePlan => node.kind === 'scene' && (scope.operation === 'replan' ? node.parentId === chapter?.id : !old.has(node.id)));
      const checkedScenes = ['canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) ? identityScenes : identityScenes.map(scene => ({ ...scene, actors: scene.actors.filter(actor => actor.identity) }));
      validatePlanActorBindings(authorityPlan, { nodes: checkedScenes }, providedNetworkRecords, checkedScenes.map(scene => scene.id));
      assertPlanIdentityTargets(db, projectId, scope.canonRevision, identityScenes);
      for (const node of identityScenes) {
        check(node.requiredMemoryIds.every(id => provided.has(id)));
        check((node.requiredAssertions ?? []).every(target => providedAssertions.some(item => item.status === 'asserted' && item.assertionId === target.assertionId && item.interpretationVersion === target.interpretationVersion && item.interpretationHash === target.interpretationHash)));
      }
    }
  }
  for (const table of ['canon_candidate_reads', 'canon_report_reads', 'canon_plan_reads', 'canon_reads']) check(!db.prepare(`SELECT 1 FROM ${table} b JOIN canon_read_scopes s ON s.id=b.scope_id WHERE b.project_id=? AND s.project_id<>b.project_id`).get(projectId));
}

function thisPlanAncestors(db: DatabaseSync, projectId: string, ancestors: Set<string>): { planId: string; revision: number }[] {
  return db.prepare(`SELECT p.plan_id,MAX(c.plan_revision) AS revision FROM candidate_contexts b
    JOIN narrative_contexts c ON c.id=b.context_id JOIN narrative_plans p ON p.project_id=c.project_id AND p.revision=c.plan_revision
    WHERE c.project_id=? AND b.candidate_id IN (SELECT value FROM json_each(?)) GROUP BY p.plan_id`)
    .all(projectId, JSON.stringify([...ancestors])).map(row => ({ planId: String(row.plan_id), revision: Number(row.revision) }));
}
