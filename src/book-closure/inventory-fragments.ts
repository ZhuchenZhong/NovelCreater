import { DomainError, hashText } from '../core/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { closureInventoryCanonicalText, validateClosureInventoryStructure } from './inventory.js';
import type { ClosureInventory, ClosureInventoryIntent, ClosureInventoryItem, ClosureInventorySourcePart,
  ClosureStoredInventory } from './inventory-types.js';

/** The page budget remains independent. These are per-item ceilings, measured
 * AFTER JSON escaping, and never authorize a larger provider prompt. */
export const CLOSURE_ITEM_FRAGMENT_LIMITS = Object.freeze({ textCodePoints: 4000, itemCodePoints: 10000, itemBytes: 32000 });
const recipe = 'closure-item-json-v1' as const;
const headerKind = 'closure-fragment-header-v1', fragmentKind = 'closure-fragment-v1';
interface Commitment {
  recipe: typeof recipe; itemId: string; itemHash: string; contentHash: string;
  textHash: string; codePoints: number; bytes: number;
}
interface Header extends Commitment { fragmentCount: number; fragmentsHash: string }
interface Fragment extends Commitment { ordinal: number; start: number; end: number; text: string; fragmentHash: string }
const need = (value: unknown): void => { if (!value) throw new DomainError('CLOSURE_INVENTORY_FRAGMENT_CHANGED', 'Inventory fragments must preserve every exact original source, with no missing, repeated or substituted range.'); };
const same = (a: unknown, b: unknown) => hashNarrativeValue(a) === hashNarrativeValue(b);
const measure = (value: unknown) => { const text = JSON.stringify(value); return { codePoints: [...text].length, bytes: Buffer.byteLength(text) }; };
const fits = (value: unknown) => { const size = measure(value); return size.codePoints <= CLOSURE_ITEM_FRAGMENT_LIMITS.itemCodePoints && size.bytes <= CLOSURE_ITEM_FRAGMENT_LIMITS.itemBytes; };
const isHeader = (item: ClosureInventoryItem) => item.kind === headerKind;
const isFragment = (item: ClosureInventoryItem) => item.kind === fragmentKind;
const partIdentity = (item: ClosureInventoryItem) => ({ id: item.id, contentHash: item.contentHash,
  start: (item.content as Fragment).start, end: (item.content as Fragment).end });

function fragmentItem(original: ClosureInventoryItem, content: Fragment): ClosureInventoryItem {
  const source = { projectId: original.source.projectId, domain: 'inventory-fragment' as const,
    key: `${original.id}/${content.ordinal}`, version: original.source.version };
  return { id: `closure-source-${hashNarrativeValue(source)}`, source, sourceHash: original.sourceHash,
    origin: original.origin, kind: fragmentKind, status: original.status, label: `完整来源片段 ${content.ordinal + 1}`,
    content, contentHash: hashNarrativeValue(content), candidateId: original.candidateId,
    canonRevision: original.canonRevision, chapter: original.chapter, evidence: [], previousId: null, supersededBy: null };
}

/** Pure v2 storage compiler. V1 extraction and archive units remain unchanged.
 * The complete original item includes its unabridged label, content, provenance,
 * evidence and historical links. A compact header is never its substitute. */
export function fragmentClosureInventory(inventory: ClosureInventory): ClosureStoredInventory {
  validateClosureInventoryStructure(inventory);
  const items: ClosureInventoryItem[] = [];
  for (const original of inventory.items) {
    need(!isHeader(original) && !isFragment(original));
    if (fits(original)) { items.push(structuredClone(original)); continue; }
    const text = closureInventoryCanonicalText(original), chars = [...text];
    const base: Commitment = { recipe, itemId: original.id, itemHash: hashNarrativeValue(original),
      contentHash: original.contentHash, textHash: hashText(text), codePoints: chars.length, bytes: Buffer.byteLength(text) };
    const fragments: ClosureInventoryItem[] = [];
    let start = 0;
    while (start < chars.length) {
      const make = (end: number) => { const part = chars.slice(start, end).join('');
        return fragmentItem(original, { ...base, ordinal: fragments.length, start, end, text: part, fragmentHash: hashText(part) }); };
      let low = start + 1, high = Math.min(chars.length, start + CLOSURE_ITEM_FRAGMENT_LIMITS.textCodePoints), best = start;
      while (low <= high) { const mid = Math.floor((low + high) / 2); if (fits(make(mid))) { best = mid; low = mid + 1; } else high = mid - 1; }
      if (best === start) throw new DomainError('CLOSURE_INVENTORY_ITEM_TOO_LARGE', 'A fragment envelope cannot fit the fixed per-item budget.');
      fragments.push(make(best)); start = best;
    }
    const content: Header = { ...base, fragmentCount: fragments.length, fragmentsHash: hashNarrativeValue(fragments.map(partIdentity)) };
    const header: ClosureInventoryItem = { ...structuredClone(original), kind: headerKind, label: '完整来源（分片）', evidence: [],
      content, contentHash: hashNarrativeValue(content) };
    if (!fits(header)) throw new DomainError('CLOSURE_INVENTORY_ITEM_TOO_LARGE', 'A source identity cannot fit the fixed fragment header budget.');
    items.push(header, ...fragments);
  }
  const { hash: sourceInventoryHash, items: _items, version: _version, ...metadata } = inventory;
  const body = { ...metadata, version: 'closure-inventory-v2' as const, sourceInventoryHash, fragmentRecipe: recipe, logicalItemCount: inventory.items.length, items };
  return { ...body, hash: hashNarrativeValue(body) };
}

