import { type BookReviewRecoveryPermit, assertBookReviewResultOwner } from './execution-persistence.js';
import type { DatabaseSync } from 'node:sqlite';
import { assertMaterialApplicationChild } from '../creation/material-application-persistence.js';
import { materialImpactReviewContext, type MaterialImpactReviewContext } from '../creation/material-impact-context.js';
import { DomainError, hashText } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { bookReviewBasisCurrent } from './task-source.js';
import { bookReviewSynthesisRunRow, bookReviewSynthesisSources, loadBookReviewClosureLedger } from './synthesis-persistence.js';
import { restoreClosureInventory } from './inventory-fragments.js';
import { closureInventoryCanonicalText } from './inventory.js';
import { applyClosureLedgerRound } from './ledger.js';
import { closureInventoryAssessmentHash } from './inventory-assessment.js';
import { closureSourceReviewNodeHash, validateClosureSourceReviewCoverage } from './source-review-coverage.js';
import { validateBookSourceReviewInput, validateBookSourceReviewSubmission, collectBookSourceReviewCandidates } from './source-review-domain.js';
import type { BookSourceReviewInputV1 as BookSourceReviewInput, BookSourceReviewScopeV1 as BookSourceReviewScope, BookSourceReviewSubmissionV1 as BookSourceReviewSubmission, BookSourceReviewCandidate, BookSourceReviewInput as AnySourceInput, BookSourceReviewSubmission as AnySourceSubmission } from './source-review-types.js';
import { BookSourceReviewV2Persistence, sourceReviewV2Authority, sourceReviewV2Aggregate, sourceReviewV2IssueMode, sourceReviewV2IssueProducer, sourceReviewV2IssueVisualRequirement, sourceReviewV2IssuePolicy, createSourceReviewV2Replay, sourceReviewV2PhaseComplete } from './source-review-v2-persistence.js';
import type { StoredBookSourceReviewV2 } from './source-review-v2-persistence.js';
import type { BookReviewLease } from './task-types.js';
import type { BookReviewSynthesisRun } from './synthesis-persistence-types.js';
import type { BookReviewRequestBinding, BookReviewDelivery } from './execution-types.js';
import type { BookReviewRawOutput } from './leaf-types.js';
import type { ClosureInventoryItem } from './inventory-types.js';
import type { ClosureIssueEvidence, ClosureLedger, ClosureLedgerRound, ClosureLedgerAuthority, ClosureSourceGrant } from './ledger-types.js';
import type { ClosureSourceReviewManifest, ClosureSourceReviewNode, ClosureSourceReviewProof } from './source-review-coverage.js';
import type { ClosureInventoryAssessment, ClosureInventoryAssessmentReceiptV2, ClosureInventoryAssessmentAuthorityV2 } from './inventory-assessment-types.js';
import { issueV2PassesComplete } from './issue-review-v2-work.js';
import { bookSourceReviewInputImage } from './source-review-image.js';
import type { BookIssueReviewScopeV2, BookIssueReviewSubmissionV2 } from './issue-review-types.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
function need(value: unknown, code = 'BOOK_SOURCE_REVIEW_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Source review requires all original parts, admitted dependency results and exact immutable source evidence.');
}
function bounded(value: unknown, max = 262144): string {
  const text = JSON.stringify(value); need(Buffer.byteLength(text) <= max, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); return text;
}
export interface StoredBookSourceReviewV1 {
  id: string; projectId: string; taskId: string; runId: string; scopeId: string; requestId: string;
  submission: BookSourceReviewSubmission; hash: string; createdAt: number;
}
export interface BookSourceReviewProgress { runId: string; sourceCount: number; classifiedSources: number; partRequests: number;
  reduceRequests: number; unavailableSources: number; pendingScopeId: string | null }
interface Work { input: BookSourceReviewInput; result: StoredBookSourceReviewV1 | null }
export interface Frozen { manifest: ClosureSourceReviewManifest; logical: Map<string, ClosureInventoryItem>; physical: Map<string, ClosureInventoryItem>;
  materialImpact?: MaterialImpactReviewContext;
  legacyImageSources?: ReadonlySet<string>; legacyVisualRequirementSources?: ReadonlySet<string> }
