import type { DatabaseSync } from 'node:sqlite';

/** Dependency order for portable backup insertion; reverse for deletion. */
export const BOOK_REVIEW_SYNTHESIS_TABLES = ['book_review_closure_runs', 'book_review_work_scopes',
  'book_review_work_results', 'book_review_ledger_rounds', 'book_review_issue_versions', 'book_review_source_decisions'] as const;

const object = (column: string, bytes: number) => `CHECK(json_valid(${column}) AND json_type(${column})='object' AND length(CAST(${column} AS BLOB))<=${bytes})`;

export function migrateBookReviewSynthesis(db: DatabaseSync): void {
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS book_review_request_ownership ON book_review_requests(id,project_id,task_id);
    CREATE TABLE IF NOT EXISTS book_review_closure_runs (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE,
      basis_hash TEXT NOT NULL, recipe TEXT NOT NULL, leaf_set_hash TEXT NOT NULL,
      leaf_count INTEGER NOT NULL CHECK(leaf_count>=0), finding_count INTEGER NOT NULL CHECK(finding_count>=0),
      physical_inventory_hash TEXT NOT NULL, logical_inventory_hash TEXT NOT NULL, source_manifest_hash TEXT NOT NULL,
      ledger_revision INTEGER NOT NULL CHECK(ledger_revision>=0), ledger_hash TEXT NOT NULL,
      imported_leaf_count INTEGER NOT NULL CHECK(imported_leaf_count>=0 AND imported_leaf_count<=leaf_count),
      created_at INTEGER NOT NULL CHECK(created_at>=0), UNIQUE(id,project_id,task_id),
      FOREIGN KEY(task_id,project_id) REFERENCES book_review_tasks(id,project_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS book_review_work_scopes (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK(ordinal>=0),
      stage TEXT NOT NULL CHECK(stage IN ('host-import','synthesis','issue-review','final-review')),
      purpose TEXT NOT NULL CHECK(length(purpose) BETWEEN 1 AND 128),
      payload TEXT NOT NULL ${object('payload', 262144)}, hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0),
      UNIQUE(run_id,ordinal), UNIQUE(id,run_id,project_id,task_id),
      FOREIGN KEY(run_id,project_id,task_id) REFERENCES book_review_closure_runs(id,project_id,task_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS book_review_work_results (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL,
      scope_id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL UNIQUE,
      payload TEXT NOT NULL ${object('payload', 262144)}, hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0),
      UNIQUE(scope_id,run_id,project_id,task_id,request_id),
      FOREIGN KEY(scope_id,run_id,project_id,task_id) REFERENCES book_review_work_scopes(id,run_id,project_id,task_id),
      FOREIGN KEY(request_id,project_id,task_id) REFERENCES book_review_requests(id,project_id,task_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS book_review_ledger_rounds (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision>=1), kind TEXT NOT NULL CHECK(kind IN ('host-import','model')),
      scope_id TEXT NOT NULL UNIQUE, request_id TEXT,
      input_ledger_hash TEXT NOT NULL, output_ledger_hash TEXT NOT NULL,
      payload TEXT NOT NULL ${object('payload', 262144)}, receipt TEXT NOT NULL ${object('receipt', 64000)},
      provenance TEXT NOT NULL ${object('provenance', 16000)}, created_at INTEGER NOT NULL CHECK(created_at>=0),
      CHECK((kind='host-import' AND request_id IS NULL) OR (kind='model' AND request_id IS NOT NULL)),
      UNIQUE(run_id,revision), UNIQUE(id,run_id,project_id,task_id,revision),
      FOREIGN KEY(scope_id,run_id,project_id,task_id) REFERENCES book_review_work_scopes(id,run_id,project_id,task_id),
      FOREIGN KEY(scope_id,run_id,project_id,task_id,request_id) REFERENCES book_review_work_results(scope_id,run_id,project_id,task_id,request_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS book_review_issue_versions (
      project_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL, issue_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK(version>=1), round_id TEXT NOT NULL, round_revision INTEGER NOT NULL CHECK(round_revision>=1),
      payload TEXT NOT NULL ${object('payload', 262144)}, hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0),
      PRIMARY KEY(run_id,issue_id,version),
      FOREIGN KEY(round_id,run_id,project_id,task_id,round_revision) REFERENCES book_review_ledger_rounds(id,run_id,project_id,task_id,revision)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS book_review_issue_round ON book_review_issue_versions(run_id,round_revision,issue_id,version);
    CREATE TABLE IF NOT EXISTS book_review_source_decisions (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL,
      item_id TEXT NOT NULL, content_hash TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>=1),
      scope_id TEXT NOT NULL, request_id TEXT NOT NULL,
      payload TEXT NOT NULL ${object('payload', 262144)}, hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0),
      UNIQUE(run_id,item_id,version),
      FOREIGN KEY(scope_id,run_id,project_id,task_id,request_id) REFERENCES book_review_work_results(scope_id,run_id,project_id,task_id,request_id)
    ) STRICT;
  `);
}