/** Reassembles on the host only. Recompilation enforces the exact recipe, all
 * ranges, identities and ordering, not merely an attacker-resigned checksum.
 * The caller must additionally compare this with authoritative historic input. */
export function restoreClosureInventory(inventory: ClosureInventory | ClosureStoredInventory): ClosureInventory {
  if (inventory.version === 'closure-inventory-v1') { validateClosureInventoryStructure(inventory); return structuredClone(inventory); }
  need(inventory.version === 'closure-inventory-v2' && inventory.fragmentRecipe === recipe && Array.isArray(inventory.items));
  const { hash, items, sourceInventoryHash, fragmentRecipe: _recipe, logicalItemCount, version: _version, ...metadata } = inventory;
  need(hashNarrativeValue({ ...metadata, version: inventory.version, sourceInventoryHash, fragmentRecipe: _recipe, logicalItemCount, items }) === hash);
  const originals: ClosureInventoryItem[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!; need(item && typeof item === 'object' && fits(item) && !isFragment(item));
    if (!isHeader(item)) { originals.push(structuredClone(item)); continue; }
    const header = item.content as Header;
    need(header && header.recipe === recipe && header.itemId === item.id && Number.isSafeInteger(header.fragmentCount)
      && header.fragmentCount > 0 && header.fragmentCount <= items.length - index - 1);
    const fragments: ClosureInventoryItem[] = []; let end = 0; const text: string[] = [];
    for (let ordinal = 0; ordinal < header.fragmentCount; ordinal++) {
      const part = items[++index]!, fragment = part?.content as Fragment;
      need(part && isFragment(part) && fits(part) && fragment && typeof fragment.text === 'string'
        && fragment.ordinal === ordinal && fragment.start === end && fragment.end === end + [...fragment.text].length
        && fragment.end > fragment.start && fragment.fragmentHash === hashText(fragment.text)
        && fragment.itemId === item.id && fragment.itemHash === header.itemHash && fragment.contentHash === header.contentHash
        && fragment.textHash === header.textHash && fragment.codePoints === header.codePoints && fragment.bytes === header.bytes);
      end = fragment.end; text.push(fragment.text); fragments.push(part);
    }
    const joined = text.join('');
    need(end === header.codePoints && Buffer.byteLength(joined) === header.bytes && hashText(joined) === header.textHash
      && hashNarrativeValue(fragments.map(partIdentity)) === header.fragmentsHash);
    let original: ClosureInventoryItem;
    try { original = JSON.parse(joined) as ClosureInventoryItem; } catch { throw new DomainError('CLOSURE_INVENTORY_FRAGMENT_CHANGED', 'The exact source item could not be reassembled.'); }
    need(original && original.id === item.id && original.contentHash === header.contentHash && hashNarrativeValue(original) === header.itemHash
      && closureInventoryCanonicalText(original) === joined);
    originals.push(original);
  }
  const original: ClosureInventory = { ...metadata, version: 'closure-inventory-v1', items: originals, hash: sourceInventoryHash };
  need(originals.length === logicalItemCount);
  validateClosureInventoryStructure(original);
  need(same(fragmentClosureInventory(original), inventory));
  return original;
}

/** Original logical intent, including arbitrarily long brief/expectations,
 * recovered from exact inventory values rather than duplicated in a task head. */
