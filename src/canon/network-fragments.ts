import { validateNetworkRecord } from '../network/domain.js';
import { validateTemporalInterpretation } from '../temporal/domain.js';
import { digest, exact, requireCanon, stable, validString } from './search.js';
import type { CanonNetworkFragment, CanonNetworkItem, CanonNetworkReadBody } from './types.js';

/** Reassemble only actual returned canonical fragments. Callers additionally
 * replay each receipt against its frozen source; a hash alone grants nothing. */
export function completeNetworkFragments(bodies: readonly CanonNetworkReadBody[]): CanonNetworkItem[] {
  const groups = new Map<string, CanonNetworkFragment[]>();
  const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
  for (const body of bodies) {
    if (body.version === 1) continue;
    exact(body, ['version', 'items', 'fragment']);
    requireCanon(body.version === 2 && Array.isArray(body.items) && body.items.length === 0, 'CORRUPT_DATA');
    const fragment = body.fragment;
    exact(fragment, ['representation', 'target', 'itemHash', 'start', 'end', 'total', 'text']);
    exact(fragment.target, ['id', 'version', 'hash']);
    requireCanon(fragment.representation === 'canonical-network-item-json-v1' && validString(fragment.target.id) &&
      integer(fragment.target.version) && fragment.target.version > 0 && hash(fragment.target.hash) && hash(fragment.itemHash) &&
      integer(fragment.start) && integer(fragment.end) && integer(fragment.total) && fragment.start < fragment.end && fragment.end <= fragment.total &&
      typeof fragment.text === 'string' && [...fragment.text].length === fragment.end - fragment.start && fragment.end - fragment.start <= 4000 &&
      !/[\ud800-\udfff]/u.test(fragment.text), 'CORRUPT_DATA');
    const key = digest(fragment.target), group = groups.get(key) ?? [];
    requireCanon(group.every(prior => prior.itemHash === fragment.itemHash && prior.total === fragment.total), 'CORRUPT_DATA');
    group.push(fragment); groups.set(key, group);
  }
  const complete: CanonNetworkItem[] = [];
  for (const fragments of groups.values()) {
    const points: string[] = []; let gap = false;
    for (const fragment of fragments.toSorted((a, b) => a.start - b.start || a.end - b.end)) {
      if (fragment.start > points.length) { gap = true; break; }
      const part = [...fragment.text], overlap = Math.min(points.length - fragment.start, part.length);
      requireCanon(points.slice(fragment.start, fragment.start + overlap).join('') === part.slice(0, overlap).join(''), 'CORRUPT_DATA');
      points.push(...part.slice(overlap));
    }
    const first = fragments[0]!;
    if (gap || points.length !== first.total) continue;
    const text = points.join(''); let item: unknown;
    try { item = JSON.parse(text); } catch { requireCanon(false, 'CORRUPT_DATA'); }
    exact(item, ['record', 'support']); validateNetworkRecord(item.record, () => true);
    exact(item.support, ['status'], ['interpretation']);
    const record = item.record;
    requireCanon(stable({ id: record.id, version: record.version, hash: record.hash }) === stable(first.target) &&
      stable(item) === text && digest(item) === first.itemHash, 'CORRUPT_DATA');
    if (record.content.kind === 'entity' || record.content.kind === 'storyline') {
      requireCanon(item.support.status === 'not-applicable' && item.support.interpretation === undefined, 'CORRUPT_DATA');
    } else {
      requireCanon(['current', 'stale', 'retracted', 'missing'].includes(String(item.support.status)), 'CORRUPT_DATA');
      validateTemporalInterpretation(item.support.interpretation, () => true);
      const interpretation = item.support.interpretation, target = record.content.support;
      requireCanon(interpretation.assertionId === target.assertionId && interpretation.interpretationVersion === target.interpretationVersion &&
        interpretation.interpretationHash === target.interpretationHash, 'CORRUPT_DATA');
    }
    complete.push(item as unknown as CanonNetworkItem);
  }
  return complete;
}
