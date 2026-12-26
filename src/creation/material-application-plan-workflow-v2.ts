import { DomainError } from '../core/domain.js';
import { id, integer, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue as digest } from '../narrative/planning.js';
import { validateStructurePlanOperationFragments } from '../narrative/plan-patch.js';
import { prepareStructureRevision, structureRevisionBasisHash, validateStructureRevision } from '../narrative/structure-revision.js';
import type { StructureRevisionOutput, StructureRevisionManifest } from '../narrative/structure-revision-types.js';
import type { MaterialApplication } from './material-application-types.js';
import type { MaterialApplicationPlanAdoptedWork, MaterialApplicationPlanScope, MaterialApplicationPlanWorkSpec } from './material-application-plan-types.js';
import { MATERIAL_APPLICATION_PLAN_BATCH_LIMITS as BATCH } from './material-application-plan-types.js';
import { buildMaterialApplicationPlanPacket, compileMaterialApplicationPlanScope, materialApplicationPlanInputVersion,
  materialApplicationPlanWorkRoot } from './material-application-plan-domain.js';
import { materialPlanCatalogPage, materialPlanDocument, materialPlanReadAuthority } from './material-application-plan-catalog.js';
import type { MaterialApplicationPlanCatalog } from './material-application-plan-catalog.js';
import { materialPlanStructureAuthority, freezeMaterialPlanStructureBasis } from './material-application-plan-structure.js';
import { makeMaterialPlanOperationGroup, appendMaterialPlanOperationBatch, prepareMaterialPlanOperationProposal,
  prepareMaterialStructurePlanOperationProposal, compileMaterialPlanAffectedChapterDocument, appendMaterialPlanCoverageBatch,
  sealMaterialPlanOperationGroup, sealMaterialStructurePlanOperationGroup, materialPlanChapterBody } from './material-plan-operation-group.js';
import type { MaterialPlanOperationBatch, MaterialPlanOperationProposal, MaterialPlanCoverageBatch, MaterialPlanAffectedChapterDocument } from './material-plan-operation-group.js';
import type { MaterialApplicationPlanInputV2, MaterialApplicationPlanInputV3, MaterialPlanDocumentPage,
  MaterialApplicationPlanSubmissionV2 as Submission,
  MaterialApplicationPlanCheckpointV2 as Checkpoint, MaterialPlanReadQuery,
  MaterialPlanStructureRead, MaterialPlanTargetDispositionV2, MaterialPlanDeletionVerification } from './material-application-plan-workflow-types.js';

type Input = MaterialApplicationPlanInputV2 | MaterialApplicationPlanInputV3;

const CODE = 'MATERIAL_APPLICATION_PLAN_WORK_CHANGED';
const same = (a: unknown, b: unknown) => digest(a) === digest(b);
function need(value: unknown, code = CODE): asserts value {
  if (!value) throw new DomainError(code, 'Structural material planning requires its exact paid sources, protected prefix, complete mapping and all impact targets.');
}
function exact(value: unknown, fields: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  record(value, CODE, 'Planning value'); keys(value, fields, optional, CODE, 'Planning value');
}
interface State {
  sourceIndex: number; notes: string; reads: Map<string, [number, number][]>; complete: Set<string>;
  operations: MaterialPlanOperationBatch[]; outputs: StructureRevisionOutput[]; deleted: string[];
  proposal: MaterialPlanOperationProposal | null; manifest: StructureRevisionManifest | null; structureReads: MaterialPlanStructureRead[];
  coverage: MaterialPlanCoverageBatch[]; coverageDocuments: Map<string, MaterialPlanAffectedChapterDocument>;
  targets: MaterialPlanTargetDispositionV2[]; verifications: MaterialPlanDeletionVerification[];
  pending: MaterialPlanReadQuery | null; checkpoint: Checkpoint | null;
}

/** A versioned continuation of the existing paid application workflow. No
 * independent structural task, budget, model read claim or writer is created. */
