import { createHash, randomInt, randomUUID } from 'node:crypto';

/** This tool collects independent reading evidence; it does not judge literary quality. */
export interface ReadingMaterial {
  project: { brief: string; genres: string[] };
  pairs: { chapter: number; context: { chapter: number; text: string }[];
    first: { text: string; textHash: string }; final: { text: string; textHash: string } }[];
}
export interface ReadingPacket {
  format: 'novelcreater-reading-packet-v1'; packageId: string;
  contract: { genres: string[] };
  samples: { id: string; chapter: number; context: { id: string; chapter: number; text: string }[];
    A: string; B: string }[];
}
export interface ReadingBundle {
  format: 'novelcreater-reading-facilitator-v1'; packet: ReadingPacket; packetHash: string;
  mappings: { sampleId: string; chapter: number; firstLabel: 'A' | 'B'; identical: boolean }[];
  /** Facilitator only. Never insert this object into a reader/model prompt. */
  snapshot: ReadingMaterial;
}
export const readingDimensions = ['人物与动机', '因果与连续性', '声线与对白', '具体性与重复解释', '节奏与阅读意愿', '其他'] as const;
type Dimension = typeof readingDimensions[number];
type Preference = 'A' | 'B' | 'tie' | 'neither' | 'unassessable';
export interface ReadingReview {
  format: 'novelcreater-reading-review-v1'; packageId: string; packetHash: string;
  reviewerId: string; reviewerKind: 'human' | 'model'; involvedInWriting: boolean;
  items: { sampleId: string; preference: Preference; dimension: Dimension; explanation: string;
    evidence: { source: string; quote: string }[] }[];
}
export class ReadingReviewError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'ReadingReviewError'; }
}
const fail = (code = 'READING_REVIEW_INVALID'): never => { throw new ReadingReviewError(code); };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export const readingHash = (value: unknown): string => hash(JSON.stringify(value));
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, names: string[]) => Object.keys(v).length === names.length && names.every(name => Object.hasOwn(v, name));
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\ud800-\udfff]/u.test(v);
function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) { const j = randomInt(i + 1); [items[i], items[j]] = [items[j]!, items[i]!]; }
  return items;
}
export function buildReadingBundle(source: ReadingMaterial): ReadingBundle {
  const snapshot = structuredClone(source);
  if (!snapshot || !snapshot.project || !text(snapshot.project.brief, 100_000) || !Array.isArray(snapshot.project.genres)
    || snapshot.project.genres.some(g => !text(g, 200)) || !Array.isArray(snapshot.pairs) || snapshot.pairs.length !== 1) fail();
  let size = 0;
  const seen = new Set<number>();
  const labels: ('A' | 'B')[] = [randomInt(2) === 0 ? 'A' : 'B'];
  const mappings: ReadingBundle['mappings'] = [];
  const samples = snapshot.pairs.map((pair, i) => {
    if (!Number.isSafeInteger(pair.chapter) || pair.chapter < 1 || seen.has(pair.chapter) || !Array.isArray(pair.context)
      || pair.context.length > 3 || pair.context.length >= pair.chapter) fail();
    seen.add(pair.chapter);
    for (const draft of [pair.first, pair.final]) {
      if (!draft || !text(draft.text, 2_000_000) || hash(draft.text) !== draft.textHash) fail();
      size += Buffer.byteLength(draft.text);
    }
    const context = pair.context.map((c, n) => {
      if (!Number.isSafeInteger(c.chapter) || c.chapter !== pair.chapter - pair.context.length + n || !text(c.text, 2_000_000)) fail();
      size += Buffer.byteLength(c.text);
      return { id: `context-${n + 1}`, chapter: c.chapter, text: c.text };
    });
    const firstLabel = labels[i]!; const id = randomUUID();
    mappings.push({ sampleId: id, chapter: pair.chapter, firstLabel, identical: pair.first.text === pair.final.text });
    return { id, chapter: pair.chapter, context, A: firstLabel === 'A' ? pair.first.text : pair.final.text,
      B: firstLabel === 'B' ? pair.first.text : pair.final.text };
  });
  if (size > 16 * 1024 * 1024) fail('READING_REVIEW_TOO_LARGE');
  const packet: ReadingPacket = { format: 'novelcreater-reading-packet-v1', packageId: randomUUID(),
    contract: { genres: [...snapshot.project.genres] }, samples: shuffle(samples) };
  const bundle: ReadingBundle = { format: 'novelcreater-reading-facilitator-v1', packet, packetHash: readingHash(packet), mappings, snapshot };
  if (Buffer.byteLength(JSON.stringify(bundle)) > 64 * 1024 * 1024) fail('READING_REVIEW_TOO_LARGE');
  return bundle;
}

