/** Received originals survive portable replacement. Local authorities never
 * travel in an archive and have no FK to a restorable task or request. */
export const MATERIAL_UPDATE_TASK_SCHEMA = `
CREATE TABLE IF NOT EXISTS material_update_tasks (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), request_id TEXT NOT NULL,
 request_hash TEXT NOT NULL, input TEXT NOT NULL, input_hash TEXT NOT NULL,
 policy TEXT NOT NULL, policy_hash TEXT NOT NULL, connection_id TEXT NOT NULL, initial_connection_id TEXT NOT NULL,
 status TEXT NOT NULL, reason TEXT, lease_token TEXT, lease_until INTEGER,
 fence INTEGER NOT NULL, generation INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 UNIQUE(project_id,request_id), UNIQUE(id,project_id)
) STRICT;
CREATE INDEX IF NOT EXISTS material_update_tasks_by_project ON material_update_tasks(project_id,created_at,id);
CREATE TABLE IF NOT EXISTS material_update_work (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal>=0),
 kind TEXT NOT NULL CHECK(kind IN ('model','control')), payload TEXT NOT NULL, hash TEXT NOT NULL,
 result TEXT, result_hash TEXT, request_id TEXT UNIQUE, work_hash TEXT, created_at INTEGER NOT NULL,
 UNIQUE(task_id,ordinal), UNIQUE(id,project_id),
 FOREIGN KEY(task_id,project_id) REFERENCES material_update_tasks(id,project_id),
 CHECK((result IS NULL)=(result_hash IS NULL)), CHECK((result IS NULL)=(request_id IS NULL)),
 CHECK((kind='model' AND ((result IS NULL)=(work_hash IS NULL))) OR (kind='control' AND result IS NULL AND work_hash IS NOT NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS material_update_requests (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, scope_id TEXT NOT NULL,
 binding TEXT NOT NULL, delivery TEXT, delivery_hash TEXT, created_at INTEGER NOT NULL,
 outcome TEXT, finished_at INTEGER,
 UNIQUE(id,project_id), FOREIGN KEY(task_id,project_id) REFERENCES material_update_tasks(id,project_id),
 FOREIGN KEY(scope_id,project_id) REFERENCES material_update_work(id,project_id),
 CHECK((delivery IS NULL)=(delivery_hash IS NULL)), CHECK((outcome IS NULL)=(finished_at IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS material_update_requests_by_task ON material_update_requests(project_id,task_id,created_at,id);
CREATE TABLE IF NOT EXISTS material_update_received_outputs (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, binding TEXT NOT NULL,
 payload TEXT NOT NULL, payload_hash TEXT NOT NULL, code_points INTEGER NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS material_update_received_by_project ON material_update_received_outputs(project_id,created_at,id);
CREATE TABLE IF NOT EXISTS material_update_request_authorities (
 request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, token_hash TEXT NOT NULL,
 binding TEXT NOT NULL, created_at INTEGER NOT NULL, outcome TEXT, finished_at INTEGER, closed_at INTEGER
) STRICT;
`;
export const MATERIAL_UPDATE_PORTABLE_TABLES = ['material_update_tasks', 'material_update_work',
  'material_update_requests', 'material_update_received_outputs'] as const;
export const MATERIAL_UPDATE_RETAINED_TABLES = ['material_update_received_outputs'] as const;
export const MATERIAL_UPDATE_LOCAL_TABLES = ['material_update_request_authorities'] as const;
