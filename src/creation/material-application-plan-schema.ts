/** Originals and local callback capabilities deliberately outlive replaceable
 * application work. Only originals travel in a portable archive. */
export const MATERIAL_APPLICATION_PLAN_SCHEMA = `
CREATE TABLE IF NOT EXISTS material_application_plan_work (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, application_id TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal>=0),
 payload TEXT NOT NULL, hash TEXT NOT NULL, result TEXT, result_hash TEXT, request_id TEXT UNIQUE, work_hash TEXT, created_at INTEGER NOT NULL,
 UNIQUE(application_id,ordinal), UNIQUE(id,project_id),
 FOREIGN KEY(application_id,project_id) REFERENCES material_applications(id,project_id),
 CHECK((result IS NULL)=(result_hash IS NULL)), CHECK((result IS NULL)=(request_id IS NULL)), CHECK((result IS NULL)=(work_hash IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS material_application_plan_requests (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, application_id TEXT NOT NULL, scope_id TEXT NOT NULL,
 binding TEXT NOT NULL, delivery TEXT, delivery_hash TEXT, created_at INTEGER NOT NULL, outcome TEXT, finished_at INTEGER,
 UNIQUE(id,project_id), FOREIGN KEY(application_id,project_id) REFERENCES material_applications(id,project_id),
 FOREIGN KEY(scope_id,project_id) REFERENCES material_application_plan_work(id,project_id),
 CHECK((delivery IS NULL)=(delivery_hash IS NULL)), CHECK((outcome IS NULL)=(finished_at IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS material_application_plan_requests_by_owner ON material_application_plan_requests(project_id,application_id,created_at,id);
CREATE TABLE IF NOT EXISTS material_application_plan_received_outputs (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, binding TEXT NOT NULL,
 payload TEXT NOT NULL, payload_hash TEXT NOT NULL, code_points INTEGER NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS material_application_plan_received_by_project ON material_application_plan_received_outputs(project_id,created_at,id);
CREATE TABLE IF NOT EXISTS material_application_plan_request_authorities (
 request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, application_id TEXT NOT NULL, token_hash TEXT NOT NULL,
 binding TEXT NOT NULL, created_at INTEGER NOT NULL, outcome TEXT, finished_at INTEGER, closed_at INTEGER
) STRICT;
`;
export const MATERIAL_APPLICATION_PLAN_PORTABLE_TABLES = ['material_application_plan_work', 'material_application_plan_requests', 'material_application_plan_received_outputs'] as const;
export const MATERIAL_APPLICATION_PLAN_RETAINED_TABLES = ['material_application_plan_received_outputs'] as const;
export const MATERIAL_APPLICATION_PLAN_LOCAL_TABLES = ['material_application_plan_request_authorities'] as const;
