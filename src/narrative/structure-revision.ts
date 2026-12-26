import { hashText, id, integer, keys, record, hash as digest, validateEvidence, DomainError } from '../core/validation.js';
import { validateCreationDesignRef } from '../creation/design-ref.js';
import { hashNarrativeValue as hash, validateNarrativePlan } from './planning.js';
import { prepareStructurePlanOperationGroup } from './plan-patch.js';
import type { StructureRevisionAuthority, StructureRevisionBasis, StructureRevisionManifest,
  StructureRevisionOutput, StructureRevisionProposal, StructureRevisionRange } from './structure-revision-types.js';

const INVALID = 'STRUCTURE_REVISION_INVALID';
function need(value: unknown, code = INVALID): asserts value {
  if (!value) throw new DomainError(code, 'Structural revision must match its frozen originals, actual reads, plan and protected prefix.');
}
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  record(value, INVALID, 'Structural revision'); keys(value, fields, [], INVALID, 'Structural revision');
}
function design(value: StructureRevisionBasis['designRef']): void { if (value !== null) validateCreationDesignRef(value, INVALID); }
function bounded(value: unknown, authority: StructureRevisionAuthority): void {
  const text = JSON.stringify(value);
  need([...text].length <= authority.limits.maxManifestCodePoints && Buffer.byteLength(text) <= authority.limits.maxManifestBytes,
    'STRUCTURE_REVISION_LIMIT');
}
/** A commitment to the exact official ancestry, including same-text different
 * versions. The full original prose is deliberately absent from this digest. */
export function structureRevisionBasisHash(basis: StructureRevisionBasis): string {
  id(basis.projectId, INVALID, 'Project'); digest(basis.policyHash, INVALID, 'Policy hash');
  integer(basis.chapterCount, 0, INVALID, 'Chapter count'); integer(basis.canonRevision, 0, INVALID, 'Canon revision');
  integer(basis.restorationGeneration, 0, INVALID, 'Restoration generation'); design(basis.designRef);
  if (basis.publicationId !== null) id(basis.publicationId, INVALID, 'Publication ID');
  validateNarrativePlan(basis.plan, basis.projectId);
  need(basis.plan.createdAgainstCanonRevision <= basis.canonRevision && hash(basis.plan.creationRef ?? null) === hash(basis.designRef));
  need(Array.isArray(basis.originals) && basis.originals.length === basis.chapterCount);
  const planned = new Map(basis.plan.nodes.filter(node => node.kind === 'chapter').map(node => [node.chapter, node.id]));
  const sceneParents = new Set(basis.plan.nodes.filter(node => node.kind === 'scene').map(node => node.parentId));
  const ids = new Set<string>(); let prior = 0;
  for (const [index, original] of basis.originals.entries()) {
    exact(original, ['chapter', 'candidateId', 'textHash', 'canonRevision', 'baseCanonRevision', 'codePoints']);
    id(original.candidateId, INVALID, 'Original candidate'); digest(original.textHash, INVALID, 'Original text hash');
    integer(original.canonRevision, prior + 1, INVALID, 'Original canon revision'); integer(original.codePoints, 1, INVALID, 'Original code points');
    need(original.chapter === index + 1 && original.baseCanonRevision === prior && !ids.has(original.candidateId));
    need(planned.has(original.chapter) && sceneParents.has(planned.get(original.chapter)!), 'STRUCTURE_REVISION_SOURCE');
    ids.add(original.candidateId); prior = original.canonRevision;
  }
  need(prior === basis.canonRevision);
  return hash({ version: 'structure-revision-basis-v1', projectId: basis.projectId, canonRevision: basis.canonRevision,
    chapterCount: basis.chapterCount, policyHash: basis.policyHash, designRef: basis.designRef,
    publicationId: basis.publicationId, restorationGeneration: basis.restorationGeneration,
    plan: { id: basis.plan.id, revision: basis.plan.revision, hash: hash(basis.plan) }, originals: basis.originals });
}
function host(authority: StructureRevisionAuthority, basis: StructureRevisionBasis, start: number): void {
  id(authority.nodeNamespace, INVALID, 'Host node namespace'); need(authority.nodeNamespace.length <= 128);
  need(!basis.plan.nodes.some(node => node.id.startsWith(authority.nodeNamespace)));
  exact(authority.limits, ['maxChangedNodes', 'maxChangedLinks', 'maxAffectedChapters', 'maxPatchBatches',
    'maxOutputChapters', 'maxSourceRanges', 'maxManifestCodePoints', 'maxManifestBytes']);
  for (const [name, value] of Object.entries(authority.limits)) integer(value, 1, INVALID, name);
  design(authority.targetDesignRef); need(typeof authority.resolveOriginal === 'function');
  need(Array.isArray(authority.protection) && Array.isArray(authority.sourceReads));
  const protectedIds = new Set<string>();
  for (const item of authority.protection) {
    exact(item, ['nodeId', 'reasons']); id(item.nodeId, INVALID, 'Protected node');
    need(!protectedIds.has(item.nodeId) && basis.plan.nodes.some(node => node.id === item.nodeId)); protectedIds.add(item.nodeId);
    need(Array.isArray(item.reasons) && item.reasons.length > 0);
    for (const reason of item.reasons) {
      exact(reason, ['chapter', 'candidateId', 'contextId']); integer(reason.chapter, 1, INVALID, 'Protected chapter', start - 1);
      id(reason.contextId, INVALID, 'Protected context');
      need(basis.originals[reason.chapter - 1]?.candidateId === reason.candidateId);
    }
  }
}
/** Runtime/restore shared preparation, not a model tool or permission to write.
 * Old-source ranges are editing material only. v1 deliberately rejects shared
 * or overlapping mappings; repeated viewpoints may use ordinary canon reads.
 * A source may split into disjoint ranges. Only explicit whole-source reuse is
 * a literal seed; draft never becomes reuse merely because it has one source. */
