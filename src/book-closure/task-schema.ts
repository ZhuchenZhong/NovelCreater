/** Every table is ordinary portable project content. No provider authority or paid result exists here. */
export const BOOK_REVIEW_SCHEMA = `
CREATE TABLE IF NOT EXISTS book_review_tasks (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), request_id TEXT NOT NULL,
 request_hash TEXT NOT NULL, basis TEXT NOT NULL, basis_hash TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('queued','running','paused','blocked','stale','cancelled')),
 reason TEXT, lease_token TEXT, lease_until INTEGER, fence INTEGER NOT NULL, generation INTEGER NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 UNIQUE(id,project_id), UNIQUE(project_id,request_id)
) STRICT;
CREATE INDEX IF NOT EXISTS book_review_tasks_by_project ON book_review_tasks(project_id,created_at,id);
CREATE TABLE IF NOT EXISTS book_review_sources (
 project_id TEXT NOT NULL, task_id TEXT NOT NULL, ordinal INTEGER NOT NULL, candidate_id TEXT NOT NULL,
 payload TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(task_id,ordinal), UNIQUE(task_id,candidate_id),
 FOREIGN KEY(task_id,project_id) REFERENCES book_review_tasks(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS book_review_inventory (
 project_id TEXT NOT NULL, task_id TEXT NOT NULL, ordinal INTEGER NOT NULL, item_id TEXT NOT NULL,
 payload TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(task_id,ordinal), UNIQUE(task_id,item_id),
 FOREIGN KEY(task_id,project_id) REFERENCES book_review_tasks(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS book_review_units (
 project_id TEXT NOT NULL, task_id TEXT NOT NULL, ordinal INTEGER NOT NULL, unit_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('prose','inventory')), payload TEXT NOT NULL, hash TEXT NOT NULL,
 PRIMARY KEY(task_id,ordinal), UNIQUE(task_id,unit_id),
 FOREIGN KEY(task_id,project_id) REFERENCES book_review_tasks(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS book_review_reads (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, call_id TEXT NOT NULL,
 unit_id TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(task_id,call_id),
 FOREIGN KEY(task_id,project_id) REFERENCES book_review_tasks(id,project_id),
 FOREIGN KEY(task_id,unit_id) REFERENCES book_review_units(task_id,unit_id)
) STRICT;
CREATE INDEX IF NOT EXISTS book_review_reads_by_task ON book_review_reads(project_id,task_id,created_at,id);
CREATE TABLE IF NOT EXISTS book_review_events (
 project_id TEXT NOT NULL, task_id TEXT NOT NULL, sequence INTEGER NOT NULL, type TEXT NOT NULL,
 data TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(task_id,sequence),
 FOREIGN KEY(task_id,project_id) REFERENCES book_review_tasks(id,project_id)
) STRICT;
`;
export const BOOK_REVIEW_TABLES = ['book_review_tasks','book_review_sources','book_review_inventory','book_review_units','book_review_reads','book_review_events'] as const;
