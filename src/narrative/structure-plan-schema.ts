/** Paid originals and the adoption anchor deliberately have no replaceable task foreign key. */
export const STRUCTURE_PLAN_SCHEMA = `
CREATE TABLE IF NOT EXISTS structure_plan_tasks (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), request_id TEXT NOT NULL,
 input TEXT NOT NULL, input_hash TEXT NOT NULL, status TEXT NOT NULL, reason TEXT,
 fence INTEGER NOT NULL, generation INTEGER NOT NULL, lease_token TEXT, lease_until INTEGER,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 UNIQUE(project_id,request_id), UNIQUE(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS structure_plan_work (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal>=0),
 payload TEXT NOT NULL, hash TEXT NOT NULL, result TEXT, result_hash TEXT, request_id TEXT UNIQUE, work_hash TEXT, created_at INTEGER NOT NULL,
 UNIQUE(task_id,ordinal), UNIQUE(id,project_id), FOREIGN KEY(task_id,project_id) REFERENCES structure_plan_tasks(id,project_id),
 CHECK((result IS NULL)=(result_hash IS NULL)), CHECK((result IS NULL)=(request_id IS NULL)), CHECK((result IS NULL)=(work_hash IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS structure_plan_requests (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, scope_id TEXT NOT NULL,
 binding TEXT NOT NULL, delivery TEXT, delivery_hash TEXT, created_at INTEGER NOT NULL, outcome TEXT, finished_at INTEGER,
 UNIQUE(id,project_id), FOREIGN KEY(task_id,project_id) REFERENCES structure_plan_tasks(id,project_id),
 FOREIGN KEY(scope_id,project_id) REFERENCES structure_plan_work(id,project_id),
 CHECK((delivery IS NULL)=(delivery_hash IS NULL)), CHECK((outcome IS NULL)=(finished_at IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS structure_plan_requests_by_owner ON structure_plan_requests(project_id,task_id,created_at,id);
CREATE TABLE IF NOT EXISTS structure_plan_received_outputs (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, binding TEXT NOT NULL,
 payload TEXT NOT NULL, payload_hash TEXT NOT NULL, code_points INTEGER NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS structure_plan_request_authorities (
 request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, token_hash TEXT NOT NULL,
 binding TEXT NOT NULL, created_at INTEGER NOT NULL, outcome TEXT, finished_at INTEGER, closed_at INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS structure_plan_adoptions (
 task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, preparation_id TEXT NOT NULL UNIQUE, writer_job_id TEXT UNIQUE,
 payload TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
`;
export const STRUCTURE_PLAN_PORTABLE_TABLES = ['structure_plan_tasks','structure_plan_work','structure_plan_requests','structure_plan_received_outputs','structure_plan_adoptions'] as const;
export const STRUCTURE_PLAN_RETAINED_TABLES = ['structure_plan_received_outputs','structure_plan_adoptions'] as const;
export const STRUCTURE_PLAN_LOCAL_TABLES = ['structure_plan_request_authorities'] as const;
