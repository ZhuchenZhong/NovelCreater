import { DomainError, hashText } from '../core/domain.js';
import type { Candidate, CanonEntry } from '../core/types.js';
import type { NarrativeMemory, NarrativePlan } from '../narrative/types.js';
import type { ChapterNarrativeContext } from '../narrative/persistence-types.js';
import { contextDependencies, hashNarrativeValue, narrativeDependencyId, selectScenePlan } from '../narrative/planning.js';
import { persistentMemoryNodeId, persistentPlanNodeId } from '../narrative/persistence.js';
import { compileTemporalSceneContext, temporalContextBasisHash, temporalMemoryId, temporalTarget } from '../narrative/temporal-context.js';
import { TemporalPersistence } from '../temporal/persistence.js';
import { assertionEvidence } from '../canon/history.js';
import { canonAncestors } from '../canon/persistence.js';
import { temporalRelation } from '../temporal/domain.js';
import type { DatabaseSync } from 'node:sqlite';
import { StageLookup } from './stage-rows.js';
import { compileSceneContext } from '../narrative/context.js';
import { sceneActorBindings, sceneHolders } from '../narrative/actor-identity.js';
import { chapterPreparation, validateUnscopedActorBindings } from '../narrative/identity-persistence.js';
import { creationWriterContract } from '../creation/persistence.js';
import { loadCreativeDesign } from '../creation/design-storage.js';
import { writerProjection } from '../creation/domain.js';
import { creationArchiveProject } from './validate-creation.js';
import { loadMaterialApplicationAdoption } from '../creation/material-application-adoption.js';
import { loadStructureRevisionWriter } from '../narrative/structure-revision-persistence.js';

type Row = Record<string, string | number | null>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
function check(condition: unknown): asserts condition { if (!condition) throw new DomainError('INVALID_BACKUP', 'Narrative references or derived indexes are inconsistent.'); }
const equal = (a: unknown, b: unknown) => hashNarrativeValue(a) === hashNarrativeValue(b);

/** Rebuild the derived memory/dependency projection from immutable content and compare it.
 * Keeping this deterministic verifier independent of the writable live store also makes
 * stale/retired context history checkable without temporarily activating old plans.
 */
