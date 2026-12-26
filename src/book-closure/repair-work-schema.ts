/** Portable writing-job work. The separate execution module owns request,
 * delivery, retained raw and local late-accounting authority tables. */
export const BOOK_REPAIR_WORK_TABLES = ['book_repair_work_passes', 'book_repair_work_scopes',
  'book_repair_work_results', 'book_repair_work_materializations'] as const;
export const BOOK_REPAIR_WORK_SCHEMA = `
CREATE TABLE IF NOT EXISTS book_repair_work_passes (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL,
 chapter INTEGER NOT NULL CHECK(chapter>=1), revision_pass INTEGER NOT NULL CHECK(revision_pass>=0),
 stage TEXT NOT NULL CHECK(stage IN ('apply','verify')),
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=262144),
 hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0),
 attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt BETWEEN 0 AND 2 AND (stage='verify' OR attempt=0)),
 UNIQUE(id,project_id), UNIQUE(job_id,chapter,revision_pass,stage,attempt),
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS book_repair_work_scopes (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL, pass_id TEXT NOT NULL,
 ordinal INTEGER NOT NULL CHECK(ordinal>=0),
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=120000),
 hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0),
 UNIQUE(id,project_id), UNIQUE(pass_id,ordinal),
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id),
 FOREIGN KEY(pass_id,project_id) REFERENCES book_repair_work_passes(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS book_repair_work_results (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL, pass_id TEXT NOT NULL,
 scope_id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL UNIQUE,
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=200000),
 hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0),
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id),
 FOREIGN KEY(pass_id,project_id) REFERENCES book_repair_work_passes(id,project_id),
 FOREIGN KEY(scope_id,project_id) REFERENCES book_repair_work_scopes(id,project_id),
 FOREIGN KEY(request_id,project_id) REFERENCES book_repair_work_requests(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS book_repair_work_materializations (
 pass_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL, candidate_id TEXT NOT NULL UNIQUE,
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=4096),
 hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0),
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id),
 FOREIGN KEY(pass_id,project_id) REFERENCES book_repair_work_passes(id,project_id),
 FOREIGN KEY(candidate_id,project_id) REFERENCES candidates(id,project_id)
) STRICT;
CREATE INDEX IF NOT EXISTS book_repair_work_passes_by_job ON book_repair_work_passes(project_id,job_id,chapter,revision_pass,stage,attempt);
CREATE INDEX IF NOT EXISTS book_repair_work_results_by_pass ON book_repair_work_results(pass_id,created_at,id);
`;
