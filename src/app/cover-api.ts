import type { IncomingMessage, ServerResponse } from 'node:http';
import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { CoverRecipe } from '../images/cover-types.js';
import type { CoverManager } from './cover-manager.js';

export const coverMessages: Record<string, string> = {
  COVER_INVALID_INPUT: '封面排版参数无效，请检查书名、作者、尺寸和版式。',
  COVER_TOO_LARGE: '封面底图或成品超出大小限制，请选择较小的图片。',
  COVER_BUSY: '正在进行封面排版，请等待本次处理结束。',
  COVER_CANCELLED: '本机封面排版已停止，原来的成品保持不变。',
  COVER_TIMEOUT: '本机封面排版超时，请调整图片或排版后重试。',
  COVER_OUTPUT_LIMIT: '封面排版结果超出处理限制，请降低输出尺寸。',
  COVER_RUNTIME_FAILED: '本机封面排版未能完成，请检查程序与内置字体。',
  COVER_FONT_UNAVAILABLE: '内置封面字体缺失或版本不符，请恢复完整程序文件。',
  COVER_MISSING_GLYPH: '内置字体无法显示部分文字，请调整书名或作者用字。',
  COVER_INVALID_BACKGROUND: '封面底图无法解码，请重新选择已经采用的底图。',
  COVER_TEXT_OVERFLOW: '文字超出封面排版空间，请减少字数或调整换行。',
  COVER_SOURCE_CHANGED: '封面底图或创作设计已变化，请刷新后重新排版。',
  COVER_BINDING_CONFLICT: '另一份封面已被采用，请刷新后再次选择。',
  COVER_NOT_FOUND: '未找到这份封面成品。',
  COVER_OUTPUT_INVALID: '封面成品校验失败，请从有效备份恢复或重新排版。',
  COVER_BACKGROUND_REQUIRED: '请先生成并采用封面底图。',
  COVER_DESIGN_REQUIRED: '请先完成开书设计。',
};
interface Host {
  store: NovelStoreApi; manager: CoverManager;
  body(request: IncomingMessage): Promise<unknown>;
  shape(value: unknown, required: string[], optional?: string[]): asserts value is Record<string, unknown>;
  json(response: ServerResponse, status: number, value: unknown): void;
  read<T>(response: ServerResponse, operation: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

/** Called after the local session/origin guards. Rendering runs outside the
 * global mutation queue; the store checks the frozen source again on commit. */
export function coverApi(host: Host) {
  const { store, manager, body, json } = host; const shape: Host['shape'] = host.shape;
  return async (request: IncomingMessage, response: ServerResponse, path: string): Promise<boolean> => {
    const route = /^\/api\/projects\/([^/]+)\/covers(?:\/(.*))?$/u.exec(path);
    if (!route) return false;
    const projectId = route[1]!, rest = route[2] ?? '', method = request.method ?? 'GET';
    if (!rest && method === 'GET') { json(response, 200, store.getCoverWorkspace(projectId)); return true; }
    if (rest === 'compositions' && method === 'GET') {
      const params = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams, seen = new Set<string>();
      for (const [name] of params) {
        if (!['limit', 'beforeAt', 'beforeId'].includes(name) || seen.has(name)) throw new DomainError('COVER_INVALID_INPUT', 'Invalid cover cursor.');
        seen.add(name);
      }
      if (params.has('beforeAt') !== params.has('beforeId')) throw new DomainError('COVER_INVALID_INPUT', 'Incomplete cover cursor.');
      json(response, 200, store.listCoverCompositions(projectId, {
        ...(params.has('limit') ? { limit: Number(params.get('limit')) } : {}),
        ...(params.has('beforeAt') ? { before: { createdAt: Number(params.get('beforeAt')), id: params.get('beforeId')! } } : {}),
      })); return true;
    }
    if (rest === 'compositions' && method === 'POST') {
      const input = await body(request); shape(input, ['source', 'recipe']);
      shape(input.source, ['outputId', 'expectedBackgroundRevision', 'targetHash']);
      const composition = await host.read(response, signal => manager.compose(projectId,
        input.source as unknown as Parameters<NovelStoreApi['prepareCoverSource']>[1], input.recipe as CoverRecipe, signal));
      json(response, 201, { composition }); return true;
    }
    if (rest === 'adopt' && method === 'POST') {
      const input = await body(request); shape(input, ['compositionId', 'expectedRevision', 'expectedGeneration']);
      json(response, 200, { binding: store.adoptCover(projectId, input as unknown as Parameters<NovelStoreApi['adoptCover']>[1]) }); return true;
    }
    const item = /^compositions\/([^/]+)(?:\/(view|raw))?$/u.exec(rest);
    if (item && method === 'GET') {
      if (!item[2]) { json(response, 200, { composition: store.getCoverComposition(projectId, item[1]!) }); return true; }
      const asset = store.getCoverCompositionBytes(projectId, item[1]!);
      response.writeHead(200, { 'Content-Type': asset.mimeType, 'Content-Length': asset.data.byteLength, 'Cache-Control': 'no-store',
        ...(item[2] === 'raw' ? { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`封面-${item[1]}.png`)}` } : {}) });
      response.end(Buffer.from(asset.data)); return true;
    }
    return false;
  };
}
