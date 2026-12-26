import { DomainError, hashText, validateDelta } from '../core/domain.js';
import { array, hash, id, integer, keys, record, string, validateEvidence } from '../core/validation.js';
import type { CanonEntry, SourceSpan } from '../core/types.js';
import { hashCreationInput, validateCreationMaterials } from '../creation/domain.js';
import { isUpdatedCreationDesignRef, validateCreationDesignRef } from '../creation/design-ref.js';
import type { ApprovedCreationDesign, MaterialConstraintConflict, MaterialIntakeRef } from '../creation/types.js';
import { validateMaterialUpdateIntakeResultShape } from '../creation/material-update-intake.js';
import { Value } from 'typebox/value';
import { creationReviewSchema } from '../creation/schema.js';
import { createIntakeWorkItems, creationImageSourceFromMaterial, creationSourceFromMaterial,
  materialImageIntakeSubmissionSchema, materialIntakeSubmissionSchema, pointerString } from '../creation/intake.js';
import { materialRef, validateMaterialVersion } from '../materials/domain.js';
import { materialSlice } from '../materials/parser.js';
import type { MaterialEvidence, MaterialVersionRef } from '../materials/types.js';
import { validateNetworkRecord } from '../network/domain.js';
import type { NetworkRecord } from '../network/types.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { validateTemporalInterpretation } from '../temporal/domain.js';
import type { TemporalInterpretation } from '../temporal/types.js';
import type {
  ClosureInventory, ClosureInventoryChapter, ClosureInventoryInput, ClosureInventoryItem,
  ClosureInventoryLocator, ClosureInventoryOrigin, ClosureInventoryPage, ClosureInventoryPageRequest,
  ClosureInventorySource, ClosureInventoryStatus, ClosureInventorySummary, ClosureInventoryMaterialSource,
  ClosureInventoryMaterialIntake,
} from './inventory-types.js';

const CODE = 'INVALID_CLOSURE_INVENTORY';
const origins: ClosureInventoryOrigin[] = ['author-explicit', 'approved-design', 'inferred-from-prose', 'agent-artistic-choice'];
const statuses: ClosureInventoryStatus[] = ['declared', 'not-selected', 'active', 'retracted', 'removed', 'ended', 'withdrawn', 'open-ended'];
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
function fail(message: string, code = CODE): never { throw new DomainError(code, message); }
function exact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  record(value, CODE, 'Inventory value'); keys(value, required, optional, CODE, 'Inventory value');
}
/** Reject non-JSON/cyclic data instead of allowing JSON.stringify to erase it. */
function canonical(value: unknown, ancestors = new Set<object>()): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') { string(value, CODE, 'Inventory text', true); return value; }
  if (typeof value === 'number') { if (!Number.isFinite(value)) fail('Non-finite inventory number.'); return value; }
  if (typeof value !== 'object' || ancestors.has(value)) fail('Inventory content must be acyclic JSON.');
  ancestors.add(value);
  let result: unknown;
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length) fail('Sparse or extended arrays cannot be retained as source content.');
    result = value.map(item => canonical(item, ancestors));
  }
  else {
    record(value, CODE, 'Inventory content');
    if (Object.getOwnPropertySymbols(value).length) fail('Symbol properties cannot be retained as source content.');
    result = Object.fromEntries(Object.keys(value).sort(compare).map(key => [key, canonical(value[key], ancestors)]));
  }
  ancestors.delete(value); return result;
}
function sourceId(source: ClosureInventoryLocator): string { return `closure-source-${hashNarrativeValue(source)}`; }
export const CLOSURE_MATERIAL_FRAGMENT_LIMITS = Object.freeze({ textCodePoints: 8000, itemCodePoints: 12000, itemBytes: 32000 });
function makeItem(source: ClosureInventoryLocator, sourceHash: string, origin: ClosureInventoryOrigin, kind: string, status: ClosureInventoryStatus,
  label: string, content: unknown, chapter: ClosureInventoryChapter | null = null, evidence: SourceSpan[] = [], previousId: string | null = null): ClosureInventoryItem {
  const retained = canonical(content);
  return { id: sourceId(source), source, sourceHash, origin, kind, status, label, content: retained, contentHash: hashNarrativeValue(retained),
    candidateId: chapter?.candidateId ?? null, canonRevision: chapter?.canonRevision ?? null, chapter: chapter?.chapter ?? null,
    evidence: canonical(evidence) as SourceSpan[], previousId, supersededBy: null };
}
function pointer(value: string): string { return value.replaceAll('~', '~0').replaceAll('/', '~1'); }
function chapterMetadata(value: unknown): ClosureInventoryChapter {
  exact(value, ['projectId', 'chapter', 'candidateId', 'canonRevision', 'parentCanonRevision', 'textHash'], ['text']);
  id(value.projectId, CODE, 'Project'); id(value.candidateId, CODE, 'Candidate');
  integer(value.chapter, 1, CODE, 'Chapter'); integer(value.canonRevision, 1, CODE, 'Canonical revision');
  integer(value.parentCanonRevision, 0, CODE, 'Parent revision'); hash(value.textHash, CODE, 'Text hash');
  return { projectId: value.projectId, chapter: value.chapter, candidateId: value.candidateId,
    canonRevision: value.canonRevision, parentCanonRevision: value.parentCanonRevision, textHash: value.textHash };
}
function same(a: unknown, b: unknown): boolean { return hashNarrativeValue(a) === hashNarrativeValue(b); }
function validateDesign(design: ApprovedCreationDesign, projectId: string): void {
  exact(design, ['ref', 'input', 'materials', 'review']); validateCreationDesignRef(design.ref, CODE);
  const sourceInputHash = hashCreationInput(design.input);
  if ((!isUpdatedCreationDesignRef(design.ref) && sourceInputHash !== design.ref.inputHash) || design.input.project.id !== projectId)
    fail('Design belongs to a different project/input.');
  const materials = validateCreationMaterials(design.materials, design.ref.inputHash);
  if (!Value.Check(creationReviewSchema, design.review) || materials.length !== 3 || design.review.status !== 'ready'
    || !same(design.review.materials, materials.map(m => ({ stage: m.stage, hash: m.hash }))))
    fail('Inventory requires the complete approved design, not a partial draft.');
  // Approval/state-chain authenticity remains the host loadCreativeDesign contract.
  canonical(design.review);
}

