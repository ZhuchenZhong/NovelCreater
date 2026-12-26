import type { CanonDelta, SourceSpan } from '../core/types.js';
import {
  array, hash, hashText, id, integer, invalid, keys, record, string,
  validateCanonEntry, validateEvidence,
} from '../core/validation.js';
import { isTemporalDelta, validateTemporalDelta, validateTemporalInterpretation } from '../temporal/domain.js';
import type { TemporalDelta, TemporalInterpretation, TemporalState, TemporalTarget } from '../temporal/types.js';
import type {
  DerivedNetworkSupport, NetworkContent, NetworkDelta, NetworkEffect, NetworkInputContent,
  NetworkRecord, NetworkReference, NetworkState, NetworkSupport, NetworkTarget, NetworkTemporalContext, StoryStateDelta,
} from './types.js';

type Resolver = (span: SourceSpan) => boolean;
type RecordBody = Omit<NetworkRecord, 'hash'>;
const structural: Resolver = () => true;
export const NETWORK_LIMITS = { operations: 128, name: 256, text: 8000, summary: 4000, predicate: 256, references: 128, aliases: 16 } as const;
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => compare(a, b)).map(([key, item]) => [key, canonical(item)])) : value;
const serialize = (value: unknown): string => JSON.stringify(canonical(value));
const targetOf = (value: NetworkTarget): NetworkTarget => ({ id: value.id, version: value.version, hash: value.hash });
const temporalTargetOf = (value: TemporalTarget): TemporalTarget => ({ assertionId: value.assertionId, interpretationVersion: value.interpretationVersion, interpretationHash: value.interpretationHash });
const sameTarget = (a: NetworkTarget, b: NetworkTarget): boolean => a.id === b.id && a.version === b.version && a.hash === b.hash;
const sameSupport = (a: TemporalTarget, b: TemporalTarget): boolean => a.assertionId === b.assertionId && a.interpretationVersion === b.interpretationVersion && a.interpretationHash === b.interpretationHash;
const objectId = (candidateId: string, key: string): string => `network-${hashText(JSON.stringify([candidateId, key]))}`;

function bounded(value: unknown, maximum: number, code: string, name: string): asserts value is string {
  string(value, code, name);
  if ([...value].length > maximum) invalid(code, `${name} exceeds its text limit.`);
}
function identifier(value: unknown, code: string, name: string): asserts value is string {
  id(value, code, name); bounded(value, 256, code, name);
}
function enumValue(value: unknown, values: readonly string[], code: string, name: string): void {
  if (typeof value !== 'string' || !values.includes(value)) invalid(code, `Unknown ${name}.`);
}
function list(value: unknown, maximum: number, code: string, name: string): asserts value is unknown[] {
  array(value, code, name); if (value.length > maximum) invalid(code, `${name} exceeds its item limit.`);
}
function distinct(values: unknown[], code: string, name: string): void {
  if (new Set(values.map(serialize)).size !== values.length) invalid(code, `${name} contains duplicate references.`);
}
function validateTarget(value: unknown, code: string): asserts value is NetworkTarget {
  record(value, code, 'Network target'); keys(value, ['id', 'version', 'hash'], [], code, 'Network target');
  identifier(value.id, code, 'Network ID'); integer(value.version, 1, code, 'Network version'); hash(value.hash, code, 'Network hash');
}
function validateTemporalTarget(value: unknown, code: string): asserts value is TemporalTarget {
  record(value, code, 'Temporal support'); keys(value, ['assertionId', 'interpretationVersion', 'interpretationHash'], [], code, 'Temporal support');
  id(value.assertionId, code, 'Assertion ID'); integer(value.interpretationVersion, 1, code, 'Interpretation version'); hash(value.interpretationHash, code, 'Interpretation hash');
}
function validateReference(value: unknown, input: boolean, code: string): void {
  if (!input) { identifier(value, code, 'Referenced network ID'); return; }
  record(value, code, 'Network reference');
  if (value.kind === 'new') {
    keys(value, ['kind', 'key'], [], code, 'New reference'); identifier(value.key, code, 'Create key');
  } else if (value.kind === 'existing') {
    keys(value, ['kind', 'target'], [], code, 'Existing reference'); validateTarget(value.target, code);
  } else invalid(code, 'Unknown network reference kind.');
}
function validateSupport(value: unknown, input: boolean, code: string): void {
  if (!input) { validateTemporalTarget(value, code); return; }
  record(value, code, 'Support reference');
  if (value.kind === 'existing') {
    keys(value, ['kind', 'target'], [], code, 'Existing support'); validateTemporalTarget(value.target, code);
  } else if (value.kind === 'operation-result') {
    keys(value, ['kind', 'index'], [], code, 'Operation result support'); integer(value.index, 0, code, 'Temporal operation index', 255);
  } else invalid(code, 'Unknown support reference kind.');
}

