import type { DatabaseSync } from 'node:sqlite';
import type { SourceSpan } from '../core/types.js';
import type { NetworkRecord } from '../network/types.js';
import type { TemporalInterpretation } from '../temporal/types.js';
import { NetworkPersistence } from '../network/persistence.js';
import { TemporalPersistence } from '../temporal/persistence.js';
import { validateTemporalInterpretation } from '../temporal/domain.js';
import { deriveNetworkSupport } from '../network/domain.js';
import { canonAncestors } from './persistence.js';
import { assertionEvidence } from './history.js';
import { digest, exact, requireCanon, stable, terms, units } from './search.js';
import type { CanonNetworkItem, CanonQuery, CanonReadPage, CanonReadScope, CanonSkippedEntry } from './types.js';

/** Full returned records and their exact historical support are the only read authority. */
export function networkItemEvidence(item: CanonNetworkItem): SourceSpan[] {
  const spans = [...item.record.evidence, ...(item.support.interpretation ? assertionEvidence(item.support.interpretation) : [])];
  return [...new Map(spans.map(span => [digest(span), span])).values()];
}

function searchable(record: NetworkRecord): string {
  const content = record.content;
  if (content.kind === 'entity') return [content.name, ...content.aliases, content.description, content.customType ?? ''].join('\n');
  if (content.kind === 'storyline') return `${content.name}\n${content.summary}`;
  if (content.kind === 'relation') return content.predicate;
  return [content.summary, content.change ?? '', content.reason ?? ''].join('\n');
}

function references(item: CanonNetworkItem): string[] {
  const content = item.record.content, holder = item.support.interpretation?.content.entry.holder;
  const ids = content.kind === 'entity' ? [] : content.kind === 'storyline' ? content.participants
    : content.kind === 'relation' ? [content.from, content.to] : [content.storyline, ...content.events];
  return holder ? [...ids, holder] : ids;
}

