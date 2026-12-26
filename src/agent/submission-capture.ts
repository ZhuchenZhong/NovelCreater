import { DomainError, hashText } from '../core/domain.js';
import type { Candidate, CheckKind, CheckReport, Lease } from '../core/types.js';
import type { ModelRequestMetadata, ModelRequestPreparation } from '../core/model-usage.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { CreationContext, MaterialIntakeContext } from '../creation/types.js';
import { canonicalSubmissionJson, normalizeReceivedCalls, SUBMISSION_TOOL } from '../submissions/domain.js';
import type { ModelSubmissionBinding, ReceivedModelSubmissionCall, SubmissionOperation } from '../submissions/types.js';
import type { LiteraryContext } from './chapter-worker.js';
import type { FuturePlanningContext } from './future-planning.js';
import type { PlanningContext, RevisionPlanningContext } from './literary-planning.js';
import type { BookIntentContext } from '../book-closure/intent-types.js';

const submissionNames = new Set<string>(Object.values(SUBMISSION_TOOL));
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Collect original wire arguments; Pi may salvage incomplete JSON, which is not a receipt. */
export class SubmissionWireCollector {
  private readonly chunks = new Map<number, { id: string; name: string; args: string }>();
  private completed: unknown[] | undefined;
  constructor(private readonly protocol: 'openai-completions' | 'openai-responses') {}
  observe(value: unknown): void {
    if (!object(value)) return;
    if (this.protocol === 'openai-responses') {
      if (value.type === 'response.completed' && object(value.response) && value.response.status === 'completed' && Array.isArray(value.response.output)) this.completed = value.response.output;
      return;
    }
    if (!Array.isArray(value.choices)) return;
    for (const choice of value.choices) {
      if (!object(choice) || choice.index !== 0 || !object(choice.delta) || !Array.isArray(choice.delta.tool_calls)) continue;
      for (const call of choice.delta.tool_calls) {
        if (!object(call) || !Number.isSafeInteger(call.index) || Number(call.index) < 0 || !object(call.function)) continue;
        const old = this.chunks.get(Number(call.index)) ?? { id: '', name: '', args: '' };
        if (typeof call.id === 'string') old.id += call.id;
        if (typeof call.function.name === 'string') old.name += call.function.name;
        if (typeof call.function.arguments === 'string') old.args += call.function.arguments;
        this.chunks.set(Number(call.index), old);
      }
    }
  }
  /** Call only after a complete, successful terminal response. Parsing is deliberately strict. */
  calls(): ReceivedModelSubmissionCall[] {
    const raw = this.protocol === 'openai-responses'
      ? (this.completed ?? []).flatMap(item => object(item) && item.type === 'function_call' && typeof item.name === 'string'
        ? [{ id: typeof item.call_id === 'string' ? item.call_id : '', name: item.name, args: item.arguments }] : [])
      : [...this.chunks.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
    return boundedSubmissionCalls(raw.filter(call => submissionNames.has(call.name)).map(call => {
      if (typeof call.args !== 'string') throw new Error('Invalid complete submission arguments');
      return { toolCallId: call.id, toolName: call.name, payload: JSON.parse(call.args) as unknown };
    }));
  }
}

export function boundedSubmissionCalls(calls: ReceivedModelSubmissionCall[]): ReceivedModelSubmissionCall[] {
  const submissions = calls.filter(call => submissionNames.has(call.toolName));
  return submissions.length ? normalizeReceivedCalls(submissions).calls : [];
}

/** SDK repair/coercion must never expose a submit that differs from its raw receipt. */
export function sameWireSubmissions(calls: ReceivedModelSubmissionCall[], sdkCalls: { name: string; arguments: unknown }[]): boolean {
  const exposed = sdkCalls.filter(call => submissionNames.has(call.name));
  return canonicalSubmissionJson(calls.map(call => ({ name: call.toolName, payload: call.payload })))
    === canonicalSubmissionJson(exposed.map(call => ({ name: call.name, payload: call.arguments })));
}

type SubmissionContext = LiteraryContext | PlanningContext | FuturePlanningContext | RevisionPlanningContext | CreationContext | MaterialIntakeContext | BookIntentContext;
/** Host-only snapshot. Neither upstream data nor delayed callbacks choose these bases. */
export function submissionBinding(operation: SubmissionOperation, args: readonly unknown[], design?: { revision: number; hash: string }): ModelSubmissionBinding {
  const context = structuredClone(args[0]) as SubmissionContext;
  const candidate = operation === 'review' || operation === 'revise' ? structuredClone(args[1]) as Candidate : undefined;
  const kind = operation === 'review' ? args[2] as CheckKind : undefined;
  const reports = operation === 'revise' ? structuredClone(args[2]) as CheckReport[] : undefined;
  const input = { operation, context, ...(candidate ? { candidate } : {}), ...(kind ? { kind } : {}), ...(reports ? { reports } : {}) };
  const creative = 'creative' in context ? context.creative?.ref : undefined;
  const creation = operation === 'organize' ? (context as MaterialIntakeContext).creation : operation === 'design' ? design : creative;
  const planRevision = operation === 'book-intent' ? (context as BookIntentContext).intent.basis.planRevision
    : 'retrieval' in context && context.retrieval ? context.retrieval.planRevision
    : 'planning' in context ? context.planning.planRevision : 'narrative' in context ? context.narrative?.planRevision : undefined;
  return { operation, contextHash: hashText(JSON.stringify(input)), chapter: context.chapter,
    policyHash: context.project.policyHash, canonRevision: context.canon.revision,
    ...(operation === 'book-intent' ? { intentScopeId: (context as BookIntentContext).intent.scopeId } : {}),
    ...(candidate ? { candidateId: candidate.id } : {}), ...(kind ? { checkKind: kind } : {}),
    ...('retrieval' in context && context.retrieval ? { readScopeId: context.retrieval.scopeId } : {}),
    ...('structureSource' in context && context.structureSource ? { structureScopeId: context.structureSource.id } : {}),
    ...(creation ? 'revision' in creation ? { creationRevision: creation.revision, creationHash: creation.hash } : { creationRef: creation } : {}),
    ...('materialScope' in context ? { materialScopeId: context.materialScope.id } : {}),
    ...(planRevision !== undefined && planRevision !== null ? { planRevision } : {}),
  };
}

/** A request keeps its original operation even after the caller cancels or advances. */
export class WritingSubmissionCapture {
  private active: ModelSubmissionBinding | undefined;
  private readonly requests = new Map<string, ModelSubmissionBinding>();
  constructor(private readonly store: NovelStoreApi, private readonly lease: Lease) {}
  bind(operation: SubmissionOperation, args: readonly unknown[]): void {
    const design = operation === 'design' ? this.store.getJobCreation(this.lease.projectId, this.lease.jobId).state : undefined;
    this.active = submissionBinding(operation, args, design);
  }
  clear(): void { this.active = undefined; }
  begin(metadata: ModelRequestMetadata, preparation?: ModelRequestPreparation): string {
    if (!this.active) throw new DomainError('INVALID_MODEL_SUBMISSION', 'No host operation is bound to this request.');
    const binding = structuredClone(this.active);
    const request = this.store.beginModelRequest(this.lease, metadata, { ...preparation, output: binding });
    this.requests.set(request.id, binding);
    return request.id;
  }
  async receive(id: string, calls: ReceivedModelSubmissionCall[]): Promise<void> {
    const binding = this.requests.get(id);
    if (!binding) throw new DomainError('INVALID_MODEL_SUBMISSION', 'The local request has no submission binding.');
    const expected = calls.filter(call => call.toolName === SUBMISSION_TOOL[binding.operation]);
    if (expected.length) this.store.recordReceivedModelSubmission(this.lease, id, expected);
  }
  async close(id: string): Promise<void> {
    this.store.closeModelRequestOutput(this.lease, id);
    this.requests.delete(id);
  }
  async delivery(id: string, wire: import('../book-closure/transport-types.js').BookReviewActualWire): Promise<void> {
    const binding = this.requests.get(id);
    if (!binding) throw new DomainError('INVALID_MODEL_SUBMISSION', 'The local request has no submission binding.');
    if (binding.structureScopeId) this.store.recordStructureWritingDelivery(this.lease, id, wire);
  }
}
