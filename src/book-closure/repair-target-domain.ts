import { DomainError, hash, integer, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { compileBookReviewDocument, verifyBookReviewDocumentPages } from './review-document-pages.js';
import { validateBookVisualRequirement, type BookVisualRequirement } from './visual-requirement.js';
import type { BookAggregateConcern } from './aggregate-review-types.js';
import type { ClosureIssueVersion } from './ledger-types.js';
import type { CompiledBookReviewDocument } from './review-document-types.js';
import type { BookRepairRawReference, BookRepairTargetBasis, BookRepairTargetCommitment, BookRepairTargetDocument,
  BookRepairTargetIdentity, BookRepairTargetSource, CompiledBookRepairTargetUniverse } from './repair-target-types.js';

const CODE = 'BOOK_REPAIR_TARGET_INVALID';
const ORDER = 'issues-id-then-concern-producer-v1' as const;
const BASIS = ['projectId', 'taskId', 'runId', 'basisHash', 'ledgerHash'];
const RAW = ['requestId', 'outputId', 'outputHash', 'toolCallId', 'argumentsHash'];
const ISSUE = ['issueId', 'version', 'previousHash', 'roundRevision', 'origin', 'mandatory', 'inventoryItemIds',
  'title', 'question', 'disposition', 'rationale', 'evidence', 'supersededBy', 'hash'];

function need(value: unknown): asserts value {
  if (!value) throw new DomainError(CODE, 'Repair targets must preserve exact current identities, distinct producers and independently retained raw provenance.');
}
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  record(value, CODE, 'Repair target');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  need(Reflect.ownKeys(value).every(key => typeof key === 'string'));
  for (const item of Object.values(descriptors)) need(item.enumerable && Object.hasOwn(item, 'value'));
  keys(value, fields, [], CODE, 'Repair target');
}
function list(value: unknown, maximum = Number.MAX_SAFE_INTEGER): asserts value is unknown[] {
  need(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype && value.length <= maximum);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  need(Reflect.ownKeys(value).length === value.length + 1);
  for (let index = 0; index < value.length; index++) {
    const item = descriptors[String(index)]; need(item && item.enumerable && Object.hasOwn(item, 'value'));
  }
}
function count(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): asserts value is number {
  integer(value, minimum, CODE, 'Repair target count/index', maximum); need(!Object.is(value, -0));
}
function text(value: unknown, maximum: number): asserts value is string {
  string(value, CODE, 'Repair target text'); need([...value].length <= maximum);
}
function id(value: unknown, maximum = 256): asserts value is string {
  text(value, maximum); need(!/[\u0000-\u001f\u007f]/u.test(value));
}
function digest(value: unknown): asserts value is string { hash(value, CODE, 'Repair target hash'); }
function basisShape(value: unknown): asserts value is BookRepairTargetBasis {
  exact(value, BASIS);
  for (const key of ['projectId', 'taskId', 'runId']) id(value[key]);
  digest(value.basisHash); digest(value.ledgerHash);
}
function rawShape(value: unknown): asserts value is BookRepairRawReference {
  exact(value, RAW); id(value.requestId); id(value.outputId); id(value.toolCallId, 512);
  digest(value.outputHash); digest(value.argumentsHash);
}
/** Canonicalization is used only after strict field validation. It preserves
 * all string contents and array order; it is never used to reconstruct raw. */
function canonical(value: unknown): string {
  const copy = (item: unknown): unknown => Array.isArray(item) ? item.map(copy)
    : item && typeof item === 'object'
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, copy((item as Record<string, unknown>)[key])])) : item;
  return JSON.stringify(copy(value));
}
function clone<T>(value: T): T { return JSON.parse(canonical(value)) as T; }
function evidence(value: unknown, maximum: number, unique = true): void {
  list(value, maximum); const seen = new Set<string>();
  for (const item of value) {
    exact(item, ['grantId', 'sourceId', 'textHash', 'kind', 'start', 'end', 'quote']);
    id(item.grantId); id(item.sourceId); digest(item.textHash);
    need(typeof item.kind === 'string' && ['prose', 'author-explicit', 'approved-design', 'inventory'].includes(item.kind));
    count(item.start); count(item.end, item.start + 1); text(item.quote, 2000);
    need([...item.quote].length === item.end - item.start);
    const key = canonical(item); need(!unique || !seen.has(key)); seen.add(key);
  }
}
function issueShape(value: unknown): asserts value is ClosureIssueVersion {
  exact(value, ISSUE); id(value.issueId); count(value.version, 1); count(value.roundRevision, 1);
  if (value.version === 1) need(value.previousHash === null); else digest(value.previousHash);
  need(typeof value.origin === 'string' && ['author-explicit', 'approved-design', 'inferred-from-prose', 'agent-artistic-choice'].includes(value.origin));
  need(typeof value.mandatory === 'boolean'); list(value.inventoryItemIds, 250000);
  for (const item of value.inventoryItemIds) id(item);
  need(new Set(value.inventoryItemIds).size === value.inventoryItemIds.length);
  text(value.title, 300); text(value.question, 50000); text(value.rationale, 2000);
  // Only current unresolved heads are repair targets. The host must establish
  // currentness from a complete replayed ledger, not from this pure validator.
  need(value.disposition === 'open' || value.disposition === 'unavailable'); need(value.supersededBy === null);
  evidence(value.evidence, 32, false); need((value.evidence as unknown[]).length > 0); digest(value.hash);
  const { hash: _hash, ...body } = value; need(value.hash === hashNarrativeValue(body));
}
function concernShape(value: unknown): asserts value is BookAggregateConcern {
  exact(value, ['title', 'detail', 'repair', 'evidence', 'hash']); text(value.title, 300); text(value.detail, 4000);
  need(value.repair === 'write' || value.repair === 'revise'); evidence(value.evidence, 8); digest(value.hash);
  const { hash: _hash, ...body } = value; need(value.hash === hashNarrativeValue(body));
}

