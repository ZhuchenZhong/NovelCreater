import type { DatabaseSync } from 'node:sqlite';

export const BOOK_READER_TABLES = ['book_reader_scopes', 'book_reader_results'] as const;

/** Portable reader work. Execution authority remains in the request authority ledger. */
export const BOOK_READER_SCHEMA = `
CREATE TABLE IF NOT EXISTS book_reader_scopes (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, unit_id TEXT NOT NULL,
 ordinal INTEGER NOT NULL, payload TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(id,project_id), UNIQUE(task_id,unit_id,ordinal),
 FOREIGN KEY(task_id,project_id) REFERENCES book_review_tasks(id,project_id),
 FOREIGN KEY(task_id,unit_id) REFERENCES book_review_units(task_id,unit_id)
) STRICT;
CREATE TABLE IF NOT EXISTS book_reader_results (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, unit_id TEXT NOT NULL,
 scope_id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL UNIQUE,
 payload TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL,
 FOREIGN KEY(scope_id,project_id) REFERENCES book_reader_scopes(id,project_id),
 FOREIGN KEY(request_id,project_id) REFERENCES book_review_requests(id,project_id),
 FOREIGN KEY(task_id,project_id) REFERENCES book_review_tasks(id,project_id),
 FOREIGN KEY(task_id,unit_id) REFERENCES book_review_units(task_id,unit_id)
) STRICT;
CREATE INDEX IF NOT EXISTS book_reader_results_by_unit ON book_reader_results(project_id,task_id,unit_id,created_at,id);
`;

export function migrateBookReader(db: DatabaseSync): void { db.exec(BOOK_READER_SCHEMA); }