export function frozenSources(db: DatabaseSync, run: BookReviewSynthesisRun): Frozen {
  const source = bookReviewSynthesisSources(db, run);
  const seen = new Set<string>(), legacyImageSources = new Set<string>(), legacyVisualRequirementSources = new Set<string>();
  for (const row of db.prepare("SELECT payload FROM book_review_work_scopes WHERE run_id=? AND purpose='source-part' ORDER BY ordinal").all(run.id)) {
    const scope = parse<AnySourceInput['scope']>(row.payload);
    if (!scope.source.requiresPixels || seen.has(scope.source.itemId)) continue;
    seen.add(scope.source.itemId);
    if (scope.version !== 'book-source-review-scope-v2' || !Object.hasOwn(scope, 'visual')) legacyImageSources.add(scope.source.itemId);
    if (scope.version !== 'book-source-review-scope-v2' || !Object.hasOwn(scope, 'visualRequirement')) legacyVisualRequirementSources.add(scope.source.itemId);
  }
  const materialImpact = materialImpactReviewContext(source.basis);
  return { ...(materialImpact ? { materialImpact } : {}), manifest: source.manifest, logical: new Map(restoreClosureInventory(source.inventory).items.map(item => [item.id, item])),
    physical: new Map(source.inventory.items.map(item => [item.id, item])), legacyImageSources, legacyVisualRequirementSources };
}
function inputFor(scope: BookSourceReviewScope): BookSourceReviewInput {
  const scopeHash = hash(scope), input = { scopeId: `source-scope-${scopeHash}`, scopeHash, scope };
  validateBookSourceReviewInput(input); return input;
}
function resultRow(row: Row): StoredBookSourceReviewV1 {
  return { id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id), runId: String(row.run_id),
    scopeId: String(row.scope_id), requestId: String(row.request_id), submission: parse(row.payload), hash: String(row.hash), createdAt: Number(row.created_at) };
}
function work(db: DatabaseSync, run: BookReviewSynthesisRun): Work[] {
  return db.prepare("SELECT * FROM book_review_work_scopes WHERE run_id=? AND stage='synthesis' AND purpose IN ('source-part','source-reduce','source-classify') ORDER BY ordinal").all(run.id).map(row => {
    const input = inputFor(parse(row.payload)); need(row.id === input.scopeId && row.hash === input.scopeHash && row.purpose === input.scope.purpose);
    const saved = db.prepare('SELECT * FROM book_review_work_results WHERE scope_id=?').get(row.id!);
    const result = saved ? resultRow(saved) : null;
    if (result) { need(result.hash === hash(result.submission)); validateBookSourceReviewSubmission(result.submission, input); }
    return { input, result };
  });
}
function kind(item: ClosureInventoryItem): ClosureSourceGrant['kind'] {
  return item.origin === 'author-explicit' ? 'author-explicit' : item.origin === 'approved-design' ? 'approved-design' : 'inventory';
}
function sourceText(item: ClosureInventoryItem): string { return closureInventoryCanonicalText(item); }
export function requiresIssue(item: ClosureInventoryItem): boolean {
  // A model's writerGuidance origin or an author-supplied reference is not a hard author requirement.
  return item.kind === 'author-expectation' || item.kind !== 'author-text-fragment' && !!item.content && typeof item.content === 'object'
    && 'authority' in item.content && item.content.authority === 'author-requirement';
}
export function grant(item: ClosureInventoryItem, basisHash: string, start: number, end: number): ClosureSourceGrant {
  const text = sourceText(item), textHash = hashText(text), slice = [...text].slice(start, end).join('');
  need(start >= 0 && end > start && end <= [...text].length && end - start <= 8000 && slice.trim());
  return { id: `source-grant-${hash({ basisHash, sourceId: item.id, textHash, start, end })}`, basisHash,
    kind: kind(item), sourceId: item.id, textHash, start, end, text: slice };
}
/** Source JSON is an exact original record, never proof that any prose event occurred. */
export function bookSourceEvidenceResolver(db: DatabaseSync, run: BookReviewSynthesisRun) {
  const frozen = frozenSources(db, run);
  return (evidence: ClosureIssueEvidence): ClosureSourceGrant => {
    const item = frozen.logical.get(evidence.sourceId); need(item, 'BOOK_REVIEW_SOURCE_CHANGED');
    const value = grant(item, run.basisHash, evidence.start, evidence.end);
    need(value.kind === evidence.kind && value.textHash === evidence.textHash && value.text === evidence.quote, 'BOOK_REVIEW_SOURCE_CHANGED'); return value;
  };
}
function sourceIssueReviewModeV1(db: DatabaseSync, run: BookReviewSynthesisRun, issueId: string): 'unsupported' | undefined {
  const row = db.prepare(`SELECT s.payload scope,r.payload result FROM book_review_issue_versions i
    JOIN book_review_ledger_rounds l ON l.id=i.round_id JOIN book_review_work_scopes s ON s.id=l.scope_id
    JOIN book_review_work_results r ON r.scope_id=s.id WHERE i.run_id=? AND i.issue_id=? AND i.version=1 AND s.stage='synthesis'`).get(run.id, issueId);
  if (!row) return undefined;
  const input = inputFor(parse(row.scope)), submission = parse<BookSourceReviewSubmission>(row.result);
  const candidate = collectBookSourceReviewCandidates(input, submission).find(value => `source-issue-${hash({ taskId: run.taskId, candidateHash: value.hash })}` === issueId);
  need(candidate); return candidate.criterion === 'narrative' ? undefined : 'unsupported';
}
export function partGrants(frozen: Frozen, item: ClosureInventoryItem, partId: string, basisHash: string): ClosureSourceGrant[] {
  const physical = frozen.physical.get(partId); need(physical);
  let start = 0, end = [...sourceText(item)].length;
  if (physical.kind === 'closure-fragment-v1') {
    const content = physical.content as { start: number; end: number; text: string; itemId: string };
    need(content.itemId === item.id && [...sourceText(item)].slice(content.start, content.end).join('') === content.text);
    start = content.start; end = content.end;
  } else need(physical.id === item.id && same(physical, item));
  const grants: ClosureSourceGrant[] = [];
  for (let offset = start; offset < end; offset += 8000) grants.push(grant(item, basisHash, offset, Math.min(end, offset + 8000)));
  return grants;
}
function candidates(entry: Work): BookSourceReviewCandidate[] {
  need(entry.result); return collectBookSourceReviewCandidates(entry.input, entry.result.submission);
}
function dependency(entry: Work) {
  need(entry.result); return { resultId: entry.result.id, resultHash: entry.result.hash, purpose: entry.input.scope.purpose,
    status: entry.result.submission.status, summary: entry.result.submission.summary, candidates: candidates(entry) };
}
/** Deterministic postorder scheduler. Every physical part and logical child belongs
 * to exactly one dependency path; bounded fan-in never drops a candidate. */