/** Deterministic full source extraction. This is an inventory, not a closure verdict.
 * The caller supplies an already authenticated design and complete official
 * history in a fixed read snapshot. No source text is retained in the result.
 */
export function buildClosureInventory(input: ClosureInventoryInput): ClosureInventory {
  exact(input, ['intent', 'design', 'canonRevision', 'branch', 'history', 'resolveSource'], ['resolveMaterial', 'materialIntake']);
  exact(input.intent, ['projectId', 'title', 'genres', 'brief'], ['explicitExpectations']);
  const intent = input.intent;
  id(intent.projectId, CODE, 'Project'); string(intent.title, CODE, 'Title'); string(intent.brief, CODE, 'Brief', true);
  array(intent.genres, CODE, 'Genres'); for (const genre of intent.genres) string(genre, CODE, 'Genre');
  if (intent.explicitExpectations !== undefined) {
    array(intent.explicitExpectations, CODE, 'Explicit author expectations'); const seen = new Set<string>();
    for (const expectation of intent.explicitExpectations) {
      exact(expectation, ['id', 'text']); id(expectation.id, CODE, 'Author expectation ID'); string(expectation.text, CODE, 'Author expectation');
      if (seen.has(expectation.id)) fail('Duplicate author expectation identity.'); seen.add(expectation.id);
    }
  }
  const fixedIntent = canonical({ ...intent, explicitExpectations: [...(intent.explicitExpectations ?? [])].sort((a, b) => compare(a.id, b.id)) });
  const intentHash = hashNarrativeValue(fixedIntent);
  integer(input.canonRevision, 0, CODE, 'Official revision'); array(input.branch, CODE, 'Official branch');
  if (typeof input.resolveSource !== 'function' || !input.history || typeof input.history[Symbol.iterator] !== 'function') fail('A source resolver and complete history iterable are required.');
  const branch = input.branch.map(chapterMetadata).sort((a, b) => a.chapter - b.chapter);
  const byCandidate = new Map<string, ClosureInventoryChapter>();
  for (let index = 0; index < branch.length; index++) {
    const row = branch[index]!;
    if (row.projectId !== intent.projectId || row.chapter !== index + 1 || row.parentCanonRevision !== (branch[index - 1]?.canonRevision ?? 0)
      || row.canonRevision <= row.parentCanonRevision || byCandidate.has(row.candidateId)) fail('Branch must be one complete official ancestry from chapter one.');
    byCandidate.set(row.candidateId, row);
  }
  if ((branch.at(-1)?.canonRevision ?? 0) !== input.canonRevision) fail('Branch does not end at the frozen official revision.');
  if (input.design !== null) validateDesign(input.design, intent.projectId);
  const items: ClosureInventoryItem[] = [];
  const itemById = new Map<string, ClosureInventoryItem>();
  const add = (source: ClosureInventoryLocator, sourceHash: string, origin: ClosureInventoryOrigin, kind: string, status: ClosureInventoryStatus,
    label: string, content: unknown, chapter: ClosureInventoryChapter | null = null, evidence: SourceSpan[] = [], previousId: string | null = null): ClosureInventoryItem => {
    const item = makeItem(source, sourceHash, origin, kind, status, label, content, chapter, evidence, previousId);
    if (itemById.has(item.id)) fail('A source identity occurs more than once.');
    if (previousId) { const prior = itemById.get(previousId); if (!prior || prior.supersededBy) fail('Source history forks.'); prior.supersededBy = item.id; }
    items.push(item); itemById.set(item.id, item); return item;
  };
  const intentItem = (key: string, kind: string, content: unknown, label: string): void => {
    add({ projectId: intent.projectId, domain: 'intent', key, version: intentHash }, intentHash, 'author-explicit', kind, 'declared', label, content);
  };
  intentItem('/title', 'project-title', intent.title, '书名'); intentItem('/genres', 'project-genres', intent.genres, '题材');
  intentItem('/brief', 'project-brief', intent.brief, '作者构思');
  for (const expectation of [...(intent.explicitExpectations ?? [])].sort((a, b) => compare(a.id, b.id)))
    intentItem(`/explicitExpectations/${pointer(expectation.id)}`, 'author-expectation', expectation, expectation.text);
  if (input.design) extractDesign(input.design, intent.projectId, add);
  extractAuthorMaterials(input, add);

  // At most the current chapter and one older source are retained. Repeated old
  // evidence can cost rereads, but no million-character prose cache is created.
  const sourceCache = new Map<string, ClosureInventorySource>();
  function verifiedSource(value: unknown, expected: ClosureInventoryChapter): ClosureInventorySource {
    const metadata = chapterMetadata(value);
    exact(value, ['projectId', 'chapter', 'candidateId', 'canonRevision', 'parentCanonRevision', 'textHash', 'text']);
    string(value.text, CODE, 'Accepted source text');
    if (!same(metadata, expected) || hashText(value.text) !== expected.textHash) fail('Historical source identity or exact text hash changed.');
    const source = { ...metadata, text: value.text };
    sourceCache.delete(source.candidateId); sourceCache.set(source.candidateId, source);
    while (sourceCache.size > 2) sourceCache.delete(sourceCache.keys().next().value!);
    return source;
  }
  function resolve(span: SourceSpan, chapter: number): boolean {
    const expected = byCandidate.get(span.revisionId);
    if (!expected || expected.chapter > chapter) return false;
    const source = sourceCache.get(span.revisionId) ?? verifiedSource(input.resolveSource(span.revisionId), expected);
    let index = 0, quote = '';
    for (const char of source.text) { if (index >= span.end) break; if (index >= span.start) quote += char; index++; }
    return index >= span.end && quote === span.quote;
  }
  const network = new Map<string, NetworkRecord>();
  const temporal = new Map<string, TemporalInterpretation>();
  const temporalEvents: { record: TemporalInterpretation; chapter: ClosureInventoryChapter }[] = [];
  const legacyEvents: { entryId: string; operation: 'upsert' | 'remove'; content: unknown; evidence: SourceSpan[]; chapter: ClosureInventoryChapter }[] = [];
  const promiseAssertionIds = new Set<string>(), promiseEntryIds = new Set<string>();
  const networkItemIds = new Map<string, string>();
  const historyDigests: { candidateId: string; canonRevision: number; hash: string }[] = [];
  let count = 0;
  for (const envelope of input.history) {
    exact(envelope, ['source', 'network', 'temporal', 'legacy']);
    const expected = branch[count++]; if (!expected) fail('History contains a chapter outside the fixed branch.');
    verifiedSource(envelope.source, expected);
    array(envelope.network, CODE, 'Network history'); array(envelope.temporal, CODE, 'Temporal history');
    const resolver = (span: SourceSpan): boolean => resolve(span, expected.chapter);
    const temporalInCommit = new Set<string>(), networkInCommit = new Set<string>();
    for (const value of envelope.temporal) {
      validateTemporalInterpretation(value, resolver);
      if (value.candidateId !== expected.candidateId || temporalInCommit.has(value.assertionId)) fail('Temporal history is duplicated or belongs to another branch.');
      temporalInCommit.add(value.assertionId); const previous = temporal.get(value.assertionId);
      if (previous ? !same(value.previous, { assertionId: previous.assertionId, interpretationVersion: previous.interpretationVersion, interpretationHash: previous.interpretationHash }) : value.previous !== null)
        fail('Temporal history has a missing or substituted predecessor.');
      const retained = canonical(value) as TemporalInterpretation;
      temporal.set(value.assertionId, retained); temporalEvents.push({ record: retained, chapter: expected });
      if (value.content.entry.layer === 'promise') { promiseAssertionIds.add(value.assertionId); promiseEntryIds.add(value.content.entry.id); }
    }
    // Validate before sorting, so malformed rows produce a domain error.
    for (const value of envelope.network) validateNetworkRecord(value, resolver);
    for (const value of [...envelope.network].sort((a, b) => compare(a.id, b.id))) {
      if (value.candidateId !== expected.candidateId || value.recordedChapter !== expected.chapter || networkInCommit.has(value.id)) fail('Network history is duplicated or belongs to another branch.');
      networkInCommit.add(value.id); const previous = network.get(value.id);
      if (previous ? !same(value.previous, { id: previous.id, version: previous.version, hash: previous.hash }) : value.previous !== null)
        fail('Network history has a missing or substituted predecessor.');
      if (previous && (previous.content.kind !== value.content.kind || (previous.content.kind === 'entity' && value.content.kind === 'entity' && previous.content.entityType !== value.content.entityType)
        || (previous.content.kind === 'storyline' && value.content.kind === 'storyline' && previous.content.storylineType !== value.content.storylineType))) fail('Network identity changed its type.');
      network.set(value.id, canonical(value) as NetworkRecord);
      const content = value.content;
      const status: ClosureInventoryStatus = value.status === 'retracted' ? 'retracted' : content.kind === 'progress' && content.activity === 'withdraw' ? 'withdrawn'
        : content.kind === 'progress' && content.activity === 'open-ended' ? 'open-ended' : 'active';
      const label = content.kind === 'entity' || content.kind === 'storyline' ? content.name : content.kind === 'progress' ? content.summary : content.predicate;
      const item = add({ projectId: intent.projectId, domain: 'network', key: value.id, version: String(value.version) }, value.hash,
        'inferred-from-prose', `network-${content.kind}`, status, label, value, expected, value.evidence, networkItemIds.get(value.id) ?? null);
      networkItemIds.set(value.id, item.id);
    }
    if (envelope.legacy !== null) {
      exact(envelope.legacy, ['upsert', 'remove']); validateDelta(envelope.legacy, resolver);
      for (const entry of envelope.legacy.upsert) {
        if (entry.layer === 'promise') promiseEntryIds.add(entry.id);
        legacyEvents.push({ entryId: entry.id, operation: 'upsert', content: canonical(entry), evidence: structuredClone(entry.evidence), chapter: expected });
      }
      for (const removal of envelope.legacy.remove) legacyEvents.push({ entryId: removal.id, operation: 'remove', content: canonical(removal), evidence: structuredClone(removal.evidence), chapter: expected });
    }
    historyDigests.push({ candidateId: expected.candidateId, canonRevision: expected.canonRevision, hash: hashNarrativeValue({
      network: envelope.network.map(row => ({ id: row.id, version: row.version, hash: row.hash })).sort((a, b) => compare(a.id, b.id)),
      temporal: envelope.temporal.map(row => ({ id: row.assertionId, version: row.interpretationVersion, hash: row.interpretationHash })).sort((a, b) => compare(a.id, b.id)),
      legacy: envelope.legacy === null ? null : { upsert: [...envelope.legacy.upsert].sort((a, b) => compare(a.id, b.id)), remove: [...envelope.legacy.remove].sort((a, b) => compare(a.id, b.id)) },
    }) });
  }
  if (count !== branch.length) fail('History must include every accepted chapter, including empty increments.');
  const temporalItemIds = new Map<string, string>();
  for (const event of temporalEvents.sort((a, b) => a.chapter.chapter - b.chapter.chapter || compare(a.record.assertionId, b.record.assertionId))) {
    const value = event.record; if (!promiseAssertionIds.has(value.assertionId)) continue;
    const item = add({ projectId: intent.projectId, domain: 'temporal-promise', key: value.assertionId, version: String(value.interpretationVersion) }, value.interpretationHash,
      'inferred-from-prose', 'promise-interpretation', value.status === 'retracted' ? 'retracted' : value.operation === 'end' ? 'ended' : 'active',
      value.content.entry.subject, value, event.chapter, value.evidence, temporalItemIds.get(value.assertionId) ?? null);
    temporalItemIds.set(value.assertionId, item.id);
  }
  const legacyItemIds = new Map<string, string>();
  for (const event of legacyEvents.sort((a, b) => a.chapter.chapter - b.chapter.chapter || compare(a.entryId, b.entryId))) {
    if (!promiseEntryIds.has(event.entryId)) continue;
    const body = { operation: event.operation, value: event.content };
    const item = add({ projectId: intent.projectId, domain: 'legacy-promise', key: event.entryId, version: String(event.chapter.canonRevision) }, hashNarrativeValue(body),
      'inferred-from-prose', 'legacy-promise-change', event.operation === 'remove' ? 'removed' : 'active',
      event.operation === 'upsert' ? (event.content as CanonEntry).subject : event.entryId, body, event.chapter, event.evidence, legacyItemIds.get(event.entryId) ?? null);
    legacyItemIds.set(event.entryId, item.id);
  }
  // Stable source ordering, independent of adapter row order or object key order.
  items.sort((a, b) => {
    if (a.kind === 'author-text-fragment' && b.kind === 'author-text-fragment') {
      const left = a.content as { sourceHeaderId: string; start: number }, right = b.content as { sourceHeaderId: string; start: number };
      if (left.sourceHeaderId === right.sourceHeaderId) return left.start - right.start;
    }
    return compare(a.source.domain, b.source.domain) || compare(a.source.key, b.source.key)
      || (a.chapter ?? 0) - (b.chapter ?? 0) || compare(a.source.version, b.source.version);
  });
  const body: Omit<ClosureInventory, 'hash'> = { version: 'closure-inventory-v1', projectId: intent.projectId, canonRevision: input.canonRevision,
    chapterCount: branch.length, intentHash, designRef: input.design ? structuredClone(input.design.ref) : null,
    branchHash: hashNarrativeValue(branch), historyHash: hashNarrativeValue(historyDigests), items };
  return { ...body, hash: hashNarrativeValue(body) };
}

