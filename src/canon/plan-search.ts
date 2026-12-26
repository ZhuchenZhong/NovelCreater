import { hashText } from '../core/domain.js';
import type { NarrativePlan, PlanNode, ScenePlan } from '../narrative/types.js';
import type { CanonQuery, CanonReadPage, CanonSkippedEntry } from './types.js';
import { digest, exact, requireCanon as check, stable, terms, units, validateCanonQuery } from './search.js';

type Outline = Pick<NarrativePlan, 'nodes' | 'links'>;
type PlanPageBody = Pick<CanonReadPage, 'entries' | 'plan' | 'skipped' | 'incomplete' | 'truncated' | 'nextCursor'>;

/** The existing two-chapter seed is reproducible from the immutable scope basis. */
export function initialPlanSceneIds(plan: Outline | null, chapter: number): Set<string> {
  const chapters = new Set(plan?.nodes.filter(node => node.kind === 'chapter' && node.chapter >= chapter - 2 && node.chapter < chapter).map(node => node.id));
  return new Set(plan?.nodes.filter(node => node.kind === 'scene' && chapters.has(node.parentId!)).map(node => node.id));
}

/** Pure deterministic replay shared by live reads and portable archive validation. */
export function planSearchPage(scopeId: string, chapter: number, plan: NarrativePlan | null, request: CanonQuery, futureTail = false): PlanPageBody {
  validateCanonQuery(request); check(request.view === 'plan');
  const byId = new Map(plan?.nodes.map(node => [node.id, node]) ?? []), needles = request.query ? terms(request.query) : [];
  const found = (plan?.nodes ?? []).flatMap(node => {
    if (node.kind !== 'scene') return [];
    const parent = byId.get(node.parentId!); check(parent?.kind === 'chapter', 'CORRUPT_DATA');
    if (!futureTail && parent.chapter >= chapter || request.chapterFrom !== undefined && parent.chapter < request.chapterFrom
      || request.chapterTo !== undefined && parent.chapter > request.chapterTo || request.nodeIds && !request.nodeIds.includes(node.id)) return [];
    const haystack = `${node.title}\n${node.intent}\n${node.intendedChange}\n${node.actors.map(actor => `${actor.id}\n${actor.desire}`).join('\n')}`.toLowerCase(), tokens = new Set(terms(haystack));
    const score = needles.reduce((sum, term) => sum + Number(/\p{Script=Han}/u.test(term) ? haystack.includes(term) : tokens.has(term)), 0);
    return needles.length && !score ? [] : [{ node, score }];
  }).sort((a, b) => b.score - a.score || (a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0)).map(item => item.node);
  const { callId: _call, cursor: _cursor, ...query } = request;
  const queryHash = digest({ scopeId, query }); let offset = 0;
  if (request.cursor !== undefined) {
    let cursor: unknown; try { cursor = JSON.parse(Buffer.from(request.cursor, 'base64url').toString()); } catch { check(false, 'CANON_CURSOR'); }
    exact(cursor, ['queryHash', 'offset']); check(cursor.queryHash === queryHash && typeof cursor.offset === 'number' && Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 && cursor.offset <= found.length, 'CANON_CURSOR');
    offset = cursor.offset;
  }
  const selected = new Map<string, PlanNode>(), skipped: CanonSkippedEntry[] = []; let next = offset;
  const body = (nodes: PlanNode[], omitted: CanonSkippedEntry[]) => ({ plan: { revision: plan?.revision ?? null, nodes }, skipped: omitted });
  for (const scene of found.slice(offset, offset + (request.limit ?? 8))) {
    const path: PlanNode[] = [], seen = new Set<string>(); let current: PlanNode | undefined = scene;
    while (current) {
      check(!seen.has(current.id), 'CORRUPT_DATA'); seen.add(current.id); path.unshift(current);
      if (current.parentId === null) break;
      current = byId.get(current.parentId); check(current, 'CORRUPT_DATA');
    }
    check(path.length === 4 && path.map(node => node.kind).join('/') === 'book/volume/chapter/scene', 'CORRUPT_DATA');
    if (units(body(path, [])) > 6800) {
      const points = [...scene.id], item: CanonSkippedEntry = { id: points.length <= 256 ? scene.id : null, idPreview: points.slice(0, 128).join(''), idHash: hashText(scene.id), entryUnits: units(body(path, [])), reason: 'entry-too-large' };
      if (units(body([...selected.values()], [...skipped, item])) > 6800) break;
      skipped.push(item);
    } else {
      const combined = new Map(selected); for (const node of path) combined.set(node.id, node);
      if (units(body([...combined.values()], skipped)) > 6800) break;
      for (const node of path) selected.set(node.id, node);
    }
    next++;
  }
  check(next > offset || offset === found.length, 'CANON_READ_BUDGET');
  const truncated = next < found.length;
  return { entries: [], ...structuredClone(body([...selected.values()], skipped)), incomplete: skipped.length > 0, truncated,
    nextCursor: truncated ? Buffer.from(JSON.stringify({ queryHash, offset: next })).toString('base64url') : null };
}

/** Read permission may add an old prerequisite, never edit an old intention or its incoming edges. */
export function validatePlanReadAppend(previous: Outline | null, next: Outline, chapter: number, providedPlanNodes: PlanNode[] = [], options: { allowLegacySeedParents?: boolean } = {}): void {
  const old = new Map(previous?.nodes.map(node => [node.id, node]) ?? []), after = new Map(next.nodes.map(node => [node.id, node]));
  check(after.size === next.nodes.length, 'CANON_PLAN_NOT_PROVIDED');
  for (const [id, node] of old) check(stable(after.get(id)) === stable(node), 'CANON_PLAN_NOT_PROVIDED');
  const allowed = initialPlanSceneIds(previous, chapter);
  for (const node of providedPlanNodes) {
    check(stable(old.get(node.id)) === stable(node), 'CANON_PLAN_NOT_PROVIDED');
    if (node.kind === 'scene') allowed.add(node.id);
  }
  const newScenes = new Set(next.nodes.filter((node): node is ScenePlan => node.kind === 'scene' && !old.has(node.id)).map(node => node.id));
  for (const node of next.nodes) if (newScenes.has(node.id)) {
    const parent = node.parentId === null ? undefined : after.get(node.parentId);
    // The older provider contract allowed adding a scene to an initially visible
    // prior chapter. Preserve that historical capability without widening it.
    const legacyParent = options.allowLegacySeedParents && parent?.kind === 'chapter' && parent.chapter >= chapter - 2 && parent.chapter < chapter;
    check(parent?.kind === 'chapter' && (!old.has(parent.id) || legacyParent), 'CANON_PLAN_NOT_PROVIDED');
  }
  const oldLinks = new Set(previous?.links.map(stable) ?? []), links = new Set(next.links.map(stable));
  for (const link of oldLinks) check(links.has(link), 'CANON_PLAN_NOT_PROVIDED');
  for (const link of next.links) if (!oldLinks.has(stable(link))) check(newScenes.has(link.to) && (newScenes.has(link.from) || allowed.has(link.from)), 'CANON_PLAN_NOT_PROVIDED');
}