function validateContent(value: unknown, input: boolean, code: string): void {
  record(value, code, 'Network content');
  if (value.kind === 'entity') {
    keys(value, ['kind', 'entityType', 'name', 'aliases', 'description', 'identity'], ['customType'], code, 'Entity');
    enumValue(value.entityType, ['person', 'item', 'event', 'place', 'organization', 'concept', 'custom'], code, 'entity type');
    bounded(value.name, NETWORK_LIMITS.name, code, 'Entity name'); bounded(value.description, NETWORK_LIMITS.text, code, 'Entity description');
    enumValue(value.identity, ['established', 'unresolved'], code, 'identity status');
    list(value.aliases, NETWORK_LIMITS.aliases, code, 'Aliases');
    for (const alias of value.aliases) bounded(alias, NETWORK_LIMITS.name, code, 'Alias');
    distinct(value.aliases, code, 'Aliases');
    if (value.entityType === 'custom') bounded(value.customType, NETWORK_LIMITS.name, code, 'Custom entity type');
    else if (Object.hasOwn(value, 'customType')) invalid(code, 'Only a custom entity may specify customType.');
  } else if (value.kind === 'storyline') {
    keys(value, ['kind', 'storylineType', 'name', 'summary', 'participants'], [], code, 'Storyline');
    enumValue(value.storylineType, ['main', 'subplot', 'character-arc', 'mystery', 'custom'], code, 'storyline type');
    bounded(value.name, NETWORK_LIMITS.name, code, 'Storyline name'); bounded(value.summary, NETWORK_LIMITS.summary, code, 'Storyline summary');
    list(value.participants, NETWORK_LIMITS.references, code, 'Participants');
    for (const ref of value.participants) validateReference(ref, input, code);
    distinct(value.participants, code, 'Participants');
  } else if (value.kind === 'relation') {
    keys(value, ['kind', 'from', 'to', 'predicate', 'support'], [], code, 'Relation');
    validateReference(value.from, input, code); validateReference(value.to, input, code);
    bounded(value.predicate, NETWORK_LIMITS.predicate, code, 'Relation predicate'); validateSupport(value.support, input, code);
  } else if (value.kind === 'progress') {
    keys(value, ['kind', 'storyline', 'events', 'activity', 'summary', 'support'], ['change', 'reason', 'revisitChapter'], code, 'Progress');
    validateReference(value.storyline, input, code); list(value.events, NETWORK_LIMITS.references, code, 'Progress events');
    for (const ref of value.events) validateReference(ref, input, code);
    distinct(value.events, code, 'Progress events');
    enumValue(value.activity, ['seed', 'mention', 'advance', 'payoff', 'defer', 'withdraw', 'open-ended'], code, 'progress activity');
    bounded(value.summary, NETWORK_LIMITS.summary, code, 'Progress summary'); validateSupport(value.support, input, code);
    for (const field of ['change', 'reason']) if (Object.hasOwn(value, field)) bounded(value[field], NETWORK_LIMITS.summary, code, `Progress ${field}`);
    if (value.activity === 'advance' || value.activity === 'payoff') bounded(value.change, NETWORK_LIMITS.summary, code, 'Progress change');
    if (['defer', 'withdraw', 'open-ended'].includes(value.activity as string)) bounded(value.reason, NETWORK_LIMITS.summary, code, 'Progress reason');
    if (value.activity === 'mention' && Object.hasOwn(value, 'change')) invalid(code, 'A mention cannot declare an advancement change.');
    if (Object.hasOwn(value, 'revisitChapter')) {
      if (value.activity !== 'defer') invalid(code, 'Only a deferred storyline may specify a revisit chapter.');
      integer(value.revisitChapter, 1, code, 'Revisit chapter');
    }
  } else invalid(code, 'Unknown network content kind.');
}