type AddItem = (source: ClosureInventoryLocator, sourceHash: string, origin: ClosureInventoryOrigin, kind: string, status: ClosureInventoryStatus,
  label: string, content: unknown) => ClosureInventoryItem;
/** A user-supplied source is not automatically a hard requirement. Keep its
 * purpose/authority explicit and separate raw sources from model interpretations.
 */
function extractAuthorMaterials(input: ClosureInventoryInput, add: AddItem): void {
  const design = input.design;
  const intake = input.materialIntake;
  const updated = !!design && isUpdatedCreationDesignRef(design.ref);
  if (updated) {
    if (!intake || !('version' in intake)) fail('An updated design requires its own proven material update intake history.');
    exact(intake, ['version', 'taskId', 'inputHash', 'results', 'conflicts']);
    array(intake.results, CODE, 'Updated intake results'); array(intake.conflicts, CODE, 'Updated intake conflicts');
    if (intake.version !== 'material-update-intake-history-v1' || !isUpdatedCreationDesignRef(design!.ref)
      || intake.taskId !== design!.ref.taskId || intake.inputHash !== design!.ref.inputHash)
      fail('Updated material intake belongs to another exact task or input.');
  } else if (intake && 'version' in intake) fail('Update intake cannot replace an opening design intake history.');
  const frozen = design && design.input.version !== 'creation-input-v1' ? design.input.sources : [];
  if (!frozen.length) {
    if (input.materialIntake && (input.materialIntake.results.length || input.materialIntake.conflicts.length)) fail('Intake history is outside the frozen material input.');
    return;
  }
  if (!design || typeof input.resolveMaterial !== 'function' || !input.materialIntake) fail('Every frozen author material and its intake history must be supplied.', 'CLOSURE_INVENTORY_MATERIAL_REQUIRED');
  if (!updated) exact(input.materialIntake, ['results', 'conflicts']);
  array(input.materialIntake.results, CODE, 'Intake results'); array(input.materialIntake.conflicts, CODE, 'Intake conflicts');
  const sources = new Map<string, ClosureInventoryMaterialSource>();
  const sourceKey = (source: MaterialVersionRef): string => hashNarrativeValue(source);
  for (const snapshot of frozen) {
    const resolved = input.resolveMaterial(snapshot.source);
    exact(resolved, ['version', 'text']); validateMaterialVersion(resolved.version);
    const version = resolved.version, ref = materialRef(version);
    if (version.projectId !== input.intent.projectId || !same(ref, snapshot.source) || version.purpose !== snapshot.purpose || sources.has(sourceKey(ref)))
      fail('An author material is missing, duplicated, or belongs to a different frozen version.');
    const image = 'kind' in snapshot && snapshot.kind === 'image';
    if (image) {
      if (resolved.text !== null || !same(creationImageSourceFromMaterial(version), snapshot)) fail('Frozen image metadata was changed or replaced with inferred text.');
    } else {
      string(resolved.text, CODE, 'Complete author material text', true);
      const { readPlan: _plan, kind: _kind, ...expected } = snapshot as typeof snapshot & { readPlan?: unknown; kind?: unknown };
      if (!same(creationSourceFromMaterial(version), expected) || !('textHash' in snapshot) || hashText(resolved.text) !== snapshot.textHash || [...resolved.text].length !== snapshot.codePoints)
        fail('The complete author text does not match the exact frozen source.');
    }
    const retained = { version: canonical(version) as typeof version, text: resolved.text as string | null };
    sources.set(sourceKey(ref), retained);
    const authority = version.purpose === 'requirement' ? 'author-requirement' : 'author-supplied-reference';
    const materialKey = pointer(version.materialId);
    const locator: ClosureInventoryLocator = { projectId: input.intent.projectId, domain: 'author-material', key: `${materialKey}/source`, version: `${version.version}:${version.hash}` };
    const fragments: { start: number; end: number; hash: string; itemId: string }[] = [];
    if (!image && retained.text !== null && version.extraction.status === 'ready') {
      const total = version.extraction.codePoints, textHash = version.extraction.textHash;
      let start = 0;
      while (start < total) {
        const fragment = (end: number) => {
          const text = materialSlice(retained.text!, start, end), fragmentHash = hashText(text);
          const source = { ...locator, key: `${materialKey}/text/${start}:${end}` };
          const content = { source: ref, sourceHeaderId: sourceId(locator), authority, textHash, start, end, total, fragmentHash, text,
            coverage: 'exact-original-text-fragment', reviewedForClosure: false };
          return { source, content, item: makeItem(source, version.hash, 'author-explicit', 'author-text-fragment', 'declared', version.title, content) };
        };
        const fits = (end: number): boolean => { const json = JSON.stringify(fragment(end).item);
          return [...json].length <= CLOSURE_MATERIAL_FRAGMENT_LIMITS.itemCodePoints && Buffer.byteLength(json, 'utf8') <= CLOSURE_MATERIAL_FRAGMENT_LIMITS.itemBytes; };
        let low = start + 1, high = Math.min(total, start + CLOSURE_MATERIAL_FRAGMENT_LIMITS.textCodePoints), best = start;
        while (low <= high) { const mid = Math.floor((low + high) / 2); if (fits(mid)) { best = mid; low = mid + 1; } else high = mid - 1; }
        if (best === start) fail('A material fragment cannot fit the fixed serialized item budget.', 'CLOSURE_INVENTORY_ITEM_TOO_LARGE');
        const part = fragment(best), item = add(part.source, version.hash, 'author-explicit', 'author-text-fragment', 'declared', version.title, part.content);
        fragments.push({ start, end: best, hash: part.content.fragmentHash, itemId: item.id }); start = best;
      }
    }
    add(locator, version.hash,
      'author-explicit', image ? 'author-image-source' : 'author-text-source', 'declared', version.title,
      { snapshot, material: version, authority, ...(image ? {
        // Hashing or decoding bytes does not mean a model has inspected pixels.
        coverage: { kind: 'image-reference', visualReading: 'required', reviewedForClosure: false },
        userDescription: version.imageReference,
      } : { coverage: { kind: version.format === 'docx' || version.format === 'pdf' ? 'complete-extracted-text-only' : 'complete-text', reviewedForClosure: false,
        recipe: 'closure-material-text-v1', fragments } }) });
  }
  if ('version' in input.materialIntake) {
    extractUpdatedMaterialIntake(input.materialIntake, design, input.intent.projectId, sources, add);
    return;
  }
  const workItems = createIntakeWorkItems(design.input);
  if (input.materialIntake.results.length !== workItems.length) fail('Every frozen intake work item must retain its independent disposition.');
  const results = new Map(input.materialIntake.results.map(value => [value?.ref?.workItemId, value]));
  if (results.size !== workItems.length) fail('Intake result identities are duplicated.');
  for (const workItem of workItems) {
    const result = results.get(workItem.id);
    exact(result, ['ref', 'workItem', 'submission']); exact(result.ref, ['workItemId', 'hash']);
    if (!same(result.workItem, workItem) || result.ref.hash !== hashNarrativeValue({ inputHash: design.ref.inputHash, workItem, submission: result.submission })
      || !Value.Check(workItem.kind === 'image' ? materialImageIntakeSubmissionSchema : materialIntakeSubmissionSchema, result.submission)
      || result.submission.workItemId !== workItem.id) fail('Intake result does not bind the exact frozen source work item.');
    for (const use of result.submission.sourceUses as MaterialEvidence[]) {
      const original = sources.get(sourceKey(use.source));
      if (!original) fail('Intake evidence belongs to an unfrozen author source.');
      pointerString(result.submission, use.path);
      if ('kind' in use) {
        if (workItem.kind !== 'image' || !same(use.source, workItem.image.source) || use.artifactHash !== workItem.image.image.artifactHash || use.viewHash !== workItem.image.image.view.hash)
          fail('Image intake evidence does not name the frozen view.');
        if (use.basis === 'user-description' && materialSlice(workItem.image.reference.description, use.start, use.end) !== use.quote) fail('Image user-description evidence differs from the original author text.');
      } else {
        if (workItem.kind === 'image' || original.text === null || !workItem.spans.some(span => same(span.source, use.source) && use.start >= span.start && use.end <= span.end)
          || hashText(original.text) !== use.textHash || materialSlice(original.text, use.start, use.end) !== use.quote) fail('Text intake evidence does not match the complete original material.');
      }
    }
    add({ projectId: input.intent.projectId, domain: 'material-intake', key: workItem.id, version: result.ref.hash }, result.ref.hash,
      'agent-artistic-choice', 'material-intake-disposition', 'declared', result.submission.summary,
      { ...result, authority: 'model-interpretation', closureReview: 'pending', originalSourceIds: (workItem.kind === 'image' ? [workItem.image.source] : workItem.spans.map(span => span.source)) });
  }
  extractMaterialConflicts(input.materialIntake.conflicts, new Map([...results].map(([key, result]) => [key, result.ref])), design, input.intent.projectId, add);
}
function extractMaterialConflicts(values: MaterialConstraintConflict[], refs: Map<string, MaterialIntakeRef>,
  design: ApprovedCreationDesign, projectId: string, add: AddItem): void {
  const conflicts = new Set<string>();
  for (const conflict of values) {
    exact(conflict, ['id', 'intake', 'description'], ['resolution']); id(conflict.id, CODE, 'Material conflict'); string(conflict.description, CODE, 'Material conflict description');
    exact(conflict.intake, ['workItemId', 'hash']); hash(conflict.intake.workItemId, CODE, 'Intake work item'); hash(conflict.intake.hash, CODE, 'Intake result hash');
    const origin = refs.get(conflict.intake.workItemId);
    if (!origin || !same(origin, conflict.intake) || conflicts.has(conflict.id)) fail('Material conflict does not belong to this intake history.');
    conflicts.add(conflict.id);
    add({ projectId, domain: 'material-intake', key: `conflict:${conflict.id}`, version: design.ref.hash }, hashNarrativeValue(conflict),
      'agent-artistic-choice', 'material-intake-conflict', 'declared', conflict.description, conflict);
    if (conflict.resolution) {
      exact(conflict.resolution, ['decision', 'reason']); string(conflict.resolution.decision, CODE, 'Author conflict decision'); string(conflict.resolution.reason, CODE, 'Author conflict reason');
      add({ projectId, domain: 'material-resolution', key: conflict.id, version: design.ref.hash }, hashNarrativeValue(conflict.resolution),
        'author-explicit', 'author-material-conflict-resolution', 'declared', conflict.resolution.decision, { conflictId: conflict.id, intake: conflict.intake, resolution: conflict.resolution });
    }
  }
}
function extractUpdatedMaterialIntake(intake: Extract<ClosureInventoryMaterialIntake, { version: string }>, design: ApprovedCreationDesign,
  projectId: string, sources: Map<string, ClosureInventoryMaterialSource>, add: AddItem): void {
  const workItems = createIntakeWorkItems(design.input);
  if (intake.results.length !== workItems.length) fail('Every effective update intake work item must retain its independent disposition.');
  const workById = new Map(workItems.map(workItem => [workItem.id, workItem]));
  for (const result of intake.results) {
    const workItem = workById.get(result?.guide?.ref?.workItemId);
    if (!workItem) fail('An updated intake result does not belong to the effective source work items.');
    validateMaterialUpdateIntakeResultShape(result, workItem);
  }
  const results = new Map(intake.results.map(result => [result.guide.ref.workItemId, result]));
  if (results.size !== workItems.length) fail('Updated intake work item identities are duplicated.');
  const refs = new Map<string, MaterialIntakeRef>();
  for (const workItem of workItems) {
    const result = results.get(workItem.id); if (!result) fail('An effective update work item has no adopted intake result.');
    const submission = result.submission;
    if ((workItem.kind === 'image') !== (submission.kind === 'image')) fail('Updated intake source kind changed.');
    const purposes = workItem.kind === 'image' ? [workItem.image.purpose] : [...new Set(workItem.spans.map(span => span.purpose))];
    if (!same(result.guide.purposes, purposes)) fail('Updated intake purposes differ from the effective source work item.');
    for (const use of submission.sourceUses) {
      if (use.scopeId !== result.scopeId) fail('Updated intake evidence belongs to another actual scope.');
      const original = sources.get(hashNarrativeValue(use.source));
      if (!original) fail('Updated intake evidence belongs to an unfrozen author source.');
      pointerString(submission, use.path);
      if ('kind' in use) {
        if (workItem.kind !== 'image' || !same(use.source, workItem.image.source)
          || use.artifactHash !== workItem.image.image.artifactHash || use.viewHash !== workItem.image.image.view.hash)
          fail('Updated image intake evidence differs from the exact frozen view.');
        if (use.basis === 'user-description' && materialSlice(workItem.image.reference.description, use.start, use.end) !== use.quote)
          fail('Updated image description evidence differs from the original author text.');
      } else if (workItem.kind === 'image' || original.text === null
        || !workItem.spans.some(span => same(span.source, use.source) && use.start >= span.start && use.end <= span.end)
        || hashText(original.text) !== use.textHash || materialSlice(original.text, use.start, use.end) !== use.quote)
        fail('Updated text intake evidence differs from its complete frozen original.');
    }
    refs.set(workItem.id, result.guide.ref);
    // Preserve the new scope-bound original and its real result hash. Never
    // fabricate the old readId/workItemId submission contract from this data.
    add({ projectId, domain: 'material-intake', key: workItem.id, version: result.hash }, result.hash,
      'agent-artistic-choice', 'material-intake-disposition', 'declared', submission.summary,
      { version: 'material-update-intake-inventory-v1', taskId: intake.taskId, inputHash: intake.inputHash,
        workItem, result, authority: 'model-interpretation', closureReview: 'pending',
        originalSourceIds: workItem.kind === 'image' ? [workItem.image.source] : workItem.spans.map(span => span.source) });
  }
  extractMaterialConflicts(intake.conflicts, refs, design, projectId, add);
}
function extractDesign(design: ApprovedCreationDesign, projectId: string, add: AddItem): void {
  for (const material of design.materials) {
    const emit = (path: string, kind: string, content: unknown, label: string, status: ClosureInventoryStatus = 'declared', origin: ClosureInventoryOrigin = 'approved-design'): void => {
      const version = isUpdatedCreationDesignRef(design.ref)
        ? `updated:${design.ref.taskId}:${design.ref.hash}:${material.hash}` : `${design.ref.revision}:${material.hash}`;
      add({ projectId, domain: 'design', key: `/${material.stage}${path}`, version }, material.hash, origin, kind, status, label, content);
    };
    const unresolved = material.content.unresolved;
    for (const value of unresolved) emit(`/unresolved/${pointer(value.key)}`, 'design-open-question', value, value.question, 'open-ended');
    // Source annotations are retained too, without upgrading a model's authority.
    if (material.sourceUses) emit('/sourceUses', 'design-source-uses', material.sourceUses, '设计材料引用');
    if (material.sourceConflicts) emit('/sourceConflicts', 'design-source-conflicts', material.sourceConflicts, '设计材料冲突');
    if (material.stage === 'direction') {
      const d = material.content;
      for (const value of d.alternatives) emit(`/alternatives/${pointer(value.key)}`, 'design-direction', value, value.concept, value.key === d.selectedKey ? 'declared' : 'not-selected');
      emit('/selectionReason', 'design-selection', { selectedKey: d.selectedKey, selectionReason: d.selectionReason }, d.selectionReason);
      emit('/length', 'design-length', d.length, '全书篇幅约定');
      d.writerGuidance.forEach((value, index) => emit(`/writerGuidance/${index}`, 'design-writing-guidance', value, value.instruction, 'declared', value.origin === 'agent-choice' ? 'agent-artistic-choice' : 'approved-design'));
    } else if (material.stage === 'foundation') {
      const d = material.content;
      for (const value of d.characters) emit(`/characters/${pointer(value.key)}`, 'design-character-expectation', value, value.name);
      for (const value of d.relationships) emit(`/relationships/${pointer(value.key)}`, 'design-relationship', value, value.dynamic);
      for (const value of d.world) emit(`/world/${pointer(value.key)}`, 'design-world', value, value.name);
      for (const value of d.secrets) emit(`/secrets/${pointer(value.key)}`, 'design-secret', value, value.truth);
      for (const value of d.samples) emit(`/samples/${pointer(value.key)}`, 'design-sample', value, value.purpose);
    } else {
      const d = material.content;
      emit('/book/throughline', 'design-throughline', d.book.throughline, '全书主线');
      emit('/book/endingDirection', 'design-ending', d.book.endingDirection, '结尾方向');
      d.book.deliberatelyOpen.forEach((value, index) => emit(`/book/deliberatelyOpen/${index}`, 'design-deliberately-open', value, value, 'open-ended'));
      for (const value of d.storylines) emit(`/storylines/${pointer(value.key)}`, `design-storyline-${value.kind}`, value, value.title);
      for (const value of d.phases) emit(`/phases/${pointer(value.key)}`, 'design-phase', value, value.title);
      for (const value of d.setups) emit(`/setups/${pointer(value.key)}`, 'design-setup', value, value.seed);
      emit('/currentArc/boundaries', 'design-current-arc', { phaseKey: d.currentArc.phaseKey, entry: d.currentArc.entry, desiredChange: d.currentArc.desiredChange, exit: d.currentArc.exit }, d.currentArc.desiredChange);
      for (const value of d.currentArc.beats) emit(`/currentArc/beats/${pointer(value.key)}`, 'design-beat', value, value.intent);
      d.currentArc.reviewTriggers.forEach((value, index) => emit(`/currentArc/reviewTriggers/${index}`, 'design-review-trigger', value, value));
    }
  }
}

