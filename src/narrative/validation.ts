import { DomainError } from '../core/domain.js';

export function fail(code: string, message: string): never { throw new DomainError(code, message); }
export function object(value: unknown, code: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(code, 'Expected a plain object.');
}
export function fields(value: Record<string, unknown>, required: string[], optional: string[], code: string): void {
  const allowed = new Set([...required, ...optional]);
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !allowed.has(key))) fail(code, 'Missing or unknown fields.');
}
export function text(value: unknown, code: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || /[\uD800-\uDFFF\0]/u.test(value)) fail(code, 'Expected nonempty well-formed text.');
}
export function id(value: unknown, code: string): asserts value is string {
  text(value, code);
  if (/[\s\u0000-\u001f\u007f]/u.test(value)) fail(code, 'IDs must not contain whitespace or controls.');
}
export function integer(value: unknown, minimum: number, code: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) fail(code, 'Expected a safe integer in range.');
}
export function finite(value: unknown, code: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(code, 'Expected a finite story-time ordinal.');
}
export function array(value: unknown, code: string): asserts value is unknown[] {
  if (!Array.isArray(value)) fail(code, 'Expected an array.');
}
export function ids(value: unknown, code: string): asserts value is string[] {
  array(value, code);
  const seen = new Set<string>();
  for (const item of value) { id(item, code); if (seen.has(item)) fail(code, 'Duplicate ID.'); seen.add(item); }
}
