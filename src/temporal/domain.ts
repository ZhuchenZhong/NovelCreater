import type { CanonDelta, CanonEntry, CanonSnapshot, SourceSpan } from '../core/types.js';
import {
  DomainError, array, hash, hashText, id, integer, invalid, keys, record, string,
  validateCanonEntry, validateEvidence,
} from '../core/validation.js';
import type {
  TemporalContent, TemporalDelta, TemporalEffect, TemporalExtent, TemporalInterpretation,
  TemporalPoint, TemporalRelation, TemporalState, TemporalTarget, TimeFrame,
} from './types.js';

type Resolver = (span: SourceSpan) => boolean;
type InterpretationBody = Omit<TemporalInterpretation, 'interpretationHash'>;
const structuralResolver: Resolver = () => true;
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const frameKey = (frame: TimeFrame): string => JSON.stringify([frame.worldId, frame.axisId]);
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => compare(a, b)).map(([key, item]) => [key, canonical(item)])) : value;
const serialize = (value: unknown): string => JSON.stringify(canonical(value));
const sameIdentity = (a: CanonEntry, b: CanonEntry): boolean => a.id === b.id && a.layer === b.layer && a.subject === b.subject && a.holder === b.holder;

function coordinate(value: unknown, code: string, name: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) invalid(code, `${name} must be a finite coordinate in the safe numeric range.`);
}

/** Recognize the versioned family even when its supplied version is invalid. */
export function isTemporalDelta(value: unknown): value is TemporalDelta {
  return value !== null && typeof value === 'object' && Object.hasOwn(value, 'version');
}

export function validateTimeFrame(frame: TimeFrame): void {
  const code = 'INVALID_TIME_FRAME';
  record(frame, code, 'Time frame'); keys(frame, ['worldId', 'axisId', 'coordinateSystem'], [], code, 'Time frame');
  id(frame.worldId, code, 'World ID'); id(frame.axisId, code, 'Axis ID'); string(frame.coordinateSystem, code, 'Coordinate system');
}

export function validateTemporalPoint(point: TemporalPoint): void {
  const code = 'INVALID_TEMPORAL_POINT';
  record(point, code, 'Temporal query point'); keys(point, ['frame', 'at'], [], code, 'Temporal query point');
  validateTimeFrame(point.frame); coordinate(point.at, code, 'Query coordinate');
}

function validateExtent(value: unknown, resolveSpan: Resolver): asserts value is TemporalExtent {
  const code = 'INVALID_DELTA';
  record(value, code, 'Temporal extent');
  if (value.kind === 'unannotated') { keys(value, ['kind'], [], code, 'Unannotated time'); return; }
  if (value.kind === 'unknown' || value.kind === 'uncertain') {
    keys(value, ['kind', 'expression', 'evidence'], value.kind === 'uncertain' ? ['frame'] : [], code, 'Unresolved time');
    if (Object.hasOwn(value, 'frame')) validateTimeFrame(value.frame as TimeFrame);
  } else if (value.kind === 'point') {
    keys(value, ['kind', 'frame', 'expression', 'evidence', 'at'], [], code, 'Point time');
    validateTimeFrame(value.frame as TimeFrame); coordinate(value.at, code, 'Point coordinate');
  } else if (value.kind === 'interval' || value.kind === 'ongoing') {
    const end = value.kind === 'interval' ? 'until' : 'through';
    keys(value, ['kind', 'frame', 'expression', 'evidence', 'from', end], [], code, 'Extent');
    validateTimeFrame(value.frame as TimeFrame); coordinate(value.from, code, 'Extent start'); coordinate(value[end], code, 'Extent end');
    if (value.kind === 'interval' ? value.until as number <= value.from : value.through as number < value.from) invalid(code, 'Intervals must be nonempty; observed continuous support cannot end before it starts.');
  } else if (value.kind === 'timeless') {
    keys(value, ['kind', 'frame', 'expression', 'evidence'], [], code, 'Timeless extent'); validateTimeFrame(value.frame as TimeFrame);
  } else invalid(code, 'Unknown temporal extent kind.');
  string(value.expression, code, 'Temporal expression'); validateEvidence(value.evidence, resolveSpan);
}