function checked(inventory: ClosureInventory): void {
  exact(inventory, ['version', 'projectId', 'canonRevision', 'chapterCount', 'intentHash', 'designRef', 'branchHash', 'historyHash', 'items', 'hash']);
  if (inventory.version !== 'closure-inventory-v1') fail('Unsupported inventory version.');
  id(inventory.projectId, CODE, 'Inventory project'); integer(inventory.canonRevision, 0, CODE, 'Inventory revision'); integer(inventory.chapterCount, 0, CODE, 'Inventory chapters');
  for (const value of [inventory.intentHash, inventory.branchHash, inventory.historyHash]) hash(value, CODE, 'Inventory source hash');
  if (inventory.designRef !== null) {
    validateCreationDesignRef(inventory.designRef, CODE);
  }
  canonical(inventory);
  const { hash: expected, ...body } = inventory;
  hash(expected, CODE, 'Inventory hash');
  if (hashNarrativeValue(body) !== expected) fail('Inventory hash does not bind the complete source list.');
  array(inventory.items, CODE, 'Inventory items'); const seen = new Set<string>();
  for (const item of inventory.items) {
    exact(item, ['id', 'source', 'sourceHash', 'origin', 'kind', 'status', 'label', 'content', 'contentHash', 'candidateId', 'canonRevision', 'chapter', 'evidence', 'previousId', 'supersededBy']);
    exact(item.source, ['projectId', 'domain', 'key', 'version']); id(item.id, CODE, 'Source item ID'); id(item.source.projectId, CODE, 'Source project');
    if (!['intent', 'design', 'network', 'temporal-promise', 'legacy-promise', 'author-material', 'material-intake', 'material-resolution'].includes(item.source.domain)) fail('Unknown source domain.');
    string(item.source.key, CODE, 'Source key'); string(item.source.version, CODE, 'Source version'); hash(item.sourceHash, CODE, 'Source hash'); hash(item.contentHash, CODE, 'Content hash');
    string(item.kind, CODE, 'Source kind'); string(item.label, CODE, 'Source label'); array(item.evidence, CODE, 'Source evidence');
    if (item.evidence.length) validateEvidence(item.evidence, () => true);
    if (item.candidateId !== null) { id(item.candidateId, CODE, 'Source candidate'); integer(item.chapter, 1, CODE, 'Source chapter'); integer(item.canonRevision, 1, CODE, 'Source revision'); }
    else if (item.chapter !== null || item.canonRevision !== null) fail('Source chapter metadata is incomplete.');
    if (item.previousId !== null) id(item.previousId, CODE, 'Previous source ID'); if (item.supersededBy !== null) id(item.supersededBy, CODE, 'Successor source ID');
    if (item.id !== sourceId(item.source) || item.contentHash !== hashNarrativeValue(item.content) || seen.has(item.id)
      || item.source.projectId !== inventory.projectId || !origins.includes(item.origin) || !statuses.includes(item.status)) fail('Inventory item identity or content changed.');
    seen.add(item.id);
  }
  const byId = new Map(inventory.items.map(item => [item.id, item]));
  for (const item of inventory.items) {
    for (const [target, inverse] of [[item.previousId, 'supersededBy'], [item.supersededBy, 'previousId']] as const) if (target !== null) {
      const linked = byId.get(target);
      if (!linked || linked[inverse] !== item.id || linked.source.domain !== item.source.domain || linked.source.key !== item.source.key)
        fail('Inventory history links do not preserve exact source identity.');
    }
  }
}
/** Structural checks only. Source authority still requires re-extraction from
 * the fixed host history through validateClosureInventory. */
