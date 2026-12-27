import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NovelStore } from '../core/store.js';
import { validateModelBudget, type ModelBudget } from '../core/model-usage.js';
import { createApiWritingSession } from '../agent/api-writing-session.js';
import { validateApiConnectionProfile, type ApiConnectionProfile } from '../agent/api-connection.js';

const HELP = `NovelCreater API writing prototype (real requests may consume provider quota)
  npm run write -- --config .local/writing.json
  npm run write -- --config .local/writing.json --project ID --job ID --status
  npm run write -- --config .local/writing.json --project ID --job ID --resume

Copy examples/api-writing.example.json to .local/writing.json and configure it.
Set the named apiKeyEnv in this process environment; never put a key in the JSON.
Without IDs, create a new novel project. --resume retains drafts and usage history.
--status makes no model request and requires no credential. Ctrl+C pauses writing.
The token threshold stops the next request; it is not an exact monetary cap.
This prototype does not perform OAuth login or promise validated literary quality.`;

interface Config {
  database: string; connection: ApiConnectionProfile; apiKeyEnv: string;
  project: { title: string; brief: string; genres: string[] };
  targetChapters: number; budget: ModelBudget;
}
function keys(value: unknown, required: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key));
}
function readConfig(path: string): Config {
  const c: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!keys(c, ['database', 'connection', 'apiKeyEnv', 'project', 'targetChapters', 'budget']) ||
    typeof c.database !== 'string' || typeof c.apiKeyEnv !== 'string' || !/^[A-Z][A-Z0-9_]{0,99}$/u.test(c.apiKeyEnv) ||
    !keys(c.project, ['title', 'brief', 'genres']) || typeof c.project.title !== 'string' || c.project.title.trim().length < 1 || c.project.title.length > 200 ||
    typeof c.project.brief !== 'string' || c.project.brief.trim().length < 1 || c.project.brief.length > 100_000 ||
    !Array.isArray(c.project.genres) || !c.project.genres.length || c.project.genres.some(g => typeof g !== 'string' || !g.trim() || g.length > 100) ||
    new Set(c.project.genres).size !== c.project.genres.length ||
    !Number.isSafeInteger(c.targetChapters) || Number(c.targetChapters) < 1 || Number(c.targetChapters) > 10_000) throw new Error('INVALID_CONFIG');
  validateModelBudget(c.budget);
  validateApiConnectionProfile(c.connection as ApiConnectionProfile);
  return c as unknown as Config;
}
function parseArgs(args: string[]) {
  const result: { config?: string; project?: string; job?: string; status?: boolean; resume?: boolean } = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i]?.slice(2);
    if (['config', 'project', 'job'].includes(key ?? '') && args[i]?.startsWith('--') && args[i + 1] && !args[i + 1]!.startsWith('--')) {
      if (Object.hasOwn(result, key!)) throw new Error('DUPLICATE_ARGUMENT');
      Object.assign(result, { [key!]: args[++i] });
    } else if (args[i]?.startsWith('--') && (key === 'status' || key === 'resume') && !Object.hasOwn(result, key)) result[key] = true;
    else throw new Error('INVALID_ARGUMENT');
  }
  if (!result.config || Boolean(result.project) !== Boolean(result.job) || (result.status && result.resume) ||
    (Boolean(result.project) !== Boolean(result.status || result.resume))) throw new Error('INVALID_ARGUMENT');
  return result;
}
function rejectSymlink(path: string): void {
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error('INVALID_DATABASE_PATH');
}
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(HELP); return; }
  const options = parseArgs(args);
  const workspace = fileURLToPath(new URL('../../', import.meta.url));
  const config = readConfig(resolve(workspace, options.config!));
  const local = resolve(workspace, '.local'), database = resolve(workspace, config.database);
  if (dirname(database) !== local || extname(database).toLowerCase() !== '.sqlite') throw new Error('INVALID_DATABASE_PATH');
  rejectSymlink(local); rejectSymlink(database);
  if (options.project && !existsSync(database)) throw new Error('DATABASE_NOT_FOUND');
  // The one explicitly selected environment variable is the only credential source.
  const apiKey = options.status ? undefined : process.env[config.apiKeyEnv];
  if (!options.status && (!apiKey || !apiKey.trim())) throw new Error('MISSING_API_KEY');
  const store = new NovelStore(database);
  let session: ReturnType<typeof createApiWritingSession> | undefined;
  const stop = new AbortController();
  const stopWriting = () => stop.abort();
  try {
    let projectId = options.project, jobId = options.job;
    if (!projectId || !jobId) {
      const project = store.createProject(config.project);
      const job = store.createJob(project.id, config.targetChapters);
      projectId = project.id; jobId = job.id;
      store.setModelBudget(projectId, jobId, config.budget);
    } else if (options.resume) {
      if (store.hasWritingRoute(projectId, jobId)) throw new Error('RESUME_IN_WORKBENCH');
      const job = store.getJob(projectId, jobId);
      if (['paused', 'blocked', 'queued'].includes(job.status)) store.setModelBudget(projectId, jobId, config.budget);
      if (['paused', 'blocked'].includes(job.status)) store.resumeJob(projectId, jobId);
    }
    // Print durable recovery IDs before the first request or a possible interruption.
    console.log(JSON.stringify({ projectId, jobId, mode: options.status ? 'status-only' : 'real-api', database }));
    if (!options.status) {
      process.on('SIGINT', stopWriting);
      session = createApiWritingSession(store, config.connection, apiKey!);
      await session.worker.run(projectId, jobId, { signal: stop.signal, providerTimeoutMs: 600_000 });
      await session.drain();
    }
    const job = store.getJob(projectId, jobId), requests = store.listModelRequests(projectId, jobId);
    console.log(JSON.stringify({
      projectId, jobId, status: job.status, reason: job.reason, completedChapters: job.completedChapters,
      candidateId: job.candidateId, usage: store.getModelUsage(projectId, jobId), budget: store.getModelBudget(projectId, jobId),
      lastRequestOutcome: requests.at(-1)?.outcome ?? null,
    }, null, 2));
    if (job.status === 'blocked') process.exitCode = 2;
  } finally {
    process.removeListener('SIGINT', stopWriting);
    try { await session?.drain(); } finally { store.close(); }
  }
}
main().catch(() => {
  // Do not print provider bodies, keys, configuration contents or untrusted exceptions.
  console.error('Writing stopped. Check --help, the configuration, the selected credential and saved job status. No raw provider error is logged.');
  process.exitCode = 1;
});