function nextInput(run: BookReviewSynthesisRun, frozen: Frozen, ledgerHash: string, prior: Work[]): BookSourceReviewInput | null {
  need(run.importedLeafCount === run.leafCount, 'BOOK_REVIEW_LEAF_INCOMPLETE');
  const pending = prior.filter(entry => !entry.result); need(pending.length <= 1);
  if (pending.length) {
    need(prior.at(-1) === pending[0]); const rebuilt = nextInput(run, frozen, ledgerHash, prior.slice(0, -1));
    need(rebuilt && same(rebuilt, pending[0]!.input), 'CLOSURE_LEDGER_CHANGED'); return rebuilt;
  }
  const manifest = new Map(frozen.manifest.items.map(item => [item.itemId, item]));
  const roots = new Map(prior.filter(entry => entry.input.scope.purpose === 'source-classify').map(entry => [entry.input.scope.source.itemId, entry]));
  function make(item: ClosureInventoryItem, purpose: BookSourceReviewScope['purpose'], part: BookSourceReviewScope['part'], dependencies: Work[]) {
    const inheritedGrants = new Map<string, ClosureSourceGrant>();
    for (const entry of dependencies) for (const candidate of candidates(entry)) for (const evidence of candidate.evidence) {
      const original = frozen.logical.get(evidence.sourceId); need(original);
      const exact = grant(original, run.basisHash, evidence.start, evidence.end);
      need(exact.kind === evidence.kind && exact.textHash === evidence.textHash && exact.text === evidence.quote);
      inheritedGrants.set(exact.id, exact);
    }
    return inputFor({ version: 'book-source-review-scope-v1', taskId: run.taskId, basisHash: run.basisHash, runId: run.id, inputLedgerHash: ledgerHash,
      inventoryHash: run.logicalInventoryHash, physicalInventoryHash: run.physicalInventoryHash, manifestHash: run.sourceManifestHash, purpose,
      source: { itemId: item.id, contentHash: item.contentHash, kind: item.kind, status: item.status, origin: item.origin,
        requiresIssue: requiresIssue(item), requiresPixels: manifest.get(item.id)!.requiresPixels }, part,
      grants: part ? partGrants(frozen, item, part.partId, run.basisHash) : [...inheritedGrants.values()], dependencies: dependencies.map(dependency) });
  }
  function visit(itemId: string): BookSourceReviewInput | null {
    if (roots.has(itemId)) return null;
    const item = frozen.logical.get(itemId)!, membership = manifest.get(itemId)!;
    for (const child of membership.children) { const next = visit(child.itemId); if (next) return next; }
    const local = prior.filter(entry => entry.input.scope.source.itemId === itemId);
    for (const part of membership.parts) if (!local.some(entry => entry.input.scope.purpose === 'source-part' && entry.input.scope.part?.partId === part.partId))
      return make(item, 'source-part', { partId: part.partId, contentHash: part.contentHash }, []);
    let frontier = [...membership.parts.map(part => local.find(entry => entry.input.scope.purpose === 'source-part' && entry.input.scope.part?.partId === part.partId)!),
      ...membership.children.map(child => roots.get(child.itemId)!)];
    for (const reduced of local.filter(entry => entry.input.scope.purpose === 'source-reduce')) {
      need(frontier.length > 16 && same(reduced.input.scope.dependencies.map(dep => dep.resultId), frontier.slice(0, 16).map(entry => entry.result!.id)));
      frontier = [...frontier.slice(16), reduced];
    }
    return frontier.length > 16 ? make(item, 'source-reduce', null, frontier.slice(0, 16)) : make(item, 'source-classify', null, frontier);
  }
  for (const item of frozen.manifest.items) { const next = visit(item.itemId); if (next) return next; }
  return null;
}
export function sourceReviewAdmitted(db: DatabaseSync, run: BookReviewSynthesisRun, input: AnySourceInput, requestId: string, submission: AnySourceSubmission) {
  validateBookSourceReviewSubmission(submission, input);
  const row = db.prepare('SELECT * FROM book_review_requests WHERE id=? AND project_id=? AND task_id=?').get(requestId, run.projectId, run.taskId); need(row);
  const binding = parse<BookReviewRequestBinding>(row.binding);
  need(binding.version === 'book-review-request-v2' && binding.stage === 'synthesis' && binding.scopeId === input.scopeId
    && binding.scopeHash === input.scopeHash && binding.runId === run.id && same(binding.input, input));
  need(row.outcome !== null && parse<{ status: string }>(row.outcome).status === 'succeeded', 'BOOK_REVIEW_REQUEST_UNSETTLED');
  const raw = db.prepare('SELECT * FROM book_review_received_outputs WHERE project_id=? AND request_id=?').get(run.projectId, requestId);
  const delivery = db.prepare('SELECT * FROM book_review_deliveries WHERE project_id=? AND request_id=? AND task_id=?').get(run.projectId, requestId, run.taskId);
  need(raw && delivery, 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  const output = parse<BookReviewRawOutput>(raw.payload), proof = parse<BookReviewDelivery>(delivery.payload);
  const image = bookSourceReviewInputImage(input);
  need(image ? proof.visual && same(proof.visual, { version: 'book-source-image-delivery-v1', image }) : !Object.hasOwn(proof, 'visual'), 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  need(same(parse(raw.binding), binding) && raw.payload_hash === hash(output) && delivery.hash === hash(proof)
    && proof.bindingHash === hash(binding) && proof.packetHash === binding.inputHash && proof.requestId === requestId
    && proof.projectId === run.projectId && proof.taskId === run.taskId && proof.role === 'user' && proof.occurrences === 1
    && output.toolCalls.length === 1 && output.toolCalls[0]!.name === 'submit_book_synthesis'
    && same(parse(output.toolCalls[0]!.arguments), submission), 'BOOK_REVIEW_ASSESSMENT_REQUIRED'); return binding;
}
export interface SourceReviewCoverageWork {
  input: { scope: { version?: string; purpose: string; source: { itemId: string; contentHash: string }; part: { partId: string; contentHash: string } | null;
    visual?: import('./source-review-types.js').BookSourceReviewImage;
    dependencies: Array<{ resultId: string; resultHash: string }> } };
  result: { id: string; hash: string; requestId: string; submission: { status: 'assessed' | 'unavailable' } } | null;
}
export function sourceGraph(run: BookReviewSynthesisRun, frozen: Frozen, current: SourceReviewCoverageWork, prior: SourceReviewCoverageWork[]) {
  const entries = new Map([...prior, current].filter(entry => entry.result).map(entry => [entry.result!.id, entry]));
  const nodes: ClosureSourceReviewNode[] = [], proofs: ClosureSourceReviewProof[] = [], seen = new Map<string, ClosureSourceReviewNode>();
  const active = new Set<string>(), stack = [{ entry: current, expanded: false }]; let visualContract = false;
  // Preserve the legacy dependency-first order without a JavaScript call stack
  // proportional to the number of paid candidate pages.
  while (stack.length) {
    const { entry, expanded } = stack.pop()!; need(entry.result);
    if (seen.has(entry.result.id)) continue;
    if (!expanded) {
      need(!active.has(entry.result.id)); active.add(entry.result.id); stack.push({ entry, expanded: true });
      for (const dep of [...entry.input.scope.dependencies].reverse()) {
        const child = entries.get(dep.resultId); need(child && child.result!.hash === dep.resultHash);
        stack.push({ entry: child, expanded: false });
      }
      continue;
    }
    const dependencies = entry.input.scope.dependencies.map(dep => {
      const node = seen.get(dep.resultId); need(node); return { nodeId: node.id, hash: node.hash };
    });
    const scope = entry.input.scope; visualContract ||= Object.hasOwn(scope, 'visual');
    const body: Omit<ClosureSourceReviewNode, 'hash'> = { id: `source-node-${entry.result.id}`,
      kind: scope.purpose === 'source-part' ? 'leaf' : scope.purpose === 'source-reduce' ? 'reduce' : 'source', basisHash: run.basisHash,
      inventoryHash: run.logicalInventoryHash, physicalInventoryHash: run.physicalInventoryHash, itemId: scope.source.itemId,
      contentHash: scope.source.contentHash, part: scope.part, dependencies, receiptId: `source-proof-${entry.result.id}` };
    const node = { ...body, hash: closureSourceReviewNodeHash(body) }; nodes.push(node); seen.set(entry.result.id, node);
    proofs.push({ id: body.receiptId, basisHash: run.basisHash, inventoryHash: run.logicalInventoryHash, physicalInventoryHash: run.physicalInventoryHash,
      kind: 'assessment', status: 'valid', nodeHash: node.hash, submissionHash: entry.result.hash, assessmentId: entry.result.id, assessmentHash: entry.result.hash,
      ...(scope.visual && scope.purpose === 'source-part' && entry.result.submission.status === 'assessed'
        ? { visual: { version: 'book-source-image-proof-v1' as const, image: structuredClone(scope.visual), requestId: entry.result.requestId } } : {}) });
    active.delete(entry.result.id);
  }
  need(current.result); const root = seen.get(current.result.id)!;
  const version = visualContract ? 'closure-source-review-graph-v4' as const
    : current.input.scope.version === 'book-source-review-scope-v2' ? 'closure-source-review-graph-v3' as const : 'closure-source-review-graph-v2' as const;
  return { graph: { version, basisHash: run.basisHash,
    manifestHash: frozen.manifest.hash, roots: [{ itemId: root.itemId, nodeId: root.id, hash: root.hash }], nodes }, proofs };
}
function coverage(run: BookReviewSynthesisRun, frozen: Frozen, current: Work, prior: Work[]) {
  const { graph, proofs } = sourceGraph(run, frozen, current, prior);
  return validateClosureSourceReviewCoverage(frozen.manifest, run.basisHash, graph, proofs).items[0]!;
}
function registration(run: BookReviewSynthesisRun, frozen: Frozen, current: Work, prior: Work[], state: ClosureLedger) {
  need(current.result); const input = current.input, output = current.result, scope = input.scope;
  need(scope.purpose === 'source-classify'); const reviewed = coverage(run, frozen, current, prior);
  const authority: ClosureLedgerAuthority = { basisHash: run.basisHash, allocations: [], grants: [] };
  const round: ClosureLedgerRound = { roundId: `source-round-${hash({ scopeId: input.scopeId, resultId: output.id })}`,
    basisHash: run.basisHash, expectedLedgerHash: state.hash, operations: [] };
  const existing = new Map(state.issues.map(issue => [issue.issueId, issue]));
  const issueIds: string[] = [], requiredIssues: Array<{ issueId: string; origin: ClosureInventoryItem['origin']; reviewMode: 'narrative' | 'unsupported' }> = [];
  for (const candidate of candidates(current)) {
    const issueId = `source-issue-${hash({ taskId: run.taskId, candidateHash: candidate.hash })}`; issueIds.push(issueId);
    const membership = new Set(candidate.evidence.map(evidence => evidence.sourceId));
    let changed = true;
    while (changed) { changed = false; for (const item of frozen.manifest.items) if (!membership.has(item.itemId) && item.children.some(child => membership.has(child.itemId))) {
      membership.add(item.itemId); changed = true;
    } }
    const origins = [...membership].map(id => frozen.logical.get(id)!); need(origins.every(Boolean) && membership.has(scope.source.itemId));
    const origin = origins.some(item => item.origin === 'author-explicit') ? 'author-explicit'
      : origins.some(item => item.origin === 'approved-design') ? 'approved-design' : scope.source.origin;
    const mandatory = origins.some(item => requiresIssue(item) || item.origin === 'approved-design' && ['declared', 'active', 'open-ended'].includes(item.status));
    if (mandatory) requiredIssues.push({ issueId, origin, reviewMode: candidate.criterion === 'narrative' ? 'narrative' : 'unsupported' });
    if (existing.has(issueId)) { const old = existing.get(issueId)!; need(old.inventoryItemIds.includes(scope.source.itemId) && old.origin === origin && old.mandatory === mandatory); continue; }
    const evidence = candidate.evidence.map(reference => {
      const item = frozen.logical.get(reference.sourceId)!; const source = grant(item, run.basisHash, reference.start, reference.end);
      need(source.kind === reference.kind && source.textHash === reference.textHash && source.text === reference.quote);
      if (!authority.grants.some(value => value.id === source.id)) authority.grants.push(source);
      return { grantId: source.id, start: source.start, end: source.end, quote: source.text };
    });
    authority.allocations.push({ localKey: candidate.hash, issueId, origin, mandatory, inventoryItemIds: [...membership].sort(), sourceGrantIds: evidence.map(value => value.grantId) });
    round.operations.push({ kind: 'add', localKey: candidate.hash, title: candidate.title, question: candidate.question,
      disposition: candidate.criterion === 'narrative' ? 'open' : 'unavailable', rationale: candidate.rationale, evidence, supersededBy: null });
  }
  const assessmentBody = { id: `source-assessment-${hash({ scopeId: input.scopeId, resultId: output.id })}`, basisHash: run.basisHash,
    inventoryHash: run.logicalInventoryHash, itemId: scope.source.itemId, contentHash: scope.source.contentHash,
    disposition: output.submission.classification!, issueIds, rationale: output.submission.summary };
  const assessment: ClosureInventoryAssessment = { ...assessmentBody, hash: closureInventoryAssessmentHash(assessmentBody) };
  const { pixelsReviewed: _pixels, ...root } = reviewed;
  const receipt: ClosureInventoryAssessmentReceiptV2 = { version: 'closure-inventory-assessment-receipt-v2', id: `source-classification-${output.id}`,
    basisHash: run.basisHash, inventoryHash: run.logicalInventoryHash, physicalInventoryHash: run.physicalInventoryHash, kind: 'assessment', status: 'valid',
    submissionHash: output.hash, assessmentHashes: [assessment.hash], sourceReviews: [root] };
  const decision = { version: 'book-source-decision-v1', assessment, receipt, requiredIssues,
    candidates: candidates(current).map(candidate => ({ hash: candidate.hash, criterion: candidate.criterion })) };
  const provenance = { version: 'book-source-review-provenance-v1', scopeId: input.scopeId, scopeHash: input.scopeHash,
    resultId: output.id, resultHash: output.hash, requestId: output.requestId, decisionHash: hash(decision) };
  bounded(round); bounded(decision); bounded(provenance, 16000); return { round, authority, provenance, decision };
}
export interface BookSourceReviewHost { now(): number; generation(projectId: string): number; assertAvailable(projectId: string): void; adopted(requestId: string): void }
export function assertBookSourceReviewLease(db: DatabaseSync, host: BookSourceReviewHost, lease: BookReviewLease): void {
  need(db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED');
  const row = db.prepare('SELECT * FROM book_review_tasks WHERE id=? AND project_id=?').get(lease.taskId, lease.projectId);
  need(row && row.status === 'running' && row.lease_token === lease.token && row.fence === lease.fence && row.generation === lease.restorationGeneration
    && host.generation(lease.projectId) === lease.restorationGeneration && Number(row.lease_until) > host.now(), 'BOOK_REVIEW_LEASE_LOST');
  assertMaterialApplicationChild(db, lease.projectId, 'review', lease.taskId);
  host.assertAvailable(lease.projectId); need(bookReviewBasisCurrent(db, parse(row.basis)), 'BOOK_REVIEW_SOURCE_CHANGED');
}

/** Exact classifying originals, after reopening each actual adopted request.
 * Callers still establish complete source coverage with bookSourceReviewAuthority. */
function sourceReviewOriginalsV1(db: DatabaseSync, run: BookReviewSynthesisRun) {
  return work(db, run).filter(current => current.input.scope.purpose === 'source-classify').map(current => {
    need(current.result, 'BOOK_SOURCE_REVIEW_INCOMPLETE');
    sourceReviewAdmitted(db, run, current.input, current.result.requestId, current.result.submission);
    const row = db.prepare('SELECT payload FROM book_review_received_outputs WHERE project_id=? AND request_id=?').get(run.projectId, current.result.requestId)!;
    const raw = parse<BookReviewRawOutput>(row.payload);
    const round = db.prepare('SELECT output_ledger_hash FROM book_review_ledger_rounds WHERE scope_id=?').get(current.input.scopeId); need(round);
    return { input: current.input, result: current.result, rawText: raw.toolCalls[0]!.arguments, outputLedgerHash: String(round.output_ledger_hash) };
  });
}

/** Reconstruct the final source authority from exact original deliveries and
 * adopted classifications. Stored decision JSON alone is never authority. */
function sourceReviewAuthorityV1(db: DatabaseSync, run: BookReviewSynthesisRun, ledger: ClosureLedger): ClosureInventoryAssessmentAuthorityV2 {
  const frozen = frozenSources(db, run), prior = work(db, run);
  need(nextInput(run, frozen, ledger.hash, prior) === null, 'BOOK_SOURCE_REVIEW_INCOMPLETE');
  for (const entry of prior) { need(entry.result); sourceReviewAdmitted(db, run, entry.input, entry.result.requestId, entry.result.submission); }
  const roots = prior.filter(entry => entry.input.scope.purpose === 'source-classify');
  const nodes = new Map<string, ClosureSourceReviewNode>(), proofs = new Map<string, ClosureSourceReviewProof>();
  const graphRoots: Array<{ itemId: string; nodeId: string; hash: string }> = [];
  const assessments: ClosureInventoryAssessment[] = [], receipts: ClosureInventoryAssessmentReceiptV2[] = [];
  const required = new Map<string, ClosureInventoryAssessmentAuthorityV2['requiredIssues'][number]>();
  for (const current of roots) {
    const { graph, proofs: actualProofs } = sourceGraph(run, frozen, current, prior);
    for (const node of graph.nodes) { const old = nodes.get(node.id); need(!old || same(old, node)); nodes.set(node.id, node); }
    for (const proof of actualProofs) { const old = proofs.get(proof.id); need(!old || same(old, proof)); proofs.set(proof.id, proof); }
    graphRoots.push(...graph.roots);
    const expected = registration(run, frozen, current, prior, ledger).decision;
    const stored = db.prepare('SELECT * FROM book_review_source_decisions WHERE run_id=? AND scope_id=?').get(run.id, current.input.scopeId);
    need(stored && stored.project_id === run.projectId && stored.task_id === run.taskId && stored.version === 1
      && stored.request_id === current.result!.requestId && stored.item_id === expected.assessment.itemId
      && stored.id === expected.assessment.id && stored.content_hash === expected.assessment.contentHash
      && stored.hash === hash(expected) && same(parse(stored.payload), expected));
    assessments.push(expected.assessment); receipts.push(expected.receipt);
    for (const issue of expected.requiredIssues) { const old = required.get(issue.issueId); need(!old || same(old, issue)); required.set(issue.issueId, issue); }
  }
  need(roots.length === frozen.manifest.items.length && Number(db.prepare('SELECT COUNT(*) n FROM book_review_source_decisions WHERE run_id=?').get(run.id)!.n) === roots.length);
  const heads = new Map(ledger.issues.map(issue => [issue.issueId, issue]));
  return { version: 'closure-inventory-assessment-authority-v2', basisHash: run.basisHash, inventoryHash: run.logicalInventoryHash,
    physicalInventoryHash: run.physicalInventoryHash,
    sourceReview: { manifest: frozen.manifest, graph: { version: 'closure-source-review-graph-v2', basisHash: run.basisHash,
      manifestHash: frozen.manifest.hash, roots: graphRoots, nodes: [...nodes.values()] }, proofs: [...proofs.values()] },
    items: [...frozen.logical.values()].map(item => {
      const requiredIssueIds = [...required.keys()].filter(id => heads.get(id)?.inventoryItemIds.includes(item.id));
      return { id: item.id, contentHash: item.contentHash, requiresIssue: requiresIssue(item) || requiredIssueIds.length > 0, requiredIssueIds };
    }), requiredIssues: [...required.values()], assessments, receipts };
}

class BookSourceReviewV1Persistence {
  constructor(readonly db: DatabaseSync, readonly host: BookSourceReviewHost) {}
  private lease(lease: BookReviewLease) {
    need(this.db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED');
    const row = this.db.prepare('SELECT * FROM book_review_tasks WHERE id=? AND project_id=?').get(lease.taskId, lease.projectId);
    need(row && row.status === 'running' && row.lease_token === lease.token && row.fence === lease.fence && row.generation === lease.restorationGeneration
      && this.host.generation(lease.projectId) === lease.restorationGeneration && Number(row.lease_until) > this.host.now(), 'BOOK_REVIEW_LEASE_LOST');
    assertMaterialApplicationChild(this.db, lease.projectId, 'review', lease.taskId);
    this.host.assertAvailable(lease.projectId); need(bookReviewBasisCurrent(this.db, parse(row.basis)), 'BOOK_REVIEW_SOURCE_CHANGED');
  }
  private run(projectId: string, runId: string) {
    const row = this.db.prepare('SELECT * FROM book_review_closure_runs WHERE project_id=? AND id=?').get(projectId, runId);
    need(row, 'BOOK_REVIEW_SYNTHESIS_NOT_FOUND'); return bookReviewSynthesisRunRow(row);
  }
  prepare(lease: BookReviewLease, runId: string): BookSourceReviewInput | null {
    this.lease(lease); const run = this.run(lease.projectId, runId); need(run.taskId === lease.taskId);
    need(!this.db.prepare(`SELECT 1 FROM book_review_work_scopes s WHERE run_id=? AND stage!='host-import' AND purpose NOT IN ('source-part','source-reduce','source-classify')
      AND NOT EXISTS(SELECT 1 FROM book_review_work_results r WHERE r.scope_id=s.id) LIMIT 1`).get(runId), 'BOOK_REVIEW_PENDING_WORK');
    const input = nextInput(run, frozenSources(this.db, run), loadBookReviewClosureLedger(this.db, run).hash, work(this.db, run));
    if (input && !this.db.prepare('SELECT 1 FROM book_review_work_scopes WHERE id=?').get(input.scopeId)) {
      const ordinal = Number(this.db.prepare('SELECT COALESCE(MAX(ordinal),-1)+1 n FROM book_review_work_scopes WHERE run_id=?').get(runId)!.n);
      this.db.prepare('INSERT INTO book_review_work_scopes VALUES(?,?,?,?,?,?,?,?,?,?)').run(input.scopeId, run.projectId, run.taskId, run.id,
        ordinal, 'synthesis', input.scope.purpose, bounded(input.scope), input.scopeHash, this.host.now());
    }
    return input;
  }
  private selection(lease: BookReviewLease, scopeId: string) {
    this.lease(lease); const row = this.db.prepare("SELECT * FROM book_review_work_scopes WHERE project_id=? AND task_id=? AND id=? AND stage='synthesis' AND purpose IN ('source-part','source-reduce','source-classify')").get(lease.projectId, lease.taskId, scopeId);
    need(row, 'BOOK_SOURCE_SCOPE_REQUIRED'); const run = this.run(lease.projectId, String(row.run_id)), prior = work(this.db, run);
    const frozen = frozenSources(this.db, run), ledger = loadBookReviewClosureLedger(this.db, run), input = nextInput(run, frozen, ledger.hash, prior);
    need(input && input.scopeId === scopeId && !prior.find(item => item.input.scopeId === scopeId)?.result, 'BOOK_SOURCE_ALREADY_REVIEWED');
    return { input, run, prior, frozen, ledger };
  }
  input(lease: BookReviewLease, scopeId: string): BookSourceReviewInput {
    return this.selection(lease, scopeId).input;
  }
  adopt(lease: BookReviewLease, requestId: string, submission: BookSourceReviewSubmission, permit?: BookReviewRecoveryPermit): StoredBookSourceReviewV1 {
    this.lease(lease); need(submission && typeof submission === 'object');
    const old = this.db.prepare('SELECT * FROM book_review_work_results WHERE request_id=? AND project_id=? AND task_id=?').get(requestId, lease.projectId, lease.taskId);
    if (old) {
      const result = resultRow(old), run = this.run(lease.projectId, result.runId);
      const row = this.db.prepare('SELECT payload FROM book_review_work_scopes WHERE id=?').get(result.scopeId); need(row);
      const binding = sourceReviewAdmitted(this.db, run, inputFor(parse(row.payload)), requestId, submission);
      assertBookReviewResultOwner(this.db, lease, binding, permit);
      need(same(result.submission, submission), 'BOOK_REVIEW_ASSESSMENT_CONFLICT'); return result;
    }
    const selected = this.selection(lease, submission.scopeId), { input, run, frozen, ledger: previous } = selected;
    const binding = sourceReviewAdmitted(this.db, run, input, requestId, submission);
    assertBookReviewResultOwner(this.db, lease, binding, permit);
    const now = this.host.now(), result: StoredBookSourceReviewV1 = { id: `source-result-${hash({ scopeId: input.scopeId, requestId })}`,
      projectId: run.projectId, taskId: run.taskId, runId: run.id, scopeId: input.scopeId, requestId, submission, hash: hash(submission), createdAt: now };
    const prior = selected.prior.filter(item => item.result);
    const registrationInput = input.scope.purpose === 'source-classify' ? registration(run, frozen, { input, result }, prior, previous) : null;
    const applied = registrationInput ? applyClosureLedgerRound(previous, registrationInput.round, registrationInput.authority) : null;
    // A paid output must not consume the pending scope if the next complete input
    // cannot be represented. Preparing that next scope still needs independent capacity admission.
    nextInput(run, frozen, applied?.state.hash ?? previous.hash, [...prior, { input, result }]);
    this.db.prepare('INSERT INTO book_review_work_results VALUES(?,?,?,?,?,?,?,?,?)').run(result.id, run.projectId, run.taskId, run.id, input.scopeId, requestId, bounded(submission), result.hash, now);
    if (registrationInput) {
      const { round, provenance, decision } = registrationInput; need(applied);
      this.db.prepare('INSERT INTO book_review_ledger_rounds VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(round.roundId, run.projectId, run.taskId, run.id,
        applied.receipt.revision, 'model', input.scopeId, requestId, previous.hash, applied.state.hash, bounded(round), bounded(applied.receipt, 64000), bounded(provenance, 16000), now);
      for (const issue of applied.state.issues.slice(previous.issues.length)) this.db.prepare('INSERT INTO book_review_issue_versions VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(run.projectId, run.taskId, run.id, issue.issueId, issue.version, round.roundId, issue.roundRevision, bounded(issue), issue.hash, now);
      this.db.prepare('INSERT INTO book_review_source_decisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(decision.assessment.id, run.projectId, run.taskId, run.id,
        decision.assessment.itemId, decision.assessment.contentHash, 1, input.scopeId, requestId, bounded(decision), hash(decision), now);
      need(Number(this.db.prepare('UPDATE book_review_closure_runs SET ledger_revision=?,ledger_hash=? WHERE id=? AND ledger_revision=? AND ledger_hash=?')
        .run(applied.state.revision, applied.state.hash, run.id, previous.revision, previous.hash).changes) === 1, 'CLOSURE_LEDGER_CHANGED');
    }
    this.host.adopted(requestId); return result;
  }
  progress(projectId: string, runId: string): BookSourceReviewProgress {
    const run = this.run(projectId, runId);
    const row = this.db.prepare(`SELECT SUM(s.purpose='source-part' AND r.id IS NOT NULL) parts,SUM(s.purpose='source-reduce' AND r.id IS NOT NULL) reductions,
      SUM(s.purpose='source-classify' AND r.id IS NOT NULL) classified,SUM(s.purpose='source-classify' AND json_extract(r.payload,'$.classification')='unavailable') unavailable
      FROM book_review_work_scopes s LEFT JOIN book_review_work_results r ON r.scope_id=s.id WHERE s.run_id=? AND s.stage='synthesis'`).get(runId)!;
    const task = this.db.prepare('SELECT basis FROM book_review_tasks WHERE id=?').get(run.taskId)!;
    const inventory = parse<{ inventory: { logicalItemCount?: number; total?: number } }>(task.basis).inventory;
    const total = inventory.logicalItemCount ?? Number(this.db.prepare('SELECT COUNT(*) n FROM book_review_inventory WHERE task_id=?').get(run.taskId)!.n);
    const pending = this.db.prepare(`SELECT s.id FROM book_review_work_scopes s WHERE s.run_id=? AND s.stage='synthesis' AND s.purpose IN ('source-part','source-reduce','source-classify')
      AND NOT EXISTS(SELECT 1 FROM book_review_work_results r WHERE r.scope_id=s.id) ORDER BY s.ordinal LIMIT 1`).get(runId);
    return { runId, sourceCount: total, classifiedSources: Number(row.classified ?? 0), partRequests: Number(row.parts ?? 0),
      reduceRequests: Number(row.reductions ?? 0), unavailableSources: Number(row.unavailable ?? 0), pendingScopeId: pending ? String(pending.id) : null };
  }
}

/** Called in global work ordinal order, interleaved with historical issue work. */
function createSourceReviewV1Replay(db: DatabaseSync, run: BookReviewSynthesisRun) {
  const frozen = frozenSources(db, run), prior: Work[] = []; let decisions = 0;
  return {
    step(row: Row, state: ClosureLedger): ClosureLedger {
      need(prior.every(entry => entry.result)); const input = nextInput(run, frozen, state.hash, prior); need(input);
      need(row.id === input.scopeId && row.hash === input.scopeHash && row.purpose === input.scope.purpose && same(parse(row.payload), input.scope)
        && row.project_id === run.projectId && row.task_id === run.taskId && Number.isSafeInteger(row.created_at) && Number(row.created_at) >= 0);
      const saved = db.prepare('SELECT * FROM book_review_work_results WHERE scope_id=?').get(row.id!);
      if (!saved) { prior.push({ input, result: null }); return state; }
      const result = resultRow(saved);
      need(result.projectId === run.projectId && result.taskId === run.taskId && result.runId === run.id && result.hash === hash(result.submission)
        && result.id === `source-result-${hash({ scopeId: input.scopeId, requestId: result.requestId })}` && Number.isSafeInteger(result.createdAt) && result.createdAt >= 0);
      sourceReviewAdmitted(db, run, input, result.requestId, result.submission);
      const current = { input, result };
      if (input.scope.purpose === 'source-classify') {
        const { round, authority, provenance, decision } = registration(run, frozen, current, prior, state), applied = applyClosureLedgerRound(state, round, authority);
        const actual = db.prepare('SELECT * FROM book_review_ledger_rounds WHERE run_id=? AND scope_id=?').get(run.id, input.scopeId);
        need(actual && actual.id === round.roundId && actual.request_id === result.requestId && actual.kind === 'model' && actual.project_id === run.projectId
          && actual.task_id === run.taskId && actual.revision === applied.receipt.revision && actual.input_ledger_hash === state.hash
          && actual.output_ledger_hash === applied.state.hash && same(parse(actual.payload), round) && same(parse(actual.receipt), applied.receipt)
          && same(parse(actual.provenance), provenance) && actual.created_at === result.createdAt);
        for (const issue of applied.state.issues.slice(state.issues.length)) {
          const stored = db.prepare('SELECT * FROM book_review_issue_versions WHERE run_id=? AND issue_id=? AND version=?').get(run.id, issue.issueId, issue.version);
          need(stored && stored.created_at === result.createdAt && same(parse(stored.payload), issue));
        }
        const stored = db.prepare('SELECT * FROM book_review_source_decisions WHERE run_id=? AND scope_id=?').get(run.id, input.scopeId);
        need(stored && stored.id === decision.assessment.id && stored.project_id === run.projectId && stored.task_id === run.taskId && stored.version === 1
          && stored.item_id === decision.assessment.itemId && stored.content_hash === decision.assessment.contentHash && stored.request_id === result.requestId
          && stored.hash === hash(decision) && same(parse(stored.payload), decision) && stored.created_at === result.createdAt);
        state = applied.state; decisions++;
      }
      nextInput(run, frozen, state.hash, [...prior, current]);
      prior.push(current); return state;
    },
    finish() { need(Number(db.prepare('SELECT COUNT(*) n FROM book_review_source_decisions WHERE run_id=?').get(run.id)!.n) === decisions); return decisions; },
  };
}

/** A run freezes its source protocol at its first actual source scope. Old work
 * is never rewritten; new source runs use the paged contract. */
export function bookSourceReviewVersion(db: DatabaseSync, runId: string): 'v1' | 'v2' {
  const first = db.prepare("SELECT payload FROM book_review_work_scopes WHERE run_id=? AND purpose IN ('source-part','source-reduce','source-classify') ORDER BY ordinal LIMIT 1").get(runId);
  if (!first) return 'v2';
  const version = parse<{ version: string }>(first.payload).version;
  need(version === 'book-source-review-scope-v1' || version === 'book-source-review-scope-v2');
  return version === 'book-source-review-scope-v1' ? 'v1' : 'v2';
}
export type StoredBookSourceReview = StoredBookSourceReviewV1 | StoredBookSourceReviewV2;
export interface BookSourceRegistrationProgress { done: boolean; itemId: string | null; registeredCandidates: number; totalCandidates: number }
function assertIssuePassesComplete(db: DatabaseSync, runId: string): void {
  const rows = db.prepare(`SELECT s.payload scope,r.payload result FROM book_review_work_scopes s
    LEFT JOIN book_review_work_results r ON r.scope_id=s.id WHERE s.run_id=? AND s.stage='issue-review' ORDER BY s.ordinal`).all(runId);
  // V1 retains its historical interleaving rules. V2 is frozen by the first
  // actual issue scope, regardless of the independently frozen source version.
  if (!rows.length || parse<{ version: string }>(rows[0]!.scope).version === 'book-issue-review-scope-v1') return;
  need(issueV2PassesComplete(rows.map(row => ({ input: { scope: parse<BookIssueReviewScopeV2>(row.scope) },
    result: row.result === null ? null : { submission: parse<BookIssueReviewSubmissionV2>(row.result) } }))), 'BOOK_REVIEW_PENDING_WORK');
}
export class BookSourceReviewPersistence {
  readonly legacy: BookSourceReviewV1Persistence;
  readonly paged: BookSourceReviewV2Persistence;
  constructor(readonly db: DatabaseSync, readonly host: BookSourceReviewHost) {
    this.legacy = new BookSourceReviewV1Persistence(db, host); this.paged = new BookSourceReviewV2Persistence(db, host);
  }
  private current(runId: string) { return bookSourceReviewVersion(this.db, runId) === 'v1' ? this.legacy : this.paged; }
  prepare(lease: BookReviewLease, runId: string): AnySourceInput | null {
    assertBookSourceReviewLease(this.db, this.host, lease);
    need(this.db.prepare('SELECT 1 FROM book_review_closure_runs WHERE id=? AND project_id=? AND task_id=?').get(runId, lease.projectId, lease.taskId), 'BOOK_REVIEW_SYNTHESIS_NOT_FOUND');
    assertIssuePassesComplete(this.db, runId);
    return this.current(runId).prepare(lease, runId);
  }
  input(lease: BookReviewLease, scopeId: string): AnySourceInput {
    assertBookSourceReviewLease(this.db, this.host, lease);
    const scope = this.db.prepare('SELECT run_id FROM book_review_work_scopes WHERE id=? AND project_id=? AND task_id=?').get(scopeId, lease.projectId, lease.taskId); need(scope);
    assertIssuePassesComplete(this.db, String(scope.run_id));
    return this.current(String(scope.run_id)).input(lease, scopeId);
  }
  adopt(lease: BookReviewLease, requestId: string, submission: AnySourceSubmission, permit?: BookReviewRecoveryPermit): StoredBookSourceReview {
    assertBookSourceReviewLease(this.db, this.host, lease); need(submission && typeof submission === 'object');
    const scope = this.db.prepare('SELECT run_id FROM book_review_work_scopes WHERE id=? AND project_id=? AND task_id=?').get(submission.scopeId, lease.projectId, lease.taskId); need(scope);
    // A previously adopted request cannot change the ledger. Preserve its
    // exact idempotent path, including the original lease/raw/result checks;
    // a rival paid request for the same scope is still a new adoption.
    const adopted = this.db.prepare('SELECT scope_id FROM book_review_work_results WHERE request_id=? AND project_id=? AND task_id=?')
      .get(requestId, lease.projectId, lease.taskId);
    if (adopted?.scope_id !== submission.scopeId) assertIssuePassesComplete(this.db, String(scope.run_id));
    if (bookSourceReviewVersion(this.db, String(scope.run_id)) === 'v1') {
      need(submission.version === 'book-source-review-v1'); return this.legacy.adopt(lease, requestId, submission, permit);
    }
    need(submission.version === 'book-source-review-v2'); return this.paged.adopt(lease, requestId, submission, permit);
  }
  registerNext(lease: BookReviewLease, runId: string): BookSourceRegistrationProgress {
    assertBookSourceReviewLease(this.db, this.host, lease);
    need(this.db.prepare('SELECT 1 FROM book_review_closure_runs WHERE id=? AND project_id=? AND task_id=?').get(runId, lease.projectId, lease.taskId), 'BOOK_REVIEW_SYNTHESIS_NOT_FOUND');
    assertIssuePassesComplete(this.db, runId);
    if (bookSourceReviewVersion(this.db, runId) === 'v1') return { done: true, itemId: null, registeredCandidates: 0, totalCandidates: 0 };
    return this.paged.registerNext(lease, runId);
  }
  progress(projectId: string, runId: string): BookSourceReviewProgress { return this.current(runId).progress(projectId, runId); }
}
export function bookSourceReviewAggregate(db: DatabaseSync, run: BookReviewSynthesisRun, ledger: ClosureLedger) {
  return bookSourceReviewVersion(db, run.id) === 'v1'
    ? { authority: sourceReviewAuthorityV1(db, run, ledger), originals: sourceReviewOriginalsV1(db, run) }
    : sourceReviewV2Aggregate(db, run, ledger);
}
export function bookSourceReviewAuthority(db: DatabaseSync, run: BookReviewSynthesisRun, ledger: ClosureLedger) {
  return bookSourceReviewVersion(db, run.id) === 'v1' ? sourceReviewAuthorityV1(db, run, ledger) : sourceReviewV2Authority(db, run, ledger);
}
export function bookSourceIssueReviewMode(db: DatabaseSync, run: BookReviewSynthesisRun, issueId: string): 'unsupported' | undefined {
  return bookSourceReviewVersion(db, run.id) === 'v1' ? sourceIssueReviewModeV1(db, run, issueId) : sourceReviewV2IssueMode(db, run, issueId);
}
export function bookSourceIssueReviewPolicy(db: DatabaseSync, run: BookReviewSynthesisRun, issueId: string): ReturnType<typeof sourceReviewV2IssuePolicy> {
  return bookSourceReviewVersion(db, run.id) === 'v1'
    ? { reviewMode: sourceIssueReviewModeV1(db, run, issueId) ?? 'narrative' }
    : sourceReviewV2IssuePolicy(db, run, issueId);
}
/** Exact host registration policy; a candidate's narrative label cannot waive it. */
export function bookSourceIssueVisualRequirement(db: DatabaseSync, run: BookReviewSynthesisRun, issueId: string) {
  return bookSourceReviewVersion(db, run.id) === 'v1' ? undefined : sourceReviewV2IssueVisualRequirement(db, run, issueId);
}
export function bookSourceIssueProducerRequestId(db: DatabaseSync, run: BookReviewSynthesisRun, issueId: string, version = 1): string {
  need(bookSourceReviewVersion(db, run.id) === 'v2'); return sourceReviewV2IssueProducer(db, run, issueId, version);
}
/** Historical V1 interleaving and issue-first runs retain their old behavior.
 * Once V2 source work starts, issue review must wait for every classification
 * and explicit registration seal, including a source with zero candidates. */
export function bookSourceReviewAllowsIssuePhase(db: DatabaseSync, run: BookReviewSynthesisRun): boolean {
  return bookSourceReviewVersion(db, run.id) === 'v1' || sourceReviewV2PhaseComplete(db, run);
}
export function createBookSourceReviewReplay(db: DatabaseSync, run: BookReviewSynthesisRun) {
  if (bookSourceReviewVersion(db, run.id) === 'v2') return createSourceReviewV2Replay(db, run);
  const replay = createSourceReviewV1Replay(db, run);
  return { step: replay.step, phaseComplete: (_beforeCreatedAt?: number) => true, finish: () => ({ modelRounds: replay.finish(), hostRounds: 0 }) };
}
