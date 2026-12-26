import { DomainError } from '../core/domain.js';
import type { CanonEntry, CanonSnapshot } from '../core/types.js';
import { MAX_CANON_SEED_UNITS, type CanonReadScope } from '../canon/types.js';

/** Small model-visible receipt. The immutable seed itself is already in context.canon. */
export interface CanonRetrievalContext {
  scopeId: string;
  basisHash: string;
  recipeVersion: CanonReadScope['recipeVersion'];
  planRevision?: number | null;
  totalEntries: number;
  seedEntries: number;
  /** Includes entries outside the writing audience. Search can only read its allowed scope. */
  omittedEntries: number;
  /** No network graph is silently copied into the opening packet. */
  network?: { initialRecords: 0; audience: 'author'; stateReviewFormat: 'v3' };
  limits: CanonReadScope['limits'];
}

export function retrievalContext(scope: CanonReadScope, totalEntries: number): CanonRetrievalContext {
  return {
    scopeId: scope.id, basisHash: scope.basisHash, recipeVersion: scope.recipeVersion, planRevision: scope.planRevision,
    totalEntries, seedEntries: scope.seed.length, omittedEntries: totalEntries - scope.seed.length,
    ...(['canon-read-v4', 'canon-read-v5', 'canon-read-v6', 'canon-read-v7'].includes(scope.recipeVersion) && scope.audience.kind === 'author' && ['plan', 'replan', 'review'].includes(scope.operation) ? { network: { initialRecords: 0 as const, audience: 'author' as const, stateReviewFormat: 'v3' as const } } : {}),
    limits: { ...scope.limits },
  };
}

/**
 * A bounded opening packet, not a recall guarantee. Whole entries retain their exact
 * source evidence. Interleaving relevance, obligations and recent entries prevents
 * one large category from silently consuming the entire opening packet.
 */
export function boundedCanonSeed(canon: CanonSnapshot, options: {
  query?: string;
  requiredIds?: string[];
  recentRevisionIds?: string[];
  maxUnits?: number;
  requiredErrorCode?: string;
} = {}): CanonSnapshot {
  const budget = options.maxUnits ?? MAX_CANON_SEED_UNITS;
  if (!Number.isSafeInteger(budget) || budget < 2 || budget > MAX_CANON_SEED_UNITS) throw new RangeError('Invalid canon seed budget');
  const query = [...(options.query ?? '')].slice(0, 16000).join('').toLocaleLowerCase('zh-CN');
  const recent = new Set(options.recentRevisionIds ?? []);
  const required = new Set(options.requiredIds ?? []);
  const entries: CanonEntry[] = [];
  const seen = new Set<string>();
  let used = 2; // Array brackets; commas are counted with each subsequent entry.
  const append = (entry: CanonEntry): boolean => {
    if (seen.has(entry.id)) return true;
    const size = [...JSON.stringify(entry)].length + (entries.length ? 1 : 0);
    if (used + size > budget) return false;
    entries.push(entry); seen.add(entry.id); used += size;
    return true;
  };
  for (const id of required) {
    const entry = canon.entries.find(entry => entry.id === id);
    if (!entry || !append(entry)) throw new DomainError(options.requiredErrorCode ?? 'CANON_SEED_REQUIRED_UNAVAILABLE', 'Required memory cannot fit in the bounded opening packet.');
  }
  const reverse = [...canon.entries].reverse();
  const buckets = [
    reverse.filter(entry => [entry.subject, entry.holder].some(value => value !== undefined && [...value].length > 1 && query.includes(value.toLocaleLowerCase('zh-CN')))),
    reverse.filter(entry => entry.layer === 'rule' || entry.layer === 'promise'),
    reverse.filter(entry => entry.evidence.some(span => recent.has(span.revisionId))),
    reverse,
  ];
  for (let index = 0; index < Math.max(...buckets.map(bucket => bucket.length)); index++) {
    for (const bucket of buckets) if (bucket[index]) append(bucket[index]!);
  }
  return { revision: canon.revision, entries: structuredClone(entries) };
}
