import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText } from '../core/domain.js';
import { validateModelBudget } from '../core/model-usage.js';
import type { NewRevisionJob } from '../core/store-api.js';
import type { NovelJob } from '../core/types.js';
import { NetworkBrowser } from './query.js';
import { NETWORK_REVISION_LIMITS as L } from './revision-types.js';
import type { NetworkRevisionCreation, NetworkRevisionRequest, NetworkRevisionSource } from './revision-types.js';

const EVENT = 'network.revision-requested';
const fail = (code = 'NETWORK_REVISION_SOURCE_INVALID'): never => { throw new DomainError(code, 'The story-network revision does not match its frozen source and original manuscript.'); };
function need(value: unknown, code?: string): asserts value { if (!value) fail(code); }
function exact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  need(value && typeof value === 'object' && !Array.isArray(value));
  need(required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key)));
}
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && [...value].length <= max && !/[\u0000\ud800-\udfff]/u.test(value);
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const integer = (value: unknown, min = 0): value is number => Number.isSafeInteger(value) && Number(value) >= min;
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)])) : value;
const stable = (value: unknown): string => JSON.stringify(canonical(value));
const digest = (value: unknown): string => hashText(stable(value));
const same = (a: unknown, b: unknown): boolean => stable(a) === stable(b);
function bounded(value: unknown, codePoints: number, bytes: number): void {
  const encoded = JSON.stringify(value); need([...encoded].length <= codePoints && Buffer.byteLength(encoded) <= bytes, 'NETWORK_REVISION_SOURCE_TOO_LARGE');
}
function validateRequest(value: unknown): asserts value is NetworkRevisionRequest {
  exact(value, ['requestId', 'scope', 'scopeKey', 'target', 'chapter', 'expectedCandidateId', 'instruction', 'connectionId', 'budget']);
  need(text(value.requestId, 200) && text(value.expectedCandidateId, 200) && text(value.connectionId, 200)
    && hash(value.scopeKey) && integer(value.chapter, 1), 'INVALID_NETWORK_REVISION');
  need(text(value.instruction, L.instructionCodePoints) && Buffer.byteLength(value.instruction) <= L.instructionBytes, 'INVALID_NETWORK_REVISION');
  exact(value.scope, ['kind'], ['readingThroughChapter']);
  need(value.scope.kind === 'official' && (value.scope.readingThroughChapter === undefined || integer(value.scope.readingThroughChapter)), 'NETWORK_REVISION_SCOPE_REQUIRED');
  exact(value.target, ['id', 'version', 'hash']); need(text(value.target.id, 256) && integer(value.target.version, 1) && hash(value.target.hash), 'INVALID_NETWORK_REVISION');
  validateModelBudget(value.budget); need(Buffer.byteLength(JSON.stringify(value)) <= L.requestBytes, 'INVALID_NETWORK_REVISION');
}
function requestHash(input: NetworkRevisionRequest, headChapter: number): string {
  return digest({ ...input, scope: { kind: 'official', readingThroughChapter: input.scope.readingThroughChapter ?? headChapter } });
}
function sourceRequest(source: NetworkRevisionSource): NetworkRevisionRequest {
  return { requestId: source.requestId, scope: { kind: 'official', readingThroughChapter: source.scope.readingThroughChapter },
    scopeKey: source.scope.scopeKey, target: source.target, chapter: source.chapter, expectedCandidateId: source.expectedCandidateId,
    instruction: source.instruction, connectionId: source.connectionId, budget: source.budget };
}
interface Host {
  browser: NetworkBrowser;
  createRevisionJob(projectId: string, input: NewRevisionJob): NovelJob;
  event(projectId: string, jobId: string, type: string, data: Record<string, unknown>): void;
  job(projectId: string, jobId: string): NovelJob;
  assertAvailable(projectId: string): void;
}

/** The caller owns one write transaction for create and one read snapshot for source. */
export class NetworkRevisionPersistence {
  constructor(private readonly db: DatabaseSync, private readonly host: Host) {}

