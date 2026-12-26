import { hash as cryptoHash } from 'node:crypto';
import type { CanonEntry, SourceSpan } from './types.js';

export class DomainError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'DomainError';
  }
}

const HASH_PATTERN = /^[a-f0-9]{64}$/u;

/** A code point occupies one or two UTF-16 units. Only ambiguous lengths
 * need a scan, even when a review rechecks a whole serialized document. */
export function withinCodePointLimit(text: string, maximum: number): boolean {
  if (text.length <= maximum) return true;
  if (text.length > 2 * maximum) return false;
  let count = 0;
  for (const _ of text) if (++count > maximum) return false;
  return count <= maximum;
}

export function invalid(code: string, message: string): never {
  throw new DomainError(code, message);
}

export function record(value: unknown, code: string, name: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(code, `${name} must be an object`);
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(code, `${name} must be a plain object`);
}

export function keys(value: Record<string, unknown>, required: string[], optional: string[], code: string, name: string): void {
  const allowed = new Set([...required, ...optional]);
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !allowed.has(key))) {
    invalid(code, `${name} contains missing or unknown fields`);
  }
}

export function string(value: unknown, code: string, name: string, allowEmpty = false): asserts value is string {
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0') || (!allowEmpty && !value.trim())) {
    invalid(code, `${name} must be a well-formed ${allowEmpty ? '' : 'nonempty '}string without NUL`);
  }
}

export function id(value: unknown, code: string, name: string): asserts value is string {
  string(value, code, name);
  if (/[\s\u0000-\u001f\u007f]/u.test(value)) invalid(code, `${name} cannot contain whitespace or control characters`);
}

export function integer(value: unknown, minimum: number, code: string, name: string, maximum = Number.MAX_SAFE_INTEGER): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    invalid(code, `${name} must be an integer between ${minimum} and ${maximum}`);
  }
}

export function array(value: unknown, code: string, name: string): asserts value is unknown[] {
  if (!Array.isArray(value)) invalid(code, `${name} must be an array`);
}

export function hash(value: unknown, code: string, name: string): asserts value is string {
  if (typeof value !== 'string' || !HASH_PATTERN.test(value)) invalid(code, `${name} must be a SHA-256 hexadecimal digest`);
}

/** Hash exact UTF-8 content; reject lone surrogates that UTF-8 would silently replace. */
export function hashText(text: string): string {
  if (typeof text !== 'string' || !text.isWellFormed()) invalid('INVALID_TEXT', 'Text must be a well-formed string');
  return cryptoHash('sha256', text, 'hex');
}

export function validateCandidateText(text: string): void {
  string(text, 'INVALID_TEXT', 'Candidate text');
}

export function validateEvidence(value: unknown, resolveSpan: (span: SourceSpan) => boolean): void {
  const code = 'INVALID_EVIDENCE';
  array(value, code, 'Evidence');
  if (value.length === 0) invalid(code, 'Evidence must include at least one source span');
  const seen = new Set<string>();
  for (const span of value) {
    record(span, code, 'Source span');
    keys(span, ['revisionId', 'start', 'end', 'quote'], [], code, 'Source span');
    id(span.revisionId, code, 'Source revision ID');
    integer(span.start, 0, code, 'Span start');
    integer(span.end, 1, code, 'Span end');
    string(span.quote, code, 'Span quote');
    if (span.end <= span.start || [...span.quote].length !== span.end - span.start) {
      invalid(code, 'Span offsets must match the quote length in Unicode code points');
    }
    const key = JSON.stringify([span.revisionId, span.start, span.end]);
    if (seen.has(key)) invalid(code, 'Evidence contains a duplicate source span');
    seen.add(key);
    const sourceSpan: SourceSpan = { revisionId: span.revisionId, start: span.start, end: span.end, quote: span.quote };
    let resolved: boolean;
    try {
      resolved = resolveSpan(sourceSpan);
    } catch {
      invalid(code, 'Source span resolution failed');
    }
    if (resolved !== true) invalid(code, 'Source span does not resolve to an allowed original text');
  }
}

export function validateCanonEntry(value: unknown, resolveSpan: (span: SourceSpan) => boolean): asserts value is CanonEntry {
  const code = 'INVALID_DELTA';
  record(value, code, 'Canon entry');
  keys(value, ['id', 'layer', 'subject', 'value', 'evidence'], ['holder'], code, 'Canon entry');
  id(value.id, code, 'Canon entry ID');
  if (typeof value.layer !== 'string' || !['fact', 'knowledge', 'belief', 'reader', 'plan', 'rule', 'promise'].includes(value.layer)) invalid(code, 'Unknown canon layer');
  string(value.subject, code, 'Canon subject');
  string(value.value, code, 'Canon value');
  if (value.layer === 'knowledge' || value.layer === 'belief') string(value.holder, code, 'Knowledge or belief holder');
  else if (Object.hasOwn(value, 'holder')) invalid(code, 'Only knowledge and belief entries may specify a holder');
  validateEvidence(value.evidence, resolveSpan);
}
