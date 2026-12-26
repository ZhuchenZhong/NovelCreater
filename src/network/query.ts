import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText } from '../core/domain.js';
import type { Candidate, NovelJob, Project, SourceSpan } from '../core/types.js';
import { temporalRelation, validateTemporalInterpretation, validateTemporalPoint, validateTimeFrame } from '../temporal/domain.js';
import { TemporalPersistence } from '../temporal/persistence.js';
import type { TemporalExtent, TemporalInterpretation, TemporalTarget, TimeFrame } from '../temporal/types.js';
import { validateNetworkRecord } from './domain.js';
import { NetworkPersistence } from './persistence.js';
import type { NetworkRecord, NetworkTarget } from './types.js';
import { NETWORK_REVISION_LIMITS } from './revision-types.js';
import type { NetworkRevisionReference } from './revision-types.js';
import { NETWORK_QUERY_LIMITS as L } from './query-types.js';
import type { NetworkBrowseItem, NetworkBrowseQuery, NetworkBrowseScope, NetworkBrowseScopeInput, NetworkCoverage, NetworkEvidenceFilter,
  NetworkFilterOption, NetworkFilterOptionsPage, NetworkFilterOptionsRequest,
  NetworkEndpoint, NetworkQueryPage, NetworkQueryRequest, NetworkSourceOrigin, NetworkSourcePage, NetworkSourceRef,
  NetworkSourceRequest, NetworkSupportView, NetworkTimeView } from './query-types.js';