export function closureIntentFromInventory(inventory: ClosureInventory): ClosureInventoryIntent {
  validateClosureInventoryStructure(inventory);
  const fields = new Map(inventory.items.filter(item => item.source.domain === 'intent').map(item => [item.source.key, item]));
  const title = fields.get('/title')?.content, genres = fields.get('/genres')?.content, brief = fields.get('/brief')?.content;
  need(typeof title === 'string' && Array.isArray(genres) && genres.every(item => typeof item === 'string') && typeof brief === 'string');
  const explicitExpectations = [...fields.values()].filter(item => item.kind === 'author-expectation')
    .map(item => item.content as { id: string; text: string }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const intent: ClosureInventoryIntent = { projectId: inventory.projectId, title: title as string, genres: genres as string[], brief: brief as string, explicitExpectations };
  need(hashNarrativeValue(intent) === inventory.intentHash);
  return intent;
}

/** Page-local completeness information. Only complete-source includes the
 * complete original item; fragment and header never authorize parent review. */
export function closureInventorySourcePart(item: ClosureInventoryItem): ClosureInventorySourcePart {
  if (isHeader(item) || isFragment(item)) { const content = item.content as Commitment;
    return { itemId: content.itemId, contentHash: content.contentHash, partId: item.id, partContentHash: item.contentHash,
      role: isHeader(item) ? 'header' : 'fragment' }; }
  return { itemId: item.id, contentHash: item.contentHash, partId: item.id, partContentHash: item.contentHash, role: 'complete-source' };
}

export interface ClosureInventorySourceManifest {
  version: 'closure-source-manifest-v1'; inventoryHash: string; sourceInventoryHash: string;
  items: Array<{ itemId: string; contentHash: string; itemHash: string; parts: Array<{ partId: string; contentHash: string }> }>;
  hash: string;
}
export function closureInventorySourceManifest(inventory: ClosureInventory | ClosureStoredInventory): ClosureInventorySourceManifest {
  const logical = restoreClosureInventory(inventory);
  const groups = new Map(logical.items.map(item => [item.id, { itemId: item.id, contentHash: item.contentHash,
    itemHash: hashNarrativeValue(item), parts: [] as Array<{ partId: string; contentHash: string }> }]));
  for (const item of inventory.items) { const part = closureInventorySourcePart(item); if (part.role !== 'header')
    groups.get(part.itemId)!.parts.push({ partId: part.partId, contentHash: part.partContentHash }); }
  const body = { version: 'closure-source-manifest-v1' as const, inventoryHash: inventory.hash, sourceInventoryHash: logical.hash, items: [...groups.values()] };
  return { ...body, hash: hashNarrativeValue(body) };
}
/** Host-admitted LOCAL assessment proof. The execution adapter must verify the
 * actual payload delivery and retained raw submission; reads do not qualify. */
export interface ClosureInventoryPartAssessmentProof {
  id: string; basisHash: string; inventoryHash: string; kind: 'assessment' | 'read'; status: 'valid' | 'unavailable' | 'revoked';
  partId: string; contentHash: string; submissionHash: string; assessmentHash: string;
}
/** manifest is the frozen HOST output of closureInventorySourceManifest, never
 * a subset proposed by a model. Verifies the exact union of locally reviewed parts. This is NOT a parent
 * source classification, a providedItems delivery grant, or a closure verdict.
 * Parent assessment must still consume the bounded review/reduction dependency
 * tree and decide the ORIGINAL logical source's requirements as a whole. */
export function validateClosureInventoryPartAssessments(manifest: ClosureInventorySourceManifest, basisHash: string,
  proofs: ClosureInventoryPartAssessmentProof[]) {
  const { hash, ...body } = manifest; need(hashNarrativeValue(body) === hash && /^[a-f0-9]{64}$/u.test(basisHash));
  const expected = new Map<string, string>(), seen = new Map<string, string>(), ids = new Set<string>();
  for (const item of manifest.items) { need(item.parts.length > 0); for (const part of item.parts) {
    need(!expected.has(part.partId)); expected.set(part.partId, part.contentHash);
  } }
  for (const proof of proofs) {
    need(proof.kind === 'assessment' && proof.status === 'valid' && proof.basisHash === basisHash && proof.inventoryHash === manifest.inventoryHash
      && typeof proof.id === 'string' && proof.id.length > 0 && !ids.has(proof.id) && !seen.has(proof.partId)
      && expected.get(proof.partId) === proof.contentHash && /^[a-f0-9]{64}$/u.test(proof.submissionHash) && /^[a-f0-9]{64}$/u.test(proof.assessmentHash));
    ids.add(proof.id); seen.set(proof.partId, hashNarrativeValue(proof));
  }
  need(seen.size === expected.size && [...expected.keys()].every(id => seen.has(id)));
  return { basisHash, inventoryHash: manifest.inventoryHash, sourceInventoryHash: manifest.sourceInventoryHash, manifestHash: manifest.hash,
    items: manifest.items.map(item => ({ itemId: item.itemId, contentHash: item.contentHash,
      partAssessmentsHash: hashNarrativeValue(item.parts.map(part => ({ partId: part.partId, proofHash: seen.get(part.partId)! }))) })) };
}
