import type { DatabaseSync } from 'node:sqlite';

export const BOOK_REPAIR_WORK_EXECUTION_TABLES = ['book_repair_work_requests', 'book_repair_work_deliveries', 'book_repair_work_received_outputs'] as const;
export const BOOK_REPAIR_WORK_RETAINED_TABLES = ['book_repair_work_received_outputs'] as const;
/** The local authority survives project replacement so an already paid response
 * can be retained. It is never portable and cannot grant new writing authority. */
export function migrateBookRepairWorkExecution(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS book_repair_work_requests (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL,
      binding TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(id,project_id),
      FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS book_repair_work_requests_by_job ON book_repair_work_requests(project_id,job_id,created_at,id);
    CREATE TABLE IF NOT EXISTS book_repair_work_deliveries (
      request_id TEXT PRIMARY KEY REFERENCES book_repair_work_requests(id), project_id TEXT NOT NULL,
      job_id TEXT NOT NULL, payload TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS book_repair_work_received_outputs (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE,
      binding TEXT NOT NULL, payload TEXT NOT NULL, payload_hash TEXT NOT NULL,
      code_points INTEGER NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS book_repair_work_request_authorities (
      request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL,
      token_hash TEXT NOT NULL, binding TEXT NOT NULL, created_at INTEGER NOT NULL,
      closed_at INTEGER
    ) STRICT;
  `);
}
