import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText, validateDelta, validateDeltaTargets } from '../core/domain.js';
import type { CanonDelta, CanonEntry, Project, SourceSpan } from '../core/types.js';
import type { ApprovedCreationDesign } from '../creation/types.js';
import { designFromState, loadCreationState, replayCreationHistory } from '../creation/persistence.js';
import { isUpdatedCreationDesignRef } from '../creation/design-ref.js';
import { loadMaterialUpdateDesignEvidence } from '../creation/material-update-design.js';
import type { CreationTransition } from '../creation/persistence.js';
import { storedMaterialText, storedMaterialVersion } from '../materials/persistence.js';
import { isImageFormat } from '../materials/image-material.js';
import type { MaterialVersionRef } from '../materials/types.js';
import { applyNetworkDelta, applyNetworkEffect, isStoryStateDelta, normalizeStoryState } from '../network/domain.js';
import type { NetworkState } from '../network/types.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { applyTemporalDelta, applyTemporalEffect, isTemporalDelta } from '../temporal/domain.js';
import type { StateDelta, TemporalState } from '../temporal/types.js';
import { buildClosureInventory } from './inventory.js';
import type { ClosureInventory, ClosureInventoryChapter, ClosureInventoryHistory, ClosureInventoryInput, ClosureInventoryIntent, ClosureInventorySource } from './inventory-types.js';

