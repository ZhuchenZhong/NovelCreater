import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { NovelStore } from '../dist/core/store.js';

const execute = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
async function cli(...args) {
  try {
    const result = await execute(process.execPath, [join(root, 'dist/cli/write.js'), ...args], {
      cwd: root, env: {}, windowsHide: true, timeout: 5000,
    });
    return { code: 0, ...result };
  } catch (error) { return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }; }
}
async function fixture(t) {
  const tempRoot = join(root, '.test-runs');
  await mkdir(tempRoot, { recursive: true });
  const dir = await mkdtemp(join(tempRoot, 'write-cli-'));
  const database = `.local/cli-test-${randomUUID()}.sqlite`, databasePath = resolve(root, database);
  const config = { database, connection: { id: 'offline', protocol: 'openai-completions', baseUrl: 'https://fixture.invalid/v1', modelId: 'fixture' },
    apiKeyEnv: 'NOVELCREATER_FIXTURE_NONEXISTENT_KEY', project: { title: 'CLI验证', genres: ['悬疑'], brief: '不发请求。' },
    targetChapters: 1, budget: { maxRequests: 2, unknownUsagePolicy: 'stop' } };
  const configPath = join(dir, 'config.json');
  const save = () => writeFile(configPath, JSON.stringify(config));
  await save();
  t.after(async () => {
    const rel = relative(tempRoot, dir);
    assert.ok(rel && !rel.startsWith('..') && !isAbsolute(rel));
    await rm(dir, { recursive: true, force: true });
    assert.equal(dirname(databasePath), join(root, '.local'));
    for (const suffix of ['', '-wal', '-shm']) await rm(databasePath + suffix, { force: true });
  });
  return { config, configPath, databasePath, save };
}

test('writing CLI help is explicit about real API and token threshold boundaries', async () => {
  const result = await cli('--help');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /real requests may consume provider quota/);
  assert.match(result.stdout, /not an exact monetary cap/);
});
test('missing explicitly selected credential does not create a database or echo config', async t => {
  const f = await fixture(t);
  f.config.project.brief = 'PRIVATE_MANUSCRIPT_CANARY';
  await f.save();
  const result = await cli('--config', f.configPath);
  assert.equal(result.code, 1);
  assert.equal(existsSync(f.databasePath), false);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_MANUSCRIPT_CANARY|fixture.invalid/);
});
test('job status requires no credential and preserves job and ledger', async t => {
  const f = await fixture(t);
  const store = new NovelStore(f.databasePath);
  const project = store.createProject(f.config.project), job = store.createJob(project.id, 1, { inceptionMode: 'legacy' });
  store.close();
  const result = await cli('--config', f.configPath, '--project', project.id, '--job', job.id, '--status');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /status-only/);
  assert.match(result.stdout, /"totalRequests": 0/);
  const reopened = new NovelStore(f.databasePath);
  try { assert.equal(reopened.getJob(project.id, job.id).status, 'queued'); assert.equal(reopened.getEvents(project.id, job.id).length, 1); }
  finally { reopened.close(); }
});
test('configuration rejects embedded credentials and non-local database paths before writing', async t => {
  const f = await fixture(t);
  f.config.apiKey = 'SYNTHETIC_CONFIG_SECRET_CANARY';
  await f.save();
  const result = await cli('--config', f.configPath);
  assert.equal(result.code, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /SYNTHETIC_CONFIG_SECRET_CANARY/);
  assert.equal(existsSync(f.databasePath), false);
  delete f.config.apiKey;
  f.config.database = '.test-runs/disallowed.sqlite';
  await f.save();
  const invalid = await cli('--config', f.configPath);
  assert.equal(invalid.code, 1);
  assert.equal(existsSync(join(root, f.config.database)), false);
});