/** Validate saved mappings against frozen source texts before interpreting any preferences. */
export function validateReadingBundle(value: unknown): asserts value is ReadingBundle {
  try { assertReadingBundle(value); } catch { fail('READING_BUNDLE_INVALID'); }
}
function assertReadingBundle(value: unknown): asserts value is ReadingBundle {
  if (!record(value) || value.format !== 'novelcreater-reading-facilitator-v1' || !record(value.packet)
    || !keys(value.packet, ['format', 'packageId', 'contract', 'samples'])
    || value.packet.format !== 'novelcreater-reading-packet-v1' || !text(value.packet.packageId, 100)
    || value.packetHash !== readingHash(value.packet) || !Array.isArray(value.mappings)
    || !Array.isArray(value.packet.samples) || !record(value.snapshot) || !Array.isArray(value.snapshot.pairs)
    || !record(value.snapshot.project) || !record(value.packet.contract)
    || !keys(value.packet.contract, ['genres']) || !Array.isArray(value.packet.contract.genres)
    || value.packet.contract.genres.some(g => !text(g, 200))
    || readingHash(value.packet.contract.genres) !== readingHash(value.snapshot.project.genres)) fail('READING_BUNDLE_INVALID');
  const b = value as unknown as ReadingBundle;
  if (b.mappings.length !== 1 || b.mappings.length !== b.packet.samples.length || b.mappings.length !== b.snapshot.pairs.length) fail('READING_BUNDLE_INVALID');
  const ids = new Set<string>(), chapters = new Set<number>();
  for (const m of b.mappings) {
    const sample = b.packet.samples.find(s => s.id === m.sampleId), pair = b.snapshot.pairs.find(p => p.chapter === m.chapter);
    if (!record(m) || !keys(m, ['sampleId', 'chapter', 'firstLabel', 'identical']) || !text(m.sampleId, 100)
      || !sample || !record(sample) || !keys(sample, ['id', 'chapter', 'context', 'A', 'B'])
      || !text(sample.A, 2_000_000) || !text(sample.B, 2_000_000) || !Number.isSafeInteger(sample.chapter) || sample.chapter < 1
      || !Array.isArray(sample.context) || sample.context.length > 3 || sample.context.length >= sample.chapter
      || sample.context.some((c, i) => !record(c) || !keys(c, ['id', 'chapter', 'text']) || c.id !== `context-${i + 1}`
        || c.chapter !== sample.chapter - sample.context.length + i || !text(c.text, 2_000_000))
      || !pair || ids.has(m.sampleId) || chapters.has(m.chapter) || !['A', 'B'].includes(m.firstLabel)
      || sample.chapter !== m.chapter || m.identical !== (pair.first.text === pair.final.text)
      || sample[m.firstLabel] !== pair.first.text || sample[m.firstLabel === 'A' ? 'B' : 'A'] !== pair.final.text
      || hash(pair.first.text) !== pair.first.textHash || hash(pair.final.text) !== pair.final.textHash
      || readingHash(sample.context) !== readingHash(pair.context.map((c, n) => ({ id: `context-${n + 1}`, chapter: c.chapter, text: c.text })))) fail('READING_BUNDLE_INVALID');
    ids.add(m.sampleId); chapters.add(m.chapter);
  }
}