function validateNetworkDelta(value: NetworkDelta, resolveSpan: Resolver): void {
  const code = 'INVALID_DELTA'; record(value, code, 'Network delta'); keys(value, ['operations'], [], code, 'Network delta');
  list(value.operations, NETWORK_LIMITS.operations, code, 'Network operations');
  const created = new Set<string>(), changed = new Set<string>();
  for (const op of value.operations) {
    record(op, code, 'Network operation');
    if (op.op === 'create') {
      keys(op, ['op', 'key', 'content', 'evidence'], [], code, 'Network create'); identifier(op.key, code, 'Network create key');
      if (created.has(op.key)) invalid(code, 'Network create keys must be unique.'); created.add(op.key);
      validateContent(op.content, true, code);
    } else if (op.op === 'amend' || op.op === 'retract') {
      keys(op, ['op', 'target', 'reason', 'evidence', ...(op.op === 'amend' ? ['content'] : [])], [], code, 'Network change');
      validateTarget(op.target, code); bounded(op.reason, NETWORK_LIMITS.summary, code, 'Network change reason');
      if (changed.has(op.target.id)) invalid(code, 'A network identity may change only once per delta.'); changed.add(op.target.id);
      if (op.op === 'amend') validateContent(op.content, true, code);
    } else invalid(code, 'Unknown network operation.');
    validateEvidence(op.evidence, resolveSpan);
  }
}

/** Recognize a v3 envelope even if its version was damaged; raw v1/v2 keep their validators. */
export function isStoryStateDelta(value: unknown): value is StoryStateDelta {
  return value !== null && typeof value === 'object' && (Object.hasOwn(value, 'network') || Object.hasOwn(value, 'state') ||
    (Object.hasOwn(value, 'version') && (value as { version?: unknown }).version === 3));
}
export function unwrapStateDelta(delta: CanonDelta | TemporalDelta | StoryStateDelta): CanonDelta | TemporalDelta {
  return isStoryStateDelta(delta) ? delta.state : delta;
}

// Kept below core/domain to avoid a dependency cycle when validateDelta dispatches v3.
function validateStateDelta(delta: CanonDelta | TemporalDelta, resolveSpan: Resolver): void {
  if (isTemporalDelta(delta)) { validateTemporalDelta(delta, resolveSpan); return; }
  const code = 'INVALID_DELTA'; record(delta, code, 'Canon delta'); keys(delta, ['upsert', 'remove'], [], code, 'Canon delta');
  array(delta.upsert, code, 'Canon upserts'); array(delta.remove, code, 'Canon removals');
  const seen = new Set<string>();
  for (const entry of delta.upsert) { validateCanonEntry(entry, resolveSpan); if (seen.has(entry.id)) invalid(code, 'Duplicate canon upsert.'); seen.add(entry.id); }
  for (const removal of delta.remove) {
    record(removal, code, 'Canon removal'); keys(removal, ['id', 'reason', 'evidence'], [], code, 'Canon removal');
    id(removal.id, code, 'Removed canon ID'); string(removal.reason, code, 'Removal reason'); validateEvidence(removal.evidence, resolveSpan);
    if (seen.has(removal.id)) invalid(code, 'Duplicate or conflicting canon operation.'); seen.add(removal.id);
  }
}
export function validateStoryStateDelta(delta: StoryStateDelta, resolveSpan: Resolver): void {
  const code = 'INVALID_DELTA'; record(delta, code, 'Story state delta'); keys(delta, ['version', 'state', 'network'], [], code, 'Story state delta');
  if (delta.version !== 3 || typeof resolveSpan !== 'function') invalid(code, 'A story state delta requires version 3 and a source resolver.');
  validateStateDelta(delta.state, resolveSpan); validateNetworkDelta(delta.network, resolveSpan);
}

