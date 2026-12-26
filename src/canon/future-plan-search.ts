import { DomainError, hashText } from '../core/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { planNodeChapter } from '../narrative/future-planning-domain.js';
import type { FuturePlanReadBody, FuturePlanReadNode, FuturePlanReadLink, PlanProtection } from '../narrative/future-planning-types.js';
import type { NarrativePlan, PlanNode } from '../narrative/types.js';
import type { CanonQuery, CanonSkippedEntry } from './types.js';

function check(value: unknown, code = 'INVALID_CANON_READ'): asserts value {
  if (!value) throw new DomainError(code, 'The future plan query is invalid or outside its fixed reading budget.');
}
const size = (value: unknown) => [...JSON.stringify(value)].length;
const stable = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function exact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value) && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => [...required, ...optional].includes(key)));
}
const positive = (value: unknown, max = Number.MAX_SAFE_INTEGER) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max;
/** Separate node and edge pagination; a large node has an exact bounded JSON source reader. */
export function futurePlanSearchPage(scopeId: string, chapter: number, plan: NarrativePlan, protection: PlanProtection[], request: CanonQuery) {
  exact(request, ['callId', 'view', 'part'], ['query', 'nodeIds', 'chapterFrom', 'chapterTo', 'cursor', 'limit', 'nodeId', 'start']);
  check(request.view === 'plan-edit' && ['nodes', 'links', 'node-source'].includes(request.part ?? ''));
  check(request.query === undefined || typeof request.query === 'string' && [...request.query].length <= 512);
  check(request.nodeIds === undefined || Array.isArray(request.nodeIds) && request.nodeIds.length >= 1 && request.nodeIds.length <= 32
    && request.nodeIds.every(id => typeof id === 'string' && id.length > 0 && [...id].length <= 256));
  check(request.chapterFrom === undefined || positive(request.chapterFrom)); check(request.chapterTo === undefined || positive(request.chapterTo));
  check(request.chapterFrom === undefined || request.chapterTo === undefined || request.chapterTo >= request.chapterFrom);
  const nodes = new Map(plan.nodes.map(node => [node.id, node])), protectedNodes = new Map(protection.map(item => [item.nodeId, item.reasons]));
  const locked = (node: PlanNode) => node.kind === 'book' || protectedNodes.has(node.id)
    || (planNodeChapter(nodes, node) ?? Number.MAX_SAFE_INTEGER) < chapter
    || node.kind === 'volume' && plan.nodes.some(child => child.kind === 'chapter' && child.parentId === node.id && child.chapter < chapter);
  const nodeItem = (node: PlanNode): FuturePlanReadNode => ({ node, hash: hashNarrativeValue(node), protected: locked(node),
    protectionCount: protectedNodes.get(node.id)?.length ?? 0, protection: (protectedNodes.get(node.id) ?? []).slice(0, 3) });
  const body = (selectedNodes: FuturePlanReadNode[], selectedLinks: FuturePlanReadLink[], skipped: CanonSkippedEntry[], fragment?: FuturePlanReadBody['fragment']) => ({
    entries: [], futurePlan: { version: 1 as const, revision: plan.revision, nodes: selectedNodes, links: selectedLinks, ...(fragment ? { fragment } : {}) }, skipped,
  });
  if (request.part === 'node-source') {
    check(request.query === undefined && request.nodeIds === undefined && request.chapterFrom === undefined && request.chapterTo === undefined && request.cursor === undefined);
    check(typeof request.nodeId === 'string' && [...request.nodeId].length <= 256 && Number.isSafeInteger(request.start) && request.start! >= 0 && positive(request.limit, 4000));
    const node = nodes.get(request.nodeId); check(node, 'CANON_PLAN_NOT_PROVIDED');
    const points = [...JSON.stringify(node)]; check(request.start! < points.length);
    const item = nodeItem(node), end = Math.min(points.length, request.start! + request.limit!);
    const result = body([], [], [], { nodeId: node.id, hash: item.hash, start: request.start!, end, total: points.length, text: points.slice(request.start, end).join(''),
      protected: item.protected, protectionCount: item.protectionCount, protection: item.protection });
    check(size(result) <= 6800, 'CANON_READ_BUDGET');
    return { ...structuredClone(result), incomplete: end < points.length, truncated: end < points.length, nextCursor: null };
  }
  check(request.nodeId === undefined && request.start === undefined && (request.limit === undefined || positive(request.limit, 16)));
  const inChapter = (node: PlanNode) => { const n = planNodeChapter(nodes, node); return (request.chapterFrom === undefined || n !== null && n >= request.chapterFrom)
    && (request.chapterTo === undefined || n !== null && n <= request.chapterTo); };
  const matches = (node: PlanNode) => (!request.nodeIds || request.nodeIds.includes(node.id)) && inChapter(node)
    && (!request.query || `${node.title}\n${node.intent}`.toLowerCase().includes(request.query.toLowerCase()));
  const found: (FuturePlanReadNode | FuturePlanReadLink)[] = request.part === 'nodes'
    ? plan.nodes.filter(matches).sort((a, b) => stable(a.id, b.id)).map(nodeItem)
    : plan.links.filter(link => {
      const from = nodes.get(link.from)!, to = nodes.get(link.to)!;
      return (!request.nodeIds || request.nodeIds.includes(link.from) || request.nodeIds.includes(link.to))
        && (inChapter(from) || inChapter(to)) && (!request.query || `${from.title}\n${from.intent}\n${to.title}\n${to.intent}`.toLowerCase().includes(request.query.toLowerCase()));
    }).sort((a, b) => stable(JSON.stringify(a), JSON.stringify(b))).map(link => ({ link, hash: hashNarrativeValue(link), protected: locked(nodes.get(link.to)!) }));
  const { callId: _call, cursor: _cursor, ...query } = request, queryHash = hashNarrativeValue({ scopeId, query });
  let offset = 0;
  if (request.cursor !== undefined) {
    check(typeof request.cursor === 'string' && request.cursor.length <= 1000, 'CANON_CURSOR');
    let decoded: unknown; try { decoded = JSON.parse(Buffer.from(request.cursor, 'base64url').toString()); } catch { check(false, 'CANON_CURSOR'); }
    exact(decoded, ['queryHash', 'offset']);
    check(decoded.queryHash === queryHash && typeof decoded.offset === 'number' && Number.isSafeInteger(decoded.offset) && decoded.offset >= 0 && decoded.offset <= found.length, 'CANON_CURSOR'); offset = decoded.offset;
  }
  const selectedNodes: FuturePlanReadNode[] = [], selectedLinks: FuturePlanReadLink[] = [], skipped: CanonSkippedEntry[] = [];
  let next = offset;
  for (const item of found.slice(offset, offset + (request.limit ?? 8))) {
    if (size(body('node' in item ? [item] : [], 'link' in item ? [item] : [], [])) > 6800) {
      const id = 'node' in item ? item.node.id : JSON.stringify(item.link), points = [...id];
      const omission: CanonSkippedEntry = { id: points.length <= 256 ? id : null, idPreview: points.slice(0, 128).join(''), idHash: hashText(id), entryUnits: size(item), reason: 'entry-too-large' };
      if (size(body(selectedNodes, selectedLinks, [...skipped, omission])) > 6800) break;
      skipped.push(omission);
    } else {
      const ns = 'node' in item ? [...selectedNodes, item] : selectedNodes, ls = 'link' in item ? [...selectedLinks, item] : selectedLinks;
      if (size(body(ns, ls, skipped)) > 6800) break;
      if ('node' in item) selectedNodes.push(item); else selectedLinks.push(item);
    }
    next++;
  }
  check(next > offset || offset === found.length, 'CANON_READ_BUDGET'); const truncated = next < found.length;
  return { ...structuredClone(body(selectedNodes, selectedLinks, skipped)), incomplete: skipped.length > 0, truncated,
    nextCursor: truncated ? Buffer.from(JSON.stringify({ queryHash, offset: next })).toString('base64url') : null };
}