export function prepareStructureRevision(basis: StructureRevisionBasis, proposal: StructureRevisionProposal,
  authority: StructureRevisionAuthority): StructureRevisionManifest {
  const basisHash = structureRevisionBasisHash(basis);
  exact(proposal, ['version', 'basisHash', 'startChapter', 'patches', 'outputs', 'deletedSourceIds']);
  need(proposal.version === 'structure-revision-proposal-v1' && proposal.basisHash === basisHash, 'STRUCTURE_REVISION_BASIS_CHANGED');
  integer(proposal.startChapter, 1, INVALID, 'Revision start', basis.chapterCount + 1);
  host(authority, basis, proposal.startChapter); bounded(proposal, authority);
  need(Array.isArray(proposal.patches) && proposal.patches.length > 0 && proposal.patches.length <= authority.limits.maxPatchBatches, 'STRUCTURE_REVISION_LIMIT');
  need(Array.isArray(proposal.outputs) && proposal.outputs.length <= authority.limits.maxOutputChapters, 'STRUCTURE_REVISION_LIMIT');
  need(Array.isArray(proposal.deletedSourceIds));
  const finalChapterCount = proposal.startChapter - 1 + proposal.outputs.length;
  integer(finalChapterCount, 0, INVALID, 'Final chapter count');
  const prepared = prepareStructurePlanOperationGroup(basis.plan, proposal.patches, authority.planReads, {
    projectId: basis.projectId, chapter: proposal.startChapter, nodeNamespace: authority.nodeNamespace,
    protection: authority.protection, limits: authority.limits, minimumPlannedChapters: finalChapterCount,
  });
  // Prefix safety is the shared node/inbound/protection check above. A new
  // outgoing edge can mention an unchanged earlier node without invalidating
  // that chapter; its scheduling impact must not imply manuscript replacement.
  const originals = new Map(basis.originals.map(original => [original.candidateId, original]));
  const resolved = new Map<string, string[]>();
  const textOf = (candidateId: string): string[] => {
    const original = originals.get(candidateId); need(original, 'STRUCTURE_REVISION_SOURCE');
    if (resolved.has(candidateId)) return resolved.get(candidateId)!;
    const candidate = authority.resolveOriginal(candidateId);
    need(candidate && candidate.id === candidateId && candidate.projectId === basis.projectId && candidate.chapter === original.chapter
      && candidate.baseCanonRevision === original.baseCanonRevision && candidate.textHash === original.textHash
      && hashText(candidate.text) === original.textHash, 'STRUCTURE_REVISION_SOURCE');
    const points = [...candidate.text]; need(points.length === original.codePoints, 'STRUCTURE_REVISION_SOURCE');
    resolved.set(candidateId, points); return points;
  };
  const reads = new Map<string, { start: number; end: number }[]>();
  for (const read of authority.sourceReads) {
    exact(read, ['revisionId', 'textHash', 'start', 'end', 'quote']);
    const original = originals.get(read.revisionId); need(original && original.textHash === read.textHash, 'STRUCTURE_REVISION_SOURCE');
    const { textHash: _textHash, ...span } = read;
    validateEvidence([span], value => textOf(value.revisionId).slice(value.start, value.end).join('') === value.quote);
    const list = reads.get(read.revisionId) ?? []; list.push({ start: read.start, end: read.end }); reads.set(read.revisionId, list);
  }
  const covered = (candidateId: string, start: number, end: number): boolean => {
    let at = start;
    for (const read of [...(reads.get(candidateId) ?? [])].sort((a, b) => a.start - b.start)) {
      if (read.start > at) break;
      at = Math.max(at, read.end); if (at >= end) return true;
    }
    return false;
  };
  const used = new Map<string, StructureRevisionRange[]>(); let rangeCount = 0;
  const outputs: StructureRevisionOutput[] = proposal.outputs.map((output, index) => {
    exact(output, ['chapter', 'nodeId', 'seed', 'sources']); id(output.nodeId, INVALID, 'Output chapter node');
    need(output.chapter === proposal.startChapter + index && (output.seed === 'draft' || output.seed === 'reuse'));
    const nodeId = prepared.renamedNodes.get(output.nodeId) ?? output.nodeId;
    need(prepared.plan.nodes.some(node => node.id === nodeId && node.kind === 'chapter' && node.chapter === output.chapter));
    need(Array.isArray(output.sources)); rangeCount += output.sources.length;
    need(rangeCount <= authority.limits.maxSourceRanges, 'STRUCTURE_REVISION_LIMIT');
    for (const source of output.sources) {
      exact(source, ['revisionId', 'textHash', 'start', 'end']); id(source.revisionId, INVALID, 'Source candidate');
      digest(source.textHash, INVALID, 'Source text hash');
      const original = originals.get(source.revisionId);
      need(original && original.chapter >= proposal.startChapter && original.textHash === source.textHash, 'STRUCTURE_REVISION_SOURCE');
      integer(source.start, 0, INVALID, 'Source start'); integer(source.end, source.start + 1, INVALID, 'Source end', original.codePoints);
      need(covered(source.revisionId, source.start, source.end), 'STRUCTURE_REVISION_NOT_READ'); textOf(source.revisionId);
      const ranges = used.get(source.revisionId) ?? [];
      need(!ranges.some(prior => source.start < prior.end && source.end > prior.start), 'STRUCTURE_REVISION_OVERLAP');
      ranges.push(source); used.set(source.revisionId, ranges);
    }
    if (output.seed === 'reuse') {
      const source = output.sources[0];
      need(output.sources.length === 1 && source && source.start === 0 && source.end === originals.get(source.revisionId)!.codePoints,
        'STRUCTURE_REVISION_REUSE');
    }
    return { ...structuredClone(output), nodeId };
  });
  const deleted = new Set<string>();
  for (const candidateId of proposal.deletedSourceIds) {
    id(candidateId, INVALID, 'Deleted original'); const original = originals.get(candidateId);
    need(original && original.chapter >= proposal.startChapter && !used.has(candidateId) && !deleted.has(candidateId), 'STRUCTURE_REVISION_SOURCE');
    need(covered(candidateId, 0, original.codePoints), 'STRUCTURE_REVISION_NOT_READ'); textOf(candidateId); deleted.add(candidateId);
  }
  need(basis.originals.filter(original => original.chapter >= proposal.startChapter)
    .every(original => used.has(original.candidateId) || deleted.has(original.candidateId)), 'STRUCTURE_REVISION_UNASSIGNED');
  const futureChapters = prepared.plan.nodes.filter(node => node.kind === 'chapter' && node.chapter > finalChapterCount)
    .map(node => ({ chapter: (node as Extract<typeof node, { kind: 'chapter' }>).chapter, nodeId: node.id })).sort((a, b) => a.chapter - b.chapter);
  // A no-op plan patch can still delete, merge or reorder prose. Every old
  // replaced position and every output is affected, not merely edited nodes.
  const manuscriptEnd = Math.max(basis.chapterCount, finalChapterCount);
  const manuscriptRange = manuscriptEnd < proposal.startChapter ? null
    : { startChapter: proposal.startChapter, endChapter: manuscriptEnd };
  const body = { version: 'structure-revision-manifest-v1' as const, basisHash, proposal: structuredClone(proposal),
    nodeNamespace: authority.nodeNamespace, limits: structuredClone(authority.limits), targetDesignRef: structuredClone(authority.targetDesignRef),
    protectionHash: hash(authority.protection), readSetHash: hash({ plan: authority.planReads, sources: authority.sourceReads }),
    planHash: hash(prepared.plan), outputs, finalChapterCount, futureChapters,
    planAffectedChapters: prepared.affectedChapters, manuscriptRange };
  const manifest = { ...body, hash: hash(body) }; bounded(manifest, authority); return manifest;
}
/** Rebuild every grant and structural effect. A valid self-hash or prepared
 * boolean is insufficient. The adapter must replay actual read receipts before
 * supplying authority, and separately prove paid adoption/lease ownership. */
export function validateStructureRevision(value: unknown, basis: StructureRevisionBasis,
  authority: StructureRevisionAuthority): StructureRevisionManifest {
  exact(value, ['version', 'basisHash', 'proposal', 'nodeNamespace', 'limits', 'targetDesignRef', 'protectionHash',
    'readSetHash', 'planHash', 'outputs', 'finalChapterCount', 'futureChapters', 'planAffectedChapters', 'manuscriptRange', 'hash']);
  bounded(value, authority);
  const expected = prepareStructureRevision(basis, value.proposal as StructureRevisionProposal, authority);
  need(hash(value) === hash(expected), 'STRUCTURE_REVISION_CHANGED'); return expected;
}