function validateRecordBody(value: unknown, resolveSpan: Resolver): asserts value is RecordBody {
  const code = 'INVALID_NETWORK_RECORD'; record(value, code, 'Network record');
  keys(value, ['id', 'version', 'candidateId', 'recordedChapter', 'operation', 'status', 'content', 'evidence', 'reason', 'previous'], [], code, 'Network record');
  identifier(value.id, code, 'Network ID'); id(value.candidateId, code, 'Candidate ID'); integer(value.version, 1, code, 'Network version');
  integer(value.recordedChapter, 1, code, 'Recorded chapter'); enumValue(value.operation, ['create', 'amend', 'retract'], code, 'network operation');
  if (value.status !== (value.operation === 'retract' ? 'retracted' : 'active')) invalid(code, 'Network status does not match its operation.');
  validateContent(value.content, false, code); validateEvidence(value.evidence, resolveSpan);
  if (!(value.evidence as SourceSpan[]).some(span => span.revisionId === value.candidateId)) invalid(code, 'Every network operation requires current candidate evidence.');
  if (value.operation === 'create') {
    if (value.version !== 1 || value.previous !== null || value.reason !== null) invalid(code, 'A create starts at version one without a previous target or reason.');
  } else {
    bounded(value.reason, NETWORK_LIMITS.summary, code, 'Network change reason'); validateTarget(value.previous, code);
    if (value.previous.id !== value.id || value.previous.version + 1 !== value.version) invalid(code, 'A change must advance one version of the same network identity.');
  }
}
export function networkRecordHash(value: RecordBody): string {
  validateRecordBody(value, structural); return hashText(serialize(value));
}
export function validateNetworkRecord(value: unknown, resolveSpan: Resolver): asserts value is NetworkRecord {
  const code = 'INVALID_NETWORK_RECORD'; record(value, code, 'Network record');
  keys(value, ['id', 'version', 'hash', 'candidateId', 'recordedChapter', 'operation', 'status', 'content', 'evidence', 'reason', 'previous'], [], code, 'Network record');
  hash(value.hash, code, 'Network record hash'); const { hash: expected, ...body } = value;
  validateRecordBody(body, resolveSpan); if (hashText(serialize(body)) !== expected) invalid(code, 'Network hash does not bind the exact record.');
}
export const validateNetworkChange = validateNetworkRecord;

function stateMap(state: NetworkState): Map<string, NetworkRecord> {
  const code = 'INVALID_NETWORK_STATE'; record(state, code, 'Network state'); keys(state, ['records'], [], code, 'Network state'); array(state.records, code, 'Network records');
  const result = new Map<string, NetworkRecord>();
  for (const item of state.records) {
    validateNetworkRecord(item, structural); if (result.has(item.id)) invalid(code, 'Duplicate network identity.'); result.set(item.id, item);
  }
  return result;
}
function current(map: Map<string, NetworkRecord>, target: NetworkTarget): NetworkRecord {
  const value = map.get(target.id);
  if (!value) invalid('UNKNOWN_NETWORK_TARGET', 'The network target is outside this accepted prefix.');
  if (!sameTarget(value, target)) invalid('NETWORK_CAS_CONFLICT', 'The network target does not match its current version and hash.');
  return value;
}
function invariant(before: NetworkContent, after: NetworkContent): void {
  if (before.kind !== after.kind || (before.kind === 'entity' && after.kind === 'entity' && before.entityType !== after.entityType) ||
    (before.kind === 'storyline' && after.kind === 'storyline' && before.storylineType !== after.storylineType)) {
    invalid('NETWORK_IDENTITY_CONFLICT', 'Amendment cannot change the kind of an existing identity.');
  }
}