export function validateNarrativeArchive(rows: Record<string, Row[]>, projectId: string, db: DatabaseSync): void {
  const creativeProject = creationArchiveProject(db, projectId);
  const candidates = new StageLookup<string, Candidate>(id => {
    const row = db.prepare('SELECT payload FROM candidates WHERE id=? AND project_id=?').get(id, projectId);
    return row ? parse<Candidate>(row.payload) : undefined;
  }, 8);
  const snapshots = new StageLookup<number, CanonEntry[]>(revision => {
    const row = db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(projectId, revision);
    return row ? parse<CanonEntry[]>(row.entries) : undefined;
  }, 2);
  const plans = new StageLookup<number, NarrativePlan>(revision => {
    const row = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, revision);
    return row ? parse<NarrativePlan>(row.payload) : undefined;
  }, 2);
  const structureWriters = new StageLookup<string, NonNullable<ReturnType<typeof loadStructureRevisionWriter>>>(jobId =>
    loadStructureRevisionWriter(db, projectId, jobId) ?? undefined, 2);
  const acceptedIds = new Set(rows.chapter_versions!.map(row => String(row.candidate_id)));
  // Unscoped legacy saves never introduced entity bindings. Inheritance must
  // follow the recorded previous plan, not another branch's global maximum.
  for (const row of db.prepare(`SELECT p.payload FROM narrative_plans p LEFT JOIN canon_plan_reads b
    ON b.project_id=p.project_id AND b.plan_revision=p.revision
    WHERE p.project_id=? AND b.scope_id IS NULL ORDER BY p.revision`).iterate(projectId)) {
    const plan = parse<NarrativePlan>(row.payload);
    if (!plan.nodes.some(node => node.kind === 'scene' && node.actors.some(actor => actor.identity?.kind === 'entity'))) continue;
    if (plan.structureRevision) {
      const writerRows = db.prepare(`SELECT job_id FROM structure_revision_writers WHERE project_id=?
        AND preparation_id=? AND json_extract(initial_plan_ref,'$.revision')=?`).all(projectId, plan.structureRevision.preparationId, plan.revision);
      if (writerRows.length) {
        check(writerRows.length === 1);
        const writer = structureWriters.get(String(writerRows[0]!.job_id));
        check(writer && writer.binding.initialPlanRef.id === plan.id && writer.binding.initialPlanRef.hash === hashNarrativeValue(plan)
          && writer.binding.manifestHash === plan.structureRevision.manifestHash);
        // A private writer's initial plan exists before publication. The
        // immutable writer binding and structural replay prove this exact
        // plan; inherited origin markers still follow ordinary validation.
        continue;
      }
      const publications = db.prepare(`SELECT payload FROM structure_revision_publications WHERE project_id=?
        AND preparation_id=? AND json_extract(payload,'$.planRef.revision')=?`).all(projectId, plan.structureRevision.preparationId, plan.revision);
      if (publications.length) {
        check(publications.length === 1);
        const publication = parse<import('../narrative/structure-revision-persistence-types.js').StructureRevisionPublication>(publications[0]!.payload);
        check(publication.planRef.id === plan.id && publication.planRef.hash === hashNarrativeValue(plan)
          && publication.manifestHash === plan.structureRevision.manifestHash);
        // Full structural replay above proved this exact initial plan from its
        // frozen originals, host read pages and protected prefix. An inherited
        // origin label alone does not exempt later plans from ordinary checks.
        continue;
      }
    }
    const adopted = db.prepare(`SELECT application_id FROM material_application_adoptions WHERE project_id=?
      AND json_extract(payload,'$.initialPlan.revision')=?`).all(projectId, plan.revision);
    if (adopted.length) {
      check(adopted.length === 1);
      const record = loadMaterialApplicationAdoption(db, projectId, String(adopted[0]!.application_id));
      check(record && record.adoption.initialPlan.id === plan.id && record.adoption.initialPlan.hash === hashNarrativeValue(plan));
      // The earlier full adoption replay proves the exact planner draft and
      // its source reads, including every added entity binding. A staged
      // material plan is not a legacy unscoped save or a synthetic plan event.
      continue;
    }
    const events = db.prepare(`SELECT data FROM events WHERE project_id=? AND type IN ('plan.created','plan.activated','plan.staged')
      AND json_extract(data,'$.revision')=?`).all(projectId, plan.revision);
    check(events.length === 1);
    const event = parse<{ planId: unknown; previousRevision?: unknown }>(events[0]!.data);
    check(event.planId === plan.id);
    let previous: NarrativePlan | null = null;
    if (event.previousRevision !== undefined) {
      check(Number.isSafeInteger(event.previousRevision) && Number(event.previousRevision) > 0 && Number(event.previousRevision) < plan.revision);
      previous = plans.get(Number(event.previousRevision)) ?? null; check(previous && previous.id === plan.id);
    }
    validateUnscopedActorBindings(previous, plan);
  }
  const temporalStates = new StageLookup<number, ReturnType<TemporalPersistence['load']>>(revision => new TemporalPersistence(db).load(projectId, revision), 2);
  const project = rows.projects![0]!;
  const memory = (entry: CanonEntry): NarrativeMemory => ({ entry,
    availableFromChapter: Math.max(1, ...entry.evidence.map(span => candidates.get(span.revisionId)!.chapter)),
    entityIds: [...new Set([entry.subject, ...(entry.holder ? [entry.holder] : [])])].filter(value => !/[\s\u0000-\u001f\u007f]/u.test(value)), dependsOn: [] });
  const expectedMemory = snapshots.get(Number(project.canon_revision))!.map(entry => memory(entry));
  check(rows.narrative_memory!.length === expectedMemory.length);
  for (const row of rows.narrative_memory!) check(expectedMemory.some(item => item.entry.id === row.entry_id && equal(item, parse(row.payload))));
  for (const row of rows.narrative_jobs!) {
    const plan = row.plan_revision === null ? null : plans.get(Number(row.plan_revision));
    check(row.plan_revision === null ? row.plan_id === null : plan?.id === row.plan_id);
    check(row.mode === 'required' || row.mode === 'legacy' || row.mode === 'source');
  }
  for (const row of rows.narrative_chapter_replans!) {
    const plan = plans.get(Number(row.plan_revision)), revision = rows.revision_jobs!.find(item => item.job_id === row.job_id);
    check(plan && revision && plan.nodes.some(node => node.kind === 'chapter' && node.chapter === row.chapter) && snapshots.has(Number(row.canon_revision)));
  }
  const nodes = new Map<string, string>(), edges = new Set<string>();
  const node = (id: string, kind: string) => { if (!nodes.has(id)) nodes.set(id, kind); };
  const edge = (from: string, to: string) => edges.add(JSON.stringify([from, to]));
  for (const row of rows.narrative_contexts!) {
    const context = parse<ChapterNarrativeContext>(row.payload), plan = plans.get(context.planRevision);
    check(plan && plan.id === context.planId && context.manifest.version === 'chapter-context-v1' && Array.isArray(context.manifest.sceneManifests));
    check(equal(plan.creationRef ?? null, context.manifest.creationRef ?? null));
    const design = context.manifest.creationRef ? loadCreativeDesign(db, creativeProject, context.manifest.creationRef, context.jobId) : null;
    const revision = rows.revision_jobs!.find(item => item.job_id === context.jobId), scope = context.manifest.revisionScope;
    if (revision) {
      check(scope && scope.scopeId === context.jobId && scope.kind === 'revision' && scope.targetChapter === revision.target_chapter && scope.originalChapterCount === revision.original_chapter_count && scope.officialCanonRevision === revision.expected_canon_revision && scope.officialPlanRevision === revision.expected_plan_revision && scope.workingCanonRevision === context.canonRevision && scope.planRevision === context.planRevision);
      const writer = structureWriters.get(context.jobId);
      const structure = writer ? { preparationId: writer.binding.preparationId, manifestHash: writer.binding.manifestHash,
        finalChapterCount: writer.manifest.finalChapterCount, initialPlanRevision: writer.binding.initialPlanRef.revision } : undefined;
      check(structure ? equal(scope.structure, structure) : scope.structure === undefined);
    }
    else check(scope === undefined);
    const packageText = context.text === null ? null : parse<Record<string, unknown>>(context.text);
    if (packageText) check(packageText.version === 'chapter-context-v1' && packageText.projectId === projectId && packageText.chapter === context.chapter && packageText.planId === context.planId && packageText.planRevision === context.planRevision && packageText.canonRevision === context.canonRevision && equal(packageText.revisionScope ?? null, scope ?? null) && Array.isArray(packageText.scenes) && packageText.scenes.length === context.manifest.sceneManifests.length);
    if (packageText) check(equal(packageText.creationRef ?? null, design?.ref ?? null)
      && equal(packageText.writerGuidance ?? null, design ? writerProjection(design.materials, design.ref.inputHash) : null));
    const stableIdentity = context.manifest.sceneManifests.some(scene => scene.version === 'scene-context-v3');
    if (stableIdentity) {
      check(context.manifest.sceneManifests.every(scene => scene.version === 'scene-context-v3'));
      const preparation = chapterPreparation(db, projectId, context.jobId, context.chapter, context.canonRevision, plan);
      check(preparation.ready);
    }
    if (packageText) check(packageText.actorIdentityMode === (stableIdentity ? 'stable-v1' : undefined));
    const budget = context.manifest.budget;
    check(budget.meterId === 'unicode-code-points-v1' && budget.unit === 'unicode-code-points' && Number.isSafeInteger(budget.maxUnits) && budget.maxUnits > 0 && Number.isSafeInteger(budget.reservedUnits) && budget.reservedUnits >= 0 && budget.reservedUnits < budget.maxUnits && budget.usedUnits === (context.text === null ? 0 : [...context.text].length) && budget.usedUnits + budget.reservedUnits <= budget.maxUnits);
    const contextId = `narrative:context:${context.id}`; node(contextId, 'context');
    for (const [index, manifest] of context.manifest.sceneManifests.entries()) {
      check(['scene-context-v1', 'scene-context-v2', 'scene-context-v3'].includes(manifest.version) && manifest.projectId === projectId && manifest.planId === plan.id && manifest.planRevision === plan.revision && manifest.canonRevision === context.canonRevision && manifest.chapter === context.chapter && equal(manifest.revisionScope ?? null, scope ?? null));
      const selected = selectScenePlan(plan, manifest.sceneId, projectId);
      check(selected.chapter === context.chapter);
      // Historical compilers predate actor identities. Recompiling a modern
      // plan with a mutable legacy recipe would expose its author-only targets.
      if (manifest.version !== 'scene-context-v3') check(selected.readNodes.every(node => node.kind !== 'scene'
        || node.actors.every(actor => actor.identity === undefined)));
      check(equal(manifest.planReads, selected.readNodes.map(node => ({ id: node.id, hash: hashNarrativeValue({ node, inboundLinks: selected.links.filter(link => link.to === node.id) }) }))));
      check(equal(manifest.planDependencies, [...selected.readNodes.filter(node => node.parentId !== null).map(node => ({ from: node.parentId!, to: node.id })), ...selected.links.map(link => ({ from: link.from, to: link.to }))]));
      const expectedSources = new Map<string, string>();
      const identityMode = manifest.version === 'scene-context-v3' ? 'stable-v1' : undefined;
      if (identityMode) check(equal(manifest.actorBindings, sceneActorBindings(selected.scene)));
      else check(manifest.actorBindings === undefined);
      const temporal = manifest.version === 'scene-context-v2' || (identityMode && selected.scene.timeFrame) ? temporalStates.get(context.canonRevision)! : undefined;
      const ancestors = temporal || identityMode ? canonAncestors(db, projectId, context.canonRevision) : undefined;
      if (temporal) {
        check(selected.scene.timeFrame && equal(manifest.point, { frame: selected.scene.timeFrame, at: selected.scene.storyTime })
          && manifest.temporalBasisHash === temporalContextBasisHash(temporal));
        const summary = manifest.omissionSummary;
        check(summary && Number.isSafeInteger(summary.total) && summary.total >= 0 && manifest.omitted.length === Math.min(summary.total, 128)
          && summary.detailsTruncated === (summary.total > 128) && summary.counts && typeof summary.counts === 'object'
          && Object.values(summary.counts).every(count => Number.isSafeInteger(count) && count > 0)
          && Object.values(summary.counts).reduce((sum, count) => sum + count, 0) === summary.total);
      } else check(!selected.scene.timeFrame && manifest.point === undefined && manifest.temporalBasisHash === undefined && manifest.omissionSummary === undefined);
      const readIds = new Set<string>();
      for (const read of manifest.selected) {
        check(!readIds.has(read.id)); readIds.add(read.id);
        let entry: CanonEntry;
        if (temporal) {
          const item = temporal.assertions.find(item => item.assertionId === read.assertion?.assertionId); check(item);
          check(item.status === 'asserted' && equal(read.assertion, temporalTarget(item)) && read.id === temporalMemoryId(item)
            && read.entryId === item.content.entry.id && read.layer === item.content.entry.layer
            && read.entryHash === hashNarrativeValue(item) && equal(read.evidence, assertionEvidence(item))
            && equal(read.dependsOn, []) && temporalRelation(item.content.time, manifest.point!) === 'match');
          entry = item.content.entry;
        } else {
          const found = snapshots.get(context.canonRevision)!.find(item => item.id === read.id); check(found); entry = found;
          const item = memory(entry); check(read.assertion === undefined && read.entryId === undefined && read.layer === entry.layer && equal(read.evidence, entry.evidence) && equal(read.dependsOn, item.dependsOn) && read.entryHash === hashNarrativeValue(item) && item.availableFromChapter < context.chapter);
        }
        if (entry.layer === 'knowledge' || entry.layer === 'belief') check(sceneHolders(selected.scene, identityMode).has(entry.holder!));
        for (const span of read.evidence) { const source = candidates.get(span.revisionId); check(source && (ancestors ?? acceptedIds).has(source.id) && source.chapter < context.chapter && [...source.text].slice(span.start, span.end).join('') === span.quote); expectedSources.set(source.id, source.textHash); }
      }
      check(equal(manifest.sourceReads, [...expectedSources].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([revisionId, hash]) => ({ revisionId, hash }))));
      if (packageText) check(manifest.textHash === hashText(JSON.stringify((packageText.scenes as unknown[])[index])));
      if ((temporal || identityMode) && packageText) {
        const sceneText = (packageText.scenes as Record<string, unknown>[])[index]!;
        // Persisted chapter compilation has no ad-hoc query or stale-ID inputs. The
        // examined count reproduces its effective optional cap without trusting prose.
        const rebuilt = (identityMode ? compileSceneContext : compileTemporalSceneContext)({ projectId, plan, sceneId: selected.scene.id,
          memory: { projectId, canonRevision: context.canonRevision, items: snapshots.get(context.canonRevision)!.map(memory) },
          ...(identityMode ? { actorIdentityMode: identityMode } : {}), temporal, contract: creationWriterContract(creativeProject, design),
          budget: { maxUnits: manifest.budget.maxUnits, reservedUnits: manifest.budget.reservedUnits, maxOptionalCandidates: manifest.budget.optionalCandidatesExamined },
          ...(scope ? { revisionScope: scope } : {}),
          resolveSource: revisionId => {
            const source = candidates.get(revisionId);
            return source && ancestors!.has(revisionId) ? { projectId, revisionId, chapter: source.chapter, accepted: true, text: source.text,
              ...(scope ? { scopeId: scope.scopeId } : {}) } : undefined;
          } });
        check(rebuilt.ready && rebuilt.text === JSON.stringify(sceneText) && equal(rebuilt.manifest, manifest));
      }
      if (!context.ready) continue;
      const graph = contextDependencies(manifest, { id: contextId, projectId, kind: 'plan' });
      const remap = new Map([...manifest.planReads.map(read => [narrativeDependencyId('plan', read.id, plan.id), persistentPlanNodeId(plan.id, plan.revision, read.id)] as const), ...manifest.selected.map(read => [narrativeDependencyId('memory', read.id), persistentMemoryNodeId(read.id, read.entryHash)] as const)]);
      for (const item of graph.nodes) node(remap.get(item.id) ?? item.id, item.id === contextId ? 'context' : item.kind);
      for (const read of manifest.planReads) { const selector = narrativeDependencyId('plan', read.id, plan.id); node(selector, 'plan-selector'); edge(selector, persistentPlanNodeId(plan.id, plan.revision, read.id)); }
      for (const read of manifest.selected) { const selector = narrativeDependencyId('memory', read.id); node(selector, 'state-selector'); edge(selector, persistentMemoryNodeId(read.id, read.entryHash)); }
      for (const item of graph.edges) edge(remap.get(item.from) ?? item.from, remap.get(item.to) ?? item.to);
    }
  }
  for (const row of rows.candidate_contexts!) { const id = `narrative:candidate:${row.candidate_id}`; node(id, 'candidate'); edge(`narrative:context:${row.context_id}`, id); }
  for (const row of rows.chapter_versions!) { const id = `narrative:candidate:${row.candidate_id}`, sourceId = narrativeDependencyId('source', String(row.candidate_id)); node(id, 'candidate'); node(sourceId, 'chapter'); edge(id, sourceId); }
  check(rows.narrative_dependency_nodes!.length === nodes.size && rows.narrative_dependency_nodes!.every(row => nodes.get(String(row.id)) === row.kind));
  check(rows.narrative_dependency_edges!.length === edges.size && rows.narrative_dependency_edges!.every(row => edges.has(JSON.stringify([row.from_id, row.to_id]))));
}
