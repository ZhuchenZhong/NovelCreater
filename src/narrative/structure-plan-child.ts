import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import type { ModelBudget } from '../core/model-usage.js';
import { hashNarrativeValue as hash } from './planning.js';
import { readStructurePlanAdoption } from './structure-plan-persistence.js';
import { structurePlanUsage } from './structure-plan-usage.js';

function fail(code: string): never { throw new DomainError(code, 'The structural writer retains its original planner, connection and total budget.'); }
function parent(db: DatabaseSync, projectId: string, jobId: string) {
  const row = db.prepare('SELECT task_id FROM structure_plan_adoptions WHERE project_id=? AND writer_job_id=?').get(projectId, jobId);
  if (!row) {
    const preparation = db.prepare(`SELECT p.payload FROM structure_revision_writers w JOIN structure_revision_preparations p
      ON p.id=w.preparation_id AND p.project_id=w.project_id WHERE w.project_id=? AND w.job_id=?`).get(projectId, jobId);
    if (preparation && JSON.parse(String(preparation.payload)).planningOrigin) fail('STRUCTURE_PLAN_HISTORY_MISSING');
    return null;
  }
  const adoption = readStructurePlanAdoption(db, projectId, String(row.task_id));
  if (!adoption || adoption.writerJobId !== jobId) fail('STRUCTURE_PLAN_HISTORY_MISSING');
  return adoption;
}
export function assertStructurePlanChild(db: DatabaseSync, projectId: string, jobId: string) {
  const adoption = parent(db, projectId, jobId); if (!adoption) return;
  const task = db.prepare('SELECT input_hash,status,generation FROM structure_plan_tasks WHERE project_id=? AND id=?').get(projectId, adoption.taskId);
  const writer = db.prepare('SELECT preparation_id,manifest_hash FROM structure_revision_writers WHERE project_id=? AND job_id=?').get(projectId, jobId);
  const generation = Number(db.prepare('SELECT generation FROM backup_project_state WHERE project_id=?').get(projectId)?.generation ?? 0);
  if (!task || task.input_hash !== adoption.inputHash || !writer || writer.preparation_id !== adoption.preparationId || writer.manifest_hash !== adoption.manifestHash)
    fail('STRUCTURE_PLAN_HISTORY_MISSING');
  if (Number(task.generation) !== generation) fail('STRUCTURE_PLAN_RESTORED');
  if (task.status !== 'writing') fail('STRUCTURE_PLAN_NOT_RUNNING');
}
export function assertStructurePlanConnection(db: DatabaseSync, projectId: string, jobId: string, connectionId: string) {
  const adoption = parent(db, projectId, jobId);
  if (adoption && adoption.input.connectionId !== connectionId) fail('STRUCTURE_PLAN_CONNECTION_FIXED');
}
export function assertStructurePlanBudget(db: DatabaseSync, projectId: string, jobId: string, budget: ModelBudget) {
  const adoption = parent(db, projectId, jobId);
  if (adoption && hash(adoption.input.budget) !== hash(budget)) fail('STRUCTURE_PLAN_BUDGET_FIXED');
}
export function assertStructurePlanRequest(db: DatabaseSync, projectId: string, jobId: string, connectionId: string) {
  const adoption = parent(db, projectId, jobId); if (!adoption) return;
  assertStructurePlanChild(db, projectId, jobId); assertStructurePlanConnection(db, projectId, jobId, connectionId);
  const usage = structurePlanUsage(db, projectId, adoption.taskId), budget = adoption.input.budget;
  if (usage.pendingRequests > 0) fail('STRUCTURE_PLAN_SETTLEMENT_PENDING');
  if (budget.unknownUsagePolicy === 'stop' && usage.unknownRequests > 0) fail('STRUCTURE_PLAN_USAGE_UNKNOWN');
  if (usage.totalRequests >= budget.maxRequests) fail('STRUCTURE_PLAN_REQUEST_LIMIT');
  if (budget.maxTotalTokens !== undefined && usage.knownInputTokens + usage.knownOutputTokens >= budget.maxTotalTokens) fail('STRUCTURE_PLAN_TOKEN_LIMIT');
}
