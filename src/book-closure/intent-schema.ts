/** Frozen bounded author-side context and raw-backed decisions. Neither is an
 * independent authorization to finish a book or revive an old request. */
export const BOOK_INTENT_TABLES = ['book_intent_scopes', 'book_intent_results'] as const;
export const BOOK_INTENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS book_intent_scopes (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL, task_id TEXT NOT NULL, step_id TEXT NOT NULL,
 ordinal INTEGER NOT NULL CHECK(ordinal>=0), scope_hash TEXT NOT NULL, context_hash TEXT NOT NULL,
 context TEXT NOT NULL CHECK(json_valid(context) AND json_type(context)='object' AND length(CAST(context AS BLOB))<=262144),
 created_at INTEGER NOT NULL CHECK(created_at>=0), UNIQUE(job_id,ordinal), UNIQUE(id,project_id),
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id),
 FOREIGN KEY(task_id,project_id) REFERENCES book_completion_tasks(id,project_id),
 FOREIGN KEY(step_id) REFERENCES book_completion_steps(id)
) STRICT;
CREATE TABLE IF NOT EXISTS book_intent_results (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL, scope_id TEXT NOT NULL UNIQUE,
 request_id TEXT NOT NULL UNIQUE, received_submission_id TEXT NOT NULL,
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=200000),
 hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0),
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id),
 FOREIGN KEY(scope_id,project_id) REFERENCES book_intent_scopes(id,project_id),
 FOREIGN KEY(request_id) REFERENCES model_requests(id),
 FOREIGN KEY(received_submission_id) REFERENCES received_model_submissions(id)
) STRICT;
CREATE INDEX IF NOT EXISTS book_intent_results_by_job ON book_intent_results(project_id,job_id,created_at,id);
`;
