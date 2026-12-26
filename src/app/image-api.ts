import type { IncomingMessage, ServerResponse } from 'node:http';
import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { ImageConnectionStore } from './image-connection-store.js';
import type { ImageRunner, StartImageRun, ImageRunSettings } from './image-runner.js';
import type { ImageTargetSelector } from '../images/types.js';
import { imageTaskHash, validateImageTarget } from '../images/domain.js';

export const imageMessages: Record<string, string> = {
  INVALID_IMAGE_TASK: '图片任务或查询参数无效，请检查目标版本、分页条件和请求次数。',
  INVALID_IMAGE_CONNECTION: '图片连接信息无效，请检查模型和已声明的能力。',
  IMAGE_CONNECTION_NOT_FOUND: '未找到图片连接，请重新选择。',
  IMAGE_CONNECTION_CONFLICT: '图片连接版本已变化，请重新选择后继续。',
  IMAGE_CONNECTION_SECRET_FAILED: '无法读取图片连接的本机密钥，请重新保存连接。',
  IMAGE_CONNECTION_ENDPOINT_UNAVAILABLE: '所选绘图端点当前不可用，请刷新目录。',
  IMAGE_CONNECTION_CANCELLED: '已停止读取图片连接。',
  IMAGE_CONNECTION_REQUIRED: '请选择构图审查模型和绘图连接。',
  IMAGE_DIRECTOR_CONNECTION_UNSUPPORTED: '此应用尚未启用所选订阅的构图审图能力，请选择其他支持图片输入的连接。',
  IMAGE_DIRECTOR_VISION_REQUIRED: '请选择支持图片输入的构图审查模型。',
  IMAGE_DIRECTOR_IMAGE_SIZE_UNSUPPORTED: '此 Copilot 通道仅接受宽高不超过 2000 像素、预览不超过 3 MB 的图片。更大的图可能被压缩，请改用能原样接收此图的连接后继续。',
  IMAGE_TASK_BUSY: '图片任务仍在运行或收尾，请暂停并等待结束。',
  IMAGE_TASK_NOT_FOUND: '未找到这项图片任务。',
  IMAGE_OUTPUT_NOT_FOUND: '未找到这份图片原件。',
  IMAGE_TASK_TERMINAL: '图片任务已结束，请新建任务。',
  IMAGE_TARGET_CHANGED: '对应的书名或章节版本已变化；图片保留在历史中。',
  IMAGE_COVER_DESIGN_REQUIRED: '请先完成创作设计审定，再为这本小说制作封面。',
  IMAGE_CHAPTER_NOT_CURRENT: '这份章节还未通过审查，或已被新版本替换。请选择当前正文或已审查的修订章节。',
  IMAGE_BINDING_CONFLICT: '这处配图已被更新，请刷新后重新选择。',
  IMAGE_SOURCE_SCOPE: '图片来源不属于当前任务的固定版本。',
  IMAGE_REQUEST_LIMIT: '图片任务已达到设定的请求次数上限。',
  IMAGE_BRIEF_BUDGET_TOO_SMALL: '构图请求预算不足以读取所选参考图并定位场景，请增加构图请求次数。',
  IMAGE_ACCOUNTING_PENDING: '之前的请求尚未确认完成收尾，已保存结果和预留空间仍保留。',
  IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED: '此前请求没有可接续的结果，未自动重复计费。请查看历史后新建任务。',
  IMAGE_REVIEW_FAILED: '审图发现需要修改的内容，图片及报告已保存。',
  IMAGE_REVIEW_UNAVAILABLE: '尚未取得有效的视觉审查，图片已保存。',
  IMAGE_REVISION_LIMIT: '图片已达到自动修改次数上限，原图、各轮方案和审查报告均已保留。',
  IMAGE_REPAIR_CHAIN_INVALID: '图片返修依据无法完整核对，已停止继续请求。请保留历史记录后检查。',
  IMAGE_REVIEW_REQUIRED: '采用图片前需要有效的审查报告。',
  IMAGE_GENERATION_ASPECT_RATIO: '绘图连接的尺寸与构图比例不匹配，请调整参数。',
  IMAGE_PROVIDER_AUTH_REQUIRED: '图片服务密钥无效或已失效。',
  IMAGE_PROVIDER_PERMISSION_DENIED: '当前图片服务账号没有所需权限。',
  IMAGE_PROVIDER_RATE_LIMITED: '图片服务暂时限制请求，请稍后再试。',
  IMAGE_PROVIDER_UNAVAILABLE: '暂时无法连接图片服务。',
  IMAGE_PROVIDER_INVALID_REQUEST: '绘图参数不符合所选接口的要求。',
  IMAGE_PROVIDER_CAPABILITY: '所选绘图端点不支持本次参数或参考图。',
  IMAGE_PROVIDER_INVALID_RESPONSE: '图片服务返回了无法验证的结果。',
  IMAGE_PROVIDER_INVALID_IMAGE: '收到的图片无法正常处理，费用记录仍保留。',
  IMAGE_PROVIDER_TIMEOUT: '图片请求超时，已收到的结果和费用保留。',
  IMAGE_PROVIDER_CANCELLED: '图片请求已停止。',
  IMAGE_GENERATION_PERSISTENCE: '图片请求的保存尚未确认完成，预留空间保持占用。',
  IMAGE_GENERATION_RESERVATION: '本次绘图尚未获得预算或存储预约，没有发送绘图请求。',
  IMAGE_GENERATION_SOURCE_CHANGED: '绘图依据已变化，请查看原任务记录。',
  IMAGE_GENERATION_REFERENCES: '绘图参考图与已保存方案不一致。',
};
interface Host {
  store: NovelStoreApi; connections: ImageConnectionStore; runner: ImageRunner;
  body(request: IncomingMessage): Promise<unknown>;
  shape(value: unknown, required: string[], optional?: string[]): asserts value is Record<string, unknown>;
  json(response: ServerResponse, status: number, value: unknown): void;
  read<T>(response: ServerResponse, operation: (signal: AbortSignal) => Promise<T>): Promise<T>;
}
/** Called only after the existing local-session, origin and mutation guards. */
export function imageApi(host: Host) {
  const { store, connections, runner, body, json } = host;
  const shape: Host['shape'] = host.shape;
  const editable = (id: unknown) => { if (typeof id === 'string' && runner.connectionInUse(id)) throw new DomainError('CONNECTION_IN_USE', 'Pause first.'); };
  return async (request: IncomingMessage, response: ServerResponse, path: string): Promise<boolean> => {
    const method = request.method ?? 'GET';
    if (path === '/api/image-connections') {
      if (method === 'GET') { json(response, 200, { connections: connections.list() }); return true; }
      if (method === 'POST') {
        const input = await body(request); shape(input, ['displayName', 'baseUrl', 'modelId', 'capabilities'], ['id', 'apiKey']); editable(input.id);
        json(response, 200, { connection: await connections.upsertCustom(input as unknown as Parameters<ImageConnectionStore['upsertCustom']>[0]) }); return true;
      }
    }
    if (path === '/api/image-connections/openrouter/models' && method === 'POST') {
      const input = await body(request); shape(input, [], ['apiKey', 'connectionId']);
      json(response, 200, await host.read(response, signal => connections.models(input, signal))); return true;
    }
    if (path === '/api/image-connections/openrouter/endpoints' && method === 'POST') {
      const input = await body(request); shape(input, ['modelId'], ['apiKey', 'connectionId']);
      json(response, 200, await host.read(response, signal => connections.endpoints(input as unknown as Parameters<ImageConnectionStore['endpoints']>[0], signal))); return true;
    }
    if (path === '/api/image-connections/openrouter' && method === 'POST') {
      const input = await body(request); shape(input, ['modelId', 'providerTag'], ['id', 'displayName', 'apiKey']); editable(input.id);
      json(response, 200, { connection: await host.read(response, signal => connections.upsertOpenRouter(input as unknown as Parameters<ImageConnectionStore['upsertOpenRouter']>[0], signal)) }); return true;
    }
    const connection = /^\/api\/image-connections\/([^/]+)$/u.exec(path);
    if (connection && method === 'DELETE') { editable(connection[1]); connections.delete(connection[1]!); json(response, 200, { deleted: true }); return true; }
    const target = /^\/api\/projects\/([^/]+)\/image-target$/u.exec(path);
    if (target && method === 'POST') {
      const selector = await body(request); shape(selector, ['kind'], ['candidateId']);
      json(response, 200, store.getImageTarget(target[1]!, selector as ImageTargetSelector)); return true;
    }
    const project = /^\/api\/projects\/([^/]+)\/(image-tasks|image-outputs)(?:\/(.*))?$/u.exec(path);
    if (!project) return false;
    const projectId = project[1]!, suffix = project[3] ?? '';
    store.getProject(projectId);
    if (project[2] === 'image-outputs') {
      if (!suffix && method === 'GET') {
        const query = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams;
        const seen = new Set<string>();
        for (const [name] of query) {
          if (!['limit', 'beforeAt', 'beforeId'].includes(name) || seen.has(name)) throw new DomainError('INVALID_INPUT', 'Invalid image query.');
          seen.add(name);
        }
        if (query.has('beforeAt') !== query.has('beforeId')) throw new DomainError('INVALID_INPUT', 'Invalid image cursor.');
        json(response, 200, store.listImageOutputs(projectId, { ...(query.has('limit') ? { limit: Number(query.get('limit')) } : {}),
          ...(query.has('beforeAt') ? { before: { createdAt: Number(query.get('beforeAt')), id: query.get('beforeId')! } } : {}) })); return true;
      }
      if (suffix && !suffix.includes('/') && method === 'GET') { json(response, 200, { output: store.getImageOutput(projectId, suffix) }); return true; }
      const output = /^([^/]+)\/(raw|view)$/u.exec(suffix);
      if (output && method === 'GET') {
        const bytes = store.getImageOutputBytes(projectId, output[1]!, output[2] as 'raw' | 'view');
        const format = bytes.mimeType === 'image/jpeg' ? 'jpg' : bytes.mimeType === 'image/webp' ? 'webp' : 'png';
        response.writeHead(200, { 'Content-Type': bytes.mimeType, 'Content-Length': bytes.data.byteLength, 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `${output[2] === 'raw' ? 'attachment' : 'inline'}; filename="image.${format}"` });
        response.end(bytes.data); return true;
      }
      return false;
    }
    if (!suffix && method === 'GET') {
      const query = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams;
      if (!query.size) { json(response, 200, { tasks: store.listImageTasks(projectId).map(task => ({ ...task, active: runner.isActive(task.id) })) }); return true; }
      const seen = new Set<string>();
      for (const [name] of query) {
        if (!['view', 'limit', 'beforeAt', 'beforeId'].includes(name) || seen.has(name)) throw new DomainError('INVALID_INPUT', 'Invalid image query.');
        seen.add(name);
      }
      if (query.get('view') !== 'summary' || query.has('beforeAt') !== query.has('beforeId')) throw new DomainError('INVALID_INPUT', 'Invalid image task cursor.');
      const page = store.listImageTaskSummaries(projectId, { ...(query.has('limit') ? { limit: Number(query.get('limit')) } : {}),
        ...(query.has('beforeAt') ? { before: { createdAt: Number(query.get('beforeAt')), id: query.get('beforeId')! } } : {}) });
      json(response, 200, { ...page, tasks: page.tasks.map(task => ({ ...task, active: runner.isActive(task.id) })) }); return true;
    }
    if (!suffix && method === 'POST') {
      const input = await body(request); shape(input, ['target', 'intent', 'references', 'policy', 'directorConnectionId', 'imageConnectionId'], ['parameters']);
      validateImageTarget(input.target);
      if (input.target.projectId !== projectId) throw new DomainError('IMAGE_SOURCE_SCOPE', 'Image target belongs to another project.');
      // A UI selection may have become stale while the author was adjusting
      // settings. Keep historical store primitives, but never silently charge
      // for an old target through the current-target workbench action.
      let current: ReturnType<NovelStoreApi['getImageTarget']>;
      try {
        current = store.getImageTarget(projectId, input.target.kind === 'cover' ? { kind: 'cover' }
          : { kind: 'chapter', candidateId: input.target.candidateId });
      } catch (error) {
        if (error instanceof DomainError && ['IMAGE_CHAPTER_NOT_CURRENT', 'IMAGE_COVER_DESIGN_REQUIRED', 'CREATION_INPUT_CHANGED'].includes(error.code))
          throw new DomainError('IMAGE_TARGET_CHANGED', 'Resolve the current image target again.');
        throw error;
      }
      if (imageTaskHash(current.target) !== imageTaskHash(input.target)) throw new DomainError('IMAGE_TARGET_CHANGED', 'Resolve the current image target again.');
      json(response, 201, { task: runner.start(projectId, input as unknown as StartImageRun) }); return true;
    }
    const task = /^([^/]+)(?:\/(pause|cancel|resume|adopt))?$/u.exec(suffix);
    if (!task) return false;
    const taskId = task[1]!;
    if (!task[2] && method === 'GET') {
      const value = store.getImageTask(projectId, taskId);
      json(response, 200, { task: value, active: runner.isActive(taskId), history: store.getImageTaskHistory(projectId, taskId),
        progress: store.getImageTaskProgress(projectId, taskId), binding: store.getImageBinding(projectId, value.targetKey) }); return true;
    }
    if (task[2] && method === 'POST') {
      const input = await body(request);
      if (task[2] === 'resume') { shape(input, ['directorConnectionId', 'imageConnectionId'], ['parameters']); json(response, 200, { task: runner.resume(projectId, taskId, input as unknown as ImageRunSettings) }); }
      else if (task[2] === 'adopt') {
        shape(input, ['outputId', 'reviewId', 'expectedBindingRevision']);
        json(response, 200, { binding: runner.adopt(projectId, taskId, input as unknown as Parameters<ImageRunner['adopt']>[2]) });
      } else { shape(input, []); json(response, 200, { task: task[2] === 'pause' ? runner.pause(projectId, taskId) : runner.cancel(projectId, taskId) }); }
      return true;
    }
    return false;
  };
}
