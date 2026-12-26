import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import type { BookAggregateReviewPersistence } from './aggregate-review-persistence.js';
import type { BookRepairWorkPersistence } from './repair-work-persistence.js';
import { inspectBookRepairPlanning } from './repair-planning-persistence.js';
import { compileBookRepairTargetDocument } from './repair-target-domain.js';
import { bookReviewBasisCurrent } from './task-source.js';
import type { BookReviewBasis } from './task-types.js';
import type { BookCompletionStep, BookRepairContext } from './completion-types.js';
import type { BookRepairTargetDocument, BookRepairTargetSource } from './repair-target-types.js';
import type { BookAggregateConcern } from './aggregate-review-types.js';
import type { ClosureIssueVersion } from './ledger-types.js';
import type { BookRepairTargetViewOwner, BookRepairTargetViewBinding, BookRepairTargetViewQuery, BookRepairTargetFieldQuery,
  BookRepairTargetViewSnapshot, BookRepairTargetSelection, BookRepairTargetDirectory, BookRepairTargetDetail,
  BookRepairTargetListItem, BookRepairTargetField, BookRepairTargetFieldPage, BookRepairTargetPlanningPage,
  BookRepairTargetRows, BookRepairTargetWorkPage } from './repair-target-view-types.js';

const parse = <T>(v: unknown): T => JSON.parse(String(v)) as T;
const PAGE_BYTES = 120000;
// A legal verify result alone may occupy 200 kB. Human inspection preserves
// that complete result; this does not change any model input/output budget.
const WORK_PAGE_BYTES = 262144;
function need(value: unknown, code = 'INVALID_REPAIR_TARGET_QUERY'): asserts value {
  if (!value) throw new DomainError(code, 'Repair details require the exact project, final result and target universe.');
}
function shape(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  need(value && typeof value === 'object' && !Array.isArray(value));
  need(required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => [...required, ...optional].includes(key)));
}
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f]/u.test(v);
function count(v: unknown, maximum = Number.MAX_SAFE_INTEGER): asserts v is number { need(Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= maximum); }
function binding(v: unknown): asserts v is BookRepairTargetViewBinding {
  shape(v, ['runId', 'finalResultId', 'targetSetHash']); need(id(v.runId) && id(v.finalResultId) && typeof v.targetSetHash === 'string' && /^[a-f0-9]{64}$/u.test(v.targetSetHash));
}
function query(v: BookRepairTargetViewQuery, required = false) {
  shape(v, required ? ['binding'] : [], ['offset', 'limit', ...(required ? [] : ['binding'])]);
  const offset = v.offset ?? 0, limit = v.limit ?? 20; count(offset); count(limit, 50); need(limit > 0);
  need(offset === 0 || v.binding !== undefined);
  if (v.binding !== undefined) binding(v.binding);
  return { offset, limit };
}
function bounded<T>(value: T, maximumBytes = PAGE_BYTES): T { need(Buffer.byteLength(JSON.stringify(value)) <= maximumBytes, 'BOOK_REPAIR_TARGET_PAGE_LIMIT'); return value; }
function page<T>(items: readonly T[], offset: number, limit: number, envelope: object, maximumBytes = PAGE_BYTES) {
  need(offset <= items.length); const selected: T[] = [];
  for (const item of items.slice(offset, offset + limit)) {
    if (Buffer.byteLength(JSON.stringify({ ...envelope, items: [...selected, item], nextOffset: Number.MAX_SAFE_INTEGER })) > maximumBytes) {
      need(selected.length > 0, 'BOOK_REPAIR_TARGET_PAGE_LIMIT'); break;
    }
    selected.push(item);
  }
  return { items: selected, nextOffset: offset + selected.length < items.length ? offset + selected.length : null };
}
function targetSource(document: BookRepairTargetDocument): BookRepairTargetSource {
  return document.identity.kind === 'issue'
    ? { kind: 'issue', issue: document.value as ClosureIssueVersion, ledgerHash: document.identity.ledgerHash, raw: document.raw,
      ...('visualRequirement' in document && document.visualRequirement ? { visualRequirement: document.visualRequirement } : {}) }
    : { kind: 'concern', scopeId: document.identity.scopeId, resultId: document.identity.resultId, requestId: document.identity.requestId,
      index: document.identity.index, concern: document.value as BookAggregateConcern, raw: document.raw };
}
type Source = ReturnType<BookAggregateReviewPersistence['repairSource']>;
type Planning = ReturnType<typeof inspectBookRepairPlanning>;
interface Context {
  source: Source | null; snapshot: BookRepairTargetViewSnapshot | null; selection: BookRepairTargetSelection;
  jobs: string[]; planning: Planning | null; reason: 'review-incomplete' | 'legacy-review' | null;
}

