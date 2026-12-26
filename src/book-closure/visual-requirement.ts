import { DomainError, hash, hashText, keys, record, string } from '../core/validation.js';
import { IMAGE_REFERENCE_TARGETS, type MaterialImageReference, type MaterialVersion } from '../materials/types.js';
import { bookSourceReviewImage, validateBookSourceReviewImage } from './source-review-image.js';
import type { ClosureInventoryItem } from './inventory-types.js';
import type { ClosureSourceGrant } from './ledger-types.js';
import type { BookSourceReviewImage } from './source-review-types.js';

/** Frozen author intent and image identity. Model observations never become
 * author text, and this structure alone proves neither delivery nor compliance. */
export interface BookVisualRequirement {
  version: 'book-visual-requirement-v1'; sourceId: string; sourceHash: string;
  image: BookSourceReviewImage;
  author: { purpose: 'requirement'; reference: MaterialImageReference };
  hash: string;
}
export interface BookVisualAssessment {
  requirementHash: string; observation: string; relation: 'matches' | 'conflicts' | 'unclear';
}
const CODE = 'BOOK_VISUAL_REQUIREMENT_INVALID';
function need(value: unknown): asserts value {
  if (!value) throw new DomainError(CODE, 'Visual compliance requires exact frozen author intent, image identity and a separate model observation.');
}
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  record(value, CODE, 'Visual requirement'); keys(value, fields, [], CODE, 'Visual requirement');
}
/** The same sorted JSON representation used for inventory and narrative hashes,
 * without loading the schema/creation runtime into isolated transport workers. */
function canonical(value: unknown): string {
  const copy = (item: unknown): unknown => Array.isArray(item) ? item.map(copy)
    : item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().map(key => [key, copy((item as Record<string, unknown>)[key])])) : item;
  return JSON.stringify(copy(value));
}
const digest = (value: unknown) => hashText(canonical(value));
function reference(value: unknown): asserts value is MaterialImageReference {
  exact(value, ['target', 'description', 'focus']);
  need(IMAGE_REFERENCE_TARGETS.includes(value.target as MaterialImageReference['target']));
  string(value.description, CODE, 'Author description'); need(value.description.length <= 2000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/u.test(value.description));
  need(Array.isArray(value.focus) && value.focus.length <= 8);
  for (const focus of value.focus) { string(focus, CODE, 'Author focus'); need(focus.length <= 80 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/u.test(focus)); }
}
export function validateBookVisualRequirement(value: unknown): asserts value is BookVisualRequirement {
  exact(value, ['version', 'sourceId', 'sourceHash', 'image', 'author', 'hash']);
  need(value.version === 'book-visual-requirement-v1'); string(value.sourceId, CODE, 'Source ID'); need([...value.sourceId].length <= 256);
  hash(value.sourceHash, CODE, 'Source hash'); hash(value.hash, CODE, 'Requirement hash'); validateBookSourceReviewImage(value.image);
  exact(value.author, ['purpose', 'reference']); need(value.author.purpose === 'requirement'); reference(value.author.reference);
  const { hash: _hash, ...body } = value; need(digest(body) === value.hash);
}
/** The caller must supply the authenticated frozen inventory item, never a
 * model-generated source. Empty descriptions return undefined; callers must fail
 * closed for newly prepared required sources while preserving legacy contracts. */
