import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import type { Project } from '../core/types.js';
import { currentApprovedDesign, loadCreativeDesign } from '../creation/design-storage.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { buildHistoricalClosureInventory } from './inventory-source.js';
import { verifyBookReadingManifest } from './reading-source.js';
import type { BookClosureSourceSnapshot } from './source-snapshot.js';
import type { ClosureInventoryIntent, ClosureInventoryPage } from './inventory-types.js';
import type { ClosureInventoryItem, ClosureStoredInventory } from './inventory-types.js';
import { closureIntentFromInventory, closureInventorySourcePart, fragmentClosureInventory, restoreClosureInventory } from './inventory-fragments.js';
import type { BookMaterialImpactSource, BookReviewBasis, BookReviewInventoryLimits, BookReviewUnit } from './task-types.js';
import { materialImpactBasisCurrent, rebuildMaterialImpactSources } from '../creation/material-impact-source.js';

export const DEFAULT_BOOK_REVIEW_INVENTORY_LIMITS: Readonly<BookReviewInventoryLimits> = Object.freeze({ maxItems: 32, maxCodePoints: 16000, maxBytes: 64000 });
export function reviewNeed(value: unknown, code = 'BOOK_REVIEW_SOURCE_MISMATCH'): asserts value {
  if (!value) throw new DomainError(code, 'Book review requires the exact frozen published sources and bounded host retrievals.');
}
export const reviewSame = (a: unknown, b: unknown) => hashNarrativeValue(a) === hashNarrativeValue(b);
/** Impact evidence is deliberately not a whole-book verdict or a repair plan.
 * Apply this at both live admission and replay of any stored final-stage rows. */