  create(projectId: string, input: NetworkRevisionRequest): NetworkRevisionCreation {
    need(this.db.isTransaction, 'NETWORK_REVISION_TRANSACTION_REQUIRED'); validateRequest(input); this.host.assertAvailable(projectId);
    const previous = this.find(projectId, input); if (previous) return previous;
    const captured = this.host.browser.captureRevisionSource(projectId, input.scope, input.scopeKey, input.target);
    const job = this.host.createRevisionJob(projectId, { chapter: input.chapter, expectedCandidateId: input.expectedCandidateId,
      instruction: input.instruction, connectionId: input.connectionId, budget: input.budget });
    const body: Omit<NetworkRevisionSource, 'hash'> = { version: 'network-revision-source-v1', projectId, jobId: job.id,
      requestId: input.requestId, requestHash: requestHash(input, captured.scope.headChapter), scope: captured.scope,
      target: structuredClone(input.target), chapter: input.chapter, expectedCandidateId: input.expectedCandidateId,
      instruction: input.instruction, instructionHash: hashText(input.instruction), connectionId: input.connectionId,
      budget: structuredClone(input.budget), reference: captured.reference };
    const source: NetworkRevisionSource = { ...body, hash: digest(body) }; bounded(source, L.sourceCodePoints, L.sourceBytes);
    const written = this.db.prepare('UPDATE revision_jobs SET network_source_hash=? WHERE project_id=? AND job_id=? AND network_source_hash IS NULL').run(source.hash, projectId, job.id);
    need(written.changes === 1); this.host.event(projectId, job.id, EVENT, source as unknown as Record<string, unknown>);
    // Re-open the immutable original pointers rather than relying on current official state.
    need(same(source, this.source(projectId, job.id)));
    return { job, replayed: false };
  }

  find(projectId: string, input: NetworkRevisionRequest): NetworkRevisionCreation | null {
    validateRequest(input); this.host.assertAvailable(projectId);
    const old = this.db.prepare(`SELECT job_id FROM events WHERE project_id=? AND type=? AND json_extract(data,'$.requestId')=?`).all(projectId, EVENT, input.requestId);
    need(old.length <= 1);
    if (old.length) {
      const jobId = String(old[0]!.job_id), source = this.source(projectId, jobId); need(source);
      need(source.requestHash === requestHash(input, source.scope.headChapter), 'NETWORK_REVISION_REQUEST_CONFLICT');
      return { job: this.host.job(projectId, jobId), replayed: true };
    }
    return null;
  }

  source(projectId: string, jobId: string): NetworkRevisionSource | null {
    return readNetworkRevisionSource(this.db, this.host.browser, projectId, jobId);
  }
}

function readNetworkRevisionSource(db: DatabaseSync, browser: NetworkBrowser, projectId: string, jobId: string): NetworkRevisionSource | null {
  const job = db.prepare('SELECT * FROM revision_jobs WHERE project_id=? AND job_id=?').get(projectId, jobId);
  const events = db.prepare('SELECT data FROM events WHERE project_id=? AND job_id=? AND type=? ORDER BY sequence').all(projectId, jobId, EVENT);
  if (!job) { need(events.length === 0); return null; }
  if (job.network_source_hash === null) { need(events.length === 0); return null; }
  need(hash(job.network_source_hash) && events.length === 1);
  const value: unknown = JSON.parse(String(events[0]!.data));
  exact(value, ['version', 'projectId', 'jobId', 'requestId', 'requestHash', 'scope', 'target', 'chapter', 'expectedCandidateId',
    'instruction', 'instructionHash', 'connectionId', 'budget', 'reference', 'hash']);
  need(value.version === 'network-revision-source-v1' && value.projectId === projectId && value.jobId === jobId && hash(value.hash));
  const { hash: expected, ...body } = value; need(digest(body) === expected && expected === job.network_source_hash);
  const source = value as unknown as NetworkRevisionSource; bounded(source, L.sourceCodePoints, L.sourceBytes);
  const input = sourceRequest(source); validateRequest(input);
  need(source.requestHash === requestHash(input, source.scope.headChapter) && source.instructionHash === hashText(source.instruction)
    && job.target_chapter === source.chapter && job.instruction === source.instruction && job.replacement_text === null);
  const original = db.prepare('SELECT candidate_id FROM revision_originals WHERE project_id=? AND job_id=? AND chapter=?').get(projectId, jobId, source.chapter);
  need(original?.candidate_id === source.expectedCandidateId);
  need(same(source.reference, browser.replayRevisionSource(projectId, jobId, source.scope, source.target)));
  return structuredClone(source);
}

/** Called after normal archive candidate, network and revision ancestry validation. */
export function validateNetworkRevisionArchive(db: DatabaseSync, projectId: string): void {
  const unavailable = (): never => fail();
  const browser = new NetworkBrowser(db, { project: unavailable, job: unavailable, generation: unavailable });
  const seen = new Set<string>();
  for (const row of db.prepare('SELECT job_id FROM revision_jobs WHERE project_id=?').iterate(projectId)) {
    const source = readNetworkRevisionSource(db, browser, projectId, String(row.job_id));
    if (source) { need(!seen.has(source.requestId)); seen.add(source.requestId); }
  }
  for (const row of db.prepare('SELECT job_id FROM events WHERE project_id=? AND type=?').iterate(projectId, EVENT))
    need(db.prepare('SELECT 1 FROM revision_jobs WHERE project_id=? AND job_id=?').get(projectId, String(row.job_id)));
}
