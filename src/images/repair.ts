import { DomainError } from '../core/domain.js';
import { imageTaskFail, imageTaskHash, validateImageRepairContext } from './domain.js';
import type { ImageAttempt, ImageRepairContext, ImageTask, ImageTaskContext, ImageTaskHistory, ImageTaskProgress,
  ReceivedImageOutput, StoredImageBrief, StoredImageReview } from './types.js';

export interface ImageTaskRepairState {
  revision: number; brief: StoredImageBrief | null; output: ReceivedImageOutput | null; review: StoredImageReview | null;
  repair: ImageRepairContext | null; next: ImageTaskProgress['next']; reason: string | null;
}
const equal = (a: unknown, b: unknown): boolean => imageTaskHash(a) === imageTaskHash(b);
function invalid(): never { return imageTaskFail('IMAGE_REPAIR_CHAIN_INVALID'); }

export function makeImageRepairContext(previousBrief: StoredImageBrief, output: ReceivedImageOutput,
  review: StoredImageReview, revision: number, context?: ImageTaskContext): ImageRepairContext {
  const value: ImageRepairContext = { version: 'image-repair-v1', revision, previousBrief,
    output: { id: output.id, requestId: output.requestId, artifactHash: output.artifactHash, view: output.artifact.view }, review };
  validateImageRepairContext(value, context);
  if (output.projectId !== previousBrief.projectId || output.briefId !== previousBrief.id || output.briefHash !== previousBrief.hash
    || !equal(output.brief, previousBrief.payload)) invalid();
  return value;
}

/** Reconstruct semantic rounds from exact predecessor identities. Timestamps are
 * for display only. Accounting checks are disabled only for archive validation
 * and live request admission, whose caller must verify its execution authority. */