function validateContent(value: unknown, resolveSpan: Resolver): asserts value is TemporalContent {
  const code = 'INVALID_DELTA';
  record(value, code, 'Temporal content'); keys(value, ['entry', 'nature', 'time'], ['about'], code, 'Temporal content');
  validateCanonEntry(value.entry, resolveSpan);
  if (!['state', 'event', 'intention', 'rule'].includes(value.nature as string)) invalid(code, 'Unknown temporal nature.');
  validateExtent(value.time, resolveSpan);
  if (Object.hasOwn(value, 'about')) validateExtent(value.about, resolveSpan);
  const entry = value.entry;
  if (value.nature === 'rule' ? entry.layer !== 'rule' : entry.layer === 'rule') invalid(code, 'Rules must retain their rule layer and nature.');
  if (value.nature === 'intention' ? !['plan', 'promise'].includes(entry.layer) : ['plan', 'promise'].includes(entry.layer)) invalid(code, 'Plans and promises must remain intentions, not observed events or states.');
  if (['knowledge', 'belief'].includes(entry.layer) && value.nature !== 'state') invalid(code, 'Personal knowledge and belief describe an epistemic state.');
  if (value.time.kind === 'ongoing' && value.nature !== 'state') invalid(code, 'Only states may carry observed ongoing support.');
  if (value.time.kind === 'timeless' && (value.nature !== 'rule' || entry.layer !== 'rule')) invalid(code, 'Only a sourced rule may be timeless.');
  // about describes the subject matter only. Its frame/time never replaces the
  // acquisition period of a knowledge/belief assertion during selection.
}

function validateTarget(value: unknown, code = 'INVALID_DELTA'): asserts value is TemporalTarget {
  record(value, code, 'Temporal target'); keys(value, ['assertionId', 'interpretationVersion', 'interpretationHash'], [], code, 'Temporal target');
  id(value.assertionId, code, 'Assertion ID'); integer(value.interpretationVersion, 1, code, 'Interpretation version'); hash(value.interpretationHash, code, 'Interpretation hash');
}

function contentFrames(content: TemporalContent): TimeFrame[] {
  return [content.time, ...(content.about ? [content.about] : [])].flatMap(extent => 'frame' in extent && extent.frame ? [extent.frame] : []);
}

function registerFrame(frames: Map<string, TimeFrame>, frame: TimeFrame): boolean {
  validateTimeFrame(frame);
  const key = frameKey(frame), previous = frames.get(key);
  if (previous && previous.coordinateSystem !== frame.coordinateSystem) invalid('TEMPORAL_AXIS_CONFLICT', 'The same world and axis cannot redefine its coordinate system.');
  if (previous) return false;
  frames.set(key, structuredClone(frame)); return true;
}

