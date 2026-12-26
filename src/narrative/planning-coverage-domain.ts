import type { ApprovedCreationDesign } from '../creation/types.js';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue } from './planning.js';
import type { NarrativePlan, PlanNode } from './types.js';
import { initialPlanSceneIds } from '../canon/plan-search.js';
import { spanInWindows, type CanonSourceWindow } from '../canon/types.js';
import type { AdaptivePlanningRequest, PlanningCoverageDecision, PlanningCoverageState, PlanningTrigger } from './planning-coverage-types.js';

export const MAX_PLANNING_COVERAGE_UNITS = 50_000;
export const MAX_PLANNING_COVERAGE_BYTES = 200_000;
/** Engineering bounds, not a theory about optimal novel or chapter length. */
export const PLANNING_REVIEW_MAX_CODE_POINTS = 20_000;
export const PLANNING_LOW_WATER_CODE_POINTS = 6_000;
export const PLANNING_MAX_ADDED_CHAPTERS = 24;

function check(value: unknown, message: string): asserts value {
  if (!value) throw new DomainError('INVALID_PLANNING_COVERAGE', message);
}
function shape(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected a coverage object.');
  check(Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), 'Missing or unknown coverage fields.');
}
function words(value: unknown, max = 1600): asserts value is string {
  check(typeof value === 'string' && value.trim() && [...value].length <= max && !/[\uD800-\uDFFF\u0000]/u.test(value), 'Invalid coverage text.');
}
function array(value: unknown, max: number): asserts value is unknown[] { check(Array.isArray(value) && value.length <= max, 'Coverage collection is too large.'); }
function integer(value: unknown, min: number, max: number): asserts value is number { check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max, 'Invalid coverage threshold.'); }
export function planningDesignParts(design: ApprovedCreationDesign) {
  const architecture = design.materials.find(item => item.stage === 'architecture')?.content;
  const direction = design.materials.find(item => item.stage === 'direction')?.content;
  check(architecture && direction, 'An approved opening design is required.');
  return { architecture, direction };
}

/** Recomputed before each new chapter. A batch's requested chapter count is deliberately absent. */
export function evaluatePlanningCoverage(state: PlanningCoverageState, design: ApprovedCreationDesign, plan: NarrativePlan | null): PlanningTrigger[] {
  const current = state.basis.chapter, previous = state.previous;
  const hasCurrent = !!plan?.nodes.some(node => node.kind === 'chapter' && node.chapter === current);
  const triggers: PlanningTrigger[] = [];
  if (!previous) triggers.push('initial');
  if (!hasCurrent) triggers.push('current-chapter-missing');
  if (previous && !state.previousUsable) triggers.push('basis-changed');
  if (!previous || !state.previousUsable) return triggers;
  // A durable completed assessment gets consumed before another is requested at
  // this exact prefix. Restart cannot shift thresholds or repeat a keep decision.
  if (hasCurrent && state.basis.accepted.hash === previous.basis.accepted.hash
    && state.basis.accepted.chapterCount === previous.basis.accepted.chapterCount
    && previous.decision.stopReason !== 'response-budget' && previous.decision.action !== 'needs-replan') return triggers;
  const review = previous.decision.review;
  if (state.remainingPlannedCodePoints <= review.minRemainingPlannedCodePoints) triggers.push('coverage-low');
  if (state.acceptedCodePointsSinceReview >= Math.min(review.afterAcceptedCodePoints, PLANNING_REVIEW_MAX_CODE_POINTS)) triggers.push('review-due');
  if (previous.decision.stopReason === 'response-budget' || previous.decision.action === 'needs-replan') triggers.push('pending-coverage');
  if (state.recentLengthRatio !== null && state.acceptedCodePointsSinceReview >= 2000 && (state.recentLengthRatio < 0.5 || state.recentLengthRatio > 2)) triggers.push('length-drift');
  const { architecture } = planningDesignParts(design);
  const byId = new Map(plan?.nodes.map(node => [node.id, node]) ?? []);
  const chapterOf = (id: string) => {
    const scene = byId.get(id), parent = scene?.parentId ? byId.get(scene.parentId) : undefined;
    return parent?.kind === 'chapter' ? parent.chapter : Number.POSITIVE_INFINITY;
  };
  // The boundary is author-declared plan coverage. It prompts a review; it does
  // not assert entry into that phase or the actual delivery of a setup.
  const setupDue = architecture.setups.some(setup => {
    if (previous.decision.observations.some(item => item.kind === 'setup-observed' && item.key === setup.key)) return false;
    const phase = previous.decision.phases.find(item => item.phaseKey === setup.neededBeforePhaseKey);
    const approaching = phase && Math.min(...phase.sceneIds.map(chapterOf)) <= current + 1;
    const planned = previous.decision.setups.find(item => item.setupKey === setup.key);
    return approaching && (!planned || planned.disposition === 'pending' || planned.sceneIds.every(id => chapterOf(id) < current));
  });
  if (setupDue) triggers.push('setup-due');
  return triggers;
}