const CODE = 'CLOSURE_INVENTORY_SOURCE_MISMATCH';
function need(value: unknown, message: string): asserts value { if (!value) throw new DomainError(CODE, message); }
const safe = (value: unknown, minimum = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
const same = (a: unknown, b: unknown): boolean => hashNarrativeValue(a) === hashNarrativeValue(b);
const parse = (value: unknown): unknown => { need(typeof value === 'string', 'A historical JSON source is missing.'); return JSON.parse(value); };
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

/** Capture only the current official ancestry, replay each original accepted
 * delta, and require exact equality with every derived history row. Deleting an
 * entire identity from an index therefore cannot silently shrink the inventory.
 * The caller owns one synchronous SQLite read transaction for the whole call.
 * No lifecycle, paid work, write transaction, or literary verdict is created.
 */
export function buildStoredClosureInventory(db: DatabaseSync, intent: ClosureInventoryIntent, design: ApprovedCreationDesign | null): ClosureInventory {
  return storedInventory(db, intent, design);
}
/** Rebuild an exact previously published ancestry; source identities still come
 * from chapter history, never from an archive's claimed inventory or branches. */
export function buildHistoricalClosureInventory(db: DatabaseSync, intent: ClosureInventoryIntent, design: ApprovedCreationDesign | null,
  canonRevision: number, chapterCount: number): ClosureInventory {
  need(safe(canonRevision, 1) && safe(chapterCount, 1), 'A historical published prefix is required.');
  return storedInventory(db, intent, design, { canonRevision, chapterCount });
}
/** An explicitly empty original ancestry has no prose or fulfilled promises.
 * This reopens its real initial canon even if the novel later acquired chapters;
 * it does not manufacture a reading manifest or review completion. */
export function buildHistoricalEmptyClosureInventory(db: DatabaseSync, intent: ClosureInventoryIntent, design: ApprovedCreationDesign): ClosureInventory {
  return storedInventory(db, intent, design, { canonRevision: 0, chapterCount: 0 });
}
function storedInventory(db: DatabaseSync, intent: ClosureInventoryIntent, design: ApprovedCreationDesign | null,
  fixed?: { canonRevision: number; chapterCount: number }): ClosureInventory {
  if (!db.isTransaction) throw new DomainError('CLOSURE_INVENTORY_TRANSACTION_REQUIRED', 'Inventory capture requires a single caller-owned read transaction.');
  try {
    need(intent && typeof intent.projectId === 'string', 'A fixed project intent is required.');
    const projectId = intent.projectId;
    const project = db.prepare('SELECT id,title,genres,brief,canon_revision,chapter_count,policy,policy_hash FROM projects WHERE id=?').get(projectId);
    need(project && safe(project.canon_revision) && safe(project.chapter_count), 'The current official project is missing.');
    need(project.title === intent.title && project.brief === intent.brief && same(parse(project.genres), intent.genres), 'The author intent does not match the fixed project snapshot.');
    if (fixed) { project.canon_revision = fixed.canonRevision; project.chapter_count = fixed.chapterCount; }
    let materialIntake: ClosureInventoryInput['materialIntake'];
    if (design) {
      const current: Project = { id: projectId, title: String(project.title), brief: String(project.brief), genres: parse(project.genres) as string[],
        canonRevision: project.canon_revision, acceptedChapterCount: project.chapter_count, policy: parse(project.policy) as Project['policy'], policyHash: String(project.policy_hash) };
      // This rechecks exact frozen source versions, intake admission, complete
      // text reads and image wire delivery. A material hash alone is not proof
      // that the historical model actually received its original contents.
      if (isUpdatedCreationDesignRef(design.ref)) {
        // Candidate history proves the exact source reads and paid submissions;
        // this read-only path does not grant activation or select a current head.
        const evidence = loadMaterialUpdateDesignEvidence(db, current, design.ref);
        need(same(evidence.design, design), 'The supplied updated design differs from its actual adopted task history.');
        materialIntake = evidence.intake;
      } else {
        const state = loadCreationState(db, current, design.ref.revision);
        need(state && same(designFromState(state), design), 'The supplied approved design does not match its exact stored history.');
        if (design.input.version !== 'creation-input-v1') {
          const transitions = db.prepare('SELECT payload FROM creation_versions WHERE project_id=? AND revision<=? ORDER BY revision').all(projectId, design.ref.revision)
            .map(row => parse(row.payload) as CreationTransition);
          const replay = replayCreationHistory(design.input, current, transitions);
          need(same(replay.state, state), 'The verified intake replay differs from the approved design.');
          materialIntake = { results: replay.results, conflicts: state.intake?.conflicts ?? [] };
        }
      }
    }
    const resolveMaterial = (ref: MaterialVersionRef) => {
      need(db.isTransaction, 'The author material source transaction has ended.');
      const version = storedMaterialVersion(db, projectId, ref);
      return { version, text: isImageFormat(version.format) ? null : storedMaterialText(db, version) };
    };
    const root = db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=0').get(projectId);
    need(root && same(parse(root.entries), []), 'The initial canonical snapshot must be empty.');
    // Only small metadata is loaded for the entire book. A superseded published
    // branch or an unpublished revision can never enter through this query.
    const selection = `SELECT a.chapter,a.candidate_id,a.canon_revision,a.committed_at,
      v.project_id AS version_project,v.chapter AS version_chapter,v.canon_revision AS version_revision,
      v.committed_at AS version_committed,v.published,c.project_id AS candidate_project,
      json_extract(c.payload,'$.id') AS payload_id,json_extract(c.payload,'$.projectId') AS payload_project,
      json_extract(c.payload,'$.chapter') AS payload_chapter,json_extract(c.payload,'$.baseCanonRevision') AS parent_revision,
      json_extract(c.payload,'$.textHash') AS text_hash
      FROM ${fixed ? 'chapter_versions' : 'accepted'} a LEFT JOIN chapter_versions v ON v.candidate_id=a.candidate_id
      LEFT JOIN candidates c ON c.id=a.candidate_id WHERE a.project_id=? ORDER BY a.chapter`;
    let rows = db.prepare(selection).all(projectId);
    if (fixed) {
      const byRevision = new Map<number, typeof rows>();
      for (const row of rows) { const key = Number(row.canon_revision), group = byRevision.get(key) ?? []; group.push(row); byRevision.set(key, group); }
      const lineage: typeof rows = []; let revision = fixed.canonRevision;
      while (revision !== 0) {
        const group = byRevision.get(revision); need(group?.length === 1, 'A published historical revision is missing or ambiguous.');
        const row = group[0]!; need(safe(row.parent_revision) && row.parent_revision < revision, 'Historical ancestry is invalid.');
        lineage.push(row); revision = row.parent_revision;
      }
      rows = lineage.reverse();
    }
    need(rows.length === project.chapter_count, 'Official chapter count does not match accepted pointers.');
    const branch: ClosureInventoryChapter[] = [];
    for (const row of rows) {
      const previous = branch.at(-1)?.canonRevision ?? 0;
      need(row.version_project === projectId && row.candidate_project === projectId && row.payload_project === projectId
        && row.payload_id === row.candidate_id && row.version_chapter === row.chapter && row.payload_chapter === row.chapter
        && row.version_revision === row.canon_revision && row.version_committed === row.committed_at && row.published === 1
        && row.chapter === branch.length + 1 && row.parent_revision === previous && safe(row.canon_revision, previous + 1)
        && typeof row.candidate_id === 'string' && typeof row.text_hash === 'string', 'An accepted pointer is not a member of the current official ancestry.');
      need(db.prepare('SELECT COUNT(*) AS n FROM chapter_versions WHERE project_id=? AND canon_revision=?').get(projectId, row.canon_revision)?.n === 1,
        'A canonical revision must identify exactly one chapter version.');
      branch.push({ projectId, chapter: row.chapter, candidateId: row.candidate_id, canonRevision: row.canon_revision,
        parentCanonRevision: previous, textHash: row.text_hash });
    }
    need((branch.at(-1)?.canonRevision ?? 0) === project.canon_revision, 'Accepted ancestry does not end at the official project revision.');
    const metadata = new Map(branch.map(row => [row.candidateId, row]));
    const cache = new Map<string, ClosureInventorySource>();
    function source(candidateId: string): ClosureInventorySource | null {
      need(db.isTransaction, 'The caller ended the source transaction before capture finished.');
      const expected = metadata.get(candidateId); if (!expected) return null;
      const old = cache.get(candidateId); if (old) return old;
      const row = db.prepare('SELECT payload FROM candidates WHERE id=? AND project_id=?').get(candidateId, projectId);
      const value = row && parse(row.payload) as Record<string, unknown> | undefined;
      need(value && typeof value === 'object' && value.id === candidateId && value.projectId === projectId && value.chapter === expected.chapter
        && value.baseCanonRevision === expected.parentCanonRevision && value.textHash === expected.textHash
        && typeof value.text === 'string' && hashText(value.text) === expected.textHash, 'The exact accepted source text or its branch identity changed.');
      const result = { ...expected, text: value.text };
      cache.set(candidateId, result); while (cache.size > 2) cache.delete(cache.keys().next().value!);
      return result;
    }
    function resolve(span: SourceSpan, chapter: number): boolean {
      const row = metadata.get(span.revisionId); if (!row || row.chapter > chapter) return false;
      const value = source(span.revisionId); if (!value) return false;
      let at = 0, quote = ''; for (const char of value.text) { if (at >= span.end) break; if (at >= span.start) quote += char; at++; }
      return at >= span.end && quote === span.quote;
    }
    function* history(): Generator<ClosureInventoryHistory> {
      let entries: CanonEntry[] = [], temporal: TemporalState = { assertions: [], bindings: [], axes: [] }, network: NetworkState = { records: [] };
      for (const chapter of branch) {
        const prose = source(chapter.candidateId)!;
        const row = db.prepare('SELECT delta FROM chapter_versions WHERE candidate_id=? AND project_id=?').get(chapter.candidateId, projectId);
        if (!row || row.delta === null) throw new DomainError('CLOSURE_INVENTORY_HISTORY_UNAVAILABLE', 'An old chapter lacks its original accepted delta; complete withdrawal history cannot be reconstructed from active snapshots.');
        const delta = parse(row.delta) as StateDelta;
        validateDelta(delta, span => resolve(span, chapter.chapter));
        const state = isStoryStateDelta(delta) ? normalizeStoryState(delta, chapter.candidateId, network) : delta;
        const before = { revision: chapter.parentCanonRevision, entries };
        const effect = isTemporalDelta(state) ? applyTemporalDelta(temporal, state, chapter.candidateId, before) : null;
        const projection = effect?.projection ?? state as CanonDelta;
        validateDeltaTargets(before, projection);
        const changed = new Set([...projection.upsert, ...projection.remove].map(value => value.id));
        const bindings = effect?.bindingChanges ?? temporal.bindings.filter(value => changed.has(value.entryId)).map(value => ({ entryId: value.entryId, assertionId: null }));
        const after = effect ? applyTemporalEffect(temporal, effect) : { ...temporal, bindings: temporal.bindings.filter(value => !changed.has(value.entryId)) };
        const networkEffect = isStoryStateDelta(delta) ? applyNetworkDelta(network, delta.network, chapter.candidateId, chapter.chapter,
          { before: temporal, after, delta: state, ...(effect ? { effect } : {}) }) : { records: [] };
        const interpretations = effect?.interpretations ?? [];
        const timeRows = db.prepare('SELECT assertion_id,interpretation_version,payload FROM temporal_interpretations WHERE project_id=? AND canon_revision=?').all(projectId, chapter.canonRevision);
        need(timeRows.length === interpretations.length, 'The complete temporal history differs from its original accepted delta.');
        const expectedTime = new Map(interpretations.map(value => [value.assertionId, value]));
        for (const stored of timeRows) {
          const expected = expectedTime.get(String(stored.assertion_id));
          need(expected && expected.interpretationVersion === stored.interpretation_version && same(parse(stored.payload), expected), 'A temporal history row was missing, changed or substituted.');
        }
        const bindingRows = db.prepare('SELECT entry_id,assertion_id FROM temporal_bindings WHERE project_id=? AND canon_revision=?').all(projectId, chapter.canonRevision);
        const expectedBindings = new Map(bindings.map(value => [value.entryId, value.assertionId]));
        need(bindingRows.length === expectedBindings.size, 'Temporal binding coverage differs from accepted history.');
        for (const stored of bindingRows) need(expectedBindings.has(String(stored.entry_id)) && expectedBindings.get(String(stored.entry_id)) === stored.assertion_id, 'A temporal binding does not match accepted history.');
        const networkRows = db.prepare('SELECT object_id,object_version,payload FROM network_changes WHERE project_id=? AND canon_revision=?').all(projectId, chapter.canonRevision);
        need(networkRows.length === networkEffect.records.length, 'The complete network history differs from its original accepted delta.');
        const expectedNetwork = new Map(networkEffect.records.map(value => [value.id, value]));
        for (const stored of networkRows) {
          const expected = expectedNetwork.get(String(stored.object_id));
          need(expected && expected.version === stored.object_version && same(parse(stored.payload), expected), 'A network history row was missing, changed or substituted.');
        }
        const next = new Map(entries.map(value => [value.id, value]));
        for (const removal of projection.remove) next.delete(removal.id); for (const entry of projection.upsert) next.set(entry.id, entry);
        const snapshot = db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(projectId, chapter.canonRevision);
        const storedEntries = snapshot && parse(snapshot.entries);
        need(Array.isArray(storedEntries) && storedEntries.every(value => value && typeof value.id === 'string')
          && same([...storedEntries].sort((a, b) => compare(a.id, b.id)), [...next.values()].sort((a, b) => compare(a.id, b.id))), 'The accepted canonical snapshot differs from replayed history.');
        entries = [...next.values()]; temporal = after; network = applyNetworkEffect(network, networkEffect);
        yield { source: prose, network: networkEffect.records, temporal: interpretations, legacy: effect ? null : projection };
      }
    }
    return buildClosureInventory({ intent, design, canonRevision: project.canon_revision, branch, history: history(), resolveSource: source,
      ...(materialIntake ? { materialIntake, resolveMaterial } : {}) });
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError(CODE, 'Stored inventory sources are malformed or inconsistent.');
  }
}
