import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { NovelStore } from '../core/store.js';
import { ChapterWorker } from '../agent/chapter-worker.js';
import { FixtureProvider } from '../agent/fixture-provider.js';

const HELP = `Offline fixture demo (NOT a model or Pi quality demonstration)
  npm run demo
  npm run demo -- --db .local/my-demo.sqlite --interrupt-once
  npm run demo -- --db .local/my-demo.sqlite --resume

New runs refuse an existing database. --resume requires that demo's metadata.
Database, metadata and one atomic text export stay directly inside .local/.`;

function parseArgs(args: string[]) {
  const result: { db?: string; resume: boolean; interruptOnce: boolean; help: boolean } = { resume: false, interruptOnce: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--db' && !result.db && args[i + 1] && !args[i + 1]!.startsWith('--')) result.db = args[++i]!;
    else if (arg === '--resume' && !result.resume) result.resume = true;
    else if (arg === '--interrupt-once' && !result.interruptOnce) result.interruptOnce = true;
    else if (arg === '--help' || arg === '-h') result.help = true;
    else throw new Error('Unknown, repeated or incomplete argument; use --help.');
  }
  if (result.resume && (!result.db || result.interruptOnce)) throw new Error('--resume needs --db and cannot combine with --interrupt-once.');
  return result;
}

function rejectSymlink(path: string): void {
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error('Demo paths cannot be symbolic links.');
}

function atomicTextExport(path: string, text: string): void {
  rejectSymlink(path);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const descriptor = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(descriptor, text, 'utf8'); fsyncSync(descriptor); }
  finally { closeSync(descriptor); }
  // The only replaced file is this demo database's own plain-text export.
  renameSync(temporary, path);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { console.log(HELP); return; }
  const workspace = fileURLToPath(new URL('../../', import.meta.url));
  const local = resolve(workspace, '.local');
  rejectSymlink(local);
  mkdirSync(local, { recursive: true });
  const database = options.db ? resolve(workspace, options.db) : resolve(local, `fixture-${Date.now()}-${randomUUID().slice(0, 8)}.sqlite`);
  if (dirname(database) !== local || extname(database).toLowerCase() !== '.sqlite') throw new Error('--db must be a .sqlite file directly inside this project’s .local directory.');
  const metadataPath = `${database}.demo.json`;
  const exportPath = `${database}.txt`;
  for (const path of [database, metadataPath, exportPath]) rejectSymlink(path);
  if (!options.resume) {
    if (existsSync(database) || existsSync(metadataPath) || existsSync(exportPath)) throw new Error('Demo output already exists; select another --db or use --resume.');
    // Exclusive reservation ensures a new run never opens an existing user database.
    closeSync(openSync(database, 'wx', 0o600));
  } else if (!existsSync(database) || !existsSync(metadataPath)) throw new Error('Resume requires an existing demo database and metadata.');
  const store = new NovelStore(database);
  try {
    let projectId: string, jobId: string;
    if (options.resume) {
      const metadata: unknown = JSON.parse(readFileSync(metadataPath, 'utf8'));
      if (metadata === null || typeof metadata !== 'object' || !('marker' in metadata) || metadata.marker !== 'novelcreater-fixture-demo-v1' || !('projectId' in metadata) || typeof metadata.projectId !== 'string' || !('jobId' in metadata) || typeof metadata.jobId !== 'string') throw new Error('Unrecognized demo metadata.');
      projectId = metadata.projectId; jobId = metadata.jobId;
      const existing = store.getJob(projectId, jobId);
      if (existing.status === 'paused' || existing.status === 'blocked') store.resumeJob(projectId, jobId);
    } else {
      const project = store.createProject({ title: '离线演示：码头与账本', brief: '确定性样例，用于验证保存、审稿阻塞、返修、恢复、原子提交；没有真实模型调用。', genres: ['悬疑'] });
      const job = store.createJob(project.id, 2);
      projectId = project.id; jobId = job.id;
      writeFileSync(metadataPath, JSON.stringify({ marker: 'novelcreater-fixture-demo-v1', projectId, jobId }, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    }
    const result = await new ChapterWorker(store, new FixtureProvider(options.interruptOnce)).run(projectId, jobId);
    const accepted = store.listAccepted(projectId);
    if (accepted.length > 0) atomicTextExport(exportPath, `${accepted.map(chapter => chapter.text).join('\n\n')}\n`);
    console.log(JSON.stringify({
      mode: 'deterministic-fixture-only', realModelCalls: 0, piAgentUsed: false,
      database, projectId, jobId, status: result.status, reason: result.reason,
      completedChapters: result.completedChapters, canonRevision: store.getCanon(projectId).revision,
      candidateId: result.candidateId, exportPath: accepted.length ? exportPath : null,
      events: store.getEvents(projectId, jobId).map(event => ({ sequence: event.sequence, type: event.type, data: event.data })),
      resume: `npm run demo -- --db .local/${basename(database)} --resume`,
    }, null, 2));
  } finally { store.close(); }
}

main().catch(() => {
  // Never include untrusted/provider error text or credential-bearing paths in diagnostics.
  console.error('Demo failed. Check --help, choose a new .local/*.sqlite path, or inspect the existing demo status. No real model was called.');
  process.exitCode = 1;
});
