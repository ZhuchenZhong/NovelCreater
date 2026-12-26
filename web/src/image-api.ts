import type { ImageBinding, ImageOutputCursor, ImageOutputPage, ImageReferenceSelection, ImageTarget, ImageTargetResolution, ImageTargetSelector, ImageTask, ImageTaskHistory, ImageTaskSummary } from '../../src/images/types';
import type { PublicImageConnection } from '../../src/app/image-connection-store';
import type { ImageRunSettings } from '../../src/images/types';
import { api, projectPath } from './api';
import type { ChatGptAccount, FullConnection as Connection, CopilotAccount } from './types';

export type { PublicImageConnection, ImageRunSettings };
export interface ImageDirectorOption { id: string; displayName: string; kind: Connection['kind']; unavailableReason: string | null }
export function pendingImageDirectors(connections: Connection[]): ImageDirectorOption[] {
  return connections.filter(item => item.kind === 'copilot' || item.profile.imageInput === true).map(item => ({
    id: item.id, displayName: item.displayName, kind: item.kind,
    unavailableReason: item.kind === 'api' ? item.hasCredential ? null : '需要保存 API 密钥' : '正在读取账号状态',
  }));
}
/** Public account state is a UI hint. The host rechecks authorization and the
 * current model catalog before reserving any model request. */
