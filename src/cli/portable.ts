import { fork, spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { applicationVersion } from '../version.js';
import { packageLocation, selectedProgram } from '../updates/install.js';
import { prepareComponents } from '../updates/dependencies.js';
import { PortableLaunchError, parsePortableOptions, portableDataPath, portableEnvironment, portableReady, portableStartupMessage } from './portable-options.js';

const HELP = `NovelCreater 便携工作台
  Start.cmd
  Start.cmd --data-dir "E:\\小说数据" --port 3211
  Start.cmd --copilot-client-id <自己的 GitHub OAuth App client ID>
  Start.cmd --no-open

默认数据目录：%LOCALAPPDATA%\\NovelCreater\\data
更换程序包时继续使用相同数据目录。此入口不搬迁旧数据。
关闭网页不会停止工作台。在启动窗口按 Enter 或 Ctrl+C，等待显示已关闭后再退出。
“模型连接”可选本机 Codex 或 Copilot CLI 的已登录账号，也可单独登录或添加 API。
本机 Copilot 无需 Client ID。NOVEL_CODEX_EXE 可指定 codex.exe 的本机绝对路径。
选择模型会联网读取目录，执行模型任务会消耗额度。`;

async function openBrowser(url: string, environment: NodeJS.ProcessEnv): Promise<void> {
  if (process.platform !== 'win32') return Promise.reject(new Error('Automatic browser opening is Windows-only'));
  const systemRoot = portableDataPath(environment.SystemRoot ?? environment.SYSTEMROOT ?? environment.WINDIR);
  // Only the validated loopback URL reaches a fixed system executable; no shell or PATH lookup.
  const browser = spawn(join(systemRoot, 'explorer.exe'), [url], {
    shell: false, windowsHide: true, detached: true, stdio: 'ignore', env: environment,
  });
  return new Promise((done, reject) => {
    browser.once('error', reject);
    browser.once('spawn', () => { browser.unref(); done(); });
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(HELP); return; }
  const options = parsePortableOptions(args), environment = portableEnvironment();
  const location = packageLocation();
  let modulePath = fileURLToPath(new URL('./serve.js', import.meta.url)), execPath = process.execPath;
  if (location) {
    let program;
    try { program = await selectedProgram(location.base, applicationVersion); }
    catch { throw new PortableLaunchError('UPDATE_INVALID'); }
    try {
      await prepareComponents(program, AbortSignal.timeout(600_000), {
        notice: name => console.log('正在从 npm 准备运行组件 ' + name + ' …'),
      });
    } catch { throw new PortableLaunchError('COMPONENTS_FAILED'); }
    modulePath = join(program, 'app/dist/cli/serve.js');
    execPath = join(program, 'runtime/node.exe');
  }
  const childArgs = ['--data-dir', options.dataDir, '--port', String(options.port),
    ...(options.clientId === undefined ? [] : ['--copilot-client-id', options.clientId])];
  let ready = false, stopping = false, sent = false, failed = false, closingNotice: NodeJS.Timeout | undefined;
  const child = fork(modulePath, childArgs, {
    execPath, execArgv: [], cwd: resolve(dirname(modulePath), '../..'), env: environment,
    // Separate the console/process group so Ctrl+C reaches the launcher first;
    // shutdown remains the private IPC protocol, including during initialization.
    detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const input = createInterface({ input: process.stdin, terminal: false });
  const sendStop = () => {
    if (sent || !ready || !child.connected) return;
    sent = true;
    console.log('正在保存任务暂停状态并关闭工作台，请等待……');
    child.send({ type: 'novelcreater-shutdown' }, error => {
      if (error) { failed = true; if (child.connected) child.disconnect(); }
    });
    closingNotice = setTimeout(() => console.log('工作台仍在关闭；请保留此窗口，等待正在进行的本地操作完成。'), 15_000);
    closingNotice.unref();
  };
  const requestStop = () => { stopping = true; sendStop(); };
  const parentMessage = (value: unknown) => {
    if (value && typeof value === 'object' && 'type' in value && value.type === 'novelcreater-shutdown') requestStop();
  };
  input.on('line', requestStop);
  // EOF alone is not a user shutdown request (some Windows launch surfaces have no stdin).
  process.on('SIGINT', requestStop); process.on('SIGTERM', requestStop);
  if (process.connected) { process.on('message', parentMessage); process.once('disconnect', requestStop); }
  console.log('正在启动本地工作台……');
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done => {
    // Windows can omit ChildProcess "close" after an IPC disconnect. Await actual exit.
    child.once('exit', (code, signal) => done({ code, signal }));
    child.once('error', () => { failed = true; if (!child.pid) done({ code: 1, signal: null }); else requestStop(); });
    child.on('message', value => {
      if (!value || typeof value !== 'object' || !('type' in value) || value.type !== 'novelcreater-ready' || ready) return;
      let message;
      try { message = portableReady(value, options); }
      catch (error) { failed = true; console.error(portableStartupMessage(error)); ready = true; requestStop(); return; }
      ready = true;
      if (stopping) { sendStop(); return; }
      console.log('工作台已就绪。按 Enter 或 Ctrl+C 关闭；关闭网页不会退出工作台。');
      if (process.connected) process.send?.(message, error => { if (error) requestStop(); });
      if (!options.noOpen) void openBrowser(message.url, environment).catch(() => {
        console.log(`未能自动打开浏览器，请手动访问：${message!.url}`);
      });
    });
  });
  clearTimeout(closingNotice); input.close(); process.stdin.pause();
  process.removeListener('SIGINT', requestStop); process.removeListener('SIGTERM', requestStop);
  process.removeListener('message', parentMessage); process.removeListener('disconnect', requestStop);
  if (process.connected) process.disconnect?.();
  if (failed || exit.code !== 0 || exit.signal !== null || !ready) throw new PortableLaunchError('CHILD_FAILED');
  console.log('工作台已关闭。数据已保留，可关闭此窗口。');
}

void main().catch(error => { console.error(portableStartupMessage(error)); process.exitCode = 1; });