/** Source- and shape-valid proposals remain proposals, not proof of literary truth. */
export function validateTemporalDelta(delta: TemporalDelta, resolveSpan: Resolver): void {
  try {
    const code = 'INVALID_DELTA';
    record(delta, code, 'Temporal delta'); keys(delta, ['version', 'operations'], [], code, 'Temporal delta');
    if (delta.version !== 2) invalid(code, 'Unsupported temporal delta version.');
    if (typeof resolveSpan !== 'function') invalid(code, 'A source resolver is required.');
    array(delta.operations, code, 'Temporal operations');
    if (delta.operations.length > 256) invalid(code, 'A temporal delta may contain at most 256 operations.');
    const newKeys = new Set<string>(), targets = new Set<string>(), activated = new Set<string>(), frames = new Map<string, TimeFrame>();
    for (const operation of delta.operations) {
      record(operation, code, 'Temporal operation');
      if (operation.op === 'assert') {
        keys(operation, ['op', 'key', 'content', 'activate', 'evidence'], [], code, 'Assertion operation');
        id(operation.key, code, 'Assertion key');
        if (newKeys.has(operation.key)) invalid(code, 'Assertion keys must be unique within a delta.'); newKeys.add(operation.key);
        if (typeof operation.activate !== 'boolean') invalid(code, 'Activation must be explicit.');
        validateContent(operation.content, resolveSpan);
        if (operation.activate) {
          if (activated.has(operation.content.entry.id)) invalid(code, 'Only one new assertion may activate an entry in one delta.');
          activated.add(operation.content.entry.id);
        }
      } else if (['amend', 'end', 'retract'].includes(operation.op)) {
        const extra = operation.op === 'amend' ? ['content'] : operation.op === 'end' ? ['until'] : [];
        keys(operation, ['op', 'target', 'reason', 'evidence', ...extra], [], code, 'Interpretation operation');
        validateTarget(operation.target); string(operation.reason, code, 'Operation reason');
        if (targets.has(operation.target.assertionId)) invalid(code, 'An assertion may change interpretation only once per delta.'); targets.add(operation.target.assertionId);
        if (operation.op === 'amend') validateContent(operation.content, resolveSpan);
        if (operation.op === 'end') coordinate(operation.until, code, 'End coordinate');
      } else invalid(code, 'Unknown temporal operation.');
      validateEvidence(operation.evidence, resolveSpan);
      if ('content' in operation) for (const frame of contentFrames(operation.content)) registerFrame(frames, frame);
    }
  } catch (error) {
    if (error instanceof DomainError && ['INVALID_DELTA', 'INVALID_EVIDENCE'].includes(error.code)) throw error;
    invalid('INVALID_DELTA', 'Temporal proposal contains an invalid time, target or field.');
  }
}

function validateInterpretationBody(value: unknown, resolveSpan: Resolver): asserts value is InterpretationBody {
  const code = 'INVALID_TEMPORAL_INTERPRETATION';
  record(value, code, 'Temporal interpretation');
  keys(value, ['assertionId', 'interpretationVersion', 'candidateId', 'operation', 'status', 'content', 'evidence', 'reason', 'previous'], [], code, 'Temporal interpretation');
  id(value.assertionId, code, 'Assertion ID'); id(value.candidateId, code, 'Candidate ID'); integer(value.interpretationVersion, 1, code, 'Interpretation version');
  if (!['assert', 'amend', 'end', 'retract'].includes(value.operation as string)) invalid(code, 'Unknown interpretation operation.');
  if (value.status !== (value.operation === 'retract' ? 'retracted' : 'asserted')) invalid(code, 'Interpretation status does not match its operation.');
  validateContent(value.content, resolveSpan); validateEvidence(value.evidence, resolveSpan);
  if (value.operation === 'assert') {
    if (value.interpretationVersion !== 1 || value.previous !== null || value.reason !== null) invalid(code, 'A new assertion starts at version one without a previous interpretation or amendment reason.');
  } else {
    string(value.reason, code, 'Interpretation reason'); validateTarget(value.previous, code);
    if (value.previous.assertionId !== value.assertionId || value.previous.interpretationVersion + 1 !== value.interpretationVersion) invalid(code, 'Interpretation must advance exactly one version of the same assertion.');
  }
  if (value.operation === 'end' && value.content.time.kind !== 'interval') invalid(code, 'An ended interpretation must have a finite interval.');
  const frames = new Map<string, TimeFrame>(); for (const frame of contentFrames(value.content)) registerFrame(frames, frame);
}

/** Object key order is not semantic; array and exact Unicode text order are retained. */
export function interpretationHash(value: InterpretationBody): string {
  validateInterpretationBody(value, structuralResolver); return hashText(serialize(value));
}

export function validateTemporalInterpretation(value: unknown, resolveSpan: Resolver): asserts value is TemporalInterpretation {
  const code = 'INVALID_TEMPORAL_INTERPRETATION';
  record(value, code, 'Temporal interpretation');
  keys(value, ['assertionId', 'interpretationVersion', 'interpretationHash', 'candidateId', 'operation', 'status', 'content', 'evidence', 'reason', 'previous'], [], code, 'Temporal interpretation');
  hash(value.interpretationHash, code, 'Interpretation hash');
  const { interpretationHash: expectedHash, ...body } = value;
  validateInterpretationBody(body, resolveSpan);
  if (hashText(serialize(body)) !== expectedHash) invalid(code, 'Interpretation hash does not bind this exact interpretation.');
}

