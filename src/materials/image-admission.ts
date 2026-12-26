import { prepareImage, ImageRuntimeError } from './image-host.js';
import { IMAGE_FORMATS, IMAGE_LIMITS } from './image-types.js';
import type { ImageArtifact, ImageFormat } from './image-types.js';
import { imageArtifact, imageArtifactHash, imageHash } from './image-contract.js';

declare const preparedBrand: unique symbol;
export interface PreparedImageMaterial { readonly [preparedBrand]: true }
interface PreparedData {
  projectId: string; generation: number; format: ImageFormat; raw: Buffer;
  artifact: ImageArtifact; artifactHash: string; view: Buffer | null;
}
export class ImageAdmissionError extends Error {
  constructor(readonly code: 'IMAGE_PREPARATION_REQUIRED' | 'IMAGE_PREPARATION_CHANGED' | 'IMAGE_NOT_PREPARED') { super(code); this.name = 'ImageAdmissionError'; }
}
const capabilities = new WeakMap<PreparedImageMaterial, PreparedData>();
function data(capability: PreparedImageMaterial): PreparedData {
  const value = capability && typeof capability === 'object' ? capabilities.get(capability) : undefined;
  if (!value) throw new ImageAdmissionError('IMAGE_PREPARATION_REQUIRED');
  return value;
}
/** Same-process immutable byte ownership for a later short storage transaction.
 * Only this async preparation can mint a capability; hashes/JSON cannot. */
export async function prepareImageMaterial(projectId: string, generation: number, raw: Uint8Array, format: ImageFormat,
  options: { signal?: AbortSignal } = {}): Promise<PreparedImageMaterial> {
  if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 120 || !Number.isSafeInteger(generation) || generation < 0
      || !(raw instanceof Uint8Array) || !IMAGE_FORMATS.includes(format) || !options || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some(key => key !== 'signal') || options.signal !== undefined && !(options.signal instanceof AbortSignal)) throw new ImageRuntimeError('IMAGE_INVALID_INPUT');
  if (raw.byteLength > IMAGE_LIMITS.rawBytes) throw new ImageRuntimeError('IMAGE_TOO_LARGE');
  const bytes = Buffer.from(raw), result = await prepareImage(bytes, format, options);
  if (options.signal?.aborted) throw new ImageRuntimeError('IMAGE_CANCELLED');
  const artifact = imageArtifact(result), capability = Object.freeze({}) as PreparedImageMaterial;
  capabilities.set(capability, { projectId, generation, format, raw: bytes, artifact, artifactHash: imageArtifactHash(artifact),
    view: result.status === 'prepared' ? Buffer.from(result.dataBase64, 'base64') : null });
  return capability;
}
export function preparedImagePreview(capability: PreparedImageMaterial): { artifact: ImageArtifact; artifactHash: string } {
  const value = data(capability);
  return { artifact: structuredClone(value.artifact), artifactHash: value.artifactHash };
}
export function preparedImageBytes(capability: PreparedImageMaterial): Buffer {
  const value = data(capability);
  if (value.view === null) throw new ImageAdmissionError('IMAGE_NOT_PREPARED');
  return Buffer.from(value.view);
}
/** Failed binding checks leave a capability usable by its rightful owner. A
 * successful consumption transfers the private bytes once and revokes previews. */
export function consumePreparedImageMaterial(capability: PreparedImageMaterial, projectId: string, generation: number,
  raw: Uint8Array, format: ImageFormat): PreparedData {
  const value = data(capability);
  if (value.projectId !== projectId || value.generation !== generation || value.format !== format || !(raw instanceof Uint8Array)
      || raw.byteLength !== value.raw.length || imageHash(raw) !== value.artifact.rawHash || !value.raw.equals(raw)) throw new ImageAdmissionError('IMAGE_PREPARATION_CHANGED');
  capabilities.delete(capability); return value;
}