export class MaterialApplicationPlanWorkflowV2 {
  #catalog: MaterialApplicationPlanCatalog | undefined;
  #cache: { count: number; hash: string | null; recipe: Input['version']; state: State } | undefined;
  constructor(private readonly open: () => MaterialApplicationPlanCatalog) {}
  private catalog() { return this.#catalog ??= this.open(); }
  private group() { const { application: app, evidence } = this.catalog().source; return makeMaterialPlanOperationGroup(app.hash, evidence.hash, app.planRequest); }
  private context() { const app = this.catalog().source.application; return { design: app.design, sourcePlan: app.sourcePlan,
    protection: app.protection, expectedBasis: app.planRequest.basis }; }
  private initial(): State { return { sourceIndex: 0, notes: '', reads: new Map(), complete: new Set(), operations: [], outputs: [], deleted: [],
    proposal: null, manifest: null, structureReads: [], coverage: [], coverageDocuments: new Map(), targets: [], verifications: [], pending: null, checkpoint: null }; }
  private covered(s: State) { return s.coverage.reduce((sum, batch) => sum + batch.items.length, 0); }
  private originalReads(s: State) { return [...this.catalog().documents.values()].filter(doc => s.complete.has(doc.id)).map(doc => ({ id: doc.id, hash: doc.hash })); }
  private deletionSources(s: State): string[] {
    if (!s.manifest?.proposal.deletedSourceIds.length) return [];
    return [...this.catalog().documents.values()].filter(doc => doc.category === 'material' || doc.category === 'manuscript'
      && (s.manifest!.outputs.length === 0 || s.deleted.includes((doc.value as { candidateId: string }).candidateId))).map(doc => doc.id);
  }
  private verificationIds(s: State): string[] {
    return s.manifest?.proposal.deletedSourceIds.length ? ['manifest', ...s.targets.filter(item => item.deletedSourceIds.length).map(item => item.targetHash)] : [];
  }
  private verificationDocument(s: State, verificationId: string) {
    const catalog = this.catalog(), app = catalog.source.application; need(s.manifest && s.proposal);
    const targets = catalog.targetIds.map(id => catalog.documents.get(id)!.value);
    const value = verificationId === 'manifest' ? { version: 'material-deletion-verification-v1', verificationId,
      applicationHash: app.hash, candidateDesign: app.design, authorRequest: { intent: app.intent, scope: app.scope, changeSet: app.changeSet },
      retainedPrefix: { endChapter: app.planRequest.basis.chapter - 1, canonRevision: app.planRequest.basis.prefixCanonRevision },
      manifest: s.manifest, originalTargets: targets, dispositions: s.targets,
      materialDocuments: [...catalog.documents.values()].filter(doc => doc.category === 'material').map(doc => ({ id: doc.id, hash: doc.hash })),
      meaning: '核验全部结构删除及原始要求；保留前缀仍有冲突、目标被错误推迟或遗漏时必须unavailable。新输出正文仍须后续apply/verify。' }
      : { version: 'material-deletion-verification-v1', verificationId, manifestHash: s.manifest.hash,
        target: catalog.documents.get(catalog.targetIds.find(id => catalog.documents.get(id)!.hash === verificationId)!)?.value,
        disposition: s.targets.find(item => item.targetHash === verificationId),
        meaning: '删除原文不是问题已解决的自动证明；核验该原始目标的全部删除处置和保留内容。' };
    return materialPlanDocument('deletion-verification', verificationId === 'manifest' ? '完整结构删除核验' : '原始目标删除核验', value);
  }
  private documents(s: State) {
    const docs = new Map(this.catalog().documents);
    for (const [index, batch] of s.operations.entries()) { const doc = materialPlanDocument('proposal', `操作批${index}`, { index, patch: batch.patch }); docs.set(doc.id, doc); }
    for (const output of s.outputs) { const doc = materialPlanDocument('proposal', `输出第${output.chapter}章`, output); docs.set(doc.id, doc); }
    const deleted = materialPlanDocument('proposal', '当前完整删除来源清单', { deletedSourceIds: s.deleted }); docs.set(deleted.id, deleted);
    if (s.proposal) for (const node of s.proposal.plan.nodes) if (node.kind === 'chapter') {
      const doc = materialPlanDocument('draft-chapter', `草稿第${node.chapter}章`, { proposalHash: s.proposal.hash, chapter: node.chapter,
        output: s.manifest?.outputs.find(item => item.chapter === node.chapter) ?? null, content: materialPlanChapterBody(s.proposal.plan, node.chapter) }); docs.set(doc.id, doc);
    }
    for (const document of s.coverageDocuments.values()) docs.set(`coverage:${document.hash}`, { id: `coverage:${document.hash}`,
      category: 'draft-chapter', label: `第${document.chapter}章完整前后核对`, hash: document.hash, text: document.text, value: document });
    if (s.targets.length === this.catalog().targetIds.length) for (const id of this.verificationIds(s)) { const doc = this.verificationDocument(s, id); docs.set(doc.id, doc); }
    return docs;
  }
  private stage(s: State): Input['stage'] {
    if (s.sourceIndex < this.catalog().mandatory.length) return 'sources';
    if (!s.proposal) return 'edit';
    if (this.covered(s) < s.proposal.affectedChapters.length) return 'coverage';
    if (s.targets.length < this.catalog().targetIds.length) return 'targets';
    if (this.deletionSources(s).some(id => !s.complete.has(id))) return 'deletion-sources';
    if (s.verifications.length < this.verificationIds(s).length) return 'deletion-verification';
    return 'finish';
  }
  private required(s: State): Input['required'] {
    const catalog = this.catalog(), stage = this.stage(s);
    let id: string | undefined;
    if (stage === 'sources') id = catalog.mandatory[s.sourceIndex];
    if (stage === 'deletion-sources') id = this.deletionSources(s).find(id => !s.complete.has(id));
    if (id) { const doc = catalog.documents.get(id)!; return { id, hash: doc.hash, purpose: 'source' }; }
    if (stage === 'coverage') {
      const chapter = s.proposal!.affectedChapters[this.covered(s)]!;
      const doc = compileMaterialPlanAffectedChapterDocument(s.proposal!, catalog.source.application.sourcePlan, chapter);
      s.coverageDocuments.set(doc.hash, doc); return { id: `coverage:${doc.hash}`, hash: doc.hash, purpose: 'chapter', chapter };
    }
    if (stage === 'targets') { const doc = catalog.documents.get(catalog.targetIds[s.targets.length]!)!; return { id: doc.id, hash: doc.hash, purpose: 'target' }; }
    if (stage === 'deletion-verification') { const verificationId = this.verificationIds(s)[s.verifications.length]!, doc = this.verificationDocument(s, verificationId);
      return { id: doc.id, hash: doc.hash, purpose: 'verification', verificationId }; }
    return null;
  }
  private nextStart(s: State, id: string) { let end = 0; for (const span of [...s.reads.get(id) ?? []].sort((a, b) => a[0] - b[0])) {
    if (span[0] > end) break; end = Math.max(end, span[1]); } return end; }
  private input(s: State, application: MaterialApplication, prior: readonly MaterialApplicationPlanAdoptedWork[], ordinal = prior.length): Input | null {
    if (s.checkpoint) return null;
    const catalog = this.catalog(), app = catalog.source.application, stage = this.stage(s), required = this.required(s), docs = this.documents(s);
    const query = s.pending ?? (required && !s.complete.has(required.id) ? { kind: 'document' as const, id: required.id, start: this.nextStart(s, required.id) } : null);
    let page: MaterialApplicationPlanInputV2['page'] = null, visual: Input['visual'];
    if (query?.kind === 'document') { const doc = docs.get(query.id); need(doc); const points = [...doc.text]; need(query.start < points.length);
      const end = Math.min(points.length, query.start + 8000); page = { id: doc.id, category: doc.category, label: doc.label, hash: doc.hash,
        start: query.start, end, total: points.length, text: points.slice(query.start, end).join('') }; visual = doc.visual; }
    const single: MaterialApplicationPlanInputV2 = { version: 'material-application-plan-input-v2', applicationHash: app.hash, evidenceHash: catalog.source.evidence.hash,
      request: app.planRequest, stage, notes: s.notes, required, page,
      catalog: query?.kind === 'catalog' ? materialPlanCatalogPage(docs, query) : stage === 'edit' && !page ? materialPlanCatalogPage(docs, { kind: 'catalog', offset: 0 }) : null,
      progress: { operations: s.operations.length, affected: s.proposal?.affectedChapters.length ?? 0, covered: this.covered(s),
        targets: catalog.targetIds.length, addressed: s.targets.length, proposalHash: s.proposal?.hash ?? null,
        outputs: s.outputs.length, deleted: s.deleted.length, verified: s.verifications.length, verifications: this.verificationIds(s).length },
      structure: catalog.structureBasis ? { startChapter: app.planRequest.basis.chapter, originalChapterCount: catalog.structureBasis.chapterCount,
        manifestHash: s.manifest?.hash ?? null, finalChapterCount: s.manifest?.finalChapterCount ?? null } : null,
      ...(visual ? { visual: structuredClone(visual) } : {}) };
    if (materialApplicationPlanInputVersion(application.header) === 'material-application-plan-input-v2') return single;
    const { version: _version, page: _page, ...common } = single;
    const batched: MaterialApplicationPlanInputV3 = { version: 'material-application-plan-input-v3', ...common, pages: page ? [page] : [] };
    const owner = { projectId: application.projectId, applicationId: application.id, taskId: application.parentTaskId,
      applicationHash: application.source.applicationHash, evidenceHash: catalog.source.evidence.hash };
    const previousWorkHash = ordinal === 0 ? materialApplicationPlanWorkRoot(owner) : prior[ordinal - 1]!.workHash;
    const packet = (input: MaterialApplicationPlanInputV3) => buildMaterialApplicationPlanPacket(
      compileMaterialApplicationPlanScope(owner, ordinal, previousWorkHash, { input }));
    // The entire scope and the twice-serialized packet must fit, including
    // identities, progress, notes and JSON escapes. A single unfit page fails.
    packet(batched);
    if (!page || visual || s.pending || stage !== 'sources' && stage !== 'deletion-sources') return batched;
    const ids = stage === 'sources' ? catalog.mandatory.slice(s.sourceIndex) : this.deletionSources(s);
    let bodyCodePoints = [...page.text].length;
    for (const id of ids) {
      if (id === page.id || s.complete.has(id)) continue;
      if (batched.pages.length === BATCH.maxPages || bodyCodePoints === BATCH.bodyCodePoints || batched.pages.at(-1)!.end < batched.pages.at(-1)!.total) break;
      const doc = docs.get(id); need(doc); if (doc.visual) break;
      const points = [...doc.text], start = this.nextStart(s, id), end = Math.min(points.length, start + BATCH.bodyCodePoints - bodyCodePoints);
      need(start < end);
      const next: MaterialPlanDocumentPage = { id: doc.id, category: doc.category, label: doc.label, hash: doc.hash,
        start, end, total: points.length, text: points.slice(start, end).join('') };
      const proposed = { ...batched, pages: [...batched.pages, next] };
      try { packet(proposed); } catch (error) {
        if (error instanceof DomainError && error.code === 'MATERIAL_APPLICATION_PLAN_INPUT_LIMIT') break;
        throw error;
      }
      batched.pages.push(next); bodyCodePoints += end - start;
    }
    return batched;
  }
  private receive(s: State, input: Input) {
    const pages = input.version === 'material-application-plan-input-v3' ? input.pages : input.page ? [input.page] : [];
    const docs = this.documents(s);
    for (const page of pages) { const doc = docs.get(page.id);
      need(doc && doc.hash === page.hash && [...doc.text].length === page.total && [...doc.text].slice(page.start, page.end).join('') === page.text); }
    // Validate every page before granting any part of this one paid delivery.
    for (const page of pages) {
      const spans = s.reads.get(page.id) ?? []; spans.push([page.start, page.end]); s.reads.set(page.id, spans);
      if (this.nextStart(s, page.id) === page.total) s.complete.add(page.id);
    }
  }
  private finish(s: State, status: 'prepared' | 'unavailable', reason: string | null) {
    const catalog = this.catalog(), readDocs = [...s.coverageDocuments.values()].filter(doc => s.complete.has(`coverage:${doc.hash}`));
    let draft: Checkpoint['draft'] = null, structure: Checkpoint['structure'] = null;
    if (status === 'prepared') {
      if (s.manifest) { const { basis, authority } = materialPlanStructureAuthority(catalog, s.structureReads);
        validateStructureRevision(s.manifest, basis, authority);
        draft = sealMaterialStructurePlanOperationGroup(this.group(), s.operations, s.coverage, this.context(), authority.planReads, readDocs, s.manifest.finalChapterCount);
        need(digest(draft.plan) === s.manifest.planHash);
        structure = { basis: freezeMaterialPlanStructureBasis(basis), basisHash: structureRevisionBasisHash(basis),
          nodeNamespace: authority.nodeNamespace, reads: structuredClone(s.structureReads), manifest: structuredClone(s.manifest) };
      } else { need(!catalog.structureBasis); draft = sealMaterialPlanOperationGroup(this.group(), s.operations, s.coverage, this.context(),
        materialPlanReadAuthority(catalog.documents, s.complete), readDocs); }
      need(this.stage(s) === 'finish' && s.verifications.every(item => item.status === 'supported'));
    }
    const body = { version: 'material-application-plan-checkpoint-v2' as const, applicationHash: catalog.source.application.hash,
      evidenceHash: catalog.source.evidence.hash, status, draft, structure, targets: structuredClone(s.targets),
      deletionVerifications: structuredClone(s.verifications), reason };
    s.checkpoint = { ...body, hash: digest(body) };
  }
  private output(s: State, output: StructureRevisionOutput) {
    const catalog = this.catalog(), basis = catalog.structureBasis; need(basis); exact(output, ['chapter', 'nodeId', 'seed', 'sources']);
    id(output.nodeId, CODE, 'Output node'); need(output.seed === 'draft' || output.seed === 'reuse');
    const start = catalog.source.application.planRequest.basis.chapter, index = output.chapter - start;
    integer(index, 0, CODE, 'Output position', s.outputs.length); need(s.outputs.length < 10000 || index < s.outputs.length);
    need(Array.isArray(output.sources) && output.sources.length <= 10000);
    const { authority } = materialPlanStructureAuthority(catalog, this.originalReads(s));
    const used = s.outputs.flatMap((item, at) => at === index ? [] : item.sources);
    for (const range of output.sources) { exact(range, ['revisionId', 'textHash', 'start', 'end']);
      const original = basis.originals.find(item => item.candidateId === range.revisionId); need(original && original.chapter >= start && original.textHash === range.textHash);
      integer(range.start, 0, CODE, 'Source start'); integer(range.end, range.start + 1, CODE, 'Source end', original.codePoints);
      need(authority.sourceReads.some(read => read.revisionId === range.revisionId && read.start <= range.start && read.end >= range.end), 'STRUCTURE_REVISION_NOT_READ');
      need(!s.deleted.includes(range.revisionId) && !used.some(read => read.revisionId === range.revisionId && range.start < read.end && range.end > read.start)); used.push(range);
    }
    if (output.seed === 'reuse') need(output.sources.length === 1 && output.sources[0]!.start === 0
      && output.sources[0]!.end === basis.originals.find(item => item.candidateId === output.sources[0]!.revisionId)!.codePoints);
    s.outputs[index] = structuredClone(output);
  }
  private target(s: State, input: Input, item: MaterialPlanTargetDispositionV2) {
    need(input.stage === 'targets' && input.required?.purpose === 'target' && s.complete.has(input.required.id) && s.proposal);
    exact(item, ['targetHash', 'scopeEffect', 'chapters', 'outputs', 'deletedSourceIds', 'rationale']);
    need(item.targetHash === input.required.hash && ['future-only', 'rewrite-required', 'deleted-source', 'unavailable'].includes(item.scopeEffect));
    string(item.rationale, CODE, 'Target rationale'); need([...item.rationale].length <= 1600);
    need(Array.isArray(item.chapters) && item.chapters.length <= 10000 && new Set(item.chapters).size === item.chapters.length
      && Array.isArray(item.outputs) && item.outputs.length <= 10000 && Array.isArray(item.deletedSourceIds) && item.deletedSourceIds.length <= 10000
      && new Set(item.deletedSourceIds).size === item.deletedSourceIds.length);
    for (const chapter of item.chapters) integer(chapter, 1, CODE, 'Target chapter');
    if (item.scopeEffect === 'unavailable') { need(!item.chapters.length && !item.outputs.length && !item.deletedSourceIds.length);
      s.targets.push(structuredClone(item)); this.finish(s, 'unavailable', item.rationale); return; }
    const app = this.catalog().source.application, start = app.planRequest.basis.chapter;
    if (s.manifest) {
      for (const ref of item.outputs) { exact(ref, ['chapter', 'nodeId', 'outputHash']); const output = s.manifest.outputs.find(out => out.chapter === ref.chapter);
        need(output && output.nodeId === ref.nodeId && digest(output) === ref.outputHash, 'MATERIAL_APPLICATION_PLAN_TARGET_NOT_READ'); }
      need(new Set(item.outputs.map(ref => ref.chapter)).size === item.outputs.length);
      for (const sourceId of item.deletedSourceIds) need(s.manifest.proposal.deletedSourceIds.includes(sourceId));
      if (item.scopeEffect === 'rewrite-required') need(item.outputs.length > 0 && same(item.chapters, item.outputs.map(ref => ref.chapter)));
      if (item.scopeEffect === 'deleted-source') need(!item.outputs.length && !item.chapters.length && item.deletedSourceIds.length > 0);
      if (item.scopeEffect === 'future-only') need(!item.outputs.length && !item.deletedSourceIds.length && item.chapters.length > 0
        && item.chapters.every(chapter => chapter > s.manifest!.finalChapterCount));
    } else {
      need(!item.outputs.length && !item.deletedSourceIds.length && item.scopeEffect !== 'deleted-source' && item.chapters.length > 0);
      if (item.scopeEffect === 'rewrite-required') need(app.planRequest.basis.mode === 'rewrite-from'
        && item.chapters.some(chapter => chapter >= start && chapter <= app.planRequest.basis.acceptedChapterCount));
      if (item.scopeEffect === 'future-only') need(item.chapters.every(chapter => chapter > app.planRequest.basis.acceptedChapterCount));
    }
    for (const chapter of item.chapters) {
      need(chapter >= start); const doc = [...this.documents(s).values()].find(doc => doc.id.startsWith('draft-chapter:')
        && (doc.value as { chapter?: number; proposalHash?: string }).chapter === chapter
        && (doc.value as { proposalHash?: string }).proposalHash === s.proposal!.hash);
      need(doc && s.complete.has(doc.id), 'MATERIAL_APPLICATION_PLAN_TARGET_NOT_READ');
    }
    s.targets.push(structuredClone(item));
  }
  private accept(s: State, scope: MaterialApplicationPlanScope, input: Input, value: unknown) {
    const fields: Record<string, string[]> = { acknowledge: [], read: ['query'], operations: ['patch'], prepare: [], cover: ['item'], target: ['item'], finish: [],
      unavailable: ['reason'], amend: [], 'map-output': ['output'], 'truncate-outputs': ['count'], 'delete-source': ['candidateId'], 'verify-deletion': ['item'] };
    record(value, CODE, 'Planning submission'); need(typeof value.action === 'string' && Object.hasOwn(fields, value.action));
    exact(value, ['version', 'scopeHash', 'action', 'notes', ...fields[value.action]!], value.action === 'operations' ? ['index'] : value.action === 'delete-source' ? ['deleted'] : []);
    need(value.version === 'material-application-plan-submission-v2' && value.scopeHash === scope.hash);
    string(value.notes, CODE, 'Working notes', true); need([...value.notes].length <= 4000);
    const text = JSON.stringify(value); need([...text].length <= 50000 && Buffer.byteLength(text) <= 200000, 'MATERIAL_APPLICATION_PLAN_OUTPUT_LIMIT');
    const submitted = value as unknown as Submission; this.receive(s, input); s.pending = null; s.notes = submitted.notes;
    if (submitted.action === 'unavailable') { string(submitted.reason, CODE, 'Unavailable reason'); need([...submitted.reason].length <= 1600); this.finish(s, 'unavailable', submitted.reason); return; }
    if (input.stage === 'sources' || input.stage === 'deletion-sources') { need(submitted.action === 'acknowledge');
      if (input.stage === 'sources') {
        if (input.version === 'material-application-plan-input-v3') {
          while (s.sourceIndex < this.catalog().mandatory.length && s.complete.has(this.catalog().mandatory[s.sourceIndex]!)) s.sourceIndex++;
        } else if (s.complete.has(this.catalog().mandatory[s.sourceIndex]!)) s.sourceIndex++;
      } return; }
    if (submitted.action === 'acknowledge') { need((input.version === 'material-application-plan-input-v3' ? input.pages.length > 0 : input.page !== null) || input.catalog !== null); return; }
    if (submitted.action === 'read') { const query = submitted.query;
      exact(query, query?.kind === 'catalog' ? ['kind', 'offset'] : ['kind', 'id', 'start'], query?.kind === 'catalog' ? ['category', 'text'] : []);
      if (query.kind === 'catalog') { integer(query.offset, 0, CODE, 'Catalog offset');
        need(query.category === undefined || ['design','material','plan-node','plan-link','memory','assertion','network','manuscript','target','draft-chapter','proposal','deletion-verification'].includes(query.category));
        if (query.text !== undefined) { string(query.text, CODE, 'Search'); need([...query.text].length <= 512); }
      } else { need(query.kind === 'document'); integer(query.start, 0, CODE, 'Document offset'); need(query.start < [...(this.documents(s).get(query.id)?.text ?? '')].length); }
      s.pending = structuredClone(query); return; }
    if (submitted.action === 'amend') { s.proposal = null; s.manifest = null; s.structureReads = []; s.coverage = []; s.coverageDocuments.clear(); s.targets = []; s.verifications = [];
      const originalIds = new Set(this.catalog().documents.keys()); for (const id of s.complete) if (!originalIds.has(id)) s.complete.delete(id);
      for (const id of s.reads.keys()) if (!originalIds.has(id)) s.reads.delete(id); return; }
    if (submitted.action === 'operations') { need(input.stage === 'edit'); const index = submitted.index ?? s.operations.length;
      integer(index, 0, CODE, 'Operation batch', s.operations.length); const patches = s.operations.map(batch => batch.patch); patches[index] = submitted.patch;
      if (this.catalog().structureBasis) { const { basis, authority } = materialPlanStructureAuthority(this.catalog(), this.originalReads(s));
        validateStructurePlanOperationFragments(basis.plan, patches, authority.planReads, { projectId: basis.projectId, chapter: this.context().expectedBasis.chapter,
          nodeNamespace: authority.nodeNamespace, protection: authority.protection, limits: authority.limits, minimumPlannedChapters: 0 }); }
      const rebuilt: MaterialPlanOperationBatch[] = []; for (const patch of patches) rebuilt.push(appendMaterialPlanOperationBatch(this.group(), rebuilt, patch)); s.operations = rebuilt; return; }
    if (submitted.action === 'map-output') { need(input.stage === 'edit'); this.output(s, submitted.output); return; }
    if (submitted.action === 'truncate-outputs') { need(input.stage === 'edit' && this.catalog().structureBasis); integer(submitted.count, 0, CODE, 'Output count', s.outputs.length); s.outputs.length = submitted.count; return; }
    if (submitted.action === 'delete-source') { need(input.stage === 'edit' && this.catalog().structureBasis); need(submitted.deleted === undefined || typeof submitted.deleted === 'boolean');
      const { basis, authority } = materialPlanStructureAuthority(this.catalog(), this.originalReads(s));
      const original = basis.originals.find(item => item.candidateId === submitted.candidateId); need(original && original.chapter >= this.context().expectedBasis.chapter);
      need(authority.sourceReads.some(read => read.revisionId === original.candidateId && read.start === 0 && read.end === original.codePoints), 'STRUCTURE_REVISION_NOT_READ');
      if (submitted.deleted === false) s.deleted = s.deleted.filter(id => id !== submitted.candidateId);
      else { need(!s.outputs.some(out => out.sources.some(read => read.revisionId === submitted.candidateId))); if (!s.deleted.includes(submitted.candidateId)) s.deleted.push(submitted.candidateId); } return; }
    if (submitted.action === 'prepare') { need(input.stage === 'edit'); const catalog = this.catalog();
      if (catalog.structureBasis) { const reads = this.originalReads(s), { basis, authority } = materialPlanStructureAuthority(catalog, reads);
        const manifest = prepareStructureRevision(basis, { version: 'structure-revision-proposal-v1', basisHash: structureRevisionBasisHash(basis),
          startChapter: this.context().expectedBasis.chapter, patches: s.operations.map(batch => batch.patch), outputs: s.outputs, deletedSourceIds: s.deleted }, authority);
        s.proposal = prepareMaterialStructurePlanOperationProposal(this.group(), s.operations, this.context(), authority.planReads, manifest.finalChapterCount);
        need(s.proposal.draftHash === manifest.planHash); s.manifest = manifest; s.structureReads = reads;
      } else s.proposal = prepareMaterialPlanOperationProposal(this.group(), s.operations, this.context(), materialPlanReadAuthority(catalog.documents, s.complete)); return; }
    if (submitted.action === 'cover') { need(input.stage === 'coverage' && s.proposal && input.required?.purpose === 'chapter' && s.complete.has(input.required.id));
      s.coverage.push(appendMaterialPlanCoverageBatch(s.proposal, s.coverage, [submitted.item], [...s.coverageDocuments.values()].filter(doc => s.complete.has(`coverage:${doc.hash}`)))); return; }
    if (submitted.action === 'target') { this.target(s, input, submitted.item); return; }
    if (submitted.action === 'verify-deletion') { need(input.stage === 'deletion-verification' && input.required?.purpose === 'verification' && s.complete.has(input.required.id));
      const item = submitted.item; exact(item, ['verificationId','documentHash','status','rationale']);
      need(item.verificationId === input.required.verificationId && item.documentHash === input.required.hash && ['supported','unavailable'].includes(item.status));
      string(item.rationale, CODE, 'Deletion verification'); need([...item.rationale].length <= 1600); s.verifications.push(structuredClone(item));
      if (item.status === 'unavailable') this.finish(s, 'unavailable', item.rationale); return; }
    need(submitted.action === 'finish' && input.stage === 'finish' && s.proposal); this.finish(s, 'prepared', null);
  }
  private replay(application: MaterialApplication, prior: readonly MaterialApplicationPlanAdoptedWork[]) {
    const source = this.catalog().source; need(application.header.version === 'material-application-header-v2' && application.source.version === 'material-application-source-v2'
      && application.id === source.evidence.applicationId && application.source.applicationHash === source.application.hash && application.impactEvidence?.hash === source.evidence.hash);
    const clone = (s: State): State => ({ ...s, reads: new Map([...s.reads].map(([id, spans]) => [id, spans.map(span => [...span] as [number,number])])),
      complete: new Set(s.complete), operations: [...s.operations], outputs: structuredClone(s.outputs), deleted: [...s.deleted], structureReads: [...s.structureReads],
      coverage: [...s.coverage], coverageDocuments: new Map(s.coverageDocuments), targets: [...s.targets], verifications: [...s.verifications] });
    const recipe = materialApplicationPlanInputVersion(application.header); need(recipe !== 'material-application-plan-input-v1');
    const cache = this.#cache, reusable = cache && cache.recipe === recipe && cache.count <= prior.length && (cache.count === 0 || prior[cache.count - 1]!.workHash === cache.hash);
    const state = reusable ? clone(cache.state) : this.initial();
    for (let ordinal = reusable ? cache.count : 0; ordinal < prior.length; ordinal++) { const work = prior[ordinal]!, expected = this.input(state, application, prior, ordinal);
      need(expected && work.scope.ordinal === ordinal && work.scope.applicationId === application.id && same(work.scope.input, expected));
      this.accept(state, work.scope, expected, work.result.submission); }
    this.#cache = { count: prior.length, hash: prior.at(-1)?.workHash ?? null, recipe, state: clone(state) }; return state;
  }
  nextWork(application: MaterialApplication, prior: readonly MaterialApplicationPlanAdoptedWork[]): MaterialApplicationPlanWorkSpec | null {
    const input = this.input(this.replay(application, prior), application, prior); return input ? { input } : null; }
  validateSubmission(application: MaterialApplication, scope: MaterialApplicationPlanScope, value: unknown, prior: readonly MaterialApplicationPlanAdoptedWork[]): unknown {
    const state = this.replay(application, prior), input = this.input(state, application, prior); need(input && scope.ordinal === prior.length && same(scope.input, input));
    this.accept(state, scope, input, value); return structuredClone(value); }
  checkpoint(application: MaterialApplication, prior: readonly MaterialApplicationPlanAdoptedWork[]): Checkpoint | null { return this.replay(application, prior).checkpoint; }
}
