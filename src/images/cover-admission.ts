import { composeCover } from './cover-host.js';
import type { CoverPreparedSource, CoverRecipe, CoverResult } from './cover-types.js';
import { imageBytesHash, imageId, imageInteger, imageTaskFail } from './domain.js';
declare const brand: unique symbol;
export interface PreparedCoverComposition { readonly [brand]: true }
export interface PreparedCoverData { input: CoverPreparedSource; result: CoverResult }
const prepared = new WeakMap<PreparedCoverComposition, PreparedCoverData>();
const sources = new WeakMap<CoverPreparedSource, CoverPreparedSource>();
/** Trusted persistence only. Source identity, bytes and generation are captured
 * in a closure before the caller can alter or serialize the returned object. */
export function registerCoverSource(input: CoverPreparedSource): CoverPreparedSource {
  const owned = structuredClone(input), handle = Object.freeze(structuredClone(input));
  sources.set(handle, owned); return handle;
}
/** Only this completed isolated rendering can admit pixels. A JSON manifest or
 * HTTP request cannot claim that the font renderer actually produced them. */
export async function prepareCoverComposition(source: CoverPreparedSource, recipe: CoverRecipe,
  options: { signal?: AbortSignal } = {}): Promise<PreparedCoverComposition> {
  const registered = source && typeof source === 'object' ? sources.get(source) : undefined;
  if (!registered) imageTaskFail('COVER_SOURCE_CAPABILITY');
  imageId(registered.projectId); imageInteger(registered.restorationGeneration);
  if (!(registered.raw instanceof Uint8Array) || imageBytesHash(registered.raw) !== registered.source.rawHash) imageTaskFail('COVER_SOURCE_CHANGED');
  const input = structuredClone(registered);
  const result = await composeCover(input.raw, input.format, recipe, options);
  const capability = Object.freeze({}) as PreparedCoverComposition;
  prepared.set(capability, { input, result }); return capability;
}
export function preparedCoverComposition(capability: PreparedCoverComposition, projectId: string): PreparedCoverData {
  const value = capability && typeof capability === 'object' ? prepared.get(capability) : undefined;
  if (!value || value.input.projectId !== projectId) imageTaskFail('COVER_OUTPUT_CAPABILITY');
  return structuredClone(value);
}
