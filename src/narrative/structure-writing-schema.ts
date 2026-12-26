export const STRUCTURE_WRITING_TABLES = ['structure_writing_scopes', 'structure_writing_reads', 'structure_writing_deliveries', 'structure_writing_adoptions'] as const;
export const STRUCTURE_WRITING_SCHEMA = `
CREATE TABLE IF NOT EXISTS structure_writing_scopes (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL, chapter INTEGER NOT NULL,
 operation TEXT NOT NULL, owner_token TEXT NOT NULL, owner_fence INTEGER NOT NULL, generation INTEGER NOT NULL,
 payload TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL,
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS structure_writing_reads (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL, scope_id TEXT NOT NULL REFERENCES structure_writing_scopes(id),
 call_id TEXT NOT NULL, payload TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(scope_id,call_id), FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS structure_writing_deliveries (
 request_id TEXT PRIMARY KEY REFERENCES model_requests(id), project_id TEXT NOT NULL, job_id TEXT NOT NULL,
 scope_id TEXT NOT NULL REFERENCES structure_writing_scopes(id), payload TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL,
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS structure_writing_adoptions (
 request_id TEXT PRIMARY KEY REFERENCES model_requests(id), project_id TEXT NOT NULL, job_id TEXT NOT NULL,
 scope_id TEXT NOT NULL REFERENCES structure_writing_scopes(id), candidate_id TEXT NOT NULL UNIQUE REFERENCES candidates(id),
 created_at INTEGER NOT NULL, FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
) STRICT;
`;