/** Fragments grant no permission until every code point was actually returned and verified. */
export function completeFuturePlanFragments(bodies: FuturePlanReadBody[]): PlanNode[] {
  const fragments = new Map<string, NonNullable<FuturePlanReadBody['fragment']>[]>();
  for (const body of bodies) if (body.fragment) { const item = body.fragment; const key = JSON.stringify([body.revision, item.nodeId, item.hash]);
    const parts = fragments.get(key) ?? []; parts.push(item); fragments.set(key, parts); }
  const result: PlanNode[] = [];
  for (const parts of fragments.values()) {
    parts.sort((a, b) => a.start - b.start); let text = '', end = 0; const first = parts[0]!;
    check(Number.isSafeInteger(first.total) && first.total >= 1 && first.total <= 200000, 'CORRUPT_DATA');
    for (const part of parts) {
      check(part.total === first.total && Number.isSafeInteger(part.start) && Number.isSafeInteger(part.end) && part.start >= 0
        && part.end > part.start && part.end <= part.total && [...part.text].length === part.end - part.start, 'CORRUPT_DATA');
      if (part.start > end) break;
      const overlap = Math.min(end, part.end) - part.start;
      check([...text].slice(part.start, part.start + overlap).join('') === [...part.text].slice(0, overlap).join(''), 'CORRUPT_DATA');
      if (part.end > end) { text += [...part.text].slice(end - part.start).join(''); end = part.end; }
    }
    if (end !== first.total) continue;
    let node: PlanNode; try { node = JSON.parse(text); } catch { check(false, 'CORRUPT_DATA'); }
    check(node!.id === first.nodeId && hashNarrativeValue(node) === first.hash, 'CORRUPT_DATA'); result.push(node!);
  }
  return result;
}