/** Structure only. A reference does not establish ledger currentness, producer
 * adoption, target-set completeness, or actual model reading. */
export function validateBookRepairTargetIdentity(value: unknown): asserts value is BookRepairTargetIdentity {
  record(value, CODE, 'Repair target identity');
  // Inspect the descriptor rather than invoking a hostile discriminant getter.
  const kind = Object.getOwnPropertyDescriptor(value, 'kind'); need(kind && Object.hasOwn(kind, 'value'));
  if (kind.value === 'issue') {
    exact(value, ['kind', 'issueId', 'version', 'hash', 'ledgerHash']);
    id(value.issueId); count(value.version, 1); digest(value.hash); digest(value.ledgerHash);
  } else {
    exact(value, ['kind', 'scopeId', 'resultId', 'requestId', 'index', 'hash']); need(value.kind === 'concern');
    id(value.scopeId); id(value.resultId); id(value.requestId); count(value.index, 0, 15); digest(value.hash);
  }
}

/** Validate only the compact envelope, never its claimed membership/read state. */
export function validateBookRepairTargetCommitment(value: unknown): asserts value is BookRepairTargetCommitment {
  exact(value, ['version', 'basis', 'order', 'count', 'issueCount', 'concernCount', 'hash']);
  need(value.version === 'book-repair-target-universe-v1' && value.order === ORDER); basisShape(value.basis);
  count(value.count); count(value.issueCount); count(value.concernCount); digest(value.hash);
  need(Number.isSafeInteger(value.issueCount + value.concernCount) && value.count === value.issueCount + value.concernCount);
}

function targetDocument(basis: BookRepairTargetBasis, source: BookRepairTargetSource, detached = true): BookRepairTargetDocument {
  basisShape(basis); record(source, CODE, 'Repair target source');
  const kind = Object.getOwnPropertyDescriptor(source, 'kind'); need(kind && Object.hasOwn(kind, 'value'));
  const header = { version: 'book-repair-target-document-v1' as const, representation: 'canonical-target-json' as const, basis: clone(basis) };
  if (kind.value === 'issue') {
    exact(source, ['kind', 'issue', 'ledgerHash', 'raw', ...(Object.hasOwn(source, 'visualRequirement') ? ['visualRequirement'] : [])]); issueShape(source.issue); digest(source.ledgerHash); rawShape(source.raw);
    need(source.ledgerHash === basis.ledgerHash);
    let visualRequirement: BookVisualRequirement | undefined;
    if (Object.hasOwn(source, 'visualRequirement')) {
      validateBookVisualRequirement(source.visualRequirement);
      need(source.issue.mandatory && source.issue.origin === 'author-explicit' && source.issue.inventoryItemIds.includes(source.visualRequirement.sourceId));
      visualRequirement = source.visualRequirement;
    }
    return { ...header, raw: clone(source.raw), identity: { kind: 'issue', issueId: source.issue.issueId,
      version: source.issue.version, hash: source.issue.hash, ledgerHash: source.ledgerHash }, value: detached ? clone(source.issue) : source.issue,
      ...(visualRequirement ? { visualRequirement: clone(visualRequirement) } : {}) };
  }
  exact(source, ['kind', 'scopeId', 'resultId', 'requestId', 'index', 'concern', 'raw']); need(source.kind === 'concern');
  id(source.scopeId); id(source.resultId); id(source.requestId); count(source.index, 0, 15);
  concernShape(source.concern); rawShape(source.raw); need(source.requestId === source.raw.requestId);
  return { ...header, raw: clone(source.raw), identity: { kind: 'concern', scopeId: source.scopeId,
    resultId: source.resultId, requestId: source.requestId, index: source.index, hash: source.concern.hash }, value: detached ? clone(source.concern) : source.concern };
}

