import { isAbsolute, resolve } from 'node:path';
import { copilotClientId } from '../auth/copilot-types.js';
import { LocalWorkbenchError } from '../app/local-workbench.js';

export function parseServeOptions(args: string[], root: string, environment: { NOVEL_COPILOT_CLIENT_ID?: string } = process.env) {
  let port = 3210, clientId = environment.NOVEL_COPILOT_CLIENT_ID, dataDir = resolve(root, '.local/app');
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!, value = args[i + 1];
    if (!['--port', '--copilot-client-id', '--data-dir'].includes(flag) || seen.has(flag) || value === undefined) throw new LocalWorkbenchError('INVALID_ARGUMENT');
    seen.add(flag);
    if (flag === '--port') {
      if (!/^\d+$/u.test(value)) throw new LocalWorkbenchError('INVALID_PORT');
      port = Number(value); if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new LocalWorkbenchError('INVALID_PORT');
    } else if (flag === '--copilot-client-id') clientId = value;
    else { if (!isAbsolute(value)) throw new LocalWorkbenchError('INVALID_DATA_PATH'); dataDir = value; }
  }
  if (clientId !== undefined && !copilotClientId(clientId)) throw new LocalWorkbenchError('INVALID_COPILOT_CLIENT_ID');
  return { port, dataDir, webRoot: resolve(root, 'web/dist'), ...(clientId === undefined ? {} : { clientId }) };
}
export function localStartupMessage(error: unknown): string {
  const messages: Record<string, string> = {
    INVALID_ARGUMENT: '启动参数不正确。使用 --help 查看支持的选项。',
    INVALID_PORT: '端口须为 1024–65535 之间的整数。',
    INVALID_COPILOT_CLIENT_ID: 'Copilot client ID 格式不正确，请检查本人的 OAuth App 配置。',
    INVALID_DATA_PATH: '数据目录须为本机绝对路径，不能使用链接目录、共享路径或链接数据库文件。',
    BUILD_WEB_FIRST: '尚未找到工作台页面，请完成前端构建或检查运行包是否完整。',
    DATA_DIRECTORY_IN_USE: '这个数据目录已有工作台运行。请先关闭原工作台；更换端口不能同时打开同一数据目录。',
    DATA_DIRECTORY_LOCK_FAILED: '无法取得数据目录的独占访问。请检查目录权限与完整性，不要删除正在使用的锁文件。',
    DATA_FORMAT_TOO_NEW: '数据由更新版本的程序保存，请使用对应版本打开。没有执行数据库迁移。',
    DATA_FORMAT_INVALID: '数据目录中的数据库格式不符。请核对目录，保留现有文件后检查备份。',
    DATA_INSPECTION_FAILED: '无法检查数据目录。请先退出旧版或命令工具，再检查文件权限及完整性。',
    CHECKPOINT_INVALID_INPUT: '无法建立升级前快照。请检查数据路径和程序包是否完整；没有开始升级。',
    CHECKPOINT_SOURCE_CHANGED: '准备升级时数据文件发生变化。请先退出旧版和命令工具，再重新启动。',
    CHECKPOINT_BUSY: '数据仍被其他程序使用，无法保存升级前快照。请先退出旧版和命令工具。',
    CHECKPOINT_PERMISSIONS: '无法为升级前快照设置私有目录权限，没有开始升级。请检查本机目录权限。',
    CHECKPOINT_CANCELLED: '升级前快照已取消，没有开始升级。',
    CHECKPOINT_INTEGRITY: '升级前快照未通过完整性检查，没有开始升级。请保留数据与快照目录。',
    CHECKPOINT_FAILED: '升级前快照未完成，没有开始升级。请检查磁盘空间、权限及数据完整性；保留现有文件。',
    LOCAL_CLOSE_FAILED: '关闭过程中有资源未能确认清理，请退出进程后再启动；不要删除数据文件。',
    EADDRINUSE: '本机端口已被占用。请关闭原程序，或使用 --port 指定另一个端口。',
  };
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  return messages[code] ?? '工作台启动未完成。请保留数据目录并检查运行环境与备份；尚未开始自动写作。';
}
