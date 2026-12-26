import { invalid, keys, record, string, hash as requireHash } from '../core/validation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { createCreationStageMaterial, creationStageSubmissionConflicts, validateCreationStageSubmission } from './domain.js';
import { createIntakeWorkItems, intakeBounded } from './intake.js';
import { compileCreationMaterialUpdateCandidate } from './material-update-domain.js';
import { compileMaterialUpdateIntakeInput, compileMaterialUpdateIntakeResult } from './material-update-intake.js';
import { materialUpdateToolName } from './material-update-task-domain.js';
import type { MaterialUpdateIntakeInput, MaterialUpdateIntakeSegment } from './material-update-intake-types.js';
import type { MaterialUpdateAdoptedWork, MaterialUpdateScope, MaterialUpdateTask, MaterialUpdateWorkSpec } from './material-update-task-types.js';
import type { CreationMaterialUpdateCandidate } from './material-update-types.js';
import type { ApprovedCreationDesign, CreationDesignStageBinding, CreationMaterial, CreationReview,
  CreationStage, MaterialConstraintConflict, MaterialIntakeGuide, MaterialIntakeWorkItem } from './types.js';

export interface MaterialUpdateDesignInput {
  version: 'material-update-design-input-v1';
  updateInputHash: string;
  /** Historical approved design, not the current request's source authority. */
  parent: ApprovedCreationDesign;
  intent: string;
  scope: MaterialUpdateTask['input']['scope'];
  basis: MaterialUpdateTask['input']['changeSet']['basis'];
  /** Fixed effective source metadata keeps document omissions and image intent
   * visible in every design stage even when a short guide omits them. */
  sources: MaterialUpdateTask['input']['effectiveInput']['sources'];
  binding: CreationDesignStageBinding;
  previousReview?: CreationReview;
}
export interface MaterialUpdateConflictDecision { conflictId: string; decision: string; reason: string }
export interface MaterialUpdateWorkflowHost {
  /** Reopen and validate the exact immutable parent, not a mutable design head. */
  parent(task: MaterialUpdateTask): ApprovedCreationDesign;
  /** Reopen every planned text window with its actual document locators. */
  segments(task: MaterialUpdateTask, item: MaterialIntakeWorkItem): MaterialUpdateIntakeSegment[];
}
interface State {
  intakeIndex: number; guides: MaterialIntakeGuide[]; conflicts: MaterialConstraintConflict[];
  cycle: number; stage: CreationStage; materials: CreationMaterial[]; previousReview?: CreationReview;
  reviewAttempts: number; ready: CreationMaterialUpdateCandidate | null; block: string | null;
}
const stages: CreationStage[] = ['direction', 'foundation', 'architecture', 'review'];
const same = (a: unknown, b: unknown): boolean => hashNarrativeValue(a) === hashNarrativeValue(b);
const changed = (): never => invalid('MATERIAL_UPDATE_WORK_CHANGED', 'The work does not match its exact adopted predecessors');

/** Replays content only. Request/delivery/raw/billing authority is checked by
 * task persistence; no content helper can create an adopted work record. */
export class MaterialUpdateWorkflow {
  constructor(private readonly host: MaterialUpdateWorkflowHost) {}