function validateState(value: TemporalState): void {
  const code = 'INVALID_TEMPORAL_STATE';
  record(value, code, 'Temporal state'); keys(value, ['assertions', 'bindings', 'axes'], [], code, 'Temporal state');
  array(value.assertions, code, 'Assertions'); array(value.bindings, code, 'Bindings'); array(value.axes, code, 'Axes');
  const assertions = new Map<string, TemporalInterpretation>(), frames = new Map<string, TimeFrame>();
  for (const frame of value.axes) if (!registerFrame(frames, frame)) invalid(code, 'Axis definitions must be unique.');
  for (const item of value.assertions) {
    validateTemporalInterpretation(item, structuralResolver);
    if (assertions.has(item.assertionId)) invalid(code, 'State contains duplicate assertion IDs.'); assertions.set(item.assertionId, item);
    for (const frame of contentFrames(item.content)) {
      const definition = frames.get(frameKey(frame));
      if (!definition || definition.coordinateSystem !== frame.coordinateSystem) invalid(code, 'Interpretation refers to a missing or changed axis definition.');
    }
  }
  const bound = new Set<string>();
  for (const binding of value.bindings) {
    record(binding, code, 'Binding'); keys(binding, ['entryId', 'assertionId'], [], code, 'Binding'); id(binding.entryId, code, 'Entry ID'); id(binding.assertionId, code, 'Bound assertion ID');
    const item = assertions.get(binding.assertionId);
    if (bound.has(binding.entryId) || !item || item.status !== 'asserted' || item.content.entry.id !== binding.entryId) invalid(code, 'Binding must name one existing asserted interpretation of the same entry.');
    bound.add(binding.entryId);
  }
}

/** Relationship of one supplied assertion to a point; outside does not prove its negation. */
export function temporalRelation(extent: TemporalExtent, point: TemporalPoint): TemporalRelation {
  validateExtent(extent, structuralResolver); validateTemporalPoint(point);
  if ('frame' in extent && extent.frame && (extent.frame.worldId !== point.frame.worldId || extent.frame.axisId !== point.frame.axisId || extent.frame.coordinateSystem !== point.frame.coordinateSystem)) return 'incomparable';
  switch (extent.kind) {
    case 'unannotated': case 'unknown': case 'uncertain': return 'uncertain';
    case 'timeless': return 'match';
    case 'point': return point.at === extent.at ? 'match' : 'outside';
    case 'interval': return point.at >= extent.from && point.at < extent.until ? 'match' : 'outside';
    case 'ongoing': return point.at < extent.from ? 'outside' : point.at <= extent.through ? 'match' : 'uncertain';
  }
}

function targetOf(item: TemporalInterpretation): TemporalTarget {
  return { assertionId: item.assertionId, interpretationVersion: item.interpretationVersion, interpretationHash: item.interpretationHash };
}

function requireTarget(current: Map<string, TemporalInterpretation>, target: TemporalTarget): TemporalInterpretation {
  const previous = current.get(target.assertionId);
  if (!previous) invalid('UNKNOWN_TEMPORAL_ASSERTION', 'Temporal target does not exist in this accepted ancestry.');
  if (previous.interpretationVersion !== target.interpretationVersion || previous.interpretationHash !== target.interpretationHash) invalid('STALE_TEMPORAL_TARGET', 'Temporal target no longer matches the version and hash that were read.');
  return previous;
}

function mergeEvidence(...groups: SourceSpan[][]): SourceSpan[] {
  const spans = new Map<string, SourceSpan>();
  for (const span of groups.flat()) {
    const key = JSON.stringify([span.revisionId, span.start, span.end]), prior = spans.get(key);
    if (prior && prior.quote !== span.quote) invalid('INVALID_EVIDENCE', 'The same source range cannot carry different quotes.');
    if (!prior) spans.set(key, structuredClone(span));
  }
  return [...spans.values()];
}