export function compileBookVisualRequirement(item: ClosureInventoryItem): BookVisualRequirement | undefined {
  if (item.kind !== 'author-image-source' || item.origin !== 'author-explicit') return undefined;
  const content = item.content as { material?: MaterialVersion; authority?: unknown; userDescription?: unknown };
  const material = content?.material;
  if (!material || material.purpose !== 'requirement' || content.authority !== 'author-requirement'
    || typeof material.imageReference?.description !== 'string' || !material.imageReference.description.trim()) return undefined;
  reference(material.imageReference); need(content.userDescription && digest(content.userDescription) === digest(material.imageReference));
  need(digest(item.content) === item.contentHash);
  const image = bookSourceReviewImage(item); if (!image) return undefined;
  const body = { version: 'book-visual-requirement-v1' as const, sourceId: item.id, sourceHash: item.contentHash,
    image, author: { purpose: 'requirement' as const, reference: structuredClone(material.imageReference) } };
  const result = { ...body, hash: digest(body) }; validateBookVisualRequirement(result); return result;
}
export function verifyBookVisualRequirement(item: ClosureInventoryItem, value: unknown): void {
  validateBookVisualRequirement(value); const expected = compileBookVisualRequirement(item); need(expected && canonical(expected) === canonical(value));
}
export function validateBookVisualAssessment(value: unknown, requirement: BookVisualRequirement): asserts value is BookVisualAssessment {
  validateBookVisualRequirement(requirement); exact(value, ['requirementHash', 'observation', 'relation']);
  need(value.requirementHash === requirement.hash); string(value.observation, CODE, 'Visual observation'); need([...value.observation].length <= 2000);
  need(['matches', 'conflicts', 'unclear'].includes(String(value.relation)));
}
function descriptionGrantId(grant: Omit<ClosureSourceGrant, 'id'>, requirement: BookVisualRequirement, index: number): string {
  return `visual-description-${requirement.hash}-${index}-${digest(grant)}`;
}
/** Dedicated windows of the JSON representation of userDescription.description
 * in the exact canonical inventory source. Offsets are NOT naked author-text
 * offsets. Splitting preserves every escaped character and never selects a
 * matching string from title, material metadata or a model observation. */
export function bookVisualRequirementDescriptionGrants(item: ClosureInventoryItem, basisHash: string): ClosureSourceGrant[] {
  const requirement = compileBookVisualRequirement(item); if (!requirement) return [];
  hash(basisHash, CODE, 'Basis hash');
  let output = '', start = -1, end = -1;
  const append = (text: string) => { output += text; };
  const write = (value: unknown, path: string[]) => {
    if (path.length === 3 && path[0] === 'content' && path[1] === 'userDescription' && path[2] === 'description') {
      need(value === requirement.author.reference.description); const encoded = JSON.stringify(value);
      start = [...output].length + 1; append(encoded); end = [...output].length - 1; return;
    }
    if (Array.isArray(value)) { append('['); value.forEach((entry, index) => { if (index) append(','); write(entry, [...path, String(index)]); }); append(']'); }
    else if (value && typeof value === 'object') {
      append('{'); Object.keys(value).sort().forEach((key, index) => { if (index) append(','); append(`${JSON.stringify(key)}:`); write((value as Record<string, unknown>)[key], [...path, key]); }); append('}');
    } else append(JSON.stringify(value));
  };
  write(item, []); need(start >= 0 && end > start && output === canonical(item));
  const points = [...output], textHash = hashText(output), grants: ClosureSourceGrant[] = [];
  for (let offset = start; offset < end; offset += 8000) {
    const body = { basisHash, kind: 'author-explicit' as const, sourceId: item.id, textHash,
      start: offset, end: Math.min(end, offset + 8000), text: points.slice(offset, Math.min(end, offset + 8000)).join('') };
    grants.push({ id: descriptionGrantId(body, requirement, grants.length), ...body });
  }
  return grants;
}
/** Scope-local structural check only; the host must recompile these windows
 * from the frozen source before admitting them or their model references. */
export function isBookVisualRequirementDescriptionGrant(grant: ClosureSourceGrant, requirement: BookVisualRequirement): boolean {
  const encoded = [...JSON.stringify(requirement.author.reference.description).slice(1, -1)];
  for (let index = 0; index * 8000 < encoded.length; index++) {
    const { id, ...body } = grant;
    if (id === descriptionGrantId(body, requirement, index) && grant.kind === 'author-explicit' && grant.sourceId === requirement.sourceId
      && grant.text === encoded.slice(index * 8000, (index + 1) * 8000).join('') && grant.end - grant.start === [...grant.text].length) return true;
  }
  return false;
}