export function makeAdaptivePlanningRequest(state: PlanningCoverageState, design: ApprovedCreationDesign, plan: NarrativePlan | null): AdaptivePlanningRequest {
  const { architecture } = planningDesignParts(design);
  const last = state.previousUsable ? state.previous?.decision : undefined;
  const exited = new Set(last?.observations.filter(item => item.kind === 'phase-exited').map(item => item.key) ?? []);
  const opening = Math.max(0, architecture.phases.findIndex(item => item.key === architecture.currentArc.phaseKey));
  let index = architecture.phases.findIndex((item, position) => position >= opening && !exited.has(item.key));
  if (index < 0) index = architecture.phases.length - 1;
  // Keep the last phase reviewable when the author thinks it has ended. This is
  // not book-completion authority and does not demand an artificial new hook.
  const phases = architecture.phases.slice(index, index + 2).map(item => item.key);
  const observed = new Set(last?.observations.filter(item => item.kind === 'setup-observed').map(item => item.key) ?? []);
  return structuredClone({ version: 1, basis: state.basis,
    triggers: evaluatePlanningCoverage(state, design, plan),
    append: { fromChapter: state.appendFromChapter, maxAddedChapters: PLANNING_MAX_ADDED_CHAPTERS, targetUnit: 'unicode-codepoints' },
    progress: { plannedThroughChapter: state.plannedThroughChapter, remainingPlannedCodePoints: state.remainingPlannedCodePoints, acceptedCodePointsSinceReview: state.acceptedCodePointsSinceReview },
    requirements: { phaseKeys: phases, setupKeys: architecture.setups.filter(item => !observed.has(item.key)).map(item => item.key), reviewConditions: architecture.currentArc.reviewTriggers },
    limits: { maxNodes: 96, maxLinks: 128, maxResponseCodePoints: MAX_PLANNING_COVERAGE_UNITS, maxResponseBytes: MAX_PLANNING_COVERAGE_BYTES },
    previous: state.previous ? { id: state.previous.id, usable: state.previousUsable, decision: state.previous.decision } : null });
}

export function validatePlanningCoverageRequest(request: AdaptivePlanningRequest, state: PlanningCoverageState, design: ApprovedCreationDesign, plan: NarrativePlan | null = null): void {
  check(hashNarrativeValue(request) === hashNarrativeValue(makeAdaptivePlanningRequest(state, design, plan)), 'Planning basis or host constraints changed.');
}