export function imageTaskRepairState(task: ImageTask, history: ImageTaskHistory,
  options: { checkAccounting?: boolean } = {}): ImageTaskRepairState {
  let state: ImageTaskRepairState = { revision: 0, brief: null, output: null, review: null, repair: null, next: 'brief', reason: null };
  const stop = (reason: string): ImageTaskRepairState => ({ ...state, next: 'stopped', reason });
  const modern = Object.hasOwn(task.policy, 'maxRevisions');
  const checkAccounting = options.checkAccounting !== false;
  try {
    const attempts = new Map(history.attempts.map(value => [value.requestId, value]));
    const briefs = new Map(history.briefs.map(value => [value.id, value]));
    const outputs = new Map(history.outputs.map(value => [value.id, value]));
    const reviews = new Map(history.reviews.map(value => [value.id, value]));
    if (attempts.size !== history.attempts.length || briefs.size !== history.briefs.length
      || outputs.size !== history.outputs.length || reviews.size !== history.reviews.length) invalid();
    if (modern) {
      const max = task.policy.maxRevisions!;
      const roots: StoredImageBrief[] = [], children = new Map<string, StoredImageBrief[]>();
      for (const brief of history.briefs) {
        const attempt = attempts.get(brief.requestId);
        if (!attempt || attempt.stage !== 'brief' || attempt.outcome?.status !== 'succeeded'
          || attempt.snapshot.version !== 'image-request-binding-v2' || brief.projectId !== task.projectId || brief.taskId !== task.id) invalid();
        const repair = attempt.snapshot.repair;
        if (repair === null) roots.push(brief);
        else {
          const siblings = children.get(repair.previousBrief.id) ?? [];
          siblings.push(brief); children.set(repair.previousBrief.id, siblings);
        }
      }
      if (roots.length > 1 || history.briefs.length > max + 1 || history.briefs.length > 0 && roots.length !== 1) invalid();
      const revisions = new Map<string, number>();
      let cursor = roots[0], revision = 0;
      while (cursor) {
        if (revisions.has(cursor.id)) invalid();
        revisions.set(cursor.id, revision);
        state = { ...state, brief: cursor, revision };
        const next = children.get(cursor.id) ?? [];
        if (next.length > 1) invalid();
        cursor = next[0]; revision++;
      }
      if (revisions.size !== briefs.size) invalid();
      for (const attempt of history.attempts) {
        const binding = attempt.snapshot;
        if (attempt.projectId !== task.projectId || attempt.taskId !== task.id || binding.version !== 'image-request-binding-v2'
          || binding.stage !== attempt.stage || binding.contextHash !== task.contextHash || binding.targetKey !== task.targetKey
          || !equal(binding.target, task.target)) invalid();
        const repair = binding.repair;
        if (repair !== null) {
          validateImageRepairContext(repair, task.context);
          const previous = briefs.get(repair.previousBrief.id), output = outputs.get(repair.output.id), review = reviews.get(repair.review.id);
          if (!previous || !output || !review || repair.revision > max || revisions.get(previous.id) !== repair.revision - 1
            || !equal(repair, makeImageRepairContext(previous, output, review, repair.revision, task.context))) invalid();
          const generation = attempts.get(output.requestId), examination = attempts.get(review.requestId);
          if (!generation || generation.stage !== 'generate' || generation.briefId !== previous.id
            || !generation.outcome || !examination || examination.stage !== 'review'
            || examination.outputId !== output.id || examination.outcome?.status !== 'succeeded') invalid();
        }
        if (attempt.stage === 'brief') {
          if (binding.brief !== null || binding.outputId !== null || attempt.briefId !== null || attempt.outputId !== null) invalid();
          const saved = history.briefs.find(brief => brief.requestId === attempt.requestId);
          if (saved && revisions.get(saved.id) !== (repair?.revision ?? 0)) invalid();
        } else {
          const brief = binding.brief && briefs.get(binding.brief.id), source = brief && attempts.get(brief.requestId);
          if (!brief || !source || source.snapshot.version !== 'image-request-binding-v2' || attempt.briefId !== brief.id
            || !equal(binding.brief, brief) || !equal(repair, source.snapshot.repair)) invalid();
          if (attempt.stage === 'generate' && (attempt.outputId !== null || binding.outputId !== null)) invalid();
          if (attempt.stage === 'review') {
            const output = binding.outputId && outputs.get(binding.outputId);
            if (!output || attempt.outputId !== output.id || output.briefId !== brief.id) invalid();
          }
        }
      }
      // Each image and review belongs to exactly one round. A retained output
      // without its restored execution proof is handled as unresolved below.
      for (const brief of history.briefs) {
        const images = history.outputs.filter(output => output.briefId === brief.id);
        if (images.length > 1) invalid();
        if (images.some(output => output.briefHash !== brief.hash || !equal(output.brief, brief.payload))) invalid();
        if (images[0] && history.reviews.filter(review => review.outputId === images[0]!.id).length > 1) invalid();
      }
      if (history.reviews.some(review => !outputs.has(review.outputId) || !briefs.has(outputs.get(review.outputId)!.briefId))) invalid();
    } else {
      // Preserve the historical contract; adding a generation budget did not
      // authorize semantic repair in a V1 task.
      if (history.attempts.some(attempt => attempt.snapshot.version !== 'image-request-binding-v1')) invalid();
      state.brief = history.briefs.at(-1) ?? null;
    }
    if (state.brief) state.output = history.outputs.filter(output => output.briefId === state.brief!.id).at(-1) ?? null;
    if (state.output) state.review = history.reviews.filter(review => review.outputId === state.output!.id).at(-1) ?? null;
    if (!state.brief) state.next = 'brief';
    else if (!state.output) state.next = 'generate';
    else if (!state.review) state.next = 'review';
    else if (state.review.payload.status === 'pass') state.next = 'adopt';
    else if (state.review.payload.status === 'unavailable') state = stop('IMAGE_REVIEW_UNAVAILABLE');
    else if (state.revision >= (task.policy.maxRevisions ?? 0)) state = stop(modern ? 'IMAGE_REVISION_LIMIT' : 'IMAGE_REVIEW_FAILED');
    else {
      state.repair = makeImageRepairContext(state.brief, state.output, state.review, state.revision + 1, task.context);
      state.next = 'repair';
    }
    if (checkAccounting) {
      if (history.openRequests.length) return stop('IMAGE_ACCOUNTING_PENDING');
      if (!modern) {
        if (!state.brief && history.requestCounts.brief > 0 || state.brief && !state.output && history.requestCounts.generate > 0)
          return stop('IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED');
      } else {
        for (const stage of ['brief','generate','review'] as const)
          if (history.requestCounts[stage] !== history.attempts.filter(attempt => attempt.stage === stage).length)
            return stop('IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED');
        if (history.outputs.some(output => !briefs.has(output.briefId) || !attempts.has(output.requestId))) return stop('IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED');
      }
      const group = (attempt: ImageAttempt): string => {
        const binding = attempt.snapshot;
        return imageTaskHash({ stage: attempt.stage, briefId: attempt.briefId, outputId: attempt.outputId,
          ...(binding.version === 'image-request-binding-v2' ? { repair: binding.repair, execution: binding.execution } : {}) });
      };
      const completed = new Set([...history.briefs, ...history.reviews].map(value => attempts.get(value.requestId)).filter((value): value is ImageAttempt => !!value).map(group));
      for (const attempt of modern ? history.attempts : []) {
        // A closed review with no accepted report may be explicitly resumed on
        // the same paid image; it consumes the remaining review budget. A saved
        // fail/unavailable still follows the semantic policy above.
        if (!attempt.outcome || (attempt.stage === 'generate' ? !outputs.has(attempt.requestId)
          : attempt.stage === 'brief' && !completed.has(group(attempt))))
          return stop('IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED');
      }
      const needsBrief = state.next === 'brief' || state.next === 'repair';
      const needsGenerate = needsBrief || state.next === 'generate';
      const needsReview = needsGenerate || state.next === 'review';
      if (needsBrief && history.requestCounts.brief >= task.policy.maxBriefRequests
        || needsGenerate && history.requestCounts.generate >= task.policy.maxGenerationRequests
        || needsReview && history.requestCounts.review >= task.policy.maxReviewRequests) return stop('IMAGE_REQUEST_LIMIT');
    }
    return state;
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return stop('IMAGE_REPAIR_CHAIN_INVALID');
  }
}