export async function imageDirectors(connections: Connection[], signal: AbortSignal): Promise<ImageDirectorOption[]> {
  const options = pendingImageDirectors(connections);
  const [chatgpt, copilot] = await Promise.allSettled([
    options.some(item => item.kind === 'chatgpt') ? api<{ accounts: ChatGptAccount[] }>('/chatgpt/accounts', { signal }) : Promise.resolve({ accounts: [] as ChatGptAccount[] }),
    options.some(item => item.kind === 'copilot') ? api<{ accounts: CopilotAccount[] }>('/copilot/accounts', { signal }) : Promise.resolve({ accounts: [] as CopilotAccount[] }),
  ]);
  return options.map(option => {
    const connection = connections.find(item => item.id === option.id)!;
    if (connection.kind === 'chatgpt') {
      const account = chatgpt.status === 'fulfilled' ? chatgpt.value.accounts.find(item => item.registrationId === connection.profile.registrationId) : undefined;
      return { ...option, unavailableReason: chatgpt.status === 'rejected' ? '账号状态读取失败，请刷新工作台' : !account?.signedIn || account.needsSignIn ? '需要重新登录 ChatGPT'
        : !account.planEnabled ? '尚未启用套餐用量' : account.needsWelcome ? '需要确认套餐用量说明' : null };
    }
    if (connection.kind === 'copilot') {
      const account = copilot.status === 'fulfilled' ? copilot.value.accounts.find(item => item.accountId === connection.profile.accountId) : undefined;
      return { ...option, unavailableReason: copilot.status === 'rejected' ? '账号状态读取失败，请刷新工作台' : !account?.signedIn || account.needsSignIn ? '需要重新登录 Copilot'
        : account.needsConsent ? '需要确认实验性订阅用量' : null };
    }
    return option;
  });
}
export interface ImageTaskProgress { round: number; maxRevisions: number; generated: number; maxGenerations: number; next: 'brief' | 'generate' | 'review' | 'repair' | 'adopt' | 'stopped'; canResume: boolean; reason: string | null }
export interface ImageTaskDetail { task: ImageTask; active: boolean; history: ImageTaskHistory; binding: ImageBinding | null; progress: ImageTaskProgress }
export interface ImageTaskPage { tasks: Array<ImageTaskSummary & { active: boolean }>; nextCursor: ImageOutputCursor | null }
export interface SelectedImageReference { selection: ImageReferenceSelection; title: string; bytes: number; path: string; description: string; focus: string[]; kindLabel: string }
export const referenceKey = (value: ImageReferenceSelection) => value.kind === 'generated-image' ? `generated:${value.outputId}` : `material:${value.source.materialId}:${value.source.version}:${value.source.hash}`;
export const imagePath = (projectId: string) => `${projectPath(projectId)}/image-outputs`;
export const taskPath = (projectId: string, id?: string) => `${projectPath(projectId)}/image-tasks${id ? `/${encodeURIComponent(id)}` : ''}`;
const cursorQuery = (before?: ImageOutputCursor) => new URLSearchParams({ limit: '20', ...(before ? { beforeAt: String(before.createdAt), beforeId: before.id } : {}) });
export const imageOutputs = (projectId: string, before?: ImageOutputCursor, signal?: AbortSignal) => api<ImageOutputPage>(`${imagePath(projectId)}?${cursorQuery(before)}`, { signal });
export const imageTasks = (projectId: string, before?: ImageOutputCursor, signal?: AbortSignal) => api<ImageTaskPage>(`${taskPath(projectId)}?view=summary&${cursorQuery(before)}`, { signal });
export const imageTarget = (projectId: string, selector: ImageTargetSelector, signal?: AbortSignal) => api<ImageTargetResolution>(`${projectPath(projectId)}/image-target`, { method: 'POST', body: selector, signal });
export function targetLabel(target: ImageTarget): string { return target.kind === 'cover' ? '封面底图' : `第 ${target.chapter} 章${target.visibility === 'private' ? ' · 已复核私稿' : ' · 正式稿'}插图`; }
export const phaseLabels = { brief: '构图', generate: '绘图', review: '审图', done: '完成' };
export const taskLabels = { queued: '等待开始', running: '进行中', paused: '已暂停', blocked: '需要处理', completed: '已采用', cancelled: '已取消' };
const reasons: Record<string, string> = {
  'awaiting-image-adoption': '审图通过，可以选择采用这张图片。', 'user-paused': '任务已暂停，继续时会复用已保存的成果。', 'user-cancelled': '任务已取消，已收到的图片和费用保留。',
  'application-closed': '上次关闭应用时暂停，请选择连接后继续。', 'project-archived': '小说已归档，取消归档后可以继续。', 'image-run-stopped': '运行已停止，已保存的结果保留。',
  'backup-restored': '已恢复小说备份。任务按原预算和已核对历史接续，后来收到的图片与费用仍保留。',
  IMAGE_REVIEW_FAILED: '审图发现问题，当前任务不能继续自动修改。原图和报告已保留，也可以用作新任务的参考。', IMAGE_REVIEW_UNAVAILABLE: '审图暂时无法判断，已停止自动绘制。原图和报告已保留，请先检查审图连接或调整新任务要求。',
  IMAGE_REVISION_LIMIT: '已达到本任务的自动修改次数上限。全部图片、审图报告和费用均已保留。',
  IMAGE_REPAIR_CHAIN_INVALID: '图片修改历史未能通过核对，任务已停止。已有图片和费用保留，请先检查任务记录。',
  IMAGE_ACCOUNTING_PENDING: '此前请求尚未确认收尾，暂不重复生成；已保存结果和费用保留。', IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED: '此前请求没有可接续结果，请先查看历史，确认后可新建任务。',
  IMAGE_REQUEST_LIMIT: '已达到本任务的请求次数上限。', IMAGE_TARGET_CHANGED: '对应书名、设计或章节版本已变化，图片保留在历史中。', IMAGE_BINDING_CONFLICT: '此位置已采用另一张图片，请刷新查看。',
  IMAGE_GENERATION_PERSISTENCE: '图片或费用尚未确认保存完成，任务已停止，预留空间保留。', IMAGE_GENERATION_ASPECT_RATIO: '尺寸与构图比例不一致，请检查绘图设置。',
  IMAGE_PROVIDER_AUTH_REQUIRED: '绘图密钥无效或已失效，请更新连接。', IMAGE_PROVIDER_RATE_LIMITED: '图片服务暂时限制请求。', IMAGE_PROVIDER_UNAVAILABLE: '暂时无法连接图片服务。',
  IMAGE_PROVIDER_TIMEOUT: '绘图请求超时，已收到的结果和费用仍保留。', AUTH_REQUIRED: '构图审图连接的授权失效，请检查模型连接。', PROVIDER_ERROR: '构图或审图请求未成功，请检查连接及费用记录。',
  CONNECTION_CONFLICT: '连接已修改，请重新选择连接后继续。', PROJECT_CAPACITY_EXCEEDED: '小说存储容量已达到上限，未发出新的请求。',
  IMAGE_DIRECTOR_VISION_REQUIRED: '所选构图审图模型没有可用的图片输入能力，请选择支持视觉的连接后继续。',
  IMAGE_DIRECTOR_IMAGE_SIZE_UNSUPPORTED: '此 Copilot 通道仅接受宽高不超过 2000 像素、预览不超过 3 MB 的图片。请选择其他支持视觉的连接后继续；已有图片和预算保留。',
  SIGN_IN_REQUIRED: '订阅账号需要重新登录，请在模型连接中处理后继续。', PLAN_USAGE_DISABLED: '此账号尚未启用套餐用量，请在模型连接中处理。',
  WELCOME_REQUIRED: '请先在模型连接中确认 ChatGPT 套餐用量说明。', EXPERIMENTAL_REQUIRED: '请先在模型连接中确认 Copilot 实验性接入与订阅用量。',
  MODEL_NOT_AVAILABLE: '此账号当前目录中没有所选模型，请重新选择连接后继续。',
};
export const imageReason = (reason: string | null) => reason ? reasons[reason] ?? '任务未能继续。请查看已有成果、审图报告和请求记录。' : '';
