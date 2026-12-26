import { DomainError } from '../core/validation.js';
import { hashNarrativeValue as digest } from '../narrative/planning.js';
import { applyClosureLedgerRound, validateClosureLedger } from './ledger.js';
import { CLOSURE_LEDGER_LIMITS } from './ledger-limits.js';
import { validateBookVisualRequirement } from './visual-requirement.js';
import { compileBookSourceCandidateSet, validateBookSourceCandidateJson, validateBookSourceCandidateProducer,
  validateBookSourceCandidateRecord, validateBookSourceCandidateSet } from './source-candidate-domain.js';
import type { BookSourceCandidateProducer, BookSourceCandidateSet } from './source-candidate-types.js';
import type { ClosureIssueVersion, ClosureLedger, ClosureLedgerAuthority, ClosureLedgerOperation,
  ClosureLedgerRound, ClosureSourceGrant } from './ledger-types.js';
import type { BookSourceRegistrationBatch, BookSourceRegistrationClassification, BookSourceRegistrationCompiledBatch,
  BookSourceRegistrationCompletion, BookSourceRegistrationEntry, BookSourceRegistrationMapping, BookSourceRegistrationProof,
  BookSourceRegistrationRoot, BookSourceRegistrationScope } from './source-registration-types.js';

/** Exact limits of the existing synthesis tables, in serialized UTF-8 bytes.
 * Counts only bound a single step; there is no cumulative 128-mapping limit. */
export const BOOK_SOURCE_REGISTRATION_LIMITS = Object.freeze({ mappings: 128, scopeBytes: 262144,
  roundBytes: 262144, receiptBytes: 64000, provenanceBytes: 16000, issueBytes: 262144 });
