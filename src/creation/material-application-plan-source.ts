import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { closureIntentFromInventory, restoreClosureInventory } from '../book-closure/inventory-fragments.js';
import type { ClosureInventoryItem, ClosureStoredInventory } from '../book-closure/inventory-types.js';
import type { BookReadingIdentity, BookReadingManifest } from '../book-closure/reading-types.js';
import type { BookReviewBasis, BookReviewUnit } from '../book-closure/task-types.js';
import { bookReviewSynthesisRunRow, loadBookReviewClosureLedger } from '../book-closure/synthesis-persistence.js';
import { bookSourceReviewAuthority } from '../book-closure/source-review-persistence.js';
import { bookRepairIssueTargets, bookRepairTargetBasis } from '../book-closure/repair-target-persistence.js';
import { compileBookRepairTargetUniverse } from '../book-closure/repair-target-domain.js';
import type { CompiledBookRepairTargetUniverse } from '../book-closure/repair-target-types.js';
import { loadMaterialApplicationSource } from './material-application-persistence.js';
import { replayMaterialImpactEvidence } from './material-impact-evidence.js';
import type { MaterialImpactEvidence } from './material-impact-evidence.js';
import { reopenMaterialImpactApplication } from './material-impact-source.js';
import { reopenEmptyMaterialUpdateApplication } from './material-update-application.js';
import type { MaterialUpdateApplicationInput } from './material-update-application.js';

/** Complete host-side originals. Prompt construction must select bounded pages;
 * this return value is not a model-read receipt, an editable plan or activation. */
export interface MaterialApplicationPlanningSource {
  application: MaterialUpdateApplicationInput;
  evidence: MaterialImpactEvidence;
  /** Null only for the explicit no-manuscript branch, never a fabricated run. */
  targets: CompiledBookRepairTargetUniverse | null;
}

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
function need(value: unknown, code = 'MATERIAL_APPLICATION_PLAN_SOURCE_CHANGED'): asserts value {
  if (!value) throw new DomainError(code, 'Planning sources require the exact sealed impact evidence and all original application and review history.');
}

/** Read only, within one caller-owned snapshot. Historical replay deliberately
 * does not require the parent to be ready, the owner to be running, or today's
 * official heads to match. A later executor must separately check live rights. */
export function reopenMaterialApplicationPlanningSource(db: DatabaseSync, projectId: string,
  applicationId: string): MaterialApplicationPlanningSource {
  need(db.isTransaction, 'MATERIAL_APPLICATION_TRANSACTION_REQUIRED');
  const row = db.prepare('SELECT * FROM material_application_evidence WHERE project_id=? AND application_id=?')
    .get(projectId, applicationId);
  need(row, 'MATERIAL_APPLICATION_IMPACT_NOT_SEALED');
  const evidence = parse<MaterialImpactEvidence>(row.payload);
  need(evidence && typeof evidence === 'object' && !Array.isArray(evidence)
    && evidence.projectId === projectId && evidence.applicationId === applicationId && evidence.hash === row.hash
    && Number.isSafeInteger(row.created_at) && Number(row.created_at) >= 0
    && Buffer.byteLength(String(row.payload)) <= 65536);
  // Full task events, requests, delivery, raw, accounting, source registration
  // and issue replay precede every read below. Nothing supplied by a caller is
  // treated as an already-verified target set or current source snapshot.
  replayMaterialImpactEvidence(db, evidence);
  const source = loadMaterialApplicationSource(db, projectId, applicationId);
  if (evidence.kind === 'no-manuscript') {
    const application = reopenEmptyMaterialUpdateApplication(db, projectId, source);
    need(application.hash === evidence.applicationHash);
    return { application, evidence, targets: null };
  }

  const child = db.prepare('SELECT basis FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, evidence.childId);
  need(child);
  const basis = parse<BookReviewBasis>(child.basis);
  need(basis.version === 'book-review-basis-v3' && basis.basisHash === evidence.basisHash
    && basis.materialImpact.applicationId === applicationId && basis.materialImpact.applicationHash === evidence.applicationHash);
  const chapters = db.prepare('SELECT payload FROM book_review_sources WHERE project_id=? AND task_id=? ORDER BY ordinal')
    .all(projectId, evidence.childId).map(value => parse<BookReadingIdentity>(value.payload));
  const units = db.prepare("SELECT payload FROM book_review_units WHERE project_id=? AND task_id=? AND kind='prose' ORDER BY ordinal")
    .all(projectId, evidence.childId).map(value => parse<BookReviewUnit>(value.payload).prose!);
  const reading: BookReadingManifest = { ...basis.reading, chapters, units };
  const items = db.prepare('SELECT payload FROM book_review_inventory WHERE project_id=? AND task_id=? ORDER BY ordinal')
    .all(projectId, evidence.childId).map(value => parse<ClosureInventoryItem>(value.payload));
  const intent = closureIntentFromInventory(restoreClosureInventory({ ...basis.inventory, items } as ClosureStoredInventory));
  const application = reopenMaterialImpactApplication(db, basis, reading, intent);
  need(application.hash === source.applicationHash && application.hash === evidence.applicationHash);

  // The exact run was replayed above in this same transaction. Reopen its full
  // ledger and originals, rather than doing a second whole-task replay or
  // inventing targets from the compact commitment or a summary.
  const runRecord = db.prepare('SELECT * FROM book_review_closure_runs WHERE project_id=? AND task_id=? AND id=?')
    .get(projectId, evidence.childId, evidence.runId);
  need(runRecord);
  const run = bookReviewSynthesisRunRow(runRecord), ledger = loadBookReviewClosureLedger(db, run);
  need(run.basisHash === evidence.basisHash && ledger.hash === evidence.ledgerHash && ledger.revision === evidence.ledgerRevision);
  const heads = [...new Map(ledger.issues.map(issue => [issue.issueId, issue])).values()];
  const authority = bookSourceReviewAuthority(db, run, ledger);
  const targets = compileBookRepairTargetUniverse(bookRepairTargetBasis(run), bookRepairIssueTargets(db, run, heads, authority));
  need(same(targets.commitment, evidence.targetUniverse));
  return { application, evidence, targets };
}
