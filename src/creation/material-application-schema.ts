/** Application state is replaceable history. Independent anchors retain child
 * ownership and its fixed budget when an older project snapshot is restored. */
export const MATERIAL_APPLICATION_TABLES = ['material_applications', 'material_application_steps', 'material_application_anchors', 'material_application_evidence'] as const;
export const MATERIAL_APPLICATION_RETAINED_TABLES = ['material_application_anchors'] as const;

export const MATERIAL_APPLICATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS material_applications (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), parent_task_id TEXT NOT NULL,
 request_id TEXT NOT NULL, request_hash TEXT NOT NULL,
 header TEXT NOT NULL CHECK(json_valid(header) AND json_type(header)='object' AND length(CAST(header AS BLOB))<=16384),
 source TEXT NOT NULL CHECK(json_valid(source) AND json_type(source)='object' AND length(CAST(source AS BLOB))<=32768),
 status TEXT NOT NULL CHECK(status IN ('running','paused','blocked','cancelled','applied')), reason TEXT,
 fence INTEGER NOT NULL CHECK(fence>=0), generation INTEGER NOT NULL CHECK(generation>=0),
 created_at INTEGER NOT NULL CHECK(created_at>=0), updated_at INTEGER NOT NULL CHECK(updated_at>=0),
 lease_token TEXT, lease_until INTEGER,
 UNIQUE(id,project_id), UNIQUE(project_id,request_id), UNIQUE(project_id,parent_task_id)
) STRICT;
CREATE INDEX IF NOT EXISTS material_applications_by_project ON material_applications(project_id,created_at,id);
CREATE TABLE IF NOT EXISTS material_application_steps (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, application_id TEXT NOT NULL, parent_task_id TEXT NOT NULL,
 ordinal INTEGER NOT NULL CHECK(ordinal>=0), kind TEXT NOT NULL CHECK(kind IN ('review','write')), child_id TEXT NOT NULL,
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=32768), hash TEXT NOT NULL,
 created_at INTEGER NOT NULL CHECK(created_at>=0), UNIQUE(application_id,ordinal), UNIQUE(kind,child_id),
 FOREIGN KEY(application_id,project_id) REFERENCES material_applications(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS material_application_anchors (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, application_id TEXT NOT NULL, parent_task_id TEXT NOT NULL,
 ordinal INTEGER NOT NULL CHECK(ordinal>=0), kind TEXT NOT NULL CHECK(kind IN ('review','write')), child_id TEXT NOT NULL,
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=32768), hash TEXT NOT NULL,
 created_at INTEGER NOT NULL CHECK(created_at>=0), UNIQUE(application_id,ordinal), UNIQUE(kind,child_id)
) STRICT;
CREATE TABLE IF NOT EXISTS material_application_evidence (
 application_id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=65536),
 hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0),
 FOREIGN KEY(application_id,project_id) REFERENCES material_applications(id,project_id)
) STRICT;
`;