/** Fixed ancestry, author-only query. Never reuse the unrestricted workbench browser. */
export function networkSearchPage(db: DatabaseSync, scope: CanonReadScope, query: CanonQuery):
  Pick<CanonReadPage, 'entries' | 'network' | 'skipped' | 'incomplete' | 'truncated' | 'nextCursor'> {
  requireCanon(['canon-read-v4', 'canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) && scope.audience.kind === 'author' &&
    ['plan', 'replan', 'review'].includes(scope.operation), 'CANON_NETWORK_NOT_ALLOWED');
  const state = new NetworkPersistence(db).load(scope.projectId, scope.canonRevision);
  const temporal = new TemporalPersistence(db).load(scope.projectId, scope.canonRevision);
  const ancestors = canonAncestors(db, scope.projectId, scope.canonRevision);
  const supportCache = new Map<string, TemporalInterpretation>();
  const exactSupport = (record: NetworkRecord): CanonNetworkItem['support'] => {
    const derived = deriveNetworkSupport(record, temporal);
    if (derived.status === 'not-applicable') return { status: derived.status };
    const target = derived.target, key = digest(target);
    let interpretation = supportCache.get(key);
    if (!interpretation) {
      for (const row of db.prepare('SELECT payload FROM temporal_interpretations WHERE project_id=? AND assertion_id=? AND interpretation_version=?')
        .iterate(scope.projectId, target.assertionId, target.interpretationVersion)) {
        const candidate = JSON.parse(String(row.payload)) as TemporalInterpretation;
        if (!ancestors.has(candidate.candidateId) || candidate.interpretationHash !== target.interpretationHash) continue;
        validateTemporalInterpretation(candidate, () => true);
        requireCanon(candidate.assertionId === target.assertionId && candidate.interpretationVersion === target.interpretationVersion, 'CORRUPT_DATA');
        requireCanon(!interpretation, 'CORRUPT_DATA'); interpretation = candidate;
      }
      requireCanon(interpretation, 'CORRUPT_DATA'); supportCache.set(key, interpretation);
    }
    // Status describes today's support, but the body remains the exact version cited.
    return { status: derived.status, interpretation };
  };
  if (query.part === 'record-source') {
    const record = state.records.find(item => item.id === query.objectId);
    requireCanon(record, 'CANON_NETWORK_NOT_PROVIDED');
    const item: CanonNetworkItem = { record, support: exactSupport(record) }, points = [...stable(item)];
    const start = query.start!, limit = query.limit!;
    requireCanon(Number.isSafeInteger(start) && start >= 0 && start < points.length && Number.isSafeInteger(limit) && limit > 0 && limit <= 4000);
    const target = { id: record.id, version: record.version, hash: record.hash }, itemHash = digest(item);
    const body = (end: number): Pick<CanonReadPage, 'entries' | 'network' | 'skipped' | 'incomplete' | 'truncated' | 'nextCursor'> => ({
      entries: [], network: { version: 2, items: [], fragment: { representation: 'canonical-network-item-json-v1', target, itemHash,
        start, end, total: points.length, text: points.slice(start, end).join('') } },
      skipped: [], incomplete: end < points.length, truncated: end < points.length, nextCursor: null,
    });
    // Escaped JSON costs more than its source code points. Fit the actual returned
    // body, without raising the old page or shared scope budget.
    let low = start, high = Math.min(points.length, start + limit);
    while (low < high) {
      const end = Math.ceil((low + high) / 2);
      if (units(body(end)) <= 6800) low = end; else high = end - 1;
    }
    requireCanon(low > start, 'CANON_READ_BUDGET');
    return body(low);
  }
  const needles = query.query ? terms(query.query) : [];
  const matches = state.records.flatMap(record => {
    if (query.objectIds && !query.objectIds.includes(record.id) || query.kinds && !query.kinds.includes(record.content.kind) ||
      query.status && query.status !== 'all' && query.status !== record.status) return [];
    const haystack = searchable(record).toLowerCase(), tokens = new Set(terms(haystack));
    const score = needles.reduce((sum, term) => sum + Number(/\p{Script=Han}/u.test(term) ? haystack.includes(term) : tokens.has(term)), 0);
    if (needles.length && !score) return [];
    const item: CanonNetworkItem = { record, support: exactSupport(record) };
    if (query.relatedTo && record.id !== query.relatedTo && !references(item).includes(query.relatedTo)) return [];
    return [{ item, score }];
  }).sort((a, b) => b.score - a.score || (a.item.record.id < b.item.record.id ? -1 : a.item.record.id > b.item.record.id ? 1 : 0));
  const { callId: _call, cursor: _cursor, ...base } = query, queryHash = digest({ scopeId: scope.id, query: base });
  let offset = 0;
  if (query.cursor !== undefined) {
    let cursor: unknown; try { cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString()); } catch { requireCanon(false, 'CANON_CURSOR'); }
    exact(cursor, ['queryHash', 'offset']);
    requireCanon(cursor.queryHash === queryHash && typeof cursor.offset === 'number' && Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 && cursor.offset <= matches.length, 'CANON_CURSOR');
    offset = cursor.offset;
  }
  const items: CanonNetworkItem[] = [], skipped: CanonSkippedEntry[] = [];
  const size = (nextItems: CanonNetworkItem[], nextSkipped: CanonSkippedEntry[]) => units({ entries: [], network: { version: 1, items: nextItems }, skipped: nextSkipped });
  let next = offset;
  for (const { item } of matches.slice(offset, offset + (query.limit ?? 8))) {
    if (size([item], []) > 6800) {
      const hint: CanonSkippedEntry = { id: item.record.id, idPreview: [...item.record.id].slice(0, 128).join(''), idHash: digest(item.record.id), entryUnits: units(item), reason: 'entry-too-large' };
      if (size(items, [...skipped, hint]) > 6800) break;
      skipped.push(hint);
    } else {
      if (size([...items, item], skipped) > 6800) break;
      items.push(item);
    }
    next++;
  }
  requireCanon(next > offset || offset === matches.length, 'CANON_READ_BUDGET');
  const truncated = next < matches.length;
  return { entries: [], network: { version: 1, items }, skipped, incomplete: skipped.length > 0, truncated,
    nextCursor: truncated ? Buffer.from(JSON.stringify({ queryHash, offset: next })).toString('base64url') : null };
}
