import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { DomainError, hashText, validateCandidateText } from '../core/domain.js';
import { DEFAULT_MODEL_BUDGET, validateModelBudget } from '../core/model-usage.js';
import type { Candidate, Lease, NovelJob, Project } from '../core/types.js';
import { decodeManuscript, validateSections } from './parser.js';
import { MAX_MANUSCRIPT_BYTES } from './types.js';
import type { ConfigureImportJob, CreateImportJob, ImportChapter, JobImport, ManuscriptSource, ManuscriptSourceSummary } from './types.js';

export const MANUSCRIPT_SCHEMA = `
CREATE TABLE IF NOT EXISTS manuscript_sources (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), filename TEXT NOT NULL,
 format TEXT NOT NULL CHECK(format IN ('txt','md')), encoding TEXT NOT NULL CHECK(encoding IN ('utf-8','gb18030')),
 normalization TEXT NOT NULL, raw_base64 TEXT NOT NULL, raw_bytes INTEGER NOT NULL, raw_hash TEXT NOT NULL,
 text TEXT NOT NULL, text_hash TEXT NOT NULL, code_points INTEGER NOT NULL, han_characters INTEGER NOT NULL,
 chapter_count INTEGER NOT NULL, split_hash TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS manuscript_sections (
 source_id TEXT NOT NULL, project_id TEXT NOT NULL, source_order INTEGER NOT NULL,
 title TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, text TEXT NOT NULL, text_hash TEXT NOT NULL,
 PRIMARY KEY(source_id,source_order), FOREIGN KEY(source_id,project_id) REFERENCES manuscript_sources(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS manuscript_import_jobs (
 job_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, source_id TEXT NOT NULL UNIQUE,
 configured INTEGER NOT NULL CHECK(configured IN (0,1)), allow_rewrite INTEGER NOT NULL CHECK(allow_rewrite IN (0,1)),
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id), FOREIGN KEY(source_id,project_id) REFERENCES manuscript_sources(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS manuscript_candidates (
 candidate_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL, source_id TEXT NOT NULL,
 source_order INTEGER NOT NULL, source_hash TEXT NOT NULL, section_hash TEXT NOT NULL,
 rewrite_authorized INTEGER NOT NULL CHECK(rewrite_authorized IN (0,1)),
 FOREIGN KEY(candidate_id,project_id) REFERENCES candidates(id,project_id), FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id),
 FOREIGN KEY(source_id,source_order) REFERENCES manuscript_sections(source_id,source_order)
) STRICT;
`;
type Row = Record<string, unknown>;
interface Host {
  now(): number; project(projectId: string): Project; job(projectId: string, jobId: string): NovelJob;
  assertLease(lease: Lease): NovelJob; assertAvailable(projectId: string): void;
  assertFingerprint(projectId: string, expected: string): void;
  initializeJob(projectId: string, jobId: string): void;
  event(projectId: string, jobId: string, type: string, data: Record<string, unknown>): void;
}
const json = JSON.stringify;
function fail(code: string, message: string): never { throw new DomainError(code, message); }
function fields(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== allowed.length || allowed.some(key => !Object.hasOwn(value, key))) fail('INVALID_MANUSCRIPT', 'Source fields are invalid.');
}
const label = (value: unknown, max: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= max && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
export function manuscriptBytes(rawBase64: unknown): Buffer {
  if (typeof rawBase64 !== 'string' || rawBase64.length > Math.ceil(MAX_MANUSCRIPT_BYTES / 3) * 4) fail('INVALID_MANUSCRIPT', 'Source bytes must be bounded canonical base64.');
  const bytes = Buffer.from(rawBase64, 'base64');
  if (!bytes.length || bytes.length > MAX_MANUSCRIPT_BYTES || bytes.toString('base64') !== rawBase64) fail('INVALID_MANUSCRIPT', 'Source bytes are invalid.');
  return bytes;
}
export function validateImportInput(input: CreateImportJob) {
  fields(input, ['filename', 'format', 'encoding', 'rawBase64', 'sections', 'expectedProjectFingerprint']);
  if (!label(input.filename, 240) || /[/\\]/u.test(input.filename) || !['txt', 'md'].includes(input.format) || !['utf-8', 'gb18030'].includes(input.encoding) || !/^[a-f0-9]{64}$/u.test(input.expectedProjectFingerprint)) fail('INVALID_MANUSCRIPT', 'Choose a source file and current project preview.');
  const bytes = manuscriptBytes(input.rawBase64), decoded = decodeManuscript(bytes, input.encoding);
  validateSections(decoded.text, input.sections);
  const points = [...decoded.text], sections = structuredClone(input.sections);
  const texts = sections.map(section => { const text = points.slice(section.start, section.end).join(''); validateCandidateText(text); return text; });
  return { decoded, sections, texts, hashes: texts.map(hashText), splitHash: hashText(json(sections)) };
}

/** All methods participate in the caller's transaction; no paths or external I/O. */
export class ManuscriptPersistence {
  constructor(private readonly db: DatabaseSync, private readonly host: Host) {}
  isImportJob(jobId: string): boolean { return !!this.db.prepare('SELECT 1 FROM manuscript_import_jobs WHERE job_id=?').get(jobId); }
  createImportJob(projectId: string, input: CreateImportJob): NovelJob {
    const { decoded, sections, texts, hashes, splitHash } = validateImportInput(input);
    this.host.assertAvailable(projectId); this.host.assertFingerprint(projectId, input.expectedProjectFingerprint);
    const project = this.host.project(projectId);
    if (this.db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND status NOT IN ('completed','cancelled')").get(projectId)) fail('JOB_EXISTS', 'Resume or cancel the existing job before importing chapters.');
    const sourceId = randomUUID(), jobId = randomUUID(), now = this.host.now();
    this.db.prepare('INSERT INTO manuscript_sources VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(sourceId, projectId, input.filename, input.format, input.encoding, 'lf-bom-v1', input.rawBase64,
      decoded.bytes, decoded.rawHash, decoded.text, decoded.textHash, decoded.codePoints, decoded.hanCharacters, sections.length, splitHash, now);
    for (const [index, section] of sections.entries()) this.db.prepare('INSERT INTO manuscript_sections VALUES (?,?,?,?,?,?,?,?)').run(sourceId, projectId, index + 1, section.title, section.start, section.end, texts[index]!, hashes[index]!);
    this.db.prepare("INSERT INTO jobs(id,project_id,status,phase,start_chapter,target_chapters,reason) VALUES (?,?,'paused','draft',?,?,'import-configuration-required')").run(jobId, projectId, project.acceptedChapterCount + 1, sections.length);
    this.db.prepare('INSERT INTO manuscript_import_jobs VALUES (?,?,?,0,0)').run(jobId, projectId, sourceId);
    this.host.initializeJob(projectId, jobId);
    this.db.prepare('INSERT INTO model_budgets VALUES (?,?)').run(jobId, json(DEFAULT_MODEL_BUDGET));
    this.host.event(projectId, jobId, 'import.created', { sourceId, sourceHash: decoded.textHash, splitHash, chapters: sections.length });
    return this.host.job(projectId, jobId);
  }
  getJobImport(projectId: string, jobId: string): JobImport | null {
    this.host.job(projectId, jobId);
    const row = this.db.prepare('SELECT j.*,s.text_hash,s.split_hash,s.filename,s.format,s.chapter_count FROM manuscript_import_jobs j JOIN manuscript_sources s ON s.id=j.source_id WHERE j.project_id=? AND j.job_id=?').get(projectId, jobId);
    return row ? { sourceId: String(row.source_id), sourceHash: String(row.text_hash), splitHash: String(row.split_hash), filename: String(row.filename), format: row.format as JobImport['format'],
      chapterCount: Number(row.chapter_count), allowRewrite: !!row.allow_rewrite, configured: !!row.configured } : null;
  }
  assertConfigured(projectId: string, jobId: string): void {
    const row = this.db.prepare('SELECT configured FROM manuscript_import_jobs WHERE project_id=? AND job_id=?').get(projectId, jobId);
    if (row && !row.configured) fail('IMPORT_CONFIGURATION_REQUIRED', 'Explicitly choose model, budget and rewrite permission before reviewing source chapters.');
  }
  configureImportJob(projectId: string, jobId: string, input: ConfigureImportJob): NovelJob {
    fields(input, ['expectedFence', 'connectionId', 'budget', 'allowRewrite']); validateModelBudget(input.budget);
    if (!Number.isSafeInteger(input.expectedFence) || input.expectedFence < 0 || !label(input.connectionId, 200) || typeof input.allowRewrite !== 'boolean') fail('INVALID_MANUSCRIPT', 'Choose import review settings.');
    this.host.assertAvailable(projectId); const job = this.host.job(projectId, jobId), imported = this.getJobImport(projectId, jobId);
    if (!imported) fail('IMPORT_NOT_FOUND', 'The task is not a source manuscript import.');
    if (!['paused', 'blocked'].includes(job.status) || job.fence !== input.expectedFence) fail('IMPORT_CONFLICT', 'The task changed while choosing source settings.');
    if (!input.allowRewrite && job.candidateId) {
      const candidate = JSON.parse(String(this.db.prepare('SELECT payload FROM candidates WHERE id=?').get(job.candidateId)!.payload)) as Candidate;
      if (candidate.parentId !== null) fail('IMPORT_REWRITE_STARTED', 'The current candidate has already been rewritten; do not label it as preserved source text.');
    }
    this.db.prepare('UPDATE manuscript_import_jobs SET configured=1,allow_rewrite=? WHERE job_id=?').run(Number(input.allowRewrite), jobId);
    this.db.prepare('INSERT INTO job_connections VALUES (?,?) ON CONFLICT(job_id) DO UPDATE SET connection_id=excluded.connection_id').run(jobId, input.connectionId);
    this.db.prepare('UPDATE model_budgets SET payload=? WHERE job_id=?').run(json(input.budget), jobId);
    this.db.prepare("UPDATE jobs SET status='paused',reason='import-configured',fence=fence+1 WHERE id=?").run(jobId);
    this.host.event(projectId, jobId, 'import.configured', { connectionId: input.connectionId, allowRewrite: input.allowRewrite, budget: input.budget });
    return this.host.job(projectId, jobId);
  }
  getImportChapter(lease: Lease): ImportChapter {
    const job = this.host.assertLease(lease); this.assertConfigured(lease.projectId, lease.jobId);
    const row = this.db.prepare(`SELECT s.id,s.text_hash AS source_hash,i.allow_rewrite,c.*
      FROM manuscript_import_jobs i JOIN manuscript_sources s ON s.id=i.source_id JOIN manuscript_sections c ON c.source_id=s.id
      WHERE i.project_id=? AND i.job_id=? AND c.source_order=?`).get(lease.projectId, lease.jobId, job.completedChapters + 1);
    if (!row) fail('IMPORT_NOT_FOUND', 'No remaining source chapter belongs to this task.');
    const text = String(row.text); if (hashText(text) !== row.text_hash) fail('CORRUPT_DATA', 'The source chapter hash is inconsistent.');
    return { sourceId: String(row.id), sourceOrder: Number(row.source_order), chapter: job.startChapter + job.completedChapters, title: String(row.title),
      start: Number(row.start), end: Number(row.end), text, textHash: String(row.text_hash), allowRewrite: !!row.allow_rewrite };
  }
  bindCandidate(lease: Lease, candidate: Candidate): void {
    if (!this.isImportJob(lease.jobId)) return;
    const source = this.getImportChapter(lease);
    if (candidate.parentId === null && candidate.text !== source.text) fail('IMPORT_SOURCE_MISMATCH', 'The initial imported candidate must preserve the exact source section.');
    if (candidate.parentId !== null && !source.allowRewrite) fail('IMPORT_REWRITE_DISABLED', 'Rewriting the source needs explicit permission.');
    const hash = this.db.prepare('SELECT text_hash FROM manuscript_sources WHERE id=?').get(source.sourceId)!.text_hash;
    this.db.prepare('INSERT INTO manuscript_candidates VALUES (?,?,?,?,?,?,?,?)').run(candidate.id, candidate.projectId, candidate.jobId, source.sourceId, source.sourceOrder, hash!, source.textHash, Number(candidate.parentId !== null));
  }
  private summary(row: Row): ManuscriptSourceSummary {
    return { id: String(row.id), projectId: String(row.project_id), filename: String(row.filename), format: row.format as ManuscriptSourceSummary['format'], encoding: row.encoding as ManuscriptSourceSummary['encoding'],
      normalization: 'lf-bom-v1', rawBytes: Number(row.raw_bytes), rawHash: String(row.raw_hash), textHash: String(row.text_hash), codePoints: Number(row.code_points), hanCharacters: Number(row.han_characters),
      chapterCount: Number(row.chapter_count), splitHash: String(row.split_hash), createdAt: Number(row.created_at) };
  }
  listManuscriptSources(projectId: string): ManuscriptSourceSummary[] {
    this.host.project(projectId);
    return this.db.prepare('SELECT id,project_id,filename,format,encoding,raw_bytes,raw_hash,text_hash,code_points,han_characters,chapter_count,split_hash,created_at FROM manuscript_sources WHERE project_id=? ORDER BY rowid').all(projectId).map(row => this.summary(row));
  }
  getManuscriptSource(projectId: string, sourceId: string): ManuscriptSource {
    const row = this.db.prepare('SELECT * FROM manuscript_sources WHERE id=? AND project_id=?').get(sourceId, projectId);
    if (!row) fail('MANUSCRIPT_NOT_FOUND', 'The source manuscript does not belong to this novel.');
    const sections = this.db.prepare('SELECT title,start,end FROM manuscript_sections WHERE source_id=? ORDER BY source_order').all(sourceId).map(s => ({ title: String(s.title), start: Number(s.start), end: Number(s.end) }));
    return { ...this.summary(row), text: String(row.text), sections };
  }
  getManuscriptSourceBytes(projectId: string, sourceId: string): Uint8Array {
    const row = this.db.prepare('SELECT raw_base64 FROM manuscript_sources WHERE id=? AND project_id=?').get(sourceId, projectId);
    if (!row) fail('MANUSCRIPT_NOT_FOUND', 'The source manuscript does not belong to this novel.');
    return manuscriptBytes(row.raw_base64);
  }
}
