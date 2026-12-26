import { DomainError } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { compileBookSourceCandidateSet, compileBookSourceCandidateDocument } from './source-candidate-domain.js';
import { bookSourceCandidateBasis, buildBookSourceReviewV2Input, compileBookSourceCandidateRecords } from './source-review-v2-domain.js';
import { grant, partGrants, requiresIssue } from './source-review-persistence.js';
import type { Frozen } from './source-review-persistence.js';
import type { BookSourceCandidateBasis, BookSourceCandidateRecord, BookSourceCandidateSet, CompiledBookSourceCandidateSet } from './source-candidate-types.js';
import type { BookSourceReviewInputV2, BookSourceReviewScopeV2, BookSourceReviewSubmissionV2, BookSourceReviewCandidatePage, BookSourceReviewDependencyV2 } from './source-review-types.js';
import type { CompiledBookReviewDocument } from './review-document-types.js';
import type { BookReviewSynthesisRun } from './synthesis-persistence-types.js';
import type { ClosureSourceGrant } from './ledger-types.js';
import type { ClosureInventoryItem } from './inventory-types.js';
import { bookSourceReviewImage } from './source-review-image.js';
import { compileBookVisualRequirement, bookVisualRequirementDescriptionGrants } from './visual-requirement.js';

export function sourceV2Need(value: unknown, code = 'BOOK_SOURCE_REVIEW_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Source review requires exact admitted producer records, complete candidate pages and replayed registration batches.');
}
export const sourceV2Same = (a: unknown, b: unknown) => hash(a) === hash(b);
export interface StoredBookSourceReviewV2 {
  id: string; projectId: string; taskId: string; runId: string; scopeId: string; requestId: string;
  submission: BookSourceReviewSubmissionV2; hash: string; createdAt: number;
}
export interface SourceV2Work {
  input: BookSourceReviewInputV2; result: StoredBookSourceReviewV2 | null;
  /** Host-only complete producer universe, never serialized into a prompt. */
  records: BookSourceCandidateRecord[];
}
const need: typeof sourceV2Need = sourceV2Need;
const same = sourceV2Same;
/** Lifetime is one read/replay or Store transaction. The cache contains only
 * deterministic compilations of that replay's immutable, already checked work.
 * It never caches admission, raw delivery, request outcome or ledger authority. */