export function validateClosureInventoryStructure(inventory: ClosureInventory): void { checked(inventory); }
/** Exact reversible JSON encoding used by the separately versioned transport
 * fragment recipe; this never summarizes the retained source value. */
export function closureInventoryCanonicalText(value: unknown): string { return JSON.stringify(canonical(value)); }
/** Re-extract from a fresh iterable to verify completeness against fixed inputs. */
export function validateClosureInventory(value: unknown, input: ClosureInventoryInput): asserts value is ClosureInventory {
  canonical(value);
  const expected = buildClosureInventory(input);
  if (!same(value, expected)) fail('Inventory does not contain the exact complete source extraction.');
}
export function summarizeClosureInventory(inventory: ClosureInventory): ClosureInventorySummary {
  checked(inventory);
  const byOrigin = Object.fromEntries(origins.map(key => [key, 0])) as Record<ClosureInventoryOrigin, number>;
  const byStatus = Object.fromEntries(statuses.map(key => [key, 0])) as Record<ClosureInventoryStatus, number>;
  let supersededVersions = 0;
  for (const item of inventory.items) { byOrigin[item.origin]++; byStatus[item.status]++; if (item.supersededBy !== null) supersededVersions++; }
  return { inventoryHash: inventory.hash, total: inventory.items.length, byOrigin, byStatus, supersededVersions };
}
/** No truncation, selected subset, or implicit first-N inventory. A too-large
 * source explicitly blocks this page and tells the caller to raise its budget
 * or introduce a separately versioned fragment contract before continuing.
 */