/** Structural and provenance checks only; this does not certify a literary judgment. */
export function validatePlanningCoverageDecision(decision: PlanningCoverageDecision, options: {
  design: ApprovedCreationDesign; plan: NarrativePlan | null; request: AdaptivePlanningRequest;
  windows: CanonSourceWindow[]; providedPlanNodes?: PlanNode[]; sourcePlan?: NarrativePlan | null;
}): void {
  const { design, plan, request, windows, providedPlanNodes = [], sourcePlan = null } = options;
  shape(decision, ['action', 'stopReason', 'rationale', 'phases', 'setups', 'observations', 'pending', 'review']);
  const encoded = JSON.stringify(decision);
  check([...encoded].length <= MAX_PLANNING_COVERAGE_UNITS && Buffer.byteLength(encoded) <= MAX_PLANNING_COVERAGE_BYTES, 'Coverage response exceeds its bound.');
  check(['extend', 'keep', 'needs-replan'].includes(decision.action), 'Unknown coverage action.');
  check(['coverage-ready', 'phase-boundary', 'response-budget', 'needs-replan'].includes(decision.stopReason), 'Unknown planning stop reason.');
  check((decision.action === 'needs-replan') === (decision.stopReason === 'needs-replan'), 'Replanning needs an explicit stop reason.');
  words(decision.rationale);
  const { architecture } = planningDesignParts(design);
  const phases = new Set(architecture.phases.map(item => item.key)), setups = new Set(architecture.setups.map(item => item.key));
  const nodes = new Map(plan?.nodes.map(node => [node.id, node]) ?? []);
  const source = new Map(sourcePlan?.nodes.map(node => [node.id, node]) ?? []);
  const allowed = initialPlanSceneIds(sourcePlan, request.basis.chapter);
  for (const item of providedPlanNodes) {
    check(source.has(item.id) && hashNarrativeValue(source.get(item.id)) === hashNarrativeValue(item), 'Plan read is outside the fixed source.');
    if (item.kind === 'scene') allowed.add(item.id);
  }
  const sceneList = (value: unknown, nonempty: boolean) => {
    array(value, 64); check(!nonempty || value.length > 0, 'A planned requirement needs scene references.');
    check(new Set(value).size === value.length, 'Duplicate planned scene.');
    for (const id of value) { words(id, 256); check(nodes.get(id)?.kind === 'scene' && (!source.has(id) || allowed.has(id)), 'A planned scene was not provided to this assessment.'); }
  };
  const phaseKeys = new Set<string>();
  array(decision.phases, 16);
  for (const item of decision.phases) {
    shape(item, ['phaseKey', 'coverage', 'sceneIds', 'reason']);
    check(phases.has(item.phaseKey) && !phaseKeys.has(item.phaseKey) && ['partial', 'covered'].includes(item.coverage), 'Invalid or repeated phase key.');
    phaseKeys.add(item.phaseKey); sceneList(item.sceneIds, true); words(item.reason);
  }
  const setupKeys = new Set<string>();
  array(decision.setups, 32);
  for (const item of decision.setups) {
    shape(item, ['setupKey', 'disposition', 'sceneIds', 'reason']);
    check(setups.has(item.setupKey) && !setupKeys.has(item.setupKey) && ['pending', 'planned'].includes(item.disposition), 'Invalid or repeated setup key.');
    setupKeys.add(item.setupKey); sceneList(item.sceneIds, item.disposition === 'planned');
    check(item.disposition !== 'pending' || item.sceneIds.length === 0, 'Pending setups cannot claim arranged scenes.'); words(item.reason);
  }
  array(decision.observations, 64); const observationKeys = new Set<string>();
  for (const item of decision.observations) {
    shape(item, ['kind', 'key', 'statement', 'evidence']);
    check(['phase-entered', 'phase-exited', 'setup-observed'].includes(item.kind) && (item.kind === 'setup-observed' ? setups : phases).has(item.key), 'Observation is outside the design.');
    const identity = `${item.kind}:${item.key}`; check(!observationKeys.has(identity), 'Repeated observation.'); observationKeys.add(identity);
    words(item.statement); array(item.evidence, 4); check(item.evidence.length > 0, 'An observation needs accepted prose evidence.');
    const inherited = request.previous?.usable === true && request.previous.decision.observations.some(prior => hashNarrativeValue(prior) === hashNarrativeValue(item));
    for (const span of item.evidence) {
      shape(span, ['revisionId', 'textHash', 'start', 'end', 'quote']); words(span.revisionId, 256); words(span.quote, 4000);
      check(/^[a-f0-9]{64}$/u.test(span.textHash), 'Observation needs an exact accepted text hash.');
      integer(span.start, 0, Number.MAX_SAFE_INTEGER); integer(span.end, span.start + 1, Number.MAX_SAFE_INTEGER);
      check(inherited || spanInWindows(span, windows.filter(window => window.textHash === span.textHash && window.chapter < request.basis.chapter)), 'Observation was not actually read from this accepted prefix.');
    }
  }
  array(decision.pending, 32); const pendingKeys = new Set<string>();
  for (const item of decision.pending) {
    shape(item, ['key', 'reason', 'reviewWhen']); words(item.key, 256); words(item.reason); words(item.reviewWhen);
    check(!pendingKeys.has(item.key), 'Duplicate pending requirement.'); pendingKeys.add(item.key);
  }
  check(decision.stopReason !== 'response-budget' || decision.pending.length > 0, 'A budget stop must preserve unfinished requirements.');
  check(decision.action !== 'needs-replan' || decision.pending.length > 0, 'A replan request must explain the unresolved change.');
  if (request.previous?.usable) for (const prior of request.previous.decision.observations) {
    check(observationKeys.has(`${prior.kind}:${prior.key}`) || decision.action === 'needs-replan' && pendingKeys.has(prior.key),
      'A still-valid observation must be retained or explicitly challenged by a replanning request.');
  }
  for (const key of request.requirements.phaseKeys) check(phaseKeys.has(key) || pendingKeys.has(key) || observationKeys.has(`phase-exited:${key}`), 'A required phase is unaccounted for.');
  for (const key of request.requirements.setupKeys) check(setupKeys.has(key) || pendingKeys.has(key) || observationKeys.has(`setup-observed:${key}`), 'A required setup is unaccounted for.');
  shape(decision.review, ['afterAcceptedCodePoints', 'minRemainingPlannedCodePoints', 'conditions']);
  integer(decision.review.afterAcceptedCodePoints, 1, PLANNING_REVIEW_MAX_CODE_POINTS);
  integer(decision.review.minRemainingPlannedCodePoints, 1000, PLANNING_REVIEW_MAX_CODE_POINTS);
  array(decision.review.conditions, 16); for (const condition of decision.review.conditions) words(condition);
  if (decision.action !== 'needs-replan') check(plan?.nodes.some(node => node.kind === 'chapter' && node.chapter === request.basis.chapter), 'The current chapter still has no executable plan.');
}