export function assertWholeBookReviewTask(db: DatabaseSync, projectId: string, taskId: string): void {
  const row = db.prepare('SELECT basis FROM book_review_tasks WHERE id=? AND project_id=?').get(taskId, projectId);
  reviewNeed(row, 'BOOK_REVIEW_NOT_FOUND');
  reviewNeed(JSON.parse(String(row.basis)).version !== 'book-review-basis-v3', 'MATERIAL_IMPACT_NOT_WHOLE_BOOK');
}
export function reviewMeasure(value: unknown) { const text = JSON.stringify(value); return { payloadCodePoints: [...text].length, payloadBytes: Buffer.byteLength(text) }; }
export function reviewInventoryLimits(input: BookReviewInventoryLimits = { ...DEFAULT_BOOK_REVIEW_INVENTORY_LIMITS }): BookReviewInventoryLimits {
  reviewNeed(input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length === 3, 'INVALID_INPUT');
  for (const [key, minimum, maximum] of [['maxItems', 1, 100], ['maxCodePoints', 512, 16000], ['maxBytes', 512, 64000]] as const)
    reviewNeed(Number.isSafeInteger(input[key]) && input[key] >= minimum && input[key] <= maximum, 'INVALID_INPUT');
  return { maxItems: input.maxItems, maxCodePoints: input.maxCodePoints, maxBytes: input.maxBytes };
}
export function compileBookReviewStorage(snapshot: BookClosureSourceSnapshot, intent: ClosureInventoryIntent, inventoryLimits: BookReviewInventoryLimits,
  version: BookReviewBasis['version'] = 'book-review-basis-v2', materialImpact?: BookMaterialImpactSource) {
  reviewNeed(version === 'book-review-basis-v1' || version === 'book-review-basis-v2' || version === 'book-review-basis-v3');
  reviewNeed((version === 'book-review-basis-v3') === (materialImpact !== undefined));
  reviewNeed(hashNarrativeValue({ ...intent, explicitExpectations: [...(intent.explicitExpectations ?? [])]
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) }) === snapshot.inventory.intentHash);
  const { chapters, units: prose, ...reading } = snapshot.reading;
  const { items, ...inventory } = version === 'book-review-basis-v1' ? snapshot.inventory : fragmentClosureInventory(snapshot.inventory);
  const units: BookReviewUnit[] = prose.map(unit => {
    const last = unit.ranges.at(-1)!;
    const body = { id: unit.id, ordinal: unit.ordinal, kind: 'prose' as const, view: 'reader-sequential' as const,
      readerPrefix: { chapter: last.chapter, candidateId: last.candidateId, end: last.end }, prose: unit, inventory: null };
    return { ...body, hash: hashNarrativeValue(body) };
  });
  let offset = 0;
  while (offset < items.length) {
    // The host has already validated this complete source inventory. Do not
    // repeat its O(N) validation for each bounded page in a million-word book.
    const make = (selected: typeof items): ClosureInventoryPage => ({ version: version === 'book-review-basis-v1' ? 'closure-inventory-page-v1' : 'closure-inventory-page-v2',
      ...(inventory.version === 'closure-inventory-v2' ? { sourceInventoryHash: inventory.sourceInventoryHash } : {}), inventoryHash: inventory.hash,
      total: items.length, offset, items: selected, next: offset + selected.length < items.length ? { inventoryHash: inventory.hash, offset: offset + selected.length } : null });
    let page = make([]);
    for (let at = offset; at < items.length && page.items.length < inventoryLimits.maxItems; at++) {
      const trial = make([...page.items, items[at]!]), size = reviewMeasure(trial);
      if (size.payloadBytes > inventoryLimits.maxBytes || size.payloadCodePoints > inventoryLimits.maxCodePoints) break;
      page = trial;
    }
    reviewNeed(page.items.length > 0, 'BOOK_REVIEW_ITEM_FRAGMENT_REQUIRED');
    const body = { id: `inventory-${offset}`, ordinal: units.length, kind: 'inventory' as const, view: 'author-audit' as const,
      readerPrefix: null, prose: null, inventory: { offset, itemIds: page.items.map(item => item.id), payloadHash: hashNarrativeValue(page), ...reviewMeasure(page),
        ...(version !== 'book-review-basis-v1' ? { sourceParts: page.items.map(closureInventorySourcePart) } : {}) } };
    units.push({ ...body, hash: hashNarrativeValue(body) }); offset += page.items.length;
  }
  const body = { version, projectId: snapshot.projectId,
    canonRevision: snapshot.canonRevision, policyHash: snapshot.policyHash,
    intent: version === 'book-review-basis-v1' ? intent : { version: 'closure-intent-ref-v1' as const, hash: snapshot.inventory.intentHash }, designRef: inventory.designRef, planRef: snapshot.planRef,
    reading, inventory, inventoryLimits, sourceCount: chapters.length, inventoryCount: items.length, unitCount: units.length,
    sourceBasisHash: snapshot.basisHash, unitsHash: hashNarrativeValue(units.map(unit => ({ id: unit.id, hash: unit.hash }))),
    ...(version === 'book-review-basis-v3' ? { materialImpact: structuredClone(materialImpact) } : {}) };
  const basis = { ...body, basisHash: hashNarrativeValue(body) } as BookReviewBasis;
  reviewNeed(reviewMeasure(basis).payloadBytes <= 64000 && reviewMeasure(basis).payloadCodePoints <= 16000, 'BOOK_REVIEW_ITEM_FRAGMENT_REQUIRED');
  return { basis, sources: chapters, inventory: items, units };
}
/** Current pointers are cheap identity checks. Actual bytes are verified on
 * retrieval and the complete historical universe is rebuilt on archive replay. */