const CODE = 'BOOK_SOURCE_REGISTRATION_INVALID';
const origins = ['author-explicit', 'approved-design', 'inferred-from-prose', 'agent-artistic-choice'];
function need(value: unknown, code = CODE): asserts value {
  if (!value) throw new DomainError(code, 'Source registration requires complete ordered mappings and exact host ledger provenance.');
}
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  need(value && typeof value === 'object' && !Array.isArray(value));
  need((Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
function text(value: unknown): asserts value is string {
  need(typeof value === 'string' && value.trim().length && [...value].length <= 256 && !/[\uD800-\uDFFF\u0000]/u.test(value));
}
function hash(value: unknown): asserts value is string { need(typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)); }
function count(value: unknown, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  need(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max && !Object.is(value, -0));
}
function bytes(value: unknown) { return Buffer.byteLength(JSON.stringify(value), 'utf8'); }
function same(a: unknown, b: unknown) { return digest(a) === digest(b); }
function compareText(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0; }
function compareProducer(a: BookSourceCandidateProducer, b: BookSourceCandidateProducer) {
  return compareText(a.scopeId, b.scopeId) || compareText(a.resultId, b.resultId) || compareText(a.requestId, b.requestId)
    || a.candidateIndex - b.candidateIndex;
}
function classification(value: unknown): asserts value is BookSourceRegistrationClassification {
  validateBookSourceCandidateJson(value);
  exact(value, ['scopeId', 'scopeHash', 'resultId', 'resultHash', 'requestId', 'inputLedgerHash']);
  for (const key of ['scopeId', 'resultId', 'requestId']) text(value[key]);
  for (const key of ['scopeHash', 'resultHash', 'inputLedgerHash']) hash(value[key]);
}
function mapping(value: unknown): asserts value is BookSourceRegistrationMapping {
  need(value && typeof value === 'object');
  exact(value, ['ordinal', 'producer', 'issueId', 'origin', 'mandatory', 'reviewMode', 'inventoryMembershipHash',
    ...(Object.hasOwn(value, 'visualRequirement') ? ['visualRequirement'] : [])]);
  count(value.ordinal); validateBookSourceCandidateProducer(value.producer); text(value.issueId); hash(value.inventoryMembershipHash);
  need(origins.includes(String(value.origin)) && typeof value.mandatory === 'boolean'
    && ['narrative', 'visual', 'unsupported'].includes(String(value.reviewMode)));
  if (value.reviewMode === 'visual') {
    validateBookVisualRequirement(value.visualRequirement); need(value.origin === 'author-explicit' && value.mandatory);
  } else need(!Object.hasOwn(value, 'visualRequirement'));
}
export function validateBookSourceRegistrationRoot(value: unknown): asserts value is BookSourceRegistrationRoot {
  validateBookSourceCandidateJson(value);
  exact(value, ['version', 'candidateSet', 'classification', 'mappingCount', 'issueCount', 'requiredIssueCount', 'mappingsHash', 'hash']);
  need(value.version === 'book-source-registration-root-v1'); validateBookSourceCandidateSet(value.candidateSet); classification(value.classification);
  count(value.mappingCount); count(value.issueCount, CLOSURE_LEDGER_LIMITS.maxIssues); count(value.requiredIssueCount, value.issueCount);
  need(value.mappingCount === value.candidateSet.count && value.issueCount <= value.mappingCount);
  need(value.mappingCount === 0 ? value.issueCount === 0 : value.issueCount > 0);
  hash(value.mappingsHash); hash(value.hash); const { hash: _hash, ...body } = value;
  need(digest(body) === value.hash, 'BOOK_SOURCE_REGISTRATION_CHANGED');
  if (value.mappingCount === 0) need(value.mappingsHash === digest([]));
}
export function validateBookSourceRegistrationBatch(value: unknown): asserts value is BookSourceRegistrationBatch {
  validateBookSourceCandidateJson(value);
  exact(value, ['version', 'rootHash', 'index', 'start', 'end', 'previousBatchHash', 'expectedLedgerHash', 'mappings', 'hash']);
  need(value.version === 'book-source-registration-batch-v1'); hash(value.rootHash); count(value.index); count(value.start); count(value.end);
  hash(value.expectedLedgerHash); hash(value.hash);
  if (value.index === 0) need(value.start === 0 && value.previousBatchHash === null);
  else { hash(value.previousBatchHash); need(value.start > 0); }
  need(Array.isArray(value.mappings) && value.mappings.length > 0 && value.mappings.length <= BOOK_SOURCE_REGISTRATION_LIMITS.mappings
    && value.end === value.start + value.mappings.length);
  let previous: BookSourceCandidateProducer | null = null;
  for (const [index, item] of value.mappings.entries()) {
    mapping(item); need(item.ordinal === value.start + index);
    if (previous) need(compareProducer(previous, item.producer) < 0); previous = item.producer;
  }
  const { hash: _hash, ...body } = value; need(digest(body) === value.hash, 'BOOK_SOURCE_REGISTRATION_CHANGED');
  need(bytes(value) <= BOOK_SOURCE_REGISTRATION_LIMITS.scopeBytes);
}
function prepare(candidateSet: BookSourceCandidateSet, entries: readonly BookSourceRegistrationEntry[]) {
  validateBookSourceCandidateSet(candidateSet); need(Array.isArray(entries));
  for (const entry of entries) {
    validateBookSourceCandidateJson(entry); exact(entry as unknown, ['record', 'allocation', 'grants', ...(Object.hasOwn(entry, 'visualRequirement') ? ['visualRequirement'] : [])]);
    validateBookSourceCandidateRecord(entry.record);
  }
  const compiled = compileBookSourceCandidateSet(candidateSet.basis, entries.map(entry => entry.record));
  need(same(compiled.commitment, candidateSet) && compiled.records.length === entries.length, 'BOOK_SOURCE_REGISTRATION_CHANGED');
  const byProducer = new Map<string, BookSourceRegistrationEntry>(entries.map(entry => [digest(entry.record.producer), entry]));
  const ordered: BookSourceRegistrationEntry[] = compiled.records.map(record => byProducer.get(digest(record.producer))!);
  const mappings: BookSourceRegistrationMapping[] = [], operations = new Map<string, Extract<ClosureLedgerOperation, { kind: 'add' }>>();
  const policies = new Map<string, string>();
  for (const [ordinal, entry] of ordered.entries()) {
    const { candidate, producer } = entry.record, allocation = entry.allocation;
    exact(allocation as unknown, ['localKey', 'issueId', 'origin', 'mandatory', 'inventoryItemIds', 'sourceGrantIds']);
    need(allocation.localKey === candidate.hash && allocation.issueId === `source-issue-${digest({ taskId: candidateSet.basis.taskId, candidateHash: candidate.hash })}`);
    need(origins.includes(allocation.origin) && typeof allocation.mandatory === 'boolean');
    if (Object.hasOwn(entry, 'visualRequirement')) {
      validateBookVisualRequirement(entry.visualRequirement);
      need(candidate.criterion === 'narrative' && allocation.origin === 'author-explicit' && allocation.mandatory
        && Array.isArray(allocation.inventoryItemIds) && allocation.inventoryItemIds.includes(entry.visualRequirement.sourceId)
        && candidate.evidence.some(ref => ref.sourceId === entry.visualRequirement!.sourceId && ref.kind === 'author-explicit'
          && ref.grantId.startsWith(`visual-description-${entry.visualRequirement!.hash}-`)), 'BOOK_SOURCE_REGISTRATION_CHANGED');
    }
    need(Array.isArray(allocation.inventoryItemIds) && allocation.inventoryItemIds.length > 0
      && allocation.inventoryItemIds.length <= CLOSURE_LEDGER_LIMITS.maxInventoryItems);
    for (const id of allocation.inventoryItemIds) text(id);
    need(new Set(allocation.inventoryItemIds).size === allocation.inventoryItemIds.length
      && allocation.inventoryItemIds.includes(candidateSet.basis.sourceId)
      && candidate.evidence.every(item => allocation.inventoryItemIds.includes(item.sourceId)));
    need(Array.isArray(entry.grants) && entry.grants.length > 0 && entry.grants.length <= CLOSURE_LEDGER_LIMITS.maxGrants);
    const grants = new Map<string, ClosureSourceGrant>();
    for (const grant of entry.grants) {
      exact(grant as unknown, ['id', 'basisHash', 'kind', 'sourceId', 'textHash', 'start', 'end', 'text']);
      text(grant.id); text(grant.sourceId); hash(grant.textHash); count(grant.start); count(grant.end);
      need(grant.basisHash === candidateSet.basis.basisHash && ['prose', 'author-explicit', 'approved-design', 'inventory'].includes(grant.kind)
        && grant.end > grant.start && typeof grant.text === 'string' && grant.text.trim().length
        && [...grant.text].length === grant.end - grant.start && [...grant.text].length <= CLOSURE_LEDGER_LIMITS.maxGrantCodePoints
        && !grants.has(grant.id)); grants.set(grant.id, grant);
    }
    const evidence = candidate.evidence.map(ref => {
      // A host may narrow an original grant to the exact quoted span. Match its
      // source/range/text, not the old grant ID carried by the original response.
      const matches = entry.grants.filter(grant => grant.sourceId === ref.sourceId && grant.textHash === ref.textHash && grant.kind === ref.kind
        && grant.start <= ref.start && grant.end >= ref.end && [...grant.text].slice(ref.start - grant.start, ref.end - grant.start).join('') === ref.quote);
      const exactRange = matches.filter(grant => grant.start === ref.start && grant.end === ref.end);
      const selected = exactRange.length ? exactRange : matches.filter(grant => grant.id === ref.grantId).length
        ? matches.filter(grant => grant.id === ref.grantId) : matches;
      need(selected.length === 1, 'CLOSURE_EVIDENCE_NOT_PROVIDED');
      return { grantId: selected[0]!.id, start: ref.start, end: ref.end, quote: ref.quote };
    });
    need(Array.isArray(allocation.sourceGrantIds) && allocation.sourceGrantIds.length > 0
      && allocation.sourceGrantIds.length <= CLOSURE_LEDGER_LIMITS.maxEvidence
      && new Set(allocation.sourceGrantIds).size === allocation.sourceGrantIds.length
      && allocation.sourceGrantIds.every(id => grants.has(id)));
    const kinds = allocation.origin === 'agent-artistic-choice' ? ['prose', 'approved-design', 'inventory']
      : allocation.origin === 'inferred-from-prose' ? ['prose', 'inventory'] : [allocation.origin];
    need(evidence.some(ref => allocation.sourceGrantIds.includes(ref.grantId) && kinds.includes(grants.get(ref.grantId)!.kind)), 'CLOSURE_ORIGIN_NOT_PROVIDED');
    const value: BookSourceRegistrationMapping = { ordinal, producer, issueId: allocation.issueId, origin: allocation.origin,
      mandatory: allocation.mandatory, reviewMode: candidate.criterion === 'narrative' ? entry.visualRequirement ? 'visual' : 'narrative' : 'unsupported',
      inventoryMembershipHash: digest([...allocation.inventoryItemIds].sort(compareText)),
      ...(entry.visualRequirement ? { visualRequirement: structuredClone(entry.visualRequirement) } : {}) };
    const policy = digest({ candidate, origin: value.origin, mandatory: value.mandatory, inventoryMembershipHash: value.inventoryMembershipHash,
      ...(value.visualRequirement ? { visualRequirementHash: value.visualRequirement.hash } : {}) });
    need(!policies.has(value.issueId) || policies.get(value.issueId) === policy, 'BOOK_SOURCE_REGISTRATION_CHANGED'); policies.set(value.issueId, policy);
    const operation: Extract<ClosureLedgerOperation, { kind: 'add' }> = { kind: 'add', localKey: candidate.hash, title: candidate.title,
      question: candidate.question, disposition: value.reviewMode === 'unsupported' ? 'unavailable' : 'open', rationale: candidate.rationale, evidence, supersededBy: null };
    need(!operations.has(value.issueId) || same(operations.get(value.issueId), operation), 'BOOK_SOURCE_REGISTRATION_CHANGED');
    mappings.push(value); operations.set(value.issueId, operation);
  }
  return { ordered, mappings, operations };
}
export function compileBookSourceRegistrationRoot(candidateSet: BookSourceCandidateSet, source: BookSourceRegistrationClassification,
  entries: readonly BookSourceRegistrationEntry[]): BookSourceRegistrationRoot {
  classification(source); const { mappings } = prepare(candidateSet, entries);
  const body = { version: 'book-source-registration-root-v1' as const, candidateSet, classification: source,
    mappingCount: mappings.length, issueCount: new Set(mappings.map(item => item.issueId)).size,
    requiredIssueCount: new Set(mappings.filter(item => item.mandatory).map(item => item.issueId)).size, mappingsHash: digest(mappings) };
  return structuredClone({ ...body, hash: digest(body) });
}
function proof(value: BookSourceRegistrationProof): void {
  validateBookSourceCandidateJson(value); exact(value, ['scopeId', 'scopeHash', 'batch', 'receipt']); text(value.scopeId); hash(value.scopeHash);
  validateBookSourceRegistrationBatch(value.batch); need(value.scopeId === `source-registration-${value.scopeHash}`);
  const receipt = value.receipt;
  exact(receipt, ['roundId', 'requestHash', 'authorityHash', 'revision', 'beforeLedgerHash', 'resultLedgerHash', 'changed']);
  need(receipt.roundId === `source-registration-round-${value.batch.hash}` && receipt.beforeLedgerHash === value.batch.expectedLedgerHash);
  hash(receipt.requestHash); hash(receipt.authorityHash); hash(receipt.resultLedgerHash); count(receipt.revision); need(receipt.revision > 0);
  need(Array.isArray(receipt.changed) && receipt.changed.length <= CLOSURE_LEDGER_LIMITS.maxOperations);
  const changed = new Set<string>();
  for (const item of receipt.changed) {
    exact(item, ['issueId', 'version', 'hash']); text(item.issueId); hash(item.hash);
    need(item.version === 1 && !changed.has(item.issueId) && value.batch.mappings.some(mapping => mapping.issueId === item.issueId)); changed.add(item.issueId);
  }
  need(bytes(receipt) <= BOOK_SOURCE_REGISTRATION_LIMITS.receiptBytes);
}
/** Deterministic next host transaction, greedily bounded by every real stored
 * payload. No future batch is required to fit before a paid result is adopted. */
export function compileNextBookSourceRegistrationBatch(root: BookSourceRegistrationRoot, entries: readonly BookSourceRegistrationEntry[],
  ledger: ClosureLedger, previous: BookSourceRegistrationProof | null): BookSourceRegistrationCompiledBatch | null {
  validateBookSourceRegistrationRoot(root); validateClosureLedger(ledger);
  need(same(compileBookSourceRegistrationRoot(root.candidateSet, root.classification, entries), root), 'BOOK_SOURCE_REGISTRATION_CHANGED');
  const { ordered, mappings, operations } = prepare(root.candidateSet, entries);
  const start = previous?.batch.end ?? 0, index = previous ? previous.batch.index + 1 : 0;
  if (previous) { proof(previous); need(previous.batch.rootHash === root.hash && previous.batch.end <= root.mappingCount
    && same(previous.batch.mappings, mappings.slice(previous.batch.start, previous.batch.end))
    && ledger.rounds.some(receipt => same(receipt, previous.receipt)) && ledger.hash === previous.receipt.resultLedgerHash); }
  else need(ledger.hash === root.classification.inputLedgerHash);
  need(ledger.basisHash === root.candidateSet.basis.basisHash);
  if (start === root.mappingCount) return null;
  const heads = new Map(ledger.issues.map(issue => [issue.issueId, issue]));
  for (const [ordinal, entry] of ordered.entries()) {
    const old = heads.get(entry.allocation.issueId); if (!old) continue;
    const expected = mappings[ordinal]!;
    need(old.origin === expected.origin && old.mandatory === expected.mandatory && digest(old.inventoryItemIds) === expected.inventoryMembershipHash
      && old.title === entry.record.candidate.title && old.question === entry.record.candidate.question, 'BOOK_SOURCE_REGISTRATION_CHANGED');
    if (expected.reviewMode === 'unsupported') need(old.disposition === 'unavailable', 'CLOSURE_REVIEW_PROOF_UNSUPPORTED');
  }
  function attempt(size: number): BookSourceRegistrationCompiledBatch | null {
    const selected = mappings.slice(start, start + size), grants = new Map<string, ClosureSourceGrant>();
    const authority: ClosureLedgerAuthority = { basisHash: ledger.basisHash, allocations: [], grants: [] }, added = new Set<string>();
    const adds: ClosureLedgerOperation[] = [];
    for (const item of selected) {
      if (heads.has(item.issueId) || added.has(item.issueId)) continue;
      const entry = ordered[item.ordinal]!; authority.allocations.push(entry.allocation); adds.push(operations.get(item.issueId)!); added.add(item.issueId);
      for (const grant of entry.grants) { const old = grants.get(grant.id); need(!old || same(old, grant), 'BOOK_SOURCE_REGISTRATION_CHANGED'); grants.set(grant.id, grant); }
    }
    authority.grants = [...grants.values()];
    if (authority.grants.length > CLOSURE_LEDGER_LIMITS.maxGrants) return null;
    const body = { version: 'book-source-registration-batch-v1' as const, rootHash: root.hash, index, start, end: start + size,
      previousBatchHash: previous?.batch.hash ?? null, expectedLedgerHash: ledger.hash, mappings: selected };
    const batch: BookSourceRegistrationBatch = { ...body, hash: digest(body) };
    const scope: BookSourceRegistrationScope = { version: 'book-source-registration-scope-v1', root, batch, authority }, scopeHash = digest(scope);
    const input = { scopeId: `source-registration-${scopeHash}`, scopeHash, scope };
    const round: ClosureLedgerRound = { roundId: `source-registration-round-${batch.hash}`, basisHash: ledger.basisHash,
      expectedLedgerHash: ledger.hash, operations: adds };
    const provenance = { version: 'book-source-registration-provenance-v1' as const, rootHash: root.hash, batchHash: batch.hash, classification: root.classification };
    if (bytes(scope) > BOOK_SOURCE_REGISTRATION_LIMITS.scopeBytes || bytes(round) > BOOK_SOURCE_REGISTRATION_LIMITS.roundBytes
      || bytes(provenance) > BOOK_SOURCE_REGISTRATION_LIMITS.provenanceBytes) return null;
    const result = applyClosureLedgerRound(ledger, round, authority);
    if (bytes(result.receipt) > BOOK_SOURCE_REGISTRATION_LIMITS.receiptBytes
      || result.state.issues.slice(ledger.issues.length).some(issue => bytes(issue) > BOOK_SOURCE_REGISTRATION_LIMITS.issueBytes)) return null;
    return { input, round, provenance, result };
  }
  let best = attempt(1); need(best, 'BOOK_SOURCE_REGISTRATION_ITEM_CAPACITY');
  let low = 2, high = Math.min(BOOK_SOURCE_REGISTRATION_LIMITS.mappings, root.mappingCount - start);
  while (low <= high) { const middle = Math.floor((low + high) / 2), result = attempt(middle);
    if (result) { best = result; low = middle + 1; } else high = middle - 1; }
  return structuredClone(best);
}
/** Structural/policy coverage over host-replayed batches. This cannot establish
 * paid-response admission, actual source delivery or literary correctness. */
export function verifyBookSourceRegistration(root: BookSourceRegistrationRoot, proofs: readonly BookSourceRegistrationProof[],
  issueHeads: ReadonlyMap<string, ClosureIssueVersion>): BookSourceRegistrationCompletion {
  validateBookSourceRegistrationRoot(root); need(Array.isArray(proofs));
  const mappings: BookSourceRegistrationMapping[] = [], unique = new Map<string, BookSourceRegistrationMapping>();
  let end = 0, previous: string | null = null, ledgerHash = root.classification.inputLedgerHash, revision: number | null = null;
  for (const [index, item] of proofs.entries()) {
    proof(item); const batch = item.batch;
    need(batch.rootHash === root.hash && batch.index === index && batch.start === end && batch.end <= root.mappingCount
      && batch.previousBatchHash === previous && batch.expectedLedgerHash === ledgerHash, 'BOOK_SOURCE_REGISTRATION_INCOMPLETE');
    if (revision !== null) need(item.receipt.revision === revision + 1);
    const { resultLedgerHash: _hash, ...commitment } = item.receipt;
    need(item.receipt.resultLedgerHash === digest({ version: 1, basisHash: root.candidateSet.basis.basisHash, ...commitment }));
    for (const mapping of batch.mappings) {
      const earlier = mappings.at(-1); if (earlier) need(compareProducer(earlier.producer, mapping.producer) < 0);
      need(mapping.issueId === `source-issue-${digest({ taskId: root.candidateSet.basis.taskId, candidateHash: mapping.producer.candidateHash })}`);
      const head = issueHeads.get(mapping.issueId);
      need(head && head.origin === mapping.origin && head.mandatory === mapping.mandatory
        && head.inventoryItemIds.includes(root.candidateSet.basis.sourceId) && digest(head.inventoryItemIds) === mapping.inventoryMembershipHash,
      'CLOSURE_INVENTORY_ISSUE_CHANGED');
      if (mapping.reviewMode === 'unsupported') need(head.disposition === 'unavailable', 'CLOSURE_REVIEW_PROOF_UNSUPPORTED');
      if (mapping.visualRequirement) need(head.inventoryItemIds.includes(mapping.visualRequirement.sourceId), 'CLOSURE_INVENTORY_ISSUE_CHANGED');
      const old = unique.get(mapping.issueId);
      need(!old || old.origin === mapping.origin && old.mandatory === mapping.mandatory && old.reviewMode === mapping.reviewMode
        && old.inventoryMembershipHash === mapping.inventoryMembershipHash && old.visualRequirement?.hash === mapping.visualRequirement?.hash, 'BOOK_SOURCE_REGISTRATION_CHANGED');
      unique.set(mapping.issueId, mapping); mappings.push(mapping);
    }
    end = batch.end; previous = batch.hash; ledgerHash = item.receipt.resultLedgerHash; revision = item.receipt.revision;
  }
  need(end === root.mappingCount && digest(mappings) === root.mappingsHash && unique.size === root.issueCount
    && [...unique.values()].filter(item => item.mandatory).length === root.requiredIssueCount, 'BOOK_SOURCE_REGISTRATION_INCOMPLETE');
  need(digest({ version: root.candidateSet.version, basis: root.candidateSet.basis, order: root.candidateSet.order,
    producers: mappings.map(item => item.producer) }) === root.candidateSet.hash, 'BOOK_SOURCE_REGISTRATION_CHANGED');
  return { rootHash: root.hash, lastBatchHash: previous, ledgerHash };
}
