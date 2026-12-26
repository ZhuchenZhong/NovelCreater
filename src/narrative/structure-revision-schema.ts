import type { DatabaseSync } from 'node:sqlite';

export const STRUCTURE_REVISION_WRITER_TABLES = ['structure_revision_writers'] as const;
export const STRUCTURE_REVISION_TABLES = ['structure_revision_preparations', 'structure_revision_publications', ...STRUCTURE_REVISION_WRITER_TABLES] as const;
export function initializeStructureRevisionSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS structure_revision_preparations (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      status TEXT NOT NULL CHECK(status IN ('open','sealed','published','cancelled')),
      generation INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      payload TEXT NOT NULL, hash TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS structure_revision_publications (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      preparation_id TEXT NOT NULL UNIQUE REFERENCES structure_revision_preparations(id),
      sequence INTEGER NOT NULL, payload TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(project_id,sequence)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS structure_revision_writers (
      job_id TEXT PRIMARY KEY REFERENCES revision_jobs(job_id), project_id TEXT NOT NULL REFERENCES projects(id),
      preparation_id TEXT NOT NULL UNIQUE REFERENCES structure_revision_preparations(id),
      manifest_hash TEXT NOT NULL, initial_plan_ref TEXT NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;
  `);
}