export function bookReviewBasisCurrent(db: DatabaseSync, basis: BookReviewBasis): boolean {
  if (basis.version === 'book-review-basis-v3') return materialImpactBasisCurrent(db, basis);
  const row = db.prepare('SELECT * FROM projects WHERE id=?').get(basis.projectId); if (!row) return false;
  const intent = { projectId: basis.projectId, title: String(row.title), brief: String(row.brief), genres: JSON.parse(String(row.genres)) as string[] };
  if (row.canon_revision !== basis.canonRevision || row.chapter_count !== basis.sourceCount || row.policy_hash !== basis.policyHash) return false;
  if (basis.version === 'book-review-basis-v1') {
    if (row.title !== basis.intent.title || row.brief !== basis.intent.brief || !reviewSame(intent.genres, basis.intent.genres)) return false;
  } else if (basis.version !== 'book-review-basis-v2' || basis.intent.version !== 'closure-intent-ref-v1'
    || hashNarrativeValue({ ...intent, explicitExpectations: [] }) !== basis.intent.hash) return false;
  const plan = db.prepare('SELECT p.payload FROM narrative_heads h JOIN narrative_plans p ON p.project_id=h.project_id AND p.revision=h.revision WHERE h.project_id=?').get(basis.projectId);
  const planValue = plan ? JSON.parse(String(plan.payload)) : null;
  if (!reviewSame(planValue ? { id: planValue.id, revision: planValue.revision, hash: hashNarrativeValue(planValue) } : null, basis.planRef)) return false;
  const project: Project = { id: basis.projectId, title: String(row.title), genres: JSON.parse(String(row.genres)), brief: String(row.brief),
    canonRevision: Number(row.canon_revision), acceptedChapterCount: Number(row.chapter_count), policy: JSON.parse(String(row.policy)), policyHash: String(row.policy_hash) };
  // Reading the creation head performs its existing bounded integrity replay;
  // it never reads the full accepted manuscript.
  const design = currentApprovedDesign(db, project);
  if (!reviewSame(design?.ref ?? null, basis.designRef)) return false;
  const accepted = db.prepare(`SELECT a.chapter,a.candidate_id,a.canon_revision,json_extract(c.payload,'$.textHash') AS text_hash
    FROM accepted a LEFT JOIN candidates c ON c.id=a.candidate_id AND c.project_id=a.project_id WHERE a.project_id=? ORDER BY a.chapter`).all(basis.projectId);
  return accepted.length === basis.sourceCount && hashNarrativeValue(accepted.map(r => ({ chapter: r.chapter, candidateId: r.candidate_id,
    canonRevision: r.canon_revision, textHash: r.text_hash }))) === basis.reading.identityHash;
}
/** Reconstruct from durable historic source authority, not supplied item rows. */
export function rebuildBookReviewStorage(db: DatabaseSync, basis: BookReviewBasis, storedReading: import('./reading-types.js').BookReadingManifest,
  storedInventory: ClosureInventoryItem[] = []) {
  reviewNeed(db.isTransaction);
  if (basis.version === 'book-review-basis-v3') {
    const intent = closureIntentFromInventory(restoreClosureInventory({ ...basis.inventory, items: storedInventory } as ClosureStoredInventory));
    const source = rebuildMaterialImpactSources(db, basis, storedReading, intent);
    return compileBookReviewStorage(source.snapshot, source.intent, reviewInventoryLimits(basis.inventoryLimits), basis.version, source.materialImpact);
  }
  const row = db.prepare('SELECT * FROM projects WHERE id=?').get(basis.projectId); reviewNeed(row);
  const policy = db.prepare('SELECT payload FROM policy_versions WHERE project_id=? AND hash=?').get(basis.projectId, basis.policyHash); reviewNeed(policy);
  const intent = basis.version === 'book-review-basis-v1' ? basis.intent
    : closureIntentFromInventory(restoreClosureInventory({ ...basis.inventory, items: storedInventory } as ClosureStoredInventory));
  reviewNeed(basis.version === 'book-review-basis-v1' || basis.version === 'book-review-basis-v2' && basis.intent.hash === basis.inventory.intentHash);
  const project: Project = { id: basis.projectId, title: intent.title, genres: intent.genres, brief: intent.brief,
    canonRevision: basis.canonRevision, acceptedChapterCount: basis.sourceCount, policy: JSON.parse(String(policy.payload)), policyHash: basis.policyHash };
  verifyBookReadingManifest(db, project, storedReading, false);
  const design = basis.designRef ? loadCreativeDesign(db, project, basis.designRef) : null;
  reviewNeed(reviewSame(design?.ref ?? null, basis.designRef));
  const inventory = buildHistoricalClosureInventory(db, intent, design, basis.canonRevision, basis.sourceCount);
  let planRef: BookReviewBasis['planRef'] = null;
  if (basis.planRef) {
    const plan = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(basis.projectId, basis.planRef.revision); reviewNeed(plan);
    const value = JSON.parse(String(plan.payload)); planRef = { id: value.id, revision: value.revision, hash: hashNarrativeValue(value) };
  }
  reviewNeed(reviewSame(planRef, basis.planRef));
  const original = { version: 'book-closure-basis-v1', projectId: basis.projectId, canonRevision: basis.canonRevision,
    policyHash: basis.policyHash, planRef, readingHash: storedReading.hash, inventoryHash: inventory.hash };
  return compileBookReviewStorage({ version: 'book-closure-sources-v1', projectId: basis.projectId, canonRevision: basis.canonRevision,
    policyHash: basis.policyHash, restorationGeneration: 0, planRef, reading: storedReading, inventory, basisHash: hashNarrativeValue(original) },
    intent, reviewInventoryLimits(basis.inventoryLimits), basis.version);
}
