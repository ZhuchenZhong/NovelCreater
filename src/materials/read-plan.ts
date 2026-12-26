import type { MaterialReadQuery, MaterialReadReceipt, MaterialVersion } from './types.js';
import { MATERIAL_LIMITS } from './types.js';
import type { DocumentExtractionArtifact } from './document-artifact.js';
import { documentMaterialExtraction } from './document-artifact.js';
import { materialRef, validateMaterialVersion } from './domain.js';
import { countCodePoints, materialDigest, materialFail, materialHash, materialStable, materialUnits } from './parser.js';
import { materialQueryResult } from './query.js';

export const MATERIAL_READ_PLAN_LIMITS = Object.freeze({ windows: 192 });
export interface MaterialReadPlanWindow {
  start: number; end: number;
  /** Upper bound for a maximum legal receipt envelope both as JSON and as a
   * JSON-encoded tool-result string. This is not its persisted receipt.units. */
  units: number;
}
export interface MaterialReadPlan { version: 'material-read-plan-v1'; windows: MaterialReadPlanWindow[] }
// Only bounded derived ranges are cached. Each call still verifies the complete
// immutable version, text and artifact before consulting this LRU.
const cachedPlans = new Map<string, MaterialReadPlan>();
const CACHED_PLANS = 32;

/** Plan real text-tool calls without granting read/evidence authority. Callers
 * obtain version/text/artifact from immutable storage and replay this plan when
 * verifying a frozen creation input. No parser or external I/O runs here. */
export function planMaterialReads(version: MaterialVersion, text: string, artifact?: DocumentExtractionArtifact): MaterialReadPlan {
  validateMaterialVersion(version);
  if (version.extraction.status !== 'ready') materialFail('MATERIAL_EXTRACTION_FAILED');
  if (typeof text !== 'string' || materialHash(text) !== version.extraction.textHash || Buffer.byteLength(text) !== version.extraction.textBytes
    || countCodePoints(text) !== version.extraction.codePoints) materialFail('INVALID_MATERIAL');
  if (version.extraction.recipe === 'text-lf-bom-v1') {
    if (artifact !== undefined) materialFail('INVALID_MATERIAL');
  } else {
    if (!artifact || artifact.status !== 'extracted' || artifact.format !== version.format || artifact.rawHash !== version.rawHash
      || artifact.rawBytes !== version.rawBytes || materialStable(documentMaterialExtraction(artifact)) !== materialStable(version.extraction)) materialFail('INVALID_MATERIAL');
    const { hash, ...body } = artifact;
    if (materialDigest(body) !== hash) materialFail('INVALID_MATERIAL');
  }
  const cacheKey = `${version.hash}:${artifact?.hash ?? 'text'}`, cached = cachedPlans.get(cacheKey);
  if (cached) { cachedPlans.delete(cacheKey); cachedPlans.set(cacheKey, cached); return structuredClone(cached); }
  const source = materialRef(version), total = version.extraction.codePoints;
  const read = (start: number, limit: number) => {
    const query: MaterialReadQuery = { kind: 'text', source, offset: start, limit };
    const result = materialQueryResult([version], () => text, '', query, () => artifact);
    if (result.kind !== 'text' || result.start !== start || result.end <= start) return materialFail('MATERIAL_INPUT_LIMIT');
    return { query, result };
  };
  const priced = (start: number, end: number) => {
    const { query, result } = read(start, end - start);
    if (result.end !== end) return materialFail('MATERIAL_INPUT_LIMIT');
    // materialString permits escaped characters; ASCII-only UUID examples are
    // not the maximum legal archive envelope. Result/query data stays exact.
    const receipt: MaterialReadReceipt = { id: '\\'.repeat(120), scopeId: '\\'.repeat(120), toolCallId: '\\'.repeat(200),
      query, result, resultHash: materialDigest(result), units: 0, createdAt: Number.MAX_SAFE_INTEGER };
    for (let i = 0; i < 8; i++) {
      const next = materialUnits(receipt);
      if (next === receipt.units) return { receiptUnits: next, units: Math.max(next, materialUnits(JSON.stringify(receipt))) };
      receipt.units = next;
    }
    return materialFail('MATERIAL_INPUT_LIMIT');
  };
  const windows: MaterialReadPlanWindow[] = [];
  let start = 0;
  while (start < total) {
    if (windows.length >= MATERIAL_READ_PLAN_LIMITS.windows) materialFail('MATERIAL_INPUT_LIMIT');
    let end = read(start, Math.min(MATERIAL_LIMITS.textCodePoints, total - start)).result.end;
    let cost = priced(start, end);
    if (cost.receiptUnits > MATERIAL_LIMITS.pageUnits) {
      let low = start + 1, high = end;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (priced(start, mid).receiptUnits <= MATERIAL_LIMITS.pageUnits) low = mid; else high = mid - 1;
      }
      end = low; cost = priced(start, end);
      if (cost.receiptUnits > MATERIAL_LIMITS.pageUnits) materialFail('MATERIAL_INPUT_LIMIT');
    }
    windows.push({ start, end, units: cost.units }); start = end;
  }
  const plan: MaterialReadPlan = { version: 'material-read-plan-v1', windows };
  cachedPlans.set(cacheKey, plan);
  if (cachedPlans.size > CACHED_PLANS) cachedPlans.delete(cachedPlans.keys().next().value!);
  return structuredClone(plan);
}
