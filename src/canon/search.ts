import { DomainError, hashText } from '../core/domain.js';
import type { CanonEntry } from '../core/types.js';
import { CANON_READ_LIMITS } from './types.js';
import type { CanonQuery, CanonSourceQuery, CanonSkippedEntry } from './types.js';
import { validateTemporalPoint } from '../temporal/domain.js';

export const stable = (value: unknown): string => Array.isArray(value) ? `[${value.map(stable).join(',')}]` : value !== null && typeof value === 'object'
  ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}` : JSON.stringify(value);
export const digest = (value: unknown): string => hashText(stable(value));
export const units = (value: unknown): number => [...JSON.stringify(value)].length;
export function requireCanon(condition: unknown, code = 'INVALID_CANON_READ'): asserts condition {
  if (!condition) throw new DomainError(code, 'The canonical read does not match its bounded source scope.');
}
export const validString = (value: unknown, max = 256): value is string => typeof value === 'string' && !!value.trim() && [...value].length <= max && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
export function exact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  requireCanon(!!value && typeof value === 'object' && !Array.isArray(value));
  requireCanon(required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key)));
}
export function terms(value: string): string[] {
  const normalized = value.toLowerCase(), result = new Set(normalized.match(/[\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+)*/gu) ?? []);
  for (const run of normalized.match(/\p{Script=Han}+/gu) ?? []) {
    const points = [...run]; for (let index = 0; index < points.length - 1; index++) result.add(points[index]! + points[index + 1]!);
  }
  return [...result];
}
/** Deterministic lexical fallback. No alias inference, embedding or semantic recall claim. */
export function searchCanon(entries: CanonEntry[], query: CanonQuery): CanonEntry[] {
  const needles = query.query ? terms(query.query) : [];
  return entries.flatMap(entry => {
    if (query.entryIds && !query.entryIds.includes(entry.id) || query.subjects && !query.subjects.includes(entry.subject) || query.layers && !query.layers.includes(entry.layer)) return [];
    const haystack = `${entry.subject}\n${entry.holder ?? ''}\n${entry.value}`.toLowerCase(), tokens = new Set(terms(haystack));
    // ASCII/number identifiers are whole tokens: Q-7 is not Q-70. Han runs
    // retain substring/bigram matching without treating opaque entry IDs as prose.
    const score = needles.reduce((sum, term) => sum + Number(/\p{Script=Han}/u.test(term) ? haystack.includes(term) : tokens.has(term)), 0);
    if (needles.length && !score) return [];
    return [{ entry, score }];
  }).sort((a, b) => b.score - a.score || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0)).map(item => item.entry);
}
const integer = (value: unknown, low = 0, high = Number.MAX_SAFE_INTEGER): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= low && value <= high;
export function validateCanonQuery(request: CanonQuery): void {
  if (request?.view === 'plan-edit') {
    exact(request, ['callId', 'view', 'part'], ['query', 'nodeIds', 'chapterFrom', 'chapterTo', 'cursor', 'limit', 'nodeId', 'start']);
    requireCanon(validString(request.callId) && units(request) <= 12000);
    return; // The versioned future-plan reader validates discriminated query fields.
  }
  if (request?.view === 'network') {
    if (request.part === 'record-source') {
      exact(request, ['callId', 'view', 'part', 'objectId', 'start', 'limit']);
      requireCanon(validString(request.callId) && validString(request.objectId) && integer(request.start) && integer(request.limit, 1, CANON_READ_LIMITS.maxSourceUnits));
      return;
    }
    exact(request, ['callId', 'view'], ['query', 'objectIds', 'kinds', 'relatedTo', 'status', 'cursor', 'limit']);
    requireCanon(validString(request.callId) && (request.query === undefined || validString(request.query, 512)));
    if (request.objectIds !== undefined) requireCanon(Array.isArray(request.objectIds) && request.objectIds.length > 0 && request.objectIds.length <= 32 && request.objectIds.every(value => validString(value)));
    if (request.kinds !== undefined) requireCanon(Array.isArray(request.kinds) && request.kinds.length > 0 && request.kinds.length <= 4 && new Set(request.kinds).size === request.kinds.length && request.kinds.every(value => ['entity', 'storyline', 'relation', 'progress'].includes(value)));
    requireCanon(request.relatedTo === undefined || validString(request.relatedTo));
    requireCanon(request.status === undefined || ['all', 'active', 'retracted'].includes(request.status));
    requireCanon(request.limit === undefined || integer(request.limit, 1, 16));
    requireCanon(request.cursor === undefined || validString(request.cursor, 1000));
    return;
  }
  if (request?.view === 'plan') {
    exact(request, ['callId', 'view'], ['query', 'nodeIds', 'chapterFrom', 'chapterTo', 'cursor', 'limit']);
    requireCanon(validString(request.callId) && (request.query === undefined || validString(request.query, 512)));
    if (request.nodeIds !== undefined) requireCanon(Array.isArray(request.nodeIds) && request.nodeIds.length > 0 && request.nodeIds.length <= 32 && request.nodeIds.every(value => validString(value)));
    requireCanon(request.chapterFrom === undefined || integer(request.chapterFrom, 1));
    requireCanon(request.chapterTo === undefined || integer(request.chapterTo, 1));
    requireCanon(request.chapterFrom === undefined || request.chapterTo === undefined || request.chapterFrom <= request.chapterTo);
    requireCanon(request.limit === undefined || integer(request.limit, 1, 16));
    requireCanon(request.cursor === undefined || validString(request.cursor, 1000));
    return;
  }
  exact(request, ['callId'], ['query', 'entryIds', 'subjects', 'layers', 'sceneId', 'cursor', 'limit', 'view', 'point', 'assertionIds']);
  requireCanon(request.view === undefined || request.view === 'history');
  requireCanon(request.view === 'history' || request.point === undefined && request.assertionIds === undefined);
  if (request.point !== undefined) {
    try { validateTemporalPoint(request.point); } catch { requireCanon(false); }
    requireCanon(units(request.point) <= 2000);
  }
  requireCanon(validString(request.callId));
  requireCanon(request.query === undefined || validString(request.query, 512));
  for (const field of ['entryIds', 'subjects', 'layers', 'assertionIds'] as const) if (request[field] !== undefined) requireCanon(Array.isArray(request[field]) && request[field]!.length > 0 && request[field]!.length <= 32 && request[field]!.every(item => validString(item)));
  requireCanon(request.layers === undefined || request.layers.every(layer => ['fact', 'knowledge', 'belief', 'reader', 'plan', 'rule', 'promise'].includes(layer)));
  requireCanon(request.limit === undefined || integer(request.limit, 1, 16)); requireCanon(request.sceneId === undefined || validString(request.sceneId));
  requireCanon(request.cursor === undefined || validString(request.cursor, 1000));
}
export function validateCanonSourceQuery(request: CanonSourceQuery): void {
  exact(request, ['callId', 'revisionId', 'start', 'limit']); requireCanon(validString(request.callId) && validString(request.revisionId) && integer(request.start) && integer(request.limit, 1, CANON_READ_LIMITS.maxSourceUnits));
}
/** Scan a bounded number of matches. Oversized entries cannot obstruct later matches. */
export function canonPage(entries: CanonEntry[], offset: number, limit: number): { entries: CanonEntry[]; skipped: CanonSkippedEntry[]; next: number } {
  const selected: CanonEntry[] = [], skipped: CanonSkippedEntry[] = []; let next = offset;
  for (const entry of entries.slice(offset, offset + limit)) {
    if (units({ entries: [entry], skipped: [] }) > 6800) {
      const points = [...entry.id], item: CanonSkippedEntry = { id: points.length <= 256 ? entry.id : null, idPreview: points.slice(0, 128).join(''), idHash: hashText(entry.id), entryUnits: units(entry), reason: 'entry-too-large' };
      if (units({ entries: selected, skipped: [...skipped, item] }) > 6800) break;
      skipped.push(item);
    } else {
      if (units({ entries: [...selected, entry], skipped }) > 6800) break;
      selected.push(entry);
    }
    next++;
  }
  requireCanon(next > offset || offset === entries.length, 'CANON_READ_BUDGET');
  return { entries: selected, skipped, next };
}
