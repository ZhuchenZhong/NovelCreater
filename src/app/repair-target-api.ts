import type { IncomingMessage, ServerResponse } from 'node:http';
import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { BookRepairTargetViewOwner, BookRepairTargetViewBinding } from '../book-closure/repair-target-view-types.js';

export const repairTargetMessages: Record<string, string> = {
  INVALID_REPAIR_TARGET_QUERY: '修订详情的分页或版本参数无效，请重新选择。',
  BOOK_REPAIR_TARGET_NOT_FOUND: '未找到当前小说、修订轮或目标对应的详情。',
  BOOK_REPAIR_TARGET_CHANGED: '修订目标的来源版本不匹配，请从目录重新选择。',
  BOOK_REPAIR_TARGET_PAGE_LIMIT: '本页修订详情超出读取范围，请缩小分页。',
};
export function repairTargetApi(host: { store: NovelStoreApi; json(response: ServerResponse, status: number, value: unknown): void }) {
  return (request: IncomingMessage, response: ServerResponse, projectId: string, rest: string): boolean => {
    const match = /^(book-reviews|book-completions)\/([^/]+)\/repair-targets(?:\/([^/]+)(?:\/(field|planning|work))?)?$/u.exec(rest);
    if (!match) return false;
    const bad = () => { throw new DomainError('INVALID_REPAIR_TARGET_QUERY', 'Invalid repair detail query.'); };
    if (request.method !== 'GET') throw new DomainError('NOT_FOUND', 'Repair details are read only.');
    const [, kind, ownerId, index, action] = match, params = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams;
    const allowed = ['runId', 'finalResultId', 'targetSetHash', ...(kind === 'book-completions' ? ['round'] : []),
      ...(!index || action ? ['offset', 'limit'] : []), ...(action === 'field' ? ['field'] : [])];
    const seen = new Set<string>(); for (const [key] of params) { if (!allowed.includes(key) || seen.has(key)) bad(); seen.add(key); }
    const number = (text: string | null): number | undefined => {
      if (text === null) return undefined;
      if (!/^(0|[1-9][0-9]*)$/u.test(text) || !Number.isSafeInteger(Number(text))) return bad();
      return Number(text);
    };
    const round = number(params.get('round')), owner: BookRepairTargetViewOwner = kind === 'book-reviews'
      ? { kind: 'review', id: ownerId! } : { kind: 'completion', id: ownerId!, ...(round === undefined ? {} : { round }) };
    const supplied = ['runId', 'finalResultId', 'targetSetHash'].filter(key => params.has(key));
    if (supplied.length !== 0 && supplied.length !== 3 || index && supplied.length !== 3) bad();
    const binding: BookRepairTargetViewBinding | undefined = supplied.length ? {
      runId: params.get('runId')!, finalResultId: params.get('finalResultId')!, targetSetHash: params.get('targetSetHash')! } : undefined;
    const offset = number(params.get('offset')), limit = number(params.get('limit'));
    const page = { ...(binding ? { binding } : {}), ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) };
    if (index === undefined) { host.json(response, 200, host.store.listBookRepairTargets(projectId, owner, page)); return true; }
    const targetIndex = number(index)!;
    if (!action) host.json(response, 200, host.store.getBookRepairTarget(projectId, owner, targetIndex, binding!));
    else if (action === 'field') {
      const field = params.get('field'); if (!field) bad();
      host.json(response, 200, host.store.readBookRepairTargetField(projectId, owner, targetIndex, { ...page, binding: binding!, field: field! }));
    } else host.json(response, 200, action === 'planning'
      ? host.store.listBookRepairTargetPlanning(projectId, owner, targetIndex, { ...page, binding: binding! })
      : host.store.listBookRepairTargetWork(projectId, owner, targetIndex, { ...page, binding: binding! }));
    return true;
  };
}