const fail = (code = 'INVALID_NETWORK_QUERY'): never => { throw new DomainError(code, 'The story network request does not match its readable scope.'); };
function check(value: unknown, code?: string): asserts value { if (!value) fail(code); }
function object(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  check(required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key)));
}
const integer = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number => Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;
const text = (value: unknown, maximum = 256): value is string => typeof value === 'string' && value.length > 0 && [...value].length <= maximum;
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)])) : value;
const stable = (value: unknown): string => JSON.stringify(canonical(value));
const digest = (value: unknown): string => createHash('sha256').update(stable(value)).digest('hex');
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
const same = (a: unknown, b: unknown): boolean => stable(a) === stable(b);
const target = (r: NetworkRecord): NetworkTarget => ({ id: r.id, version: r.version, hash: r.hash });
const temporalTarget = (r: TemporalInterpretation): TemporalTarget => ({ assertionId: r.assertionId, interpretationVersion: r.interpretationVersion, interpretationHash: r.interpretationHash });
function scopeInput(value: unknown): asserts value is NetworkBrowseScopeInput {
  object(value, ['kind'], ['jobId', 'readingThroughChapter']); check(value.kind === 'official' || value.kind === 'revision');
  if (value.kind === 'revision') check(text(value.jobId)); else check(value.jobId === undefined);
  check(value.readingThroughChapter === undefined || integer(value.readingThroughChapter));
}
function queryInput(value: unknown): asserts value is NetworkBrowseQuery {
  object(value, ['kind'], ['text', 'status', 'entityType', 'id', 'storylineId', 'filter']);
  if (value.kind === 'entities' || value.kind === 'storylines') {
    object(value, ['kind'], value.kind === 'entities' ? ['text', 'status', 'entityType'] : ['text', 'status']);
    check(value.text === undefined || typeof value.text === 'string' && [...value.text].length <= L.text);
    check(value.status === undefined || ['all', 'active', 'retracted'].includes(String(value.status)));
    check(value.entityType === undefined || ['person', 'item', 'event', 'place', 'organization', 'concept', 'custom'].includes(String(value.entityType)));
  } else if (value.kind === 'neighborhood') { object(value, ['kind', 'id'], ['filter']); check(text(value.id)); }
  else if (value.kind === 'progress') { object(value, ['kind', 'storylineId'], ['filter']); check(text(value.storylineId)); }
  else fail();
  if (value.filter !== undefined) filterInput(value.filter);
}
function filterInput(value: unknown): asserts value is NetworkEvidenceFilter {
  object(value, [], ['layers', 'holderId', 'time']);
  if (value.layers !== undefined) check(Array.isArray(value.layers) && value.layers.length > 0 && value.layers.length <= 7
    && new Set(value.layers).size === value.layers.length && value.layers.every(layer => ['fact', 'knowledge', 'belief', 'reader', 'plan', 'rule', 'promise'].includes(layer)));
  check(value.holderId === undefined || text(value.holderId));
  if (value.time !== undefined) {
    object(value.time, ['frame'], ['at', 'relations', 'order']);
    try {
      validateTimeFrame(value.time.frame as TimeFrame);
      if (value.time.at !== undefined) validateTemporalPoint({ frame: value.time.frame as TimeFrame, at: value.time.at as number });
    } catch { fail(); }
    check(value.time.order === undefined || value.time.order === 'world' || value.time.order === 'reading');
    if (value.time.relations !== undefined) check(value.time.at !== undefined && Array.isArray(value.time.relations)
      && value.time.relations.length > 0 && value.time.relations.length <= 4 && new Set(value.time.relations).size === value.time.relations.length
      && value.time.relations.every(relation => ['match', 'outside', 'uncertain', 'incomparable'].includes(relation)));
  }
}
function timeSelection(exact: TemporalInterpretation | undefined, filter: NonNullable<NetworkEvidenceFilter['time']>): NonNullable<NetworkBrowseItem['timeSelection']> {
  const time = exact?.content.time;
  const relation = filter.at === undefined ? undefined : time ? temporalRelation(time, { frame: filter.frame, at: filter.at }) : 'uncertain';
  const result = relation === undefined ? {} : { relation };
  if (!time || time.kind === 'unannotated') return { ...result, group: 'missing' };
  if ('frame' in time && time.frame && !same(time.frame, filter.frame)) return { ...result, group: 'incomparable' };
  if (time.kind === 'point') return { ...result, group: 'positioned', coordinate: time.at };
  if (time.kind === 'interval' || time.kind === 'ongoing') return { ...result, group: 'positioned', coordinate: time.from };
  return { ...result, group: time.kind === 'timeless' ? 'timeless' : 'uncertain' };
}
function sourceInput(value: unknown): asserts value is NetworkSourceRef {
  object(value, ['origin', 'revisionId', 'textHash', 'chapter', 'start', 'end', 'preview', 'previewTruncated']);
  check(text(value.revisionId) && hash(value.textHash) && integer(value.chapter, 1) && integer(value.start) && integer(value.end, Number(value.start) + 1));
  check(typeof value.preview === 'string' && [...value.preview].length <= L.sourcePreview && typeof value.previewTruncated === 'boolean');
  object(value.origin, ['kind', 'target']);
  const t = value.origin.target;
  if (value.origin.kind === 'network') { object(t, ['id', 'version', 'hash']); check(text(t.id) && integer(t.version, 1) && hash(t.hash)); }
  else if (value.origin.kind === 'temporal') { object(t, ['assertionId', 'interpretationVersion', 'interpretationHash']); check(text(t.assertionId) && integer(t.interpretationVersion, 1) && hash(t.interpretationHash)); }
  else fail();
}
interface Host { project(id: string): Project; job(projectId: string, jobId: string): NovelJob; generation(projectId: string): number }
interface Version { revision: number; parent: number; chapter: number; candidateId: string; textHash: string }
interface Resolved { scope: NetworkBrowseScope; versions: Version[]; revisions: Set<number>; candidates: Map<string, Version> }
function timeView(time: TemporalExtent): NetworkTimeView {
  const { evidence: _evidence, ...visible } = time as TemporalExtent & { evidence?: SourceSpan[] }; return visible;
}
function temporalEvidence(value: TemporalInterpretation): SourceSpan[] {
  return [...value.evidence, ...value.content.entry.evidence,
    ...('evidence' in value.content.time ? value.content.time.evidence : []),
    ...(value.content.about && 'evidence' in value.content.about ? value.content.about.evidence : [])];
}
function references(record: NetworkRecord): string[] {
  const c = record.content;
  return c.kind === 'entity' ? [] : c.kind === 'storyline' ? c.participants : c.kind === 'relation' ? [c.from, c.to] : [c.storyline, ...c.events];
}
/** Bounded author-facing output. Internal reconstruction still loads the full
 * prefix state; this is not a million-character performance certification. */
export class NetworkBrowser {
  readonly #cursorKey = randomBytes(32);
  constructor(private readonly db: DatabaseSync, private readonly host: Host) {}