/** Only the v3 envelope interprets reserved holder placeholders. Raw older reports are untouched. */
export function normalizeStoryState(delta: StoryStateDelta, candidateId: string, previousNetwork: NetworkState): CanonDelta | TemporalDelta {
  validateStoryStateDelta(delta, structural); id(candidateId, 'INVALID_DELTA', 'Candidate ID'); stateMap(previousNetwork);
  const created = new Map(delta.network.operations.flatMap(op => op.op === 'create' && op.content.kind === 'entity' ? [[op.key, objectId(candidateId, op.key)] as const] : []));
  const state = structuredClone(delta.state);
  const entries = isTemporalDelta(state) ? state.operations.flatMap(op => 'content' in op ? [op.content.entry] : []) : state.upsert;
  for (const entry of entries) {
    if (entry.holder?.startsWith('@network:')) {
      const replacement = created.get(entry.holder.slice('@network:'.length));
      if (!replacement) invalid('UNKNOWN_NETWORK_REFERENCE', 'A reserved holder must name an entity create in this delta.');
      entry.holder = replacement;
    }
  }
  // Nonreserved holders retain the old state contract. If a network relation or
  // progress uses that cognition, applyNetworkDelta checks the holder against
  // the complete resulting network, including same-delta explicit restorations.
  return state;
}

/** Old supported targets stay old. A later correction never silently retargets a relation. */
export function deriveNetworkSupport(item: NetworkRecord, temporal: TemporalState): DerivedNetworkSupport {
  if (item.content.kind !== 'relation' && item.content.kind !== 'progress') return { status: 'not-applicable' };
  const target = structuredClone(item.content.support), found = temporal.assertions.find(assertion => assertion.assertionId === target.assertionId);
  if (!found) return { status: 'missing', target };
  if (found.status === 'retracted') return { status: 'retracted', target, interpretation: structuredClone(found) };
  return { status: sameSupport(target, found) ? 'current' : 'stale', target, interpretation: structuredClone(found) };
}

function ensureReferences(content: NetworkContent, all: Map<string, NetworkRecord>): void {
  const need = (reference: string, kind: 'entity' | 'storyline', event = false): void => {
    const value = all.get(reference);
    if (!value || value.status !== 'active' || value.content.kind !== kind || (event && (value.content.kind !== 'entity' || value.content.entityType !== 'event'))) {
      invalid('INVALID_NETWORK_REFERENCE', 'A network reference requires an active object of the expected kind in this prefix.');
    }
  };
  if (content.kind === 'storyline') for (const ref of content.participants) need(ref, 'entity');
  if (content.kind === 'relation') { need(content.from, 'entity'); need(content.to, 'entity'); }
  if (content.kind === 'progress') { need(content.storyline, 'storyline'); for (const ref of content.events) need(ref, 'entity', true); }
}

function uniqueProgress(before: Iterable<NetworkRecord>, changes: Iterable<NetworkRecord>): void {
  const seen = new Map<string, string>();
  for (const item of [...before, ...changes]) if (item.content.kind === 'progress') {
    const key = serialize([item.content.storyline, item.content.activity, item.content.support]), owner = seen.get(key);
    // A retraction does not make the same evidence a fresh occurrence. Correct or
    // restore that record explicitly instead of assigning the occurrence another ID.
    if (owner && owner !== item.id) invalid('DUPLICATE_NETWORK_PROGRESS', 'The same storyline, activity and exact support already identify another progress record.');
    seen.set(key, item.id);
  }
}