  private binding(task: MaterialUpdateTask, state: State): CreationDesignStageBinding {
    return { stage: state.stage, cycle: state.cycle, inputHash: task.input.inputHash, materials: structuredClone(state.materials),
      sources: task.input.effectiveInput.sources.length ? { guides: structuredClone(state.guides), conflicts: structuredClone(state.conflicts) } : null };
  }
  private spec(task: MaterialUpdateTask, state: State, ordinal: number, parent: ApprovedCreationDesign,
    items: MaterialIntakeWorkItem[]): MaterialUpdateWorkSpec | null {
    if (state.ready) return null;
    if (state.block) invalid(state.block, 'Material update needs attention before another request');
    if (state.conflicts.some(conflict => !conflict.resolution))
      invalid('MATERIAL_CONFLICT_UNRESOLVED', 'Resolve the registered author requirements before continuing');
    const item = items[state.intakeIndex];
    if (item) return { phase: 'intake', toolName: materialUpdateToolName('intake'),
      input: compileMaterialUpdateIntakeInput(task.input, task.id, ordinal + 1, item.id,
        this.host.segments(task, item), state.guides, state.conflicts) };
    const input: MaterialUpdateDesignInput = { version: 'material-update-design-input-v1', updateInputHash: task.input.inputHash,
      parent: structuredClone(parent), intent: task.input.intent, scope: structuredClone(task.input.scope),
      basis: structuredClone(task.input.changeSet.basis), sources: structuredClone(task.input.effectiveInput.sources), binding: this.binding(task, state),
      ...(state.previousReview ? { previousReview: structuredClone(state.previousReview) } : {}) };
    return { phase: state.stage, toolName: materialUpdateToolName(state.stage), input };
  }
  private decision(state: State, value: unknown): void {
    const code = 'INVALID_MATERIAL_RESOLUTION';
    record(value, code, 'Author conflict decision'); keys(value, ['conflictId', 'decision', 'reason'], [], code, 'Author conflict decision');
    requireHash(value.conflictId, code, 'Conflict ID'); string(value.decision, code, 'Author decision'); string(value.reason, code, 'Decision reason');
    intakeBounded(value, 8000);
    const conflict = state.conflicts.find(item => item.id === value.conflictId);
    if (!conflict || conflict.resolution || state.ready) invalid(code, 'Only an existing unresolved conflict can receive an author decision');
    conflict.resolution = { decision: value.decision, reason: value.reason };
    intakeBounded(state.conflicts, 24000);
  }
  private accept(task: MaterialUpdateTask, state: State, spec: MaterialUpdateWorkSpec, value: unknown): void {
    if (spec.phase === 'intake') {
      const result = compileMaterialUpdateIntakeResult(spec.input as MaterialUpdateIntakeInput, value, task.input);
      state.guides.push(result.guide); state.conflicts.push(...result.hardConflicts); state.intakeIndex += 1;
      intakeBounded(state.conflicts, 24000);
      return;
    }
    const binding = this.binding(task, state), submission = validateCreationStageSubmission(value, binding);
    state.conflicts = creationStageSubmissionConflicts(binding, submission);
    if (submission.stage !== 'review') {
      state.materials.push(createCreationStageMaterial(submission, binding));
      state.stage = stages[stages.indexOf(submission.stage) + 1]!;
      return;
    }
    state.reviewAttempts += 1;
    if (submission.content.status === 'ready') {
      state.ready = compileCreationMaterialUpdateCandidate(task.input, task.input, state.cycle, state.materials, submission,
        task.input.effectiveInput.sources.length ? { guides: state.guides, conflicts: state.conflicts } : null);
    } else if (submission.content.status === 'revise') {
      if (state.cycle === 3) state.block = 'MATERIAL_UPDATE_REVISION_LIMIT';
      else {
        state.previousReview = submission.content; state.cycle += 1; state.stage = 'direction';
        state.materials = []; state.reviewAttempts = 0;
      }
    } else if (state.reviewAttempts >= 3) state.block = 'MATERIAL_UPDATE_REVIEW_UNAVAILABLE';
  }
  private replay(task: MaterialUpdateTask, prior: readonly MaterialUpdateAdoptedWork[]): {
    state: State; parent: ApprovedCreationDesign; items: MaterialIntakeWorkItem[];
  } {
    const parent = this.host.parent(task);
    if (!same(parent.ref, task.input.parent) || parent.input.project.id !== task.projectId) changed();
    const items = createIntakeWorkItems(task.input.effectiveInput);
    const state: State = { intakeIndex: 0, guides: [], conflicts: [], cycle: 1, stage: 'direction', materials: [], reviewAttempts: 0, ready: null, block: null };
    for (const [ordinal, work] of prior.entries()) {
      if (work.scope.ordinal !== ordinal || work.scope.taskId !== task.id || work.scope.projectId !== task.projectId || work.scope.inputHash !== task.input.inputHash) changed();
      if (work.kind === 'control') { this.decision(state, work.scope.value); continue; }
      const expected = this.spec(task, state, ordinal, parent, items);
      if (!expected) return changed();
      if (work.scope.phase !== expected.phase || work.scope.toolName !== expected.toolName || !same(work.scope.input, expected.input)) changed();
      this.accept(task, state, expected, work.result.submission);
    }
    return { state, parent, items };
  }
  nextWork(task: MaterialUpdateTask, prior: readonly MaterialUpdateAdoptedWork[]): MaterialUpdateWorkSpec | null {
    const { state, parent, items } = this.replay(task, prior);
    return this.spec(task, state, prior.length, parent, items);
  }
  validateSubmission(task: MaterialUpdateTask, scope: MaterialUpdateScope, value: unknown, prior: readonly MaterialUpdateAdoptedWork[]): unknown {
    const { state, parent, items } = this.replay(task, prior), expected = this.spec(task, state, prior.length, parent, items);
    if (!expected) return changed();
    if (scope.ordinal !== prior.length || scope.taskId !== task.id || scope.projectId !== task.projectId || scope.inputHash !== task.input.inputHash
      || scope.phase !== expected.phase || scope.toolName !== expected.toolName || !same(scope.input, expected.input)) changed();
    // Accept only this paid result. Its successor is built by nextWork later.
    this.accept(task, state, expected, value);
    return structuredClone(value);
  }
  candidate(task: MaterialUpdateTask, prior: readonly MaterialUpdateAdoptedWork[]): CreationMaterialUpdateCandidate | null {
    return this.replay(task, prior).state.ready;
  }
  /** Derived from the same full replay as the candidate, including author
   * decisions and conflicts discovered by subsequent design stages. */
  sourceEvidence(task: MaterialUpdateTask, prior: readonly MaterialUpdateAdoptedWork[]) {
    const { state } = this.replay(task, prior);
    return structuredClone({ candidate: state.ready, guides: state.guides, conflicts: state.conflicts });
  }
  validateControl(task: MaterialUpdateTask, prior: readonly MaterialUpdateAdoptedWork[], value: unknown): void {
    this.decision(this.replay(task, prior).state, value);
  }
}