function compareText(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
/** Fixed JavaScript ordinal (UTF-16 code-unit) comparison, never localeCompare:
 * issue IDs first, then concern scope/result/request IDs and numeric index. */
function compareTargets(a: BookRepairTargetDocument, b: BookRepairTargetDocument): number {
  const left = a.identity, right = b.identity;
  if (left.kind === 'issue') return right.kind === 'issue' ? compareText(left.issueId, right.issueId) : -1;
  if (right.kind === 'issue') return 1;
  return compareText(left.scopeId, right.scopeId) || compareText(left.resultId, right.resultId)
    || compareText(left.requestId, right.requestId) || left.index - right.index;
}

/** Compile ONLY from the host's complete replayed current issue heads and real
 * producer records. Arbitrary inputs cannot prove that this universe is complete.
 * The full result stays host-side; only its commitment or selected pages belong
 * in model prompts. No 64/128 whole-universe serialization limit is introduced. */
function compileUniverse(basis: BookRepairTargetBasis, sources: readonly BookRepairTargetSource[], detached: boolean): CompiledBookRepairTargetUniverse {
  basisShape(basis); list(sources);
  const targets = sources.map(source => targetDocument(basis, source, detached)).sort(compareTargets);
  const issues = new Set<string>(), producers = new Set<string>(), scopes = new Map<string, string>(), results = new Map<string, string>();
  const requests = new Map<string, string>(), outputs = new Map<string, string>(), calls = new Map<string, string>();
  const consistent = (map: Map<string, string>, key: string, value: string) => {
    const old = map.get(key); need(old === undefined || old === value); map.set(key, value);
  };
  let issueCount = 0;
  for (const target of targets) {
    const identity = target.identity, raw = target.raw;
    consistent(requests, raw.requestId, canonical([raw.outputId, raw.outputHash]));
    consistent(outputs, raw.outputId, canonical([raw.requestId, raw.outputHash]));
    consistent(calls, canonical([raw.requestId, raw.toolCallId]), raw.argumentsHash);
    if (identity.kind === 'issue') {
      // One immutable epoch contains one current version per issue, including
      // when a caller supplies two different self-consistently hashed versions.
      need(!issues.has(identity.issueId)); issues.add(identity.issueId); issueCount++;
    } else {
      const producer = canonical([identity.scopeId, identity.index]); need(!producers.has(producer)); producers.add(producer);
      consistent(scopes, identity.scopeId, canonical([identity.resultId, identity.requestId, raw]));
      consistent(results, identity.resultId, canonical([identity.scopeId, identity.requestId, raw]));
    }
  }
  const header = { version: 'book-repair-target-universe-v1' as const, basis: clone(basis), order: ORDER,
    count: targets.length, issueCount, concernCount: targets.length - issueCount };
  const commitment: BookRepairTargetCommitment = { ...header,
    hash: hashNarrativeValue({ ...header, targets: targets.map(target => ({ identity: target.identity, raw: target.raw,
      ...('visualRequirement' in target && target.visualRequirement ? { visualRequirementHash: target.visualRequirement.hash } : {}) })) }) };
  return { commitment, targets };
}

export function compileBookRepairTargetUniverse(basis: BookRepairTargetBasis, sources: readonly BookRepairTargetSource[]): CompiledBookRepairTargetUniverse {
  return compileUniverse(basis, sources, true);
}

/** Same commitment, without cloning full target bodies or compiling any pages.
 * Bodies are still strictly validated against their immutable identity hashes. */
export function compileBookRepairTargetCommitment(basis: BookRepairTargetBasis, sources: readonly BookRepairTargetSource[]): BookRepairTargetCommitment {
  return compileUniverse(basis, sources, false).commitment;
}

/** Recompute from host authority; a self-signed smaller/rebound commitment fails.
 * This verification still does not prove any model delivery or repair success. */
export function verifyBookRepairTargetUniverse(basis: BookRepairTargetBasis, sources: readonly BookRepairTargetSource[], commitment: unknown): void {
  validateBookRepairTargetCommitment(commitment);
  need(canonical(commitment) === canonical(compileBookRepairTargetCommitment(basis, sources)));
}

function documentInput(basis: BookRepairTargetBasis, source: BookRepairTargetSource) {
  const target = targetDocument(basis, source);
  return { source: { projectId: basis.projectId, taskId: basis.taskId, runId: basis.runId, basisHash: basis.basisHash,
    kind: target.identity.kind, sourceId: `repair-target-${hashNarrativeValue(target.identity)}`, sourceHash: hashNarrativeValue(target) },
  text: canonical(target) };
}

/** The page text is exact canonical TARGET JSON, not original response bytes.
 * Its independently retained raw identity is inside that canonical document. */
export function compileBookRepairTargetDocument(basis: BookRepairTargetBasis, source: BookRepairTargetSource): CompiledBookReviewDocument {
  const input = documentInput(basis, source); return compileBookReviewDocument(input.source, input.text);
}

/** Recompile the canonical document from a trusted full target, never from the
 * candidate page text or candidate hashes. Actual raw authority remains separate. */
export function verifyBookRepairTargetDocument(basis: BookRepairTargetBasis, source: BookRepairTargetSource, manifest: unknown, pages: unknown): void {
  const input = documentInput(basis, source); verifyBookReviewDocumentPages(input.source, input.text, manifest, pages);
}