export function applyNetworkDelta(previousNetwork: NetworkState, network: NetworkDelta, candidateId: string, chapter: number, context: NetworkTemporalContext): NetworkEffect {
  validateNetworkDelta(network, structural); id(candidateId, 'INVALID_DELTA', 'Candidate ID'); integer(chapter, 1, 'INVALID_DELTA', 'Recorded chapter');
  const previous = stateMap(previousNetwork), after = new Map(previous), created = new Map<string, string>();
  const temporal = new Map<string, TemporalInterpretation>();
  for (const item of context.after.assertions) {
    validateTemporalInterpretation(item, structural);
    if (temporal.has(item.assertionId)) invalid('INVALID_TEMPORAL_STATE', 'Duplicate temporal assertion in support scope.'); temporal.set(item.assertionId, item);
  }
  for (const op of network.operations) if (op.op === 'create') {
    const derived = objectId(candidateId, op.key); if (previous.has(derived)) invalid('NETWORK_ID_COLLISION', 'A generated network identity already exists.'); created.set(op.key, derived);
  }
  const reference = (ref: NetworkReference): string => {
    if (ref.kind === 'new') { const found = created.get(ref.key); if (!found) invalid('UNKNOWN_NETWORK_REFERENCE', 'A new reference must name a create in this delta.'); return found; }
    // CAS binds what was actually read before this delta; active status and kind
    // are checked together after every operation has been applied.
    return current(previous, ref.target).id;
  };
  const support = (ref: NetworkSupport): TemporalTarget => {
    let target: TemporalTarget;
    if (ref.kind === 'existing') {
      target = ref.target;
      const before = context.before.assertions.find(item => sameSupport(item, target));
      if (!before) invalid('UNKNOWN_NETWORK_SUPPORT', 'Existing support must have been present in the prior accepted prefix.');
    } else {
      if (!isTemporalDelta(context.delta) || !context.effect) invalid('INVALID_NETWORK_SUPPORT', 'Operation-result support requires a temporal delta and its applied effect.');
      const operation = context.delta.operations[ref.index]; if (!operation) invalid('INVALID_NETWORK_SUPPORT', 'The supporting operation index is out of range.');
      const assertionId = operation.op === 'assert' ? `assertion-${hashText(JSON.stringify([candidateId, operation.key]))}` : operation.target.assertionId;
      const result = context.effect.interpretations.find(item => item.assertionId === assertionId);
      if (!result || result.candidateId !== candidateId || result.operation !== operation.op ||
        (operation.op === 'assert' ? result.interpretationVersion !== 1 : result.interpretationVersion !== operation.target.interpretationVersion + 1 || !result.previous || !sameSupport(result.previous, operation.target))) {
        invalid('INVALID_NETWORK_SUPPORT', 'The operation result is not bound to this candidate and temporal operation.');
      }
      target = temporalTargetOf(result);
    }
    const found = temporal.get(target.assertionId);
    if (!found || !sameSupport(found, target) || found.status !== 'asserted') invalid('INVALID_NETWORK_SUPPORT', 'New or amended links require current, unretracted exact temporal support.');
    return structuredClone(target);
  };
  const resolveContent = (input: NetworkInputContent): NetworkContent => {
    if (input.kind === 'entity') return structuredClone(input);
    if (input.kind === 'storyline') return { ...structuredClone(input), participants: input.participants.map(reference) };
    if (input.kind === 'relation') return { ...structuredClone(input), from: reference(input.from), to: reference(input.to), support: support(input.support) };
    return { ...structuredClone(input), storyline: reference(input.storyline), events: input.events.map(reference), support: support(input.support) };
  };
  const changed: NetworkRecord[] = [];
  for (const op of network.operations) {
    if (!op.evidence.some(span => span.revisionId === candidateId)) invalid('INVALID_EVIDENCE', 'Every network operation requires evidence from its current candidate.');
    const old = op.op === 'create' ? undefined : current(previous, op.target);
    if (op.op === 'retract' && old!.status === 'retracted') invalid('NETWORK_ALREADY_RETRACTED', 'An identity cannot be retracted twice.');
    const content = op.op === 'retract' ? structuredClone(old!.content) : resolveContent(op.content);
    if (old) invariant(old.content, content);
    const body: RecordBody = { id: op.op === 'create' ? created.get(op.key)! : old!.id, version: old ? old.version + 1 : 1,
      candidateId, recordedChapter: chapter, operation: op.op, status: op.op === 'retract' ? 'retracted' : 'active', content,
      evidence: structuredClone(op.evidence), reason: op.op === 'create' ? null : op.reason, previous: old ? targetOf(old) : null };
    const value = { ...body, hash: networkRecordHash(body) }; after.set(value.id, value); changed.push(value);
  }
  for (const item of changed) if (item.status === 'active') {
    ensureReferences(item.content, after);
    if (item.content.kind !== 'relation' && item.content.kind !== 'progress') continue;
    const assertion = temporal.get(item.content.support.assertionId)!;
    if (assertion.content.entry.layer === 'knowledge' || assertion.content.entry.layer === 'belief') {
      const holder = after.get(assertion.content.entry.holder!);
      if (!holder || holder.status !== 'active' || holder.content.kind !== 'entity') invalid('INVALID_NETWORK_HOLDER', 'Cognitive network support requires an explicit active entity as its information holder.');
    }
    if (item.content.kind === 'progress' && item.content.activity === 'payoff' &&
      (!['fact', 'reader'].includes(assertion.content.entry.layer) || !['state', 'event'].includes(assertion.content.nature))) {
      invalid('INVALID_NETWORK_PAYOFF', 'A payoff requires factual or reader-visible state/event support, not an intention or belief.');
    }
  }
  // Older records may still refer to a later retracted identity. Their history is retained;
  // only newly authored references must resolve to active objects in the resulting prefix.
  uniqueProgress(previous.values(), changed);
  return { records: changed.map(item => structuredClone(item)) };
}