export class SourceV2CompileCache {
  readonly inputs = new Map<string, BookSourceReviewInputV2>();
  private readonly dependencies = new WeakMap<SourceV2Work, BookSourceReviewDependencyV2>();
  private readonly sets = new WeakMap<BookSourceCandidateRecord[], Map<string, CompiledBookSourceCandidateSet>>();
  private readonly groups = new Map<string, CompiledBookSourceCandidateSet>();
  private readonly documents = new Map<string, CompiledBookReviewDocument>();
  set(basis: BookSourceCandidateBasis, records: BookSourceCandidateRecord[]): CompiledBookSourceCandidateSet {
    const key = hash(basis), known = this.sets.get(records)?.get(key); if (known) return known;
    const compiled = compileBookSourceCandidateSet(basis, records);
    for (const values of [records, compiled.records]) {
      const byBasis = this.sets.get(values) ?? new Map<string, CompiledBookSourceCandidateSet>(); byBasis.set(key, compiled); this.sets.set(values, byBasis);
    }
    return compiled;
  }
  group(basis: BookSourceCandidateBasis, entries: SourceV2Work[]): CompiledBookSourceCandidateSet {
    const key = JSON.stringify([basis, entries.map(entry => { need(entry.result); return [entry.result.id, entry.result.hash]; })]);
    const known = this.groups.get(key); if (known) return known;
    const compiled = this.set(basis, entries.length === 1 ? entries[0]!.records : entries.flatMap(entry => entry.records));
    this.groups.set(key, compiled); return compiled;
  }
  dependency(entry: SourceV2Work): BookSourceReviewDependencyV2 {
    const known = this.dependencies.get(entry); if (known) return known;
    need(entry.result); const dependency: BookSourceReviewDependencyV2 = { version: 'book-source-review-projection-v1', resultId: entry.result.id,
      resultHash: entry.result.hash, requestId: entry.result.requestId, purpose: entry.input.scope.purpose, status: entry.result.submission.status,
      summary: entry.result.submission.summary, candidateSet: this.set(bookSourceCandidateBasis(entry.input.scope), entry.records).commitment };
    this.dependencies.set(entry, dependency); return dependency;
  }
  document(basis: BookSourceCandidateBasis, record: BookSourceCandidateRecord): CompiledBookReviewDocument {
    const key = JSON.stringify([basis, record.producer]), known = this.documents.get(key); if (known) return known;
    const compiled = compileBookSourceCandidateDocument(basis, record); this.documents.set(key, compiled); return compiled;
  }
}
export function sourceV2OutputRecords(input: BookSourceReviewInputV2, result: StoredBookSourceReviewV2, prior: SourceV2Work[],
  cache = new SourceV2CompileCache()): BookSourceCandidateRecord[] {
  const dependencies = input.scope.dependencies.map(dep => {
    const entry = prior.find(item => item.result?.id === dep.resultId); need(entry?.result);
    need(same(cache.dependency(entry), dep)); return entry;
  });
  const basis = bookSourceCandidateBasis(input.scope);
  const inherited = cache.group(basis, dependencies);
  need(same(inherited.commitment, input.scope.candidateSet));
  const fresh = compileBookSourceCandidateRecords(input, result.submission, { scopeId: input.scopeId, scopeHash: input.scopeHash,
    resultId: result.id, resultHash: result.hash, requestId: result.requestId });
  // No mutation of a retained producer or array is permitted. A page with no
  // fresh proposals can share the same immutable host universe as its input.
  return fresh.length ? cache.set(basis, [...inherited.records, ...fresh]).records : inherited.records;
}
/** Deterministic bounded source DAG. A completed page chain replaces its exact
 * original frontier group once; fresh page proposals do not extend that chain. */
