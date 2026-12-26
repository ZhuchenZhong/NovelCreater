/** Portable authority receipts. These are history, never a live lease. */
export const MATERIAL_APPLICATION_ADOPTION_TABLES = ['material_application_adoptions', 'material_application_publications'] as const;
export const MATERIAL_APPLICATION_ADOPTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS material_application_adoptions (
 application_id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=65536),
 hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0)
) STRICT;
CREATE INDEX IF NOT EXISTS material_application_adoptions_by_project ON material_application_adoptions(project_id);
CREATE TABLE IF NOT EXISTS material_application_publications (
 application_id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=65536),
 hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0)
) STRICT;
CREATE INDEX IF NOT EXISTS material_application_publications_by_project ON material_application_publications(project_id);
`;