export function closureInventoryPage(inventory: ClosureInventory, request: ClosureInventoryPageRequest): ClosureInventoryPage {
  checked(inventory); exact(request, ['maxItems', 'maxCodePoints', 'maxBytes'], ['cursor']);
  integer(request.maxItems, 1, CODE, 'Page item budget'); integer(request.maxCodePoints, 1, CODE, 'Page code-point budget'); integer(request.maxBytes, 1, CODE, 'Page byte budget');
  let offset = 0;
  if (request.cursor !== undefined) {
    exact(request.cursor, ['inventoryHash', 'offset']); hash(request.cursor.inventoryHash, CODE, 'Cursor inventory hash'); integer(request.cursor.offset, 0, CODE, 'Page offset');
    if (request.cursor.inventoryHash !== inventory.hash || request.cursor.offset > inventory.items.length) fail('Cursor belongs to a different inventory or is outside its bounds.', 'CLOSURE_INVENTORY_CURSOR_CHANGED');
    offset = request.cursor.offset;
  }
  const page = (items: ClosureInventoryItem[]): ClosureInventoryPage => ({ version: 'closure-inventory-page-v1', inventoryHash: inventory.hash,
    total: inventory.items.length, offset, items, next: offset + items.length < inventory.items.length ? { inventoryHash: inventory.hash, offset: offset + items.length } : null });
  const fits = (value: ClosureInventoryPage): boolean => { const serialized = JSON.stringify(value); return [...serialized].length <= request.maxCodePoints && Buffer.byteLength(serialized, 'utf8') <= request.maxBytes; };
  let result = page([]);
  if (!fits(result)) fail('Page metadata alone exceeds the requested serialized budget.', 'CLOSURE_INVENTORY_PAGE_TOO_SMALL');
  for (let index = offset; index < inventory.items.length && result.items.length < request.maxItems; index++) {
    const trial = page([...result.items, inventory.items[index]!]);
    if (!fits(trial)) { if (!result.items.length) fail(`Source ${inventory.items[index]!.id} exceeds the requested serialized page budget.`, 'CLOSURE_INVENTORY_ITEM_TOO_LARGE'); break; }
    result = trial;
  }
  return structuredClone(result);
}