  /** Same transaction as revision creation. No browser preview is accepted as a source. */
  captureRevisionSource(projectId: string, input: NetworkBrowseScopeInput, scopeKey: string, selected: NetworkTarget): { scope: NetworkBrowseScope; reference: NetworkRevisionReference } {
    check(input.kind === 'official', 'NETWORK_REVISION_SCOPE_REQUIRED');
    const resolved = this.#resolve(projectId, input, scopeKey);
    check(resolved.scope.readingThroughChapter === resolved.scope.headChapter, 'NETWORK_REVISION_SCOPE_REQUIRED');
    return { scope: resolved.scope, reference: this.#revisionReference(projectId, resolved, selected) };
  }

  /** Rebuild the captured official ancestry even after publication, cancellation or restore. */
  replayRevisionSource(projectId: string, jobId: string, captured: NetworkBrowseScope, selected: NetworkTarget): NetworkRevisionReference {
    object(captured, ['kind', 'jobId', 'revisionStatus', 'headCanonRevision', 'headChapter', 'readingThroughChapter', 'canonRevision', 'restorationGeneration', 'scopeKey']);
    check(captured.kind === 'official' && captured.jobId === null && captured.revisionStatus === null
      && integer(captured.restorationGeneration) && hash(captured.scopeKey), 'NETWORK_REVISION_SOURCE_INVALID');
    const job = this.db.prepare('SELECT * FROM revision_jobs WHERE project_id=? AND job_id=?').get(projectId, jobId);
    check(job && captured.headCanonRevision === job.expected_canon_revision && captured.headChapter === job.original_chapter_count
      && captured.readingThroughChapter === captured.headChapter && captured.canonRevision === captured.headCanonRevision, 'NETWORK_REVISION_SOURCE_INVALID');
    const rows = this.db.prepare(`SELECT o.chapter,o.candidate_id,o.canon_revision,v.published,c.payload
      FROM revision_originals o JOIN candidates c ON c.id=o.candidate_id AND c.project_id=o.project_id
      JOIN chapter_versions v ON v.candidate_id=o.candidate_id AND v.project_id=o.project_id AND v.canon_revision=o.canon_revision
      JOIN snapshots s ON s.project_id=o.project_id AND s.revision=o.canon_revision
      WHERE o.project_id=? AND o.job_id=? ORDER BY o.chapter`).all(projectId, jobId);
    check(rows.length === captured.headChapter, 'NETWORK_REVISION_SOURCE_INVALID');
    const versions: Version[] = []; let parent = 0;
    for (const [index, row] of rows.entries()) {
      const c = JSON.parse(String(row.payload)) as Candidate, revision = Number(row.canon_revision);
      check(row.chapter === index + 1 && row.published === 1 && c.id === row.candidate_id && c.projectId === projectId
        && c.chapter === index + 1 && c.baseCanonRevision === parent && integer(revision, parent + 1)
        && hash(c.textHash) && hashText(c.text) === c.textHash, 'NETWORK_REVISION_SOURCE_INVALID');
      versions.push({ revision, parent, chapter: c.chapter, candidateId: c.id, textHash: c.textHash }); parent = revision;
    }
    check(parent === captured.headCanonRevision, 'NETWORK_REVISION_SOURCE_INVALID');
    check(captured.scopeKey === digest({ version: 1, projectId, officialHead: captured.headCanonRevision, ...captured, scopeKey: '', lineage: versions }), 'NETWORK_REVISION_SOURCE_INVALID');
    return this.#revisionReference(projectId, { scope: captured, versions, revisions: new Set(versions.map(v => v.revision)),
      candidates: new Map(versions.map(v => [v.candidateId, v])) }, selected);
  }

  #revisionReference(projectId: string, resolved: Resolved, selected: NetworkTarget): NetworkRevisionReference {
    object(selected, ['id', 'version', 'hash']); check(text(selected.id) && integer(selected.version, 1) && hash(selected.hash));
    const record = new NetworkPersistence(this.db).load(projectId, resolved.scope.canonRevision).records.find(r => r.id === selected.id);
    check(record && same(target(record), selected), 'NETWORK_TARGET_CHANGED');
    // Validate the exact producer and every cited span, including historical support fields.
    check(this.#record(projectId, resolved, selected), 'NETWORK_REVISION_SOURCE_INVALID');
    const reference: NetworkRevisionReference = { record, support: null, supportStatus: 'not-applicable', sources: [] };
    const append = (origin: NetworkSourceOrigin, spans: SourceSpan[]) => {
      for (const span of spans) {
        const source = this.#sourceRef(projectId, resolved, origin, span);
        reference.sources.push({ origin, revisionId: source.revisionId, textHash: source.textHash, chapter: source.chapter,
          start: source.start, end: source.end, quote: span.quote });
      }
    };
    append({ kind: 'network', target: selected }, record.evidence);
    if (record.content.kind === 'relation' || record.content.kind === 'progress') {
      const wanted = record.content.support, exact = this.#temporal(projectId, resolved, wanted);
      const latest = new TemporalPersistence(this.db).load(projectId, resolved.scope.canonRevision).assertions.find(a => a.assertionId === wanted.assertionId);
      check(exact && latest, 'NETWORK_REVISION_SOURCE_INVALID');
      reference.support = exact;
      reference.supportStatus = latest.status === 'retracted' ? 'retracted' : same(temporalTarget(latest), wanted) ? 'current' : 'stale';
      append({ kind: 'temporal', target: wanted }, temporalEvidence(exact));
    }
    const encoded = JSON.stringify(reference);
    check([...encoded].length <= NETWORK_REVISION_LIMITS.referenceCodePoints && Buffer.byteLength(encoded) <= NETWORK_REVISION_LIMITS.referenceBytes, 'NETWORK_REVISION_SOURCE_TOO_LARGE');
    return structuredClone(reference);
  }

  #resolve(projectId: string, input: NetworkBrowseScopeInput, expected?: string): Resolved {
    scopeInput(input); const project = this.host.project(projectId);
    const job = input.kind === 'revision' ? this.host.job(projectId, input.jobId) : undefined;
    if (job) check(job.kind === 'revision' && job.revision, 'INVALID_NETWORK_QUERY');
    const head = job?.revision?.workingCanonRevision ?? project.canonRevision;
    const count = job?.revision ? job.revision.targetChapter - 1 + job.completedChapters : project.acceptedChapterCount;
    const through = input.readingThroughChapter ?? count; check(integer(through, 0, count));
    const versions: Version[] = [], seen = new Set<number>(); let cursor = head, chapter = count;
    const read = this.db.prepare(`SELECT v.candidate_id,v.chapter,v.published,s.revision,
      c.project_id,c.job_id,json_extract(c.payload,'$.id') AS payload_id,json_extract(c.payload,'$.projectId') AS payload_project,
      json_extract(c.payload,'$.chapter') AS payload_chapter,json_extract(c.payload,'$.baseCanonRevision') AS parent,
      json_extract(c.payload,'$.textHash') AS text_hash
      FROM chapter_versions v JOIN candidates c ON c.id=v.candidate_id JOIN snapshots s ON s.project_id=v.project_id AND s.revision=v.canon_revision
      WHERE v.project_id=? AND v.canon_revision=?`);
    while (cursor !== 0) {
      check(integer(cursor, 1) && !seen.has(cursor), 'CORRUPT_DATA'); seen.add(cursor);
      const rows = read.all(projectId, cursor); check(rows.length === 1, 'CORRUPT_DATA'); const row = rows[0]!;
      check(row.project_id === projectId && row.payload_project === projectId && row.payload_id === row.candidate_id
        && row.chapter === chapter && row.payload_chapter === chapter && integer(row.parent) && row.parent < cursor && hash(row.text_hash), 'CORRUPT_DATA');
      if (!job) check(row.published === 1, 'CORRUPT_DATA');
      else if (row.published !== 1) check(row.job_id === job.id && this.db.prepare('SELECT 1 FROM revision_staged WHERE job_id=? AND project_id=? AND candidate_id=?').get(job.id, projectId, String(row.candidate_id)), 'CORRUPT_DATA');
      versions.push({ revision: cursor, parent: row.parent, chapter, candidateId: String(row.candidate_id), textHash: row.text_hash });
      cursor = row.parent; chapter--;
    }
    check(chapter === 0, 'CORRUPT_DATA'); versions.reverse();
    const selected = versions.filter(version => version.chapter <= through), revision = selected.at(-1)?.revision ?? 0;
    const scope: NetworkBrowseScope = { kind: input.kind, jobId: job?.id ?? null, revisionStatus: job?.revision?.status ?? null,
      headCanonRevision: head, headChapter: count, readingThroughChapter: through, canonRevision: revision,
      restorationGeneration: this.host.generation(projectId), scopeKey: '' };
    scope.scopeKey = digest({ version: 1, projectId, officialHead: project.canonRevision, ...scope, lineage: versions });
    if (expected !== undefined) check(hash(expected) && expected === scope.scopeKey, 'NETWORK_SCOPE_CHANGED');
    return { scope, versions: selected, revisions: new Set(selected.map(v => v.revision)), candidates: new Map(selected.map(v => [v.candidateId, v])) };
  }
  #cursor(scope: string, query: string, offset: number): string {
    const payload = Buffer.from(JSON.stringify({ version: 1, scope, query, offset })).toString('base64url');
    return `${payload}.${createHmac('sha256', this.#cursorKey).update(payload).digest('hex')}`;
  }
  #offset(cursor: string | undefined, scope: string, query: string): number {
    if (cursor === undefined) return 0;
    try {
      check(text(cursor, 2048), 'INVALID_NETWORK_CURSOR'); const parts = cursor.split('.'); check(parts.length === 2 && hash(parts[1]), 'INVALID_NETWORK_CURSOR');
      const actual = createHmac('sha256', this.#cursorKey).update(parts[0]!).digest(), given = Buffer.from(parts[1]!, 'hex');
      check(given.length === actual.length && timingSafeEqual(given, actual), 'INVALID_NETWORK_CURSOR');
      const body: unknown = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')); object(body, ['version', 'scope', 'query', 'offset']);
      check(body.version === 1 && body.scope === scope && body.query === query && integer(body.offset), 'INVALID_NETWORK_CURSOR'); return body.offset;
    } catch { return fail('INVALID_NETWORK_CURSOR'); }
  }
  #candidate(projectId: string, resolved: Resolved, id: string): Candidate {
    const allowed = resolved.candidates.get(id); check(allowed, 'NETWORK_SOURCE_NOT_ALLOWED');
    const row = this.db.prepare('SELECT payload FROM candidates WHERE project_id=? AND id=?').get(projectId, id); check(row, 'NETWORK_SOURCE_NOT_ALLOWED');
    const c = JSON.parse(String(row.payload)) as Candidate;
    check(c.id === id && c.projectId === projectId && c.chapter === allowed.chapter && c.textHash === allowed.textHash && hashText(c.text) === c.textHash, 'NETWORK_SOURCE_NOT_ALLOWED'); return c;
  }
  #sourceRef(projectId: string, resolved: Resolved, origin: NetworkSourceOrigin, span: SourceSpan): NetworkSourceRef {
    const c = this.#candidate(projectId, resolved, span.revisionId), points = [...c.text];
    check(integer(span.start) && integer(span.end, span.start + 1, points.length) && points.slice(span.start, span.end).join('') === span.quote, 'NETWORK_SOURCE_NOT_ALLOWED');
    return { origin, revisionId: c.id, chapter: c.chapter, textHash: c.textHash, start: span.start, end: span.end,
      preview: [...span.quote].slice(0, L.sourcePreview).join(''), previewTruncated: span.end - span.start > L.sourcePreview };
  }
  #refs(projectId: string, resolved: Resolved, origin: NetworkSourceOrigin, spans: SourceSpan[]) {
    const seen = new Set<string>(), selected: SourceSpan[] = []; let total = 0;
    for (const span of spans) { const key = `${span.revisionId}:${span.start}:${span.end}`; if (seen.has(key)) continue; seen.add(key); total++; if (selected.length < L.itemEvidence) selected.push(span); }
    return { refs: selected.map(span => this.#sourceRef(projectId, resolved, origin, span)), omitted: total - selected.length };
  }
  #temporal(projectId: string, resolved: Resolved, t: TemporalTarget): TemporalInterpretation | undefined {
    for (const row of this.db.prepare('SELECT canon_revision,payload FROM temporal_interpretations WHERE project_id=? AND assertion_id=? AND interpretation_version=?').iterate(projectId, t.assertionId, t.interpretationVersion)) {
      if (!resolved.revisions.has(Number(row.canon_revision))) continue;
      const value: unknown = JSON.parse(String(row.payload)); validateTemporalInterpretation(value, () => true);
      if (same(temporalTarget(value), t)) { check(resolved.candidates.has(value.candidateId), 'CORRUPT_DATA'); return value; }
    }
    return undefined;
  }
  #record(projectId: string, resolved: Resolved, t: NetworkTarget): NetworkRecord | undefined {
    for (const row of this.db.prepare('SELECT canon_revision,payload FROM network_changes WHERE project_id=? AND object_id=? AND object_version=?').iterate(projectId, t.id, t.version)) {
      if (!resolved.revisions.has(Number(row.canon_revision))) continue;
      const value: unknown = JSON.parse(String(row.payload)); validateNetworkRecord(value, () => true);
      if (same(target(value), t)) { check(resolved.candidates.has(value.candidateId), 'CORRUPT_DATA'); return value; }
    }
    return undefined;
  }
  #endpoint(id: string, all: Map<string, NetworkRecord>): NetworkEndpoint {
    const r = all.get(id); if (!r) return { id, status: 'missing', label: id };
    const c = r.content, label = c.kind === 'entity' || c.kind === 'storyline' ? c.name : c.kind === 'relation' ? c.predicate : c.summary;
    return { id, status: r.status, kind: c.kind, label: [...label].slice(0, 256).join('') };
  }
  #supportReader(projectId: string, resolved: Resolved, temporal: Map<string, TemporalInterpretation>) {
    const cache = new Map<string, TemporalInterpretation | undefined>();
    return (record: NetworkRecord): TemporalInterpretation | undefined => {
      if (record.content.kind !== 'relation' && record.content.kind !== 'progress') return undefined;
      const t = record.content.support, key = stable(t); if (cache.has(key)) return cache.get(key);
      const latest = temporal.get(t.assertionId), exact = latest && same(temporalTarget(latest), t) ? latest : this.#temporal(projectId, resolved, t);
      cache.set(key, exact); return exact;
    };
  }
  #item(projectId: string, resolved: Resolved, r: NetworkRecord, all: Map<string, NetworkRecord>, temporal: Map<string, TemporalInterpretation>, exactSupport: (r: NetworkRecord) => TemporalInterpretation | undefined): NetworkBrowseItem {
    const evidence = this.#refs(projectId, resolved, { kind: 'network', target: target(r) }, r.evidence);
    let support: NetworkSupportView = { status: 'not-applicable' }, supportOmitted = 0; const ids = references(r);
    if (r.content.kind === 'relation' || r.content.kind === 'progress') {
      const t = r.content.support, latest = temporal.get(t.assertionId), exact = exactSupport(r);
      support = { target: t, status: !latest || !exact ? 'missing' : latest.status === 'retracted' ? 'retracted' : same(temporalTarget(latest), t) ? 'current' : 'stale' };
      if (exact) {
        const refs = this.#refs(projectId, resolved, { kind: 'temporal', target: t }, temporalEvidence(exact)); supportOmitted = refs.omitted;
        const c = exact.content, e = c.entry;
        support.exact = { layer: e.layer, ...(e.holder ? { holder: e.holder } : {}), subject: e.subject, value: e.value,
          nature: c.nature, time: timeView(c.time), ...(c.about ? { about: timeView(c.about) } : {}), evidence: refs.refs };
        if (e.holder) ids.unshift(e.holder);
      }
    }
    const endpoints = [...new Set(ids)];
    return { target: target(r), candidateId: r.candidateId, recordedChapter: r.recordedChapter, operation: r.operation, status: r.status,
      content: r.content, endpoints: endpoints.slice(0, L.itemEndpoints).map(id => this.#endpoint(id, all)), support, evidence: evidence.refs,
      omitted: { endpoints: Math.max(0, endpoints.length - L.itemEndpoints), evidence: evidence.omitted, supportEvidence: supportOmitted } };
  }
  query(projectId: string, input: NetworkQueryRequest): NetworkQueryPage {
    object(input, ['scope', 'query'], ['scopeKey', 'cursor', 'limit', 'maxBytes']); scopeInput(input.scope); queryInput(input.query);
    check(input.scopeKey === undefined || hash(input.scopeKey)); check(input.cursor === undefined || text(input.cursor, 2048));
    check(input.cursor === undefined || input.scopeKey !== undefined);
    const limit = input.limit ?? L.defaultLimit, maxBytes = input.maxBytes ?? L.defaultBytes;
    check(integer(limit, 1, L.maxLimit) && integer(maxBytes, L.minBytes, L.maxBytes));
    const resolved = this.#resolve(projectId, input.scope, input.scopeKey), query = structuredClone(input.query);
    const state = new NetworkPersistence(this.db).load(projectId, resolved.scope.canonRevision), all = new Map(state.records.map(r => [r.id, r]));
    const temporal = new Map(new TemporalPersistence(this.db).load(projectId, resolved.scope.canonRevision).assertions.map(a => [a.assertionId, a]));
    const exactSupport = this.#supportReader(projectId, resolved, temporal);
    const linkedIds = (record: NetworkRecord): string[] => {
      const holder = exactSupport(record)?.content.entry.holder;
      return holder ? [...references(record), holder] : references(record);
    };
    const counts: NetworkCoverage = { records: state.records.length, entities: 0, storylines: 0, relations: 0, progress: 0,
      chaptersInScope: resolved.versions.length, chaptersWithNetworkChanges: 0, completeness: 'not-verified' };
    for (const r of state.records) counts[r.content.kind === 'entity' ? 'entities' : r.content.kind === 'storyline' ? 'storylines' : r.content.kind === 'relation' ? 'relations' : 'progress']++;
    for (const row of this.db.prepare('SELECT DISTINCT canon_revision FROM network_changes WHERE project_id=?').iterate(projectId)) if (resolved.revisions.has(Number(row.canon_revision))) counts.chaptersWithNetworkChanges++;
    let matches: NetworkRecord[], focus: NetworkEndpoint | null = null;
    if (query.kind === 'entities' || query.kind === 'storylines') {
      const needle = (query.text ?? '').trim().toLocaleLowerCase();
      matches = state.records.filter(r => {
        const c = r.content; if (c.kind !== (query.kind === 'entities' ? 'entity' : 'storyline')) return false;
        if (query.status && query.status !== 'all' && r.status !== query.status) return false;
        if (query.kind === 'entities' && query.entityType && c.kind === 'entity' && c.entityType !== query.entityType) return false;
        return (c.kind === 'entity' ? [c.name, ...c.aliases, c.description] : c.kind === 'storyline' ? [c.name, c.summary] : []).join('\n').toLocaleLowerCase().includes(needle);
      });
    } else {
      const id = query.kind === 'neighborhood' ? query.id : query.storylineId, central = all.get(id);
      check(central && (query.kind !== 'progress' || central.content.kind === 'storyline'), 'NETWORK_OBJECT_NOT_FOUND'); focus = this.#endpoint(id, all);
      matches = query.kind === 'progress' ? state.records.filter(r => r.content.kind === 'progress' && r.content.storyline === id)
        : [central, ...state.records.filter(r => r.id !== id && (linkedIds(r).includes(id) || linkedIds(central).includes(r.id)))];
    }
    if (query.kind === 'progress') matches.sort((a, b) => a.recordedChapter - b.recordedChapter || a.id.localeCompare(b.id));
    const filter = query.kind === 'progress' || query.kind === 'neighborhood' ? query.filter : undefined;
    const selections = new Map<string, NonNullable<NetworkBrowseItem['timeSelection']>>();
    if (filter) {
      matches = matches.filter(record => {
        // Navigation labels remain author-facing. They are not assertions that
        // the chosen character knows these objects or their descriptions.
        if (record.content.kind === 'entity' || record.content.kind === 'storyline') return true;
        const exact = exactSupport(record), entry = exact?.content.entry;
        if (filter.layers && (!entry || !filter.layers.includes(entry.layer))) return false;
        if (filter.holderId && (!entry || !['knowledge', 'belief'].includes(entry.layer) || entry.holder !== filter.holderId)) return false;
        if (filter.time) {
          const selected = timeSelection(exact, filter.time); selections.set(record.id, selected);
          if (selected.relation && !(filter.time.relations ?? ['match']).includes(selected.relation)) return false;
        }
        return true;
      });
      if (filter.time) {
        const ranks = { positioned: 0, timeless: 1, uncertain: 2, incomparable: 3, missing: 4 };
        const worldOrder = filter.time.order === 'world';
        const focusId = query.kind === 'neighborhood' ? query.id : null;
        matches.sort((a, b) => {
          if (a.id === focusId) return b.id === focusId ? 0 : -1;
          if (b.id === focusId) return 1;
          const left = selections.get(a.id), right = selections.get(b.id);
          return (left ? worldOrder ? ranks[left.group] : 0 : -1) - (right ? worldOrder ? ranks[right.group] : 0 : -1)
            || (worldOrder ? (left?.coordinate ?? 0) - (right?.coordinate ?? 0) : 0) || a.recordedChapter - b.recordedChapter
            || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        });
      }
    }
    const queryHash = digest({ query, limit, maxBytes }), start = this.#offset(input.cursor, resolved.scope.scopeKey, queryHash); check(start <= matches.length, 'INVALID_NETWORK_CURSOR');
    let offset = start, skipped = 0, scanned = 0;
    const result: NetworkQueryPage = { scope: resolved.scope, query, coverage: counts, focus, items: [],
      page: { limit, maxBytes, returned: 0, matched: matches.length, skipped: 0, omitted: matches.length - start, truncated: matches.length > start, nextCursor: null } };
    const update = () => { result.page = { limit, maxBytes, returned: result.items.length, matched: matches.length, skipped,
      omitted: skipped + matches.length - offset, truncated: skipped > 0 || offset < matches.length || result.items.some(item => Object.values(item.omitted).some(n => n > 0)),
      nextCursor: offset < matches.length ? this.#cursor(resolved.scope.scopeKey, queryHash, offset) : null }; };
    while (offset < matches.length && result.items.length < limit && scanned++ < L.pageScan) {
      const item = this.#item(projectId, resolved, matches[offset]!, all, temporal, exactSupport); offset++;
      const selection = selections.get(item.target.id); if (selection) item.timeSelection = selection;
      result.items.push(item); update();
      if (bytes(result) > maxBytes) {
        result.items.pop();
        if (result.items.length) {
          const saved = result.items; result.items = [item]; update(); const fitsAlone = bytes(result) <= maxBytes; result.items = saved;
          if (fitsAlone) { offset--; update(); break; }
        }
        skipped++; update();
      }
    }
    update(); check(bytes(result) <= maxBytes, 'NETWORK_PAGE_TOO_SMALL'); return result;
  }
  filterOptions(projectId: string, input: NetworkFilterOptionsRequest): NetworkFilterOptionsPage {
    object(input, ['scope', 'kind'], ['scopeKey', 'text', 'cursor', 'limit', 'maxBytes']); scopeInput(input.scope);
    check(input.kind === 'holders' || input.kind === 'timeframes');
    check(input.text === undefined || typeof input.text === 'string' && [...input.text].length <= L.text);
    check(input.scopeKey === undefined || hash(input.scopeKey));
    check(input.cursor === undefined || text(input.cursor, 2048) && input.scopeKey !== undefined);
    const limit = input.limit ?? L.defaultLimit, maxBytes = input.maxBytes ?? L.defaultBytes;
    check(integer(limit, 1, L.maxLimit) && integer(maxBytes, L.minBytes, L.maxBytes));
    const resolved = this.#resolve(projectId, input.scope, input.scopeKey);
    const records = new NetworkPersistence(this.db).load(projectId, resolved.scope.canonRevision).records;
    const all = new Map(records.map(record => [record.id, record]));
    const temporal = new Map(new TemporalPersistence(this.db).load(projectId, resolved.scope.canonRevision).assertions.map(a => [a.assertionId, a]));
    const exactSupport = this.#supportReader(projectId, resolved, temporal), options = new Map<string, NetworkFilterOption>();
    for (const record of records) {
      const exact = exactSupport(record); if (!exact) continue;
      const { entry, time } = exact.content;
      if (input.kind === 'holders' && entry.holder && ['knowledge', 'belief'].includes(entry.layer)) {
        const holder = all.get(entry.holder);
        if (holder?.content.kind === 'entity') options.set(entry.holder, { kind: 'holder', holder: this.#endpoint(entry.holder, all),
          description: [...holder.content.description].slice(0, 160).join('') });
      } else if (input.kind === 'timeframes' && 'frame' in time && time.frame) {
        options.set(stable(time.frame), { kind: 'timeframe', frame: structuredClone(time.frame) });
      }
    }
    const needle = (input.text ?? '').trim().toLocaleLowerCase();
    const matches = [...options.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, option]) => option)
      .filter(option => {
        if (option.kind === 'timeframe') return [option.frame.worldId, option.frame.axisId, option.frame.coordinateSystem].join('\n').toLocaleLowerCase().includes(needle);
        const content = all.get(option.holder.id)?.content;
        return content?.kind === 'entity' && [content.name, ...content.aliases].join('\n').toLocaleLowerCase().includes(needle);
      });
    const queryHash = digest({ kind: 'filter-options', optionKind: input.kind, text: input.text ?? '', limit, maxBytes });
    const start = this.#offset(input.cursor, resolved.scope.scopeKey, queryHash); check(start <= matches.length, 'INVALID_NETWORK_CURSOR');
    let offset = start, skipped = 0, scanned = 0;
    const result: NetworkFilterOptionsPage = { scope: resolved.scope, kind: input.kind, options: [],
      page: { limit, maxBytes, returned: 0, matched: matches.length, skipped: 0, omitted: matches.length - start, truncated: matches.length > start, nextCursor: null } };
    const update = () => { result.page = { limit, maxBytes, returned: result.options.length, matched: matches.length, skipped,
      omitted: skipped + matches.length - offset, truncated: skipped > 0 || offset < matches.length,
      nextCursor: offset < matches.length ? this.#cursor(resolved.scope.scopeKey, queryHash, offset) : null }; };
    while (offset < matches.length && result.options.length < limit && scanned++ < L.pageScan) {
      const option = matches[offset++]!; result.options.push(option); update();
      if (bytes(result) > maxBytes) {
        result.options.pop();
        if (result.options.length) {
          const saved = result.options; result.options = [option]; update(); const fitsAlone = bytes(result) <= maxBytes; result.options = saved;
          if (fitsAlone) { offset--; update(); break; }
        }
        skipped++; update();
      }
    }
    update(); check(bytes(result) <= maxBytes, 'NETWORK_PAGE_TOO_SMALL'); return result;
  }
  source(projectId: string, input: NetworkSourceRequest): NetworkSourcePage {
    object(input, ['scope', 'scopeKey', 'source'], ['offset', 'limit']); scopeInput(input.scope); check(hash(input.scopeKey)); sourceInput(input.source);
    const offset = input.offset ?? 0, limit = input.limit ?? L.sourceDefault; check(integer(offset) && integer(limit, 1, L.sourceMax));
    const resolved = this.#resolve(projectId, input.scope, input.scopeKey), s = input.source;
    const owner = s.origin.kind === 'network' ? this.#record(projectId, resolved, s.origin.target) : this.#temporal(projectId, resolved, s.origin.target);
    check(owner, 'NETWORK_SOURCE_NOT_ALLOWED');
    const spans = s.origin.kind === 'network' ? (owner as NetworkRecord).evidence : temporalEvidence(owner as TemporalInterpretation);
    const span = spans.find(span => span.revisionId === s.revisionId && span.start === s.start && span.end === s.end); check(span, 'NETWORK_SOURCE_NOT_ALLOWED');
    const actual = this.#sourceRef(projectId, resolved, s.origin, span); check(same(actual, s), 'NETWORK_SOURCE_NOT_ALLOWED');
    const points = [...span.quote]; check(offset < points.length); const end = Math.min(points.length, offset + limit);
    return { scope: resolved.scope, source: actual, text: points.slice(offset, end).join(''), start: s.start + offset, end: s.start + end,
      nextOffset: end < points.length ? end : null, truncated: end < points.length };
  }
}
