/** An independent ledger may lack novel ownership tables. Planner bills still
 * identify their task; writer attribution requires the retained adoption. */
export function structurePlanBillingPredicate(hasAdoptions: boolean): string {
  const planner = "(json_extract(snapshot,'$.version')='billing-request-v11' AND json_extract(snapshot,'$.subject.kind')='structure-plan' AND json_extract(snapshot,'$.subject.taskId')=?)";
  return hasAdoptions ? `(${planner} OR (json_extract(snapshot,'$.version') IN ('billing-request-v1','billing-request-v7','billing-request-v8') AND EXISTS (
    SELECT 1 FROM structure_plan_adoptions a WHERE a.project_id=billing_requests.project_id AND a.task_id=?
      AND a.writer_job_id=json_extract(billing_requests.snapshot,'$.jobId'))))` : planner;
}