/** A read transaction reopens original authority. No method prepares or adopts
 * work, and displayed text is never added to an agent's reading receipts. */
export class BookRepairTargetViews {
  constructor(private readonly db: DatabaseSync, private readonly aggregate: BookAggregateReviewPersistence,
    private readonly work: BookRepairWorkPersistence) {}
  private context(projectId: string, owner: BookRepairTargetViewOwner, expected?: BookRepairTargetViewBinding): Context {
    need(this.db.isTransaction); need(id(projectId)); shape(owner, ['kind', 'id'], ['round']);
    need(id(owner.id) && ['review', 'completion'].includes(owner.kind));
    need(owner.kind === 'completion' || !Object.hasOwn(owner, 'round'));
    if (owner.kind === 'completion' && owner.round !== undefined) { count(owner.round, 100); need(owner.round > 0); }
    if (expected) binding(expected);
    let taskId: string | null = owner.kind === 'review' ? owner.id : null;
    const selection: BookRepairTargetSelection = { completionTaskId: owner.kind === 'completion' ? owner.id : null,
      round: null, availableRounds: [], sourceCurrent: false, activeRepair: false, manuscriptReview: 'not-started' };
    let selectedRepair: BookRepairContext | null = null;
    let jobs: string[] = [], steps: Array<{ ordinal: number; kind: string; childId: string; repair: BookRepairContext | null }> = [];
    if (owner.kind === 'completion') {
      need(this.db.prepare('SELECT 1 FROM book_completion_tasks WHERE project_id=? AND id=?').get(projectId, owner.id), 'BOOK_REPAIR_TARGET_NOT_FOUND');
      steps = this.db.prepare('SELECT * FROM book_completion_steps WHERE project_id=? AND task_id=? ORDER BY ordinal').all(projectId, owner.id)
        .map(row => ({ ordinal: Number(row.ordinal), kind: String(row.kind), childId: String(row.child_id), repair: parse<BookCompletionStep['payload']>(row.payload).repair }));
      selection.availableRounds = [...new Set(steps.flatMap(step => step.repair ? [step.repair.round] : []))].sort((a, b) => a - b);
      const round = owner.round ?? selection.availableRounds.at(-1), chosen = steps.findLast(step => step.repair?.round === round && round !== undefined);
      if (owner.round !== undefined) need(chosen, 'BOOK_REPAIR_TARGET_NOT_FOUND');
      if (chosen?.repair) {
        selectedRepair = chosen.repair;
        selection.round = chosen.repair.round; taskId = chosen.repair.source.taskId;
        jobs = steps.filter(step => step.kind === 'write' && step.repair?.round === selection.round
          && step.repair.source.runId === chosen.repair!.source.runId).map(step => step.childId);
        selection.activeRepair = steps.at(-1)?.kind === 'write' && jobs.includes(steps.at(-1)!.childId);
        const after = steps.find(step => step.kind === 'review' && step.ordinal > chosen.ordinal);
        if (after) {
          selection.manuscriptReview = 'in-progress';
          const next = this.db.prepare('SELECT id FROM book_review_closure_runs WHERE project_id=? AND task_id=?').get(projectId, after.childId);
          if (next) {
            const progress = this.aggregate.progress(projectId, String(next.id));
            if (progress.finalResultId) selection.manuscriptReview = progress.gateAllowed === true ? 'complete' : 'needs-work';
          }
        }
      } else taskId = steps.findLast(step => step.kind === 'review')?.childId ?? null;
    }
    const empty: Context = { source: null, snapshot: null, selection, jobs, planning: null, reason: 'review-incomplete' };
    if (!taskId) { need(!expected, 'BOOK_REPAIR_TARGET_CHANGED'); return empty; }
    const task = this.db.prepare('SELECT basis FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, taskId);
    need(task, 'BOOK_REPAIR_TARGET_NOT_FOUND');
    const row = this.db.prepare('SELECT id FROM book_review_closure_runs WHERE project_id=? AND task_id=?').get(projectId, taskId);
    if (!row) { need(!expected, 'BOOK_REPAIR_TARGET_CHANGED'); return empty; }
    let source: Source;
    try { source = this.aggregate.repairSource(projectId, String(row.id)); }
    catch (error) { if (!(error instanceof DomainError) || error.code !== 'BOOK_COMPLETION_REVIEW_INCOMPLETE') throw error; need(!expected, 'BOOK_REPAIR_TARGET_CHANGED'); return empty; }
    selection.sourceCurrent = bookReviewBasisCurrent(this.db, parse<BookReviewBasis>(task.basis));
    if (selectedRepair) need(selectedRepair.source.runId === source.run.id && selectedRepair.source.resultId === source.result.id
      && selectedRepair.source.resultHash === source.result.hash, 'BOOK_REPAIR_TARGET_CHANGED');
    if (!source.targets) { need(!expected, 'BOOK_REPAIR_TARGET_CHANGED'); return { ...empty, source, reason: 'legacy-review' }; }
    const snapshot: BookRepairTargetViewSnapshot = { projectId, taskId, runId: source.run.id,
      finalResultId: source.result.id, finalResultHash: source.result.hash, targetSetHash: source.targets.commitment.hash };
    if (selectedRepair) need(selectedRepair.version !== 'book-completion-repair-v1'
      && selectedRepair.targets.hash === snapshot.targetSetHash, 'BOOK_REPAIR_TARGET_CHANGED');
    if (expected) need(expected.runId === snapshot.runId && expected.finalResultId === snapshot.finalResultId && expected.targetSetHash === snapshot.targetSetHash, 'BOOK_REPAIR_TARGET_CHANGED');
    if (owner.kind === 'review') {
      jobs = this.db.prepare("SELECT child_id FROM book_completion_steps WHERE project_id=? AND kind='write' AND json_extract(payload,'$.repair.source.runId')=? AND json_extract(payload,'$.repair.source.resultId')=? AND json_extract(payload,'$.repair.targets.hash')=? ORDER BY ordinal")
        .all(projectId, snapshot.runId, snapshot.finalResultId, snapshot.targetSetHash).map(item => String(item.child_id));
    }
    return { source, snapshot, selection, jobs, planning: inspectBookRepairPlanning(this.db, source.run, source), reason: null };
  }
  private selected(ctx: Context, targetIndex: number) {
    count(targetIndex); const document = ctx.source?.targets?.targets[targetIndex];
    need(ctx.snapshot && document, 'BOOK_REPAIR_TARGET_NOT_FOUND');
    const original = compileBookRepairTargetDocument(ctx.source!.targets!.commitment.basis, targetSource(document));
    return { document, original };
  }
  private planning(ctx: Context, targetIndex: number, pageCount: number): BookRepairTargetPlanningPage[] {
    if (ctx.planning!.structure) {
      const identity = ctx.source!.targets!.targets[targetIndex]!.identity, verificationId = hashNarrativeValue(identity);
      return ctx.planning!.works.flatMap(item => {
        const scope = item.input.scope;
        if (scope.version !== 'book-repair-planning-scope-v2' || !(scope.targetIndex === targetIndex
          || scope.page?.id === `target:${targetIndex}` || scope.verificationId === verificationId)) return [];
        const raw = item.result?.submission;
        need(!raw || raw.version === 'book-repair-planning-v2');
        const submission = raw as import('./structure-repair-planning-types.js').BookStructureRepairPlanningSubmission | undefined;
        return [{ pageIndex: 0, status: !submission ? 'pending' as const : submission.action === 'unavailable'
          || submission.action === 'verify' && !submission.supported ? 'unavailable' as const : 'assessed' as const,
        scopeId: item.input.scopeId, resultId: item.result?.id ?? null, summary: submission?.summary ?? null, actions: [],
        structure: { phase: scope.verificationId === verificationId ? 'deletion-verification' as const
          : submission?.action === 'assign-target' ? 'assignment' as const : 'read' as const,
        outputs: submission?.action === 'assign-target' ? structuredClone(submission.outputs) : [],
        deletedSourceIds: submission?.action === 'assign-target' ? [...submission.deletedSourceIds] : [],
        supported: submission?.action === 'verify' ? submission.supported : null } }];
      }).map((item, pageIndex) => ({ ...item, pageIndex }));
    }
    const works = new Map(ctx.planning!.works.flatMap(item => item.input.scope.version === 'book-repair-planning-scope-v1'
      && item.input.scope.targetIndex === targetIndex ? [[item.input.scope.document.page.index, item] as const] : []));
    return Array.from({ length: pageCount }, (_, pageIndex) => {
      const item = works.get(pageIndex), raw = item?.result?.submission; need(!raw || raw.version === 'book-repair-planning-v1');
      const submission = raw as import('./repair-planning-types.js').BookRepairPlanningSubmissionV1 | undefined;
      return { pageIndex, status: submission?.status ?? (item ? 'pending' : 'not-started'),
        scopeId: item?.input.scopeId ?? null, resultId: item?.result?.id ?? null, summary: submission?.summary ?? null,
        actions: structuredClone(submission?.actions ?? []) };
    });
  }
  private item(ctx: Context, targetIndex: number): BookRepairTargetListItem {
    const { document, original } = this.selected(ctx, targetIndex), rows = this.planning(ctx, targetIndex, original.manifest.pageCount);
    const plan = ctx.planning!.plans.find(item => item.targetIndex === targetIndex), adopted = rows.filter(item => item.resultId).length;
    const structural = ctx.planning!.structure, disposition = structural?.targets.find(item => item.targetIndex === targetIndex);
    const displayedDisposition = disposition ?? (structural?.pendingTarget?.targetIndex === targetIndex ? structural.pendingTarget : null);
    const deletionVerified = !!disposition && (disposition.deletedSourceIds.length === 0
      || structural!.verifications.some(item => item.verificationId === hashNarrativeValue(disposition.targetIdentity)));
    return { targetIndex, identity: structuredClone(document.identity), kind: document.identity.kind, title: document.value.title,
      excerpt: [...('question' in document.value ? document.value.question : document.value.detail)].slice(0, 240).join(''),
      planning: { status: rows.some(item => item.status === 'unavailable') ? 'unavailable' : plan?.status === 'assessed' || disposition && deletionVerified ? 'assessed' : adopted || rows.some(item => item.status === 'pending') ? 'partial' : 'not-started',
        pageCount: rows.length, adoptedPages: adopted, actions: (plan?.actions ?? []).map(({ startChapter, endChapter }) => ({ startChapter, endChapter })),
        ...(structural ? { structure: { outputChapters: displayedDisposition?.outputs.map(item => item.chapter) ?? [],
          deletedSourceCount: displayedDisposition?.deletedSourceIds.length ?? 0, deletionVerified } } : {}) } };
  }
  list(projectId: string, owner: BookRepairTargetViewOwner, input: BookRepairTargetViewQuery = {}): BookRepairTargetDirectory {
    const { offset, limit } = query(input), ctx = this.context(projectId, owner, input.binding);
    const commitment = ctx.source?.targets?.commitment;
    const envelope = { supported: !!commitment, reason: ctx.reason, snapshot: ctx.snapshot, selection: ctx.selection,
      total: commitment?.count ?? 0, issueCount: commitment?.issueCount ?? 0, concernCount: commitment?.concernCount ?? 0 };
    need(offset <= envelope.total);
    const items = Array.from({ length: Math.min(limit, envelope.total - offset) }, (_, index) => this.item(ctx, offset + index));
    const selected = page(items, 0, limit, envelope);
    return bounded({ ...envelope, items: selected.items, nextOffset: offset + selected.items.length < envelope.total ? offset + selected.items.length : null });
  }
  private fields(projectId: string, document: BookRepairTargetDocument): Array<BookRepairTargetField & { text: string }> {
    const value = document.value, result: Array<BookRepairTargetField & { text: string }> = [];
    const add = (field: string, label: string, text: string, evidence?: BookRepairTargetField['evidence']) => result.push({ field, label, text, totalCodePoints: [...text].length, ...(evidence ? { evidence } : {}) });
    const labels: Record<string, string> = { title: '标题', question: '完整问题', detail: '完整意见', rationale: '原有判断依据', origin: '来源类别', mandatory: '必须回应', disposition: '议题状态', inventoryItemIds: '关联来源', repair: '建议处理方式',
      issueId: '议题标识', version: '议题版本', previousHash: '上一版本记录', roundRevision: '登记轮次', supersededBy: '替代议题', hash: '内容记录标识' };
    for (const [field, label] of Object.entries(labels)) if (field in value) {
      const text = (value as unknown as Record<string, unknown>)[field]; add(field, label, typeof text === 'string' ? text : JSON.stringify(text));
    }
    value.evidence.forEach((item, index) => {
      const chapter = this.db.prepare('SELECT chapter FROM chapter_versions WHERE project_id=? AND candidate_id=?').get(projectId, item.sourceId);
      const evidence = { sourceId: item.sourceId, sourceHash: item.textHash, start: item.start, end: item.end, chapter: chapter ? Number(chapter.chapter) : null };
      add(`evidence.${index}.quote`, `引文 ${index + 1}`, item.quote, evidence);
      const { quote: _quote, ...metadata } = item; add(`evidence.${index}.source`, `引文 ${index + 1} 的来源记录`, JSON.stringify(metadata, null, 2), evidence);
    });
    return result;
  }
  detail(projectId: string, owner: BookRepairTargetViewOwner, targetIndex: number, expected: BookRepairTargetViewBinding): BookRepairTargetDetail {
    binding(expected); const ctx = this.context(projectId, owner, expected), { document, original } = this.selected(ctx, targetIndex);
    return bounded({ snapshot: ctx.snapshot!, selection: ctx.selection, target: this.item(ctx, targetIndex),
      fields: this.fields(projectId, document).map(({ text: _text, ...field }) => field), documentPageCount: original.manifest.pageCount });
  }
  field(projectId: string, owner: BookRepairTargetViewOwner, targetIndex: number, input: BookRepairTargetFieldQuery): BookRepairTargetFieldPage {
    shape(input, ['binding', 'field'], ['offset', 'limit']); binding(input.binding); need(id(input.field));
    const offset = input.offset ?? 0, limit = input.limit ?? 4000; count(offset); count(limit, 8000); need(limit > 0);
    const ctx = this.context(projectId, owner, input.binding), { document } = this.selected(ctx, targetIndex);
    const field = this.fields(projectId, document).find(item => item.field === input.field); need(field, 'BOOK_REPAIR_TARGET_NOT_FOUND');
    const points = [...field.text]; need(offset <= points.length); const end = Math.min(points.length, offset + limit);
    return bounded({ snapshot: ctx.snapshot!, targetIndex, field: field.field, label: field.label, offset,
      nextOffset: end < points.length ? end : null, totalCodePoints: points.length, text: points.slice(offset, end).join('') });
  }
  plans(projectId: string, owner: BookRepairTargetViewOwner, targetIndex: number, input: BookRepairTargetViewQuery & { binding: BookRepairTargetViewBinding }): BookRepairTargetRows<BookRepairTargetPlanningPage> {
    const { offset, limit } = query(input, true), ctx = this.context(projectId, owner, input.binding), { original } = this.selected(ctx, targetIndex);
    const items = this.planning(ctx, targetIndex, original.manifest.pageCount), envelope = { snapshot: ctx.snapshot!, selection: ctx.selection, targetIndex, total: items.length };
    return bounded({ ...envelope, ...page(items, offset, limit, envelope) });
  }
  works(projectId: string, owner: BookRepairTargetViewOwner, targetIndex: number, input: BookRepairTargetViewQuery & { binding: BookRepairTargetViewBinding }): BookRepairTargetRows<BookRepairTargetWorkPage> {
    const { offset, limit } = query(input, true), ctx = this.context(projectId, owner, input.binding); this.selected(ctx, targetIndex);
    const items: BookRepairTargetWorkPage[] = [];
    for (const jobId of ctx.jobs) {
      const job = this.db.prepare('SELECT status,candidate_id FROM jobs WHERE project_id=? AND id=?').get(projectId, jobId); need(job, 'BOOK_REPAIR_TARGET_NOT_FOUND');
      const passes = this.db.prepare('SELECT id FROM book_repair_work_passes WHERE project_id=? AND job_id=? ORDER BY chapter,revision_pass,stage,attempt').all(projectId, jobId);
      for (const pass of passes) {
        const value = this.work.inspectTarget(projectId, String(pass.id), targetIndex);
        need(value.parent.runId === ctx.snapshot!.runId && value.parent.finalResultId === ctx.snapshot!.finalResultId && value.parent.targetSetHash === ctx.snapshot!.targetSetHash, 'BOOK_REPAIR_TARGET_CHANGED');
        const candidateId = value.candidateId, isCurrentCandidate = candidateId !== null && candidateId === job.candidate_id;
        let candidateRole: BookRepairTargetWorkPage['candidateRole'] = candidateId === null ? 'draft' : isCurrentCandidate ? 'current-candidate' : 'historical';
        if (candidateId && this.db.prepare('SELECT 1 FROM accepted WHERE project_id=? AND candidate_id=?').get(projectId, candidateId)) candidateRole = 'published';
        else if (candidateId && this.db.prepare("SELECT 1 FROM revision_staged s JOIN revision_jobs r ON r.job_id=s.job_id AND r.project_id=s.project_id WHERE s.project_id=? AND s.job_id=? AND s.candidate_id=? AND r.status='staging'").get(projectId, jobId, candidateId)) candidateRole = 'staged';
        for (const item of value.pages) items.push({ ...item, jobId, jobStatus: String(job.status), chapter: value.chapter, revisionPass: value.revisionPass,
          passId: value.passId, stage: value.stage, attempt: value.attempt, isCurrentAttempt: value.isCurrentAttempt,
          candidateId, textHash: value.textHash, isCurrentCandidate, candidateRole,
          passComplete: value.passComplete, requiredPages: value.requiredPages, adoptedPages: value.adoptedPages });
      }
    }
    const envelope = { snapshot: ctx.snapshot!, selection: ctx.selection, targetIndex, total: items.length };
    return bounded({ ...envelope, ...page(items, offset, limit, envelope, WORK_PAGE_BYTES) }, WORK_PAGE_BYTES);
  }
}