export function validateReadingReview(packet: ReadingPacket, value: unknown): asserts value is ReadingReview {
  if (!record(value) || !keys(value, ['format', 'packageId', 'packetHash', 'reviewerId', 'reviewerKind', 'involvedInWriting', 'items'])
    || value.format !== 'novelcreater-reading-review-v1' || value.packageId !== packet.packageId
    || value.packetHash !== readingHash(packet) || !text(value.reviewerId, 200) || value.reviewerId !== value.reviewerId.trim()
    || typeof value.reviewerKind !== 'string' || !['human', 'model'].includes(value.reviewerKind)
    || typeof value.involvedInWriting !== 'boolean' || !Array.isArray(value.items) || value.items.length > packet.samples.length) return fail();
  const ids = new Set<string>();
  for (const row of value.items) {
    if (!record(row) || !keys(row, ['sampleId', 'preference', 'dimension', 'explanation', 'evidence'])) fail();
    const sample = packet.samples.find(s => s.id === row.sampleId);
    if (!sample || ids.has(sample.id) || typeof row.preference !== 'string' || !['A', 'B', 'tie', 'neither', 'unassessable'].includes(row.preference)
      || !readingDimensions.includes(row.dimension as Dimension) || !text(row.explanation, 10_000)
      || !Array.isArray(row.evidence) || row.evidence.length > 12 || (row.preference !== 'unassessable' && row.evidence.length === 0)) return fail();
    for (const e of row.evidence) {
      if (!record(e) || !keys(e, ['source', 'quote']) || !text(e.quote, 10_000) || !text(e.source, 50)) fail();
      const prose = e.source === 'A' ? sample.A : e.source === 'B' ? sample.B : sample.context.find(c => c.id === e.source)?.text;
      if (prose === undefined || !prose.includes(e.quote)) fail('READING_EVIDENCE_MISMATCH');
    }
    ids.add(sample.id);
  }
}

export function summarizeReadingReviews(bundle: ReadingBundle, reviews: unknown[]) {
  validateReadingBundle(bundle);
  if (!Array.isArray(reviews) || !reviews.length || reviews.length > 100) fail();
  const seen = new Set<string>();
  const records = reviews.map(review => {
    validateReadingReview(bundle.packet, review);
    if (seen.has(review.reviewerId)) fail('READING_REVIEW_DUPLICATE_REVIEWER');
    seen.add(review.reviewerId);
    const counts = { first: 0, final: 0, tie: 0, neither: 0, unassessable: 0, identical: 0, missing: bundle.packet.samples.length - review.items.length };
    const items = review.items.map(item => {
      const m = bundle.mappings.find(m => m.sampleId === item.sampleId)!;
      const interpreted = item.preference === 'A' || item.preference === 'B'
        ? m.identical ? 'identical' : item.preference === m.firstLabel ? 'first' : 'final' : item.preference;
      if (m.identical) counts.identical++;
      if (interpreted !== 'identical') counts[interpreted]++;
      return { sampleId: item.sampleId, preference: item.preference, dimension: item.dimension, explanation: item.explanation,
        evidence: item.evidence.map(e => ({ source: e.source, quote: e.quote })), chapter: m.chapter, identical: m.identical, interpreted };
    });
    return { reviewerId: review.reviewerId, reviewerKind: review.reviewerKind, involvedInWriting: review.involvedInWriting, counts, items };
  });
  return { format: 'novelcreater-reading-summary-v1', packageId: bundle.packet.packageId, packetHash: bundle.packetHash,
    scope: '所选正式章节内，同一任务首次候选与接受稿的局部对照；不含被阻塞或未完成稿，不是全书验收或因果实验。',
    identity: '评审身份与是否参与写作均为本人声明，未核验；引用匹配只证明可定位，不证明评价正确。',
    packageSamples: bundle.packet.samples.length, identicalSamples: bundle.mappings.filter(m => m.identical).length,
    literaryPass: null, reviewers: records };
}