export function applyNetworkEffect(state: NetworkState, effect: NetworkEffect): NetworkState {
  const all = stateMap(state), code = 'INVALID_NETWORK_EFFECT'; record(effect, code, 'Network effect'); keys(effect, ['records'], [], code, 'Network effect');
  list(effect.records, NETWORK_LIMITS.operations, code, 'Network effect records'); const seen = new Set<string>();
  for (const item of effect.records) {
    validateNetworkRecord(item, structural); if (seen.has(item.id)) invalid(code, 'Duplicate effect identity.'); seen.add(item.id);
    const old = all.get(item.id);
    if (old ? !item.previous || !sameTarget(old, item.previous) : item.operation !== 'create') invalid('NETWORK_CAS_CONFLICT', 'Network effect does not continue this accepted prefix.');
    if (old) { invariant(old.content, item.content); if (item.operation === 'create') invalid('NETWORK_CAS_CONFLICT', 'An effect cannot recreate an existing identity.'); }
    if (old?.status === 'retracted' && item.operation === 'retract') invalid('NETWORK_ALREADY_RETRACTED', 'An effect cannot retract the same identity twice.');
    if (old && item.operation === 'retract' && serialize(old.content) !== serialize(item.content)) invalid(code, 'Retraction must preserve its previous content.');
    all.set(item.id, structuredClone(item));
  }
  for (const item of effect.records) if (item.status === 'active') ensureReferences(item.content, all);
  uniqueProgress(state.records, effect.records);
  return { records: [...all.values()].sort((a, b) => compare(a.id, b.id)) };
}
