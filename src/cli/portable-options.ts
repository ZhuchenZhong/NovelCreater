import { posix, win32 } from 'node:path';

export class PortableLaunchError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'PortableLaunchError'; }
}
export interface PortableOptions { dataDir: string; port: number; noOpen: boolean; clientId?: string }
export interface PortableReady { type: 'novelcreater-ready'; url: string; dataDir: string }

/** Pure argument validation; neither this function nor the launcher reads login caches. */
export function portableDataPath(value: unknown, platform = process.platform): string {
  const path = platform === 'win32' ? win32 : posix;
  if (typeof value !== 'string' || !value || !path.isAbsolute(value) || /^[\\/]{2}/u.test(value)
    || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)
    || platform === 'win32' && (!/^[a-z]:[\\/]/iu.test(value)
      || value.slice(3).split(/[\\/]/u).some(segment => /[. ]$/u.test(segment)))) throw new PortableLaunchError('INVALID_DATA_PATH');
  const normalized = path.resolve(value);
  if (normalized === path.parse(normalized).root) throw new PortableLaunchError('INVALID_DATA_PATH');
  return normalized;
}

export function parsePortableOptions(args: string[], environment: NodeJS.ProcessEnv = process.env, platform = process.platform): PortableOptions {
  let dataDir: string | undefined, port = 3210, noOpen = false, clientId = environment.NOVEL_COPILOT_CLIENT_ID;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (!['--data-dir', '--port', '--copilot-client-id', '--no-open'].includes(flag) || seen.has(flag)) throw new PortableLaunchError('INVALID_ARGUMENT');
    seen.add(flag);
    if (flag === '--no-open') { noOpen = true; continue; }
    const value = args[++index];
    if (value === undefined) throw new PortableLaunchError('INVALID_ARGUMENT');
    if (flag === '--data-dir') dataDir = portableDataPath(value, platform);
    else if (flag === '--copilot-client-id') clientId = value;
    else {
      if (!/^\d+$/u.test(value)) throw new PortableLaunchError('INVALID_PORT');
      port = Number(value);
      if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new PortableLaunchError('INVALID_PORT');
    }
  }
  if (dataDir === undefined) {
    const local = portableDataPath(environment.LOCALAPPDATA, platform), path = platform === 'win32' ? win32 : posix;
    dataDir = portableDataPath(path.join(local, 'NovelCreater', 'data'), platform);
  }
  if (clientId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/u.test(clientId)) throw new PortableLaunchError('INVALID_COPILOT_CLIENT_ID');
  return { dataDir, port, noOpen, ...(clientId === undefined ? {} : { clientId }) };
}

/** Do not inherit developer preload/module paths or unrelated provider credentials. */
export function portableEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = new Set(['systemroot', 'windir', 'comspec', 'temp', 'tmp', 'localappdata', 'appdata', 'userprofile',
    'homedrive', 'homepath', 'path', 'pathext', 'novel_codex_exe', 'novel_update_proxy', 'lang', 'lc_all', 'tz', 'processor_architecture', 'number_of_processors']);
  return Object.fromEntries(Object.entries(environment).filter(([key, value]) => allowed.has(key.toLowerCase()) && value !== undefined));
}

export function portableReady(value: unknown, options: PortableOptions, platform = process.platform): PortableReady {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PortableLaunchError('INVALID_READY');
  const item = value as Record<string, unknown>;
  if (Object.keys(item).length !== 3 || item.type !== 'novelcreater-ready' || typeof item.url !== 'string') throw new PortableLaunchError('INVALID_READY');
  const expected = `http://127.0.0.1:${options.port}`;
  if (item.url !== expected) throw new PortableLaunchError('INVALID_READY');
  let dataDir: string;
  try { dataDir = portableDataPath(item.dataDir, platform); } catch { throw new PortableLaunchError('INVALID_READY'); }
  const same = platform === 'win32' ? dataDir.toLowerCase() === options.dataDir.toLowerCase() : dataDir === options.dataDir;
  if (!same) throw new PortableLaunchError('INVALID_READY');
  return { type: 'novelcreater-ready', url: expected, dataDir };
}

export function portableStartupMessage(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  const messages: Record<string, string> = {
    INVALID_ARGUMENT: '启动参数不正确。使用 --help 查看支持的选项。',
    INVALID_PORT: '端口须为 1024–65535 之间的整数。',
    INVALID_DATA_PATH: '请指定明确的本机绝对数据路径；默认位置需要有效的 LOCALAPPDATA。共享路径、盘符相对路径和含糊路径不可使用。',
    INVALID_COPILOT_CLIENT_ID: 'Copilot client ID 格式不正确，请检查本人的 OAuth App 配置。',
    INVALID_READY: '工作台就绪信息不完整，正在关闭本次启动。请检查运行包是否完整。',
    UPDATE_INVALID: '新版程序校验未通过。请保留数据目录，重新解压官方发布包到新目录后再启动。',
    COMPONENTS_FAILED: '运行组件准备失败。请检查 npm 官方源连接、程序目录写入权限和 Windows tar.exe，再启动重试。已有组件受损时请重新解压完整程序包。',
    CHILD_FAILED: '工作台进程未正常结束。请保留数据目录，检查上方提示后重新启动。',
  };
  return messages[code] ?? '工作台未能启动。请保留数据目录并检查运行包是否完整；尚未开始自动写作。';
}
