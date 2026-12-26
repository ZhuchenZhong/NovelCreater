import type { CheckReport, SourceSpan } from './types';
import { Value } from 'typebox/value';
import { temporalDeltaSchema } from '../../src/temporal/schema';
import { storyStateDeltaSchema } from '../../src/network/schema';
import type { StateDelta } from '../../src/temporal/types';

export function isRecord(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const oneOf = (value: unknown, choices: string[]) => typeof value === 'string' && choices.includes(value);

/** Rendering guard only. It does not resolve sources or authorize acceptance. */
export function isEvidenceFormat(value: unknown): value is SourceSpan[] {
  return Array.isArray(value) && value.length > 0 && value.every(span => isRecord(span)
    && text(span.revisionId) && text(span.quote) && typeof span.start === 'number' && typeof span.end === 'number'
    && Number.isSafeInteger(span.start) && Number.isSafeInteger(span.end) && span.start >= 0 && span.end > span.start
    && [...span.quote].length === span.end - span.start);
}

type DisplayReport = Pick<CheckReport, 'kind' | 'status' | 'summary' | 'issues' | 'proposedDelta'>;
/** Raw observations can be incomplete even though they are valid audit records. */
export function isReportFormat(value: unknown): value is DisplayReport {
  if (!isRecord(value) || !oneOf(value.kind, ['continuity', 'state', 'style'])
    || !oneOf(value.status, ['pass', 'fail', 'unavailable']) || typeof value.summary !== 'string'
    || !Array.isArray(value.issues) || !value.issues.every(issue => isRecord(issue) && text(issue.code)
      && oneOf(issue.severity, ['critical', 'major', 'minor']) && text(issue.message) && isEvidenceFormat(issue.evidence))) return false;
  if (!Object.hasOwn(value, 'proposedDelta')) return value.kind !== 'state' || value.status !== 'pass';
  return value.kind === 'state' && isStateDeltaFormat(value.proposedDelta);
}

/** Shape and source coordinates only; identity/support resolution belongs to the host. */
function isStateDeltaFormat(delta: unknown): delta is StateDelta {
  if (isRecord(delta) && delta.version === 3) {
    return Value.Check(storyStateDeltaSchema, delta) && isStateDeltaFormat(delta.state)
      && delta.network.operations.every(operation => isEvidenceFormat(operation.evidence));
  }
  if (isRecord(delta) && Object.hasOwn(delta, 'version')) {
    if (!Value.Check(temporalDeltaSchema, delta)) return false;
    return delta.operations.every(operation => isEvidenceFormat(operation.evidence) && (!('content' in operation) ||
      isEvidenceFormat(operation.content.entry.evidence) && [operation.content.time, operation.content.about].every(extent => !extent || !('evidence' in extent) || isEvidenceFormat(extent.evidence))));
  }
  return isRecord(delta) && Array.isArray(delta.upsert) && Array.isArray(delta.remove)
    && delta.upsert.every(entry => isRecord(entry) && text(entry.id)
      && oneOf(entry.layer, ['fact', 'knowledge', 'belief', 'reader', 'plan', 'rule', 'promise'])
      && text(entry.subject) && text(entry.value) && isEvidenceFormat(entry.evidence)
      && (entry.layer === 'knowledge' || entry.layer === 'belief' ? text(entry.holder) : !Object.hasOwn(entry, 'holder')))
    && delta.remove.every(entry => isRecord(entry) && text(entry.id) && text(entry.reason) && isEvidenceFormat(entry.evidence));
}
