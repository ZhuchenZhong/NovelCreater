import type { DatabaseSync } from 'node:sqlite';
export const BOOK_REVIEW_EXECUTION_TABLES = ['book_review_runtime', 'book_review_requests', 'book_review_deliveries', 'book_review_received_outputs', 'book_review_assessments'] as const;

/** Received terminal outputs and local authorities intentionally have no FK to
 * restorable novel/task rows. A paid late reply survives replacement. */
export function migrateBookReviewExecution(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS book_review_runtime (
      task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, policy TEXT NOT NULL,
      policy_hash TEXT NOT NULL, connection_id TEXT, created_at INTEGER NOT NULL,
      FOREIGN KEY(task_id,project_id) REFERENCES book_review_tasks(id,project_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS book_review_requests (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
      binding TEXT NOT NULL, created_at INTEGER NOT NULL, outcome TEXT, finished_at INTEGER,
      UNIQUE(id,project_id),
      FOREIGN KEY(task_id,project_id) REFERENCES book_review_tasks(id,project_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS book_review_requests_by_task ON book_review_requests(project_id,task_id,created_at,id);
    CREATE TABLE IF NOT EXISTS book_review_deliveries (
      request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
      payload TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL,
      FOREIGN KEY(request_id,project_id) REFERENCES book_review_requests(id,project_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS book_review_received_outputs (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE,
      binding TEXT NOT NULL, payload TEXT NOT NULL, payload_hash TEXT NOT NULL,
      code_points INTEGER NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS book_review_assessments (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
      request_id TEXT NOT NULL UNIQUE, unit_id TEXT NOT NULL, unit_hash TEXT NOT NULL,
      payload TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL,
      FOREIGN KEY(request_id,project_id) REFERENCES book_review_requests(id,project_id),
      FOREIGN KEY(task_id,unit_id) REFERENCES book_review_units(task_id,unit_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS book_review_assessments_by_task ON book_review_assessments(project_id,task_id,created_at,id);
    CREATE TABLE IF NOT EXISTS book_review_request_authorities (
      request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
      token_hash TEXT NOT NULL, binding TEXT NOT NULL, created_at INTEGER NOT NULL,
      outcome TEXT, finished_at INTEGER, closed_at INTEGER
    ) STRICT;
  `);
}
