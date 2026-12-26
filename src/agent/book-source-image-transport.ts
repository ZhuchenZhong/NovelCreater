import { createHash } from 'node:crypto';
import { DomainError } from '../core/domain.js';
import { MATERIAL_IMAGE_READ_LIMITS } from '../materials/types.js';
import type { BookSourceReviewInput } from '../book-closure/source-review-types.js';
import type { BookSourceReviewImage } from '../book-closure/source-review-types.js';
import type { BookVisualRequirement } from '../book-closure/visual-requirement.js';
import { validateBookSourceReviewImage } from '../book-closure/source-review-image.js';
import { validateBookVisualRequirement } from '../book-closure/visual-requirement.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { validateBookSourceReviewInput } from '../book-closure/source-review-domain.js';
import type { BookSourceImageReadSpec, LiteraryImageTransport } from './material-image-transport.js';
import type { ScopedOperationImageInput } from './scoped-operation-provider.js';

const fail = (): never => { throw new DomainError('MATERIAL_IMAGE_TRANSPORT', 'Book-source pixels do not match the frozen source image.'); };

/** One immutable source image in the initial user message of this source-part.
 * This adapter never creates a material read or grants visual-reading authority.
 * The book-review host retains its own actual-wire delivery proof. */
export function createBookSourceImageInput(input: BookSourceReviewInput, pixels: Uint8Array): ScopedOperationImageInput {
  validateBookSourceReviewInput(input);
  if (input.scope.version !== 'book-source-review-scope-v2' || input.scope.purpose !== 'source-part' || !input.scope.visual) return fail();
  return createFrozenSourceImageInput(input.scopeId, input.scopeHash, input.scope.visual, pixels);
}

/** A host-frozen visual requirement carries the same immutable material view in
 * every issue/repair request. No model-selected path or material-read authority. */
export function bookVisualRequirementImageInput(store: Pick<NovelStoreApi, 'getMaterialImageBytes'>,
  input: { scopeId: string; scopeHash: string; scope: { projectId: string; visualRequirement?: BookVisualRequirement; visual?: BookSourceReviewImage } },
  supportsVision: boolean, copilot = false): ScopedOperationImageInput | undefined {
  const requirement = input.scope.visualRequirement;
  if (requirement) validateBookVisualRequirement(requirement);
  const visual = requirement?.image ?? input.scope.visual;
  if (!visual) return undefined;
  validateBookSourceReviewImage(visual);
  if (!supportsVision) throw new DomainError('MATERIAL_IMAGE_UNSUPPORTED', 'This model has no verified image-input capability.');
  if (copilot && (visual.view.width > 2000 || visual.view.height > 2000))
    throw new DomainError('MATERIAL_IMAGE_COPILOT_SIZE', 'The native Copilot runtime would resize this image; use a view with both edges at most 2000 pixels.');
  return createFrozenSourceImageInput(input.scopeId, input.scopeHash, visual, store.getMaterialImageBytes(input.scope.projectId, visual.source));
}

/** Shared host-only exact-pixel adapter. The caller's packet and durable owner
 * supply reading authority; the descriptor itself is not a book-review receipt. */
export function createFrozenSourceImageInput(scopeId: string, scopeHash: string, visual: BookSourceReviewImage, pixels: Uint8Array): ScopedOperationImageInput {
  if (!(pixels instanceof Uint8Array) || !pixels.byteLength || pixels.byteLength > MATERIAL_IMAGE_READ_LIMITS.viewBytes
    || visual.view.mimeType !== 'image/png' || pixels.byteLength !== visual.view.bytes) return fail();
  const bytes = Buffer.from(pixels);
  if (createHash('sha256').update(bytes).digest('hex') !== visual.view.hash) return fail();
  const encoded = bytes.toString('base64');
  const spec: BookSourceImageReadSpec = { kind: 'book-source', scopeId,
    readId: `book-source-image-${scopeHash}`, toolCallId: 'initial-book-source-image',
    source: structuredClone(visual.source), artifactHash: visual.artifactHash,
    viewHash: visual.view.hash, mimeType: 'image/png', bytes: bytes.byteLength };
  const sameSpec = (value: unknown): boolean => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const candidate = value as BookSourceImageReadSpec;
    return Object.keys(candidate).length === Object.keys(spec).length && candidate.kind === spec.kind
      && candidate.scopeId === spec.scopeId && candidate.readId === spec.readId && candidate.toolCallId === spec.toolCallId
      && candidate.artifactHash === spec.artifactHash && candidate.viewHash === spec.viewHash
      && candidate.mimeType === spec.mimeType && candidate.bytes === spec.bytes
      && !!candidate.source && typeof candidate.source === 'object' && !Array.isArray(candidate.source)
      && Object.keys(candidate.source).length === 3 && candidate.source.materialId === spec.source.materialId
      && candidate.source.version === spec.source.version && candidate.source.hash === spec.source.hash;
  };
  const transport: LiteraryImageTransport = {
    pending: () => [structuredClone(spec)],
    prepare(context) {
      let count = 0;
      for (const message of context.messages) {
        if (!Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (block.type !== 'image') continue;
          if (++count !== 1 || message.role !== 'user' || block.mimeType !== 'image/png' || block.data !== encoded) return fail();
        }
      }
      if (count !== 1) return fail();
      return [structuredClone(spec)];
    },
    acknowledge(requestId, specs) {
      if (!requestId || specs.length !== 1 || !sameSpec(specs[0])) return fail();
      // No second receipt or billing write: actual-wire book delivery owns proof.
    },
  };
  return { content: { type: 'image', mimeType: 'image/png', data: encoded }, transport };
}
