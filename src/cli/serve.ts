import { fileURLToPath } from 'node:url';
import { startLocalWorkbench } from '../app/local-workbench.js';
import { localStartupMessage, parseServeOptions } from './serve-options.js';

const HELP = `NovelCreater local workbench
  npm run app
  npm run app -- --port 3211
  npm run app -- --data-dir "E:\\NovelCreaterData"
  npm run app -- --copilot-client-id <your-GitHub-OAuth-App-client-id>

Open the printed 127.0.0.1 address in a browser. No application user account is needed.
Default data: this project's .local/app directory. --data-dir selects a stable absolute local directory.
Use the SAME data path when replacing the program; subscription encryption is bound to that path.
This option does not copy or migrate a different data directory. Keep old data and sign in again when relocating.
One workbench may use each data directory, even with a different port. Exit older versions and CLI writers first.
Closing the page does not stop writing. Ctrl+C pauses active jobs and closes the app.
Local text connections use signed-in Codex or Copilot CLI on request. Model tasks can consume quota.
Set NOVEL_CODEX_EXE to the absolute local path of codex.exe if it is not on PATH.
Only independent Copilot sign-in requires your application's public OAuth client ID and enabled Device Flow.
Use --copilot-client-id or NOVEL_COPILOT_CLIENT_ID. No client secret is needed.
Opening the workbench does not start either CLI or fetch local model catalogs.`;

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(HELP); return; }
  const options = parseServeOptions(args, fileURLToPath(new URL('../../', import.meta.url)));
  let app: Awaited<ReturnType<typeof startLocalWorkbench>> | undefined, stopping = false;
  const stop = () => {
    stopping = true;
    if (app) void app.close().then(() => { if (process.connected) process.disconnect?.(); }, error => {
      console.error(localStartupMessage(error)); process.exitCode = 1; if (process.connected) process.disconnect?.();
    });
  };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  // Parent-owned IPC for packaged launchers and real process lifecycle checks.
  const message = (value: unknown) => { if (value && typeof value === 'object' && 'type' in value && value.type === 'novelcreater-shutdown') stop(); };
  if (process.connected) { process.on('message', message); process.once('disconnect', stop); }
  try {
    app = await startLocalWorkbench(options);
    if (app.checkpoint) console.log(`升级前的数据快照已保存：${app.checkpoint.directory}`);
    if (stopping) { await app.close(); if (process.connected) process.disconnect?.(); return; }
    console.log(`NovelCreater: ${app.url}\n数据目录：${app.dataDir}\n关闭窗口前按 Ctrl+C，可保存任务暂停状态。`);
    if (process.connected) process.send?.({ type: 'novelcreater-ready', url: app.url, dataDir: app.dataDir });
  } catch (error) {
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); process.removeListener('message', message);
    process.removeListener('disconnect', stop);
    if (process.connected) process.disconnect?.(); throw error;
  }
}
main().catch(error => { console.error(localStartupMessage(error)); process.exitCode = 1; });