export function nextSourceV2Input(run: BookReviewSynthesisRun, frozen: Frozen, ledgerHash: string,
  prior: SourceV2Work[], classified: ReadonlySet<string>, cache = new SourceV2CompileCache()): BookSourceReviewInputV2 | null {
  need(run.importedLeafCount === run.leafCount, 'BOOK_REVIEW_LEAF_INCOMPLETE');
  const pending = prior.filter(entry => !entry.result); need(pending.length <= 1);
  if (pending.length) {
    need(prior.at(-1) === pending[0]); const expected = nextSourceV2Input(run, frozen, ledgerHash, prior.slice(0, -1), classified, cache);
    need(expected && same(expected, pending[0]!.input), 'CLOSURE_LEDGER_CHANGED'); return expected;
  }
  const manifest = new Map(frozen.manifest.items.map(item => [item.itemId, item]));
  const roots = new Map(prior.filter(entry => entry.input.scope.purpose === 'source-classify').map(entry => [entry.input.scope.source.itemId, entry]));
  for (const entry of roots.values()) need(classified.has(entry.input.scopeId), 'BOOK_SOURCE_REGISTRATION_INCOMPLETE');
  function base(item: ClosureInventoryItem, purpose: BookSourceReviewScopeV2['purpose'], part: BookSourceReviewScopeV2['part'], dependencies: SourceV2Work[]) {
    const visual = frozen.legacyImageSources?.has(item.id) ? undefined : bookSourceReviewImage(item);
    const visualRequirement = !visual || frozen.legacyVisualRequirementSources?.has(item.id) ? undefined : compileBookVisualRequirement(item);
    if (visual && requiresIssue(item) && !frozen.legacyVisualRequirementSources?.has(item.id) && !visualRequirement)
      throw new DomainError('BOOK_VISUAL_REQUIREMENT_DESCRIPTION_REQUIRED', 'A new required reference image needs an explicit author description before manuscript review. Add the requirement and start a review of the updated material version.');
    const scope = { version: 'book-source-review-scope-v2' as const, projectId: run.projectId, taskId: run.taskId, basisHash: run.basisHash,
      runId: run.id, inputLedgerHash: ledgerHash, inventoryHash: run.logicalInventoryHash, physicalInventoryHash: run.physicalInventoryHash,
      manifestHash: run.sourceManifestHash, purpose, source: { itemId: item.id, contentHash: item.contentHash, kind: item.kind,
        status: item.status, origin: item.origin, requiresIssue: requiresIssue(item), requiresPixels: manifest.get(item.id)!.requiresPixels },
      part, grants: [] as ClosureSourceGrant[], dependencies: dependencies.map(entry => cache.dependency(entry)), candidatePage: null,
      ...(visual ? { visual } : {}), ...(visualRequirement ? { visualRequirement } : {}),
      ...(frozen.materialImpact ? { materialImpact: frozen.materialImpact } : {}) };
    const basis = { projectId: run.projectId, taskId: run.taskId, runId: run.id, basisHash: run.basisHash, inventoryHash: run.logicalInventoryHash,
      physicalInventoryHash: run.physicalInventoryHash, manifestHash: run.sourceManifestHash, sourceId: item.id, sourceHash: item.contentHash };
    return { ...scope, candidateSet: cache.group(basis, dependencies).commitment };
  }
  function make(item: ClosureInventoryItem, purpose: BookSourceReviewScopeV2['purpose'], part: BookSourceReviewScopeV2['part'], dependencies: SourceV2Work[],
    page: BookSourceReviewCandidatePage | null = null, traversal: BookSourceCandidateRecord[] = []): BookSourceReviewInputV2 {
    const cacheKey = JSON.stringify([item.id, item.contentHash, ledgerHash, purpose, part,
      dependencies.map(entry => { need(entry.result); return [entry.result.id, entry.result.hash]; }),
      page ? [page.candidateSet.hash, page.candidateIndex, page.manifest.documentId, page.page.index] : null]);
    const cached = cache.inputs.get(cacheKey); if (cached) return cached;
    const scope: BookSourceReviewScopeV2 = { ...base(item, purpose, part, dependencies), candidatePage: page };
    if (part) scope.grants = [...partGrants(frozen, item, part.partId, run.basisHash),
      ...(scope.visualRequirement ? bookVisualRequirementDescriptionGrants(item, run.basisHash) : [])];
    if (page) {
      const current = traversal[page.candidateIndex]; need(current && same(current.producer, page.producer));
      const grants = (record: BookSourceCandidateRecord) => record.candidate.evidence.map(evidence => {
        const original = frozen.logical.get(evidence.sourceId); need(original);
        const exact = grant(original, run.basisHash, evidence.start, evidence.end);
        need(exact.kind === evidence.kind && exact.textHash === evidence.textHash && exact.text === evidence.quote); return exact;
      });
      scope.grants = [...new Map(grants(current).map(value => [value.id, value])).values()];
      // These are actual frozen originals, not candidate summaries. Optional
      // neighboring quotes allow cross-source reasoning within the same budget.
      buildBookSourceReviewV2Input(scope);
      const neighbors = [traversal[page.candidateIndex - 1], traversal[page.candidateIndex + 1], ...traversal].filter((value): value is BookSourceCandidateRecord => !!value);
      for (const record of neighbors) for (const extra of grants(record)) {
        if (scope.grants.some(value => value.id === extra.id) || scope.grants.length >= 64) continue;
        const candidate = { ...scope, grants: [...scope.grants, extra] };
        try { buildBookSourceReviewV2Input(candidate); scope.grants.push(extra); }
        catch (error) { if (!(error instanceof DomainError) || error.code !== 'BOOK_REVIEW_PAYLOAD_TOO_LARGE') throw error; }
      }
    }
    const input = buildBookSourceReviewV2Input(scope); cache.inputs.set(cacheKey, input); return input;
  }
  function pages(item: ClosureInventoryItem, group: SourceV2Work[]) {
    const initial = base(item, 'source-reduce', null, group), all = cache.group(bookSourceCandidateBasis(initial), group);
    return { set: all.commitment, records: all.records };
  }
  function first(item: ClosureInventoryItem, group: SourceV2Work[], set: BookSourceCandidateSet, records: BookSourceCandidateRecord[]) {
    if (!records.length) return make(item, 'source-reduce', null, group);
    const record = records[0]!, document = cache.document(set.basis, record);
    return make(item, 'source-reduce', null, group, { candidateSet: set, candidateIndex: 0, producer: record.producer,
      manifest: document.manifest, page: document.pages[0]! }, records);
  }
  function visit(itemId: string): BookSourceReviewInputV2 | null {
    if (roots.has(itemId)) return null;
    const item = frozen.logical.get(itemId), membership = manifest.get(itemId); need(item && membership);
    for (const child of membership.children) { const next = visit(child.itemId); if (next) return next; }
    const local = prior.filter(entry => entry.input.scope.source.itemId === itemId);
    for (const part of membership.parts) if (!local.some(entry => entry.input.scope.purpose === 'source-part' && entry.input.scope.part?.partId === part.partId))
      return make(item, 'source-part', { partId: part.partId, contentHash: part.contentHash }, []);
    let frontier = [...membership.parts.map(part => local.find(entry => entry.input.scope.purpose === 'source-part' && entry.input.scope.part?.partId === part.partId)!),
      ...membership.children.map(child => roots.get(child.itemId)!)];
    need(frontier.length > 0 && frontier.every(entry => entry?.result));
    const reductions = local.filter(entry => entry.input.scope.purpose === 'source-reduce'); let consumed = 0;
    for (;;) {
      let size = Math.min(16, frontier.length), traversal: ReturnType<typeof pages> | undefined;
      for (; size >= 1; size--) {
        const group = frontier.slice(0, size); traversal = pages(item, group);
        try { first(item, group, traversal.set, traversal.records); break; }
        catch (error) { if (!(error instanceof DomainError) || error.code !== 'BOOK_REVIEW_PAYLOAD_TOO_LARGE') throw error; }
      }
      need(size > 0 && traversal && (frontier.length === 1 || size >= 2), 'BOOK_REVIEW_PAYLOAD_TOO_LARGE');
      const group = frontier.slice(0, size), final = size === frontier.length;
      if (!traversal.records.length && final) { need(consumed === reductions.length); return make(item, 'source-classify', null, group); }
      let dependencies = group, last: SourceV2Work | undefined;
      const accept = (expected: BookSourceReviewInputV2): BookSourceReviewInputV2 | null => {
        const existing = reductions[consumed]; if (!existing) return expected;
        // Both inputs were validated in this replay. A cache hit returns the
        // same object; rehashing it twice for every historical page adds no
        // comparison. Distinct objects still require the original full hash.
        need((existing.input === expected || same(existing.input, expected)) && existing.result);
        consumed++; last = existing; dependencies = [existing]; return null;
      };
      if (!traversal.records.length) { const next = accept(make(item, 'source-reduce', null, group)); if (next) return next; }
      for (let index = 0; index < traversal.records.length; index++) {
        const record = traversal.records[index]!, document = cache.document(traversal.set.basis, record);
        for (const page of document.pages) {
          const next = accept(make(item, 'source-reduce', null, dependencies, { candidateSet: traversal.set, candidateIndex: index,
            producer: record.producer, manifest: document.manifest, page }, traversal.records)); if (next) return next;
        }
      }
      need(last);
      if (final) { need(consumed === reductions.length); return make(item, 'source-classify', null, [last]); }
      frontier = [...frontier.slice(size), last];
    }
  }
  for (const item of frozen.manifest.items) { const next = visit(item.itemId); if (next) return next; }
  return null;
}