function makeInterpretation(body: InterpretationBody): TemporalInterpretation {
  return { ...structuredClone(body), interpretationHash: interpretationHash(body) };
}

/** Derive one immutable effect without mutating the supplied ancestry or active canon. */
export function applyTemporalDelta(state: TemporalState, delta: TemporalDelta, candidateId: string, canon: CanonSnapshot): TemporalEffect {
  validateState(state); validateTemporalDelta(delta, structuralResolver); id(candidateId, 'INVALID_DELTA', 'Candidate ID');
  record(canon, 'INVALID_DELTA', 'Canon snapshot'); keys(canon, ['revision', 'entries'], [], 'INVALID_DELTA', 'Canon snapshot'); integer(canon.revision, 0, 'INVALID_DELTA', 'Canon revision'); array(canon.entries, 'INVALID_DELTA', 'Canon entries');
  const canonEntries = new Map<string, CanonEntry>();
  for (const entry of canon.entries) { validateCanonEntry(entry, structuralResolver); if (canonEntries.has(entry.id)) invalid('INVALID_DELTA', 'Duplicate canonical entry ID.'); canonEntries.set(entry.id, entry); }
  const initial = new Map(state.assertions.map(item => [item.assertionId, item])), current = new Map(initial);
  const initialBindings = new Map(state.bindings.map(item => [item.entryId, item.assertionId])), bindings = new Map(initialBindings);
  for (const [entryId, assertionId] of initialBindings) if (serialize(canonEntries.get(entryId)) !== serialize(initial.get(assertionId)!.content.entry)) invalid('INVALID_TEMPORAL_STATE', 'The active canon does not match its assertion binding.');
  const frames = new Map(state.axes.map(frame => [frameKey(frame), structuredClone(frame)]));
  const addedFrames: TimeFrame[] = [], interpretations: TemporalInterpretation[] = [], affected = new Set<string>();
  const retirements = new Map<string, { reason: string; evidence: SourceSpan[] }>();
  for (const operation of delta.operations) {
    let next: TemporalInterpretation;
    if (operation.op === 'assert') {
      const assertionId = `assertion-${hashText(JSON.stringify([candidateId, operation.key]))}`;
      if (initial.has(assertionId) || current.has(assertionId)) invalid('TEMPORAL_ASSERTION_EXISTS', 'This candidate and assertion key already identify an existing assertion.');
      next = makeInterpretation({ assertionId, interpretationVersion: 1, candidateId, operation: 'assert', status: 'asserted', content: operation.content, evidence: operation.evidence, reason: null, previous: null });
      if (operation.activate) { bindings.set(next.content.entry.id, assertionId); affected.add(next.content.entry.id); }
    } else {
      const previous = requireTarget(initial, operation.target);
      if (previous.interpretationVersion === Number.MAX_SAFE_INTEGER) invalid('TEMPORAL_VERSION_EXHAUSTED', 'Interpretation version cannot be incremented safely.');
      let content = structuredClone(previous.content), status: TemporalInterpretation['status'] = 'asserted';
      if (operation.op === 'amend') {
        if (!sameIdentity(previous.content.entry, operation.content.entry)) invalid('CANON_IDENTITY_CONFLICT', 'Amendment cannot change an assertion entry identity, layer, subject or holder.');
        content = structuredClone(operation.content);
      } else {
        if (previous.status === 'retracted') invalid('TEMPORAL_ASSERTION_RETRACTED', 'Only an explicit amendment can restore a retracted assertion.');
        if (operation.op === 'end') {
          const time = content.time;
          if (time.kind !== 'ongoing') invalid('TEMPORAL_END_REQUIRES_ONGOING', 'Only an ongoing state can be ended by this operation.');
          if (operation.until <= time.through) invalid('TEMPORAL_END_CONFLICT', 'A normal ending cannot negate an already supported coordinate; amend the interpretation instead.');
          content.time = { kind: 'interval', frame: structuredClone(time.frame), from: time.from, until: operation.until, expression: `${time.expression}\n${operation.reason}`, evidence: mergeEvidence(time.evidence, operation.evidence) };
        } else status = 'retracted';
        if (bindings.get(content.entry.id) === previous.assertionId) {
          bindings.delete(content.entry.id);
          retirements.set(content.entry.id, { reason: operation.reason, evidence: structuredClone(operation.evidence) });
        }
      }
      next = makeInterpretation({ assertionId: previous.assertionId, interpretationVersion: previous.interpretationVersion + 1, candidateId, operation: operation.op, status, content, evidence: operation.evidence, reason: operation.reason, previous: targetOf(previous) });
      if (initialBindings.get(content.entry.id) === previous.assertionId) affected.add(content.entry.id);
    }
    for (const frame of contentFrames(next.content)) if (registerFrame(frames, frame)) addedFrames.push(structuredClone(frame));
    current.set(next.assertionId, next); interpretations.push(next);
  }
  const projection: CanonDelta = { upsert: [], remove: [] };
  for (const entryId of [...affected].sort(compare)) {
    const boundId = bindings.get(entryId), before = canonEntries.get(entryId);
    if (boundId) {
      const after = current.get(boundId)!.content.entry;
      if (before && !sameIdentity(before, after)) invalid('CANON_IDENTITY_CONFLICT', 'Active projection cannot change the identity, layer, subject or holder of an existing entry.');
      if (!before || serialize(before) !== serialize(after)) projection.upsert.push(structuredClone(after));
    } else if (before) {
      const retired = retirements.get(entryId);
      if (!retired) invalid('INVALID_TEMPORAL_EFFECT', 'An active retirement requires a reason and evidence.');
      projection.remove.push({ id: entryId, reason: retired.reason, evidence: structuredClone(retired.evidence) });
    }
  }
  const bindingChanges = [...new Set([...initialBindings.keys(), ...bindings.keys()])].sort(compare)
    .filter(entryId => initialBindings.get(entryId) !== bindings.get(entryId))
    .map(entryId => ({ entryId, assertionId: bindings.get(entryId) ?? null }));
  return {
    interpretations: interpretations.sort((a, b) => compare(a.assertionId, b.assertionId)), bindingChanges,
    axes: addedFrames.sort((a, b) => compare(frameKey(a), frameKey(b))), projection,
  };
}

function validateProjection(projection: CanonDelta): void {
  const code = 'INVALID_TEMPORAL_EFFECT';
  record(projection, code, 'Projection'); keys(projection, ['upsert', 'remove'], [], code, 'Projection'); array(projection.upsert, code, 'Upserts'); array(projection.remove, code, 'Removals');
  const ids = new Set<string>();
  for (const entry of projection.upsert) { validateCanonEntry(entry, structuralResolver); if (ids.has(entry.id)) invalid(code, 'Duplicate projected entry.'); ids.add(entry.id); }
  for (const removal of projection.remove) {
    record(removal, code, 'Removal'); keys(removal, ['id', 'reason', 'evidence'], [], code, 'Removal'); id(removal.id, code, 'Removed ID'); string(removal.reason, code, 'Removal reason'); validateEvidence(removal.evidence, structuralResolver);
    if (ids.has(removal.id)) invalid(code, 'A projected entry cannot also be removed.'); ids.add(removal.id);
  }
}

/** Replay a host-derived effect. Source ancestry checks still belong to persistence. */
export function applyTemporalEffect(state: TemporalState, effect: TemporalEffect): TemporalState {
  validateState(state);
  const code = 'INVALID_TEMPORAL_EFFECT';
  record(effect, code, 'Temporal effect'); keys(effect, ['interpretations', 'bindingChanges', 'axes', 'projection'], [], code, 'Temporal effect');
  array(effect.interpretations, code, 'Interpretations'); array(effect.bindingChanges, code, 'Binding changes'); array(effect.axes, code, 'New axes'); validateProjection(effect.projection);
  const current = new Map(state.assertions.map(item => [item.assertionId, structuredClone(item)])), bindings = new Map(state.bindings.map(item => [item.entryId, item.assertionId]));
  const frames = new Map(state.axes.map(frame => [frameKey(frame), structuredClone(frame)])), changed = new Set<string>(), changedBindings = new Set<string>();
  for (const frame of effect.axes) if (!registerFrame(frames, frame)) invalid(code, 'Effect axes must introduce new definitions exactly once.');
  for (const item of effect.interpretations) {
    validateTemporalInterpretation(item, structuralResolver);
    if (changed.has(item.assertionId)) invalid(code, 'Only one new interpretation of each assertion is allowed.'); changed.add(item.assertionId);
    const previous = current.get(item.assertionId);
    if (item.operation === 'assert') { if (previous) invalid('TEMPORAL_ASSERTION_EXISTS', 'Cannot replay a new assertion over an existing one.'); }
    else {
      requireTarget(current, item.previous!);
      if (!sameIdentity(previous!.content.entry, item.content.entry)) invalid('CANON_IDENTITY_CONFLICT', 'Replayed interpretation changed the entry identity.');
      if (previous!.status === 'retracted' && item.operation !== 'amend') invalid('TEMPORAL_ASSERTION_RETRACTED', 'Only amendment can restore a retracted assertion.');
      if (item.operation === 'retract' && serialize(previous!.content) !== serialize(item.content)) invalid(code, 'Retraction must preserve the withdrawn content.');
      if (item.operation === 'end') {
        const before = previous!.content.time, after = item.content.time;
        if (before.kind !== 'ongoing' || after.kind !== 'interval' || after.until <= before.through || after.from !== before.from || serialize(after.frame) !== serialize(before.frame)) invalid(code, 'Replayed ending changes unsupported boundaries.');
        const expected = { ...previous!.content, time: { kind: 'interval', frame: before.frame, from: before.from, until: after.until, expression: `${before.expression}\n${item.reason}`, evidence: mergeEvidence(before.evidence, item.evidence) } };
        if (serialize(expected) !== serialize(item.content)) invalid(code, 'Replayed ending must preserve content and combine the boundary evidence.');
      }
    }
    current.set(item.assertionId, structuredClone(item));
  }
  for (const change of effect.bindingChanges) {
    record(change, code, 'Binding change'); keys(change, ['entryId', 'assertionId'], [], code, 'Binding change'); id(change.entryId, code, 'Entry ID');
    if (changedBindings.has(change.entryId)) invalid(code, 'Duplicate binding change.'); changedBindings.add(change.entryId);
    if (change.assertionId === null) {
      const boundId = bindings.get(change.entryId), changeToBound = effect.interpretations.find(item => item.assertionId === boundId);
      if (!boundId || !changeToBound || !['end', 'retract'].includes(changeToBound.operation)) invalid(code, 'Only an ending or retraction of the bound assertion may clear it.'); bindings.delete(change.entryId);
    } else {
      id(change.assertionId, code, 'Assertion ID'); const item = current.get(change.assertionId);
      if (!item || item.status !== 'asserted' || item.content.entry.id !== change.entryId || bindings.get(change.entryId) === change.assertionId
        || !effect.interpretations.some(next => next.assertionId === item.assertionId && next.operation === 'assert')) invalid(code, 'Only a newly asserted interpretation may create or replace an active binding.');
      bindings.set(change.entryId, change.assertionId);
    }
  }
  for (const entry of effect.projection.upsert) {
    const assertionId = bindings.get(entry.id);
    if (!assertionId || serialize(current.get(assertionId)!.content.entry) !== serialize(entry)) invalid(code, 'Projected upsert does not match the final binding.');
  }
  for (const removal of effect.projection.remove) if (bindings.has(removal.id)) invalid(code, 'Cannot remove a still-bound entry.');
  const result: TemporalState = {
    assertions: [...current.values()].sort((a, b) => compare(a.assertionId, b.assertionId)),
    bindings: [...bindings].sort(([a], [b]) => compare(a, b)).map(([entryId, assertionId]) => ({ entryId, assertionId })),
    axes: [...frames.values()].sort((a, b) => compare(frameKey(a), frameKey(b))),
  };
  validateState(result); return result;
}
