import { DomainError } from '../core/domain.js';
import { hash, integer, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue as digest } from '../narrative/planning.js';
import type { MaterialApplication } from './material-application-types.js';
import type { MaterialApplicationPlanAdoptedWork, MaterialApplicationPlanScope, MaterialApplicationPlanWorkSpec } from './material-application-plan-types.js';
import type { MaterialApplicationPlanCatalog } from './material-application-plan-catalog.js';
import { materialPlanCatalogPage, materialPlanDocument, materialPlanReadAuthority } from './material-application-plan-catalog.js';
import { makeMaterialPlanOperationGroup, appendMaterialPlanOperationBatch, prepareMaterialPlanOperationProposal,
  compileMaterialPlanAffectedChapterDocument, appendMaterialPlanCoverageBatch, sealMaterialPlanOperationGroup, materialPlanChapterBody }
  from './material-plan-operation-group.js';
import type { MaterialPlanOperationBatch, MaterialPlanOperationProposal, MaterialPlanCoverageBatch, MaterialPlanAffectedChapterDocument } from './material-plan-operation-group.js';
import type { MaterialApplicationPlanInputV1 as MaterialApplicationPlanInput, MaterialApplicationPlanSubmissionV1 as MaterialApplicationPlanSubmission, MaterialApplicationPlanCheckpointV1 as MaterialApplicationPlanCheckpoint,
  MaterialPlanDocument, MaterialPlanReadQuery, MaterialPlanTargetDisposition } from './material-application-plan-workflow-types.js';
import { MaterialApplicationPlanWorkflowV2 } from './material-application-plan-workflow-v2.js';

const CODE = 'MATERIAL_APPLICATION_PLAN_WORK_CHANGED';
const same = (a: unknown, b: unknown) => digest(a) === digest(b);
function need(value: unknown, code = CODE): asserts value {
  if (!value) throw new DomainError(code, 'Planning must preserve its fixed originals, actual delivered pages, complete changes and unresolved targets.');
}
function exact(value: unknown, fields: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  record(value, CODE, 'Planning value'); keys(value, fields, optional, CODE, 'Planning value');
}
interface State {
  sourceIndex: number; notes: string; reads: Map<string, [number, number][]>; complete: Set<string>;
  operations: MaterialPlanOperationBatch[]; proposal: MaterialPlanOperationProposal | null;
  coverage: MaterialPlanCoverageBatch[]; coverageDocuments: Map<string, MaterialPlanAffectedChapterDocument>;
  targetIndex: number; targets: MaterialPlanTargetDisposition[]; pending: MaterialPlanReadQuery | null;
  checkpoint: MaterialApplicationPlanCheckpoint | null;
}
/** Content replay only. Persistence proves lease, request, exact wire delivery,
 * retained raw, closed billing and adoption before any work enters this class. */
class MaterialApplicationPlanWorkflowV1 {
  #catalog: MaterialApplicationPlanCatalog | undefined;
  #replayCache: { count: number; workHash: string | null; state: State } | undefined;
  #proposalDocuments: { hash: string; documents: MaterialPlanDocument[] } | undefined;
  constructor(private readonly open: () => MaterialApplicationPlanCatalog) {}
  private catalog() { return this.#catalog ??= this.open(); }
  private group() { const { application, evidence } = this.catalog().source;
    return makeMaterialPlanOperationGroup(application.hash, evidence.hash, application.planRequest); }
  private context() { const app = this.catalog().source.application;
    return { design: app.design, sourcePlan: app.sourcePlan, protection: app.protection, expectedBasis: app.planRequest.basis }; }
  private initial(): State { return { sourceIndex: 0, notes: '', reads: new Map(), complete: new Set(), operations: [], proposal: null,
    coverage: [], coverageDocuments: new Map(), targetIndex: 0, targets: [], pending: null, checkpoint: null }; }
  private covered(state: State) { return state.coverage.reduce((sum, batch) => sum + batch.items.length, 0); }
  private documents(state: State) {
    const docs = new Map(this.catalog().documents);
    if (state.proposal) {
      if (this.#proposalDocuments?.hash !== state.proposal.hash) {
        const proposal = state.proposal;
        this.#proposalDocuments = { hash: proposal.hash, documents: proposal.plan.nodes.filter(node => node.kind === 'chapter').map(node =>
          materialPlanDocument('draft-chapter', `草稿第${node.chapter}章`,
            { proposalHash: proposal.hash, chapter: node.chapter, content: materialPlanChapterBody(proposal.plan, node.chapter!) })) };
      }
      for (const doc of this.#proposalDocuments.documents) docs.set(doc.id, doc);
    }
    for (const document of state.coverageDocuments.values()) {
      const doc: MaterialPlanDocument = { id: `coverage:${document.hash}`, category: 'draft-chapter', label: `第${document.chapter}章完整前后核对`,
        hash: document.hash, text: document.text, value: document };
      docs.set(doc.id, doc);
    }
    return docs;
  }
  private required(state: State): MaterialApplicationPlanInput['required'] {
    const catalog = this.catalog(), sourceId = catalog.mandatory[state.sourceIndex];
    if (sourceId) { const doc = catalog.documents.get(sourceId)!; return { id: doc.id, hash: doc.hash, purpose: 'source' }; }
    if (state.proposal) {
      const chapter = state.proposal.affectedChapters[this.covered(state)];
      if (chapter !== undefined) {
        const doc = compileMaterialPlanAffectedChapterDocument(state.proposal, catalog.source.application.sourcePlan, chapter);
        state.coverageDocuments.set(doc.hash, doc);
        return { id: `coverage:${doc.hash}`, hash: doc.hash, purpose: 'chapter', chapter };
      }
      const id = catalog.targetIds[state.targetIndex];
      if (id) { const doc = catalog.documents.get(id)!; return { id, hash: doc.hash, purpose: 'target' }; }
    }
    return null;
  }
  private nextStart(state: State, id: string) {
    let end = 0;
    for (const span of [...state.reads.get(id) ?? []].sort((a, b) => a[0] - b[0])) {
      if (span[0] > end) break; end = Math.max(end, span[1]);
    }
    return end;
  }
  private input(state: State): MaterialApplicationPlanInput | null {
    if (state.checkpoint) return null;
    const catalog = this.catalog(), required = this.required(state), docs = this.documents(state), app = catalog.source.application;
    const stage = state.sourceIndex < catalog.mandatory.length ? 'sources' : !state.proposal ? 'edit'
      : this.covered(state) < state.proposal.affectedChapters.length ? 'coverage'
      : state.targetIndex < catalog.targetIds.length ? 'targets' : 'finish';
    const query = state.pending ?? (required && !state.complete.has(required.id)
      ? { kind: 'document' as const, id: required.id, start: this.nextStart(state, required.id) } : null);
    let page: MaterialApplicationPlanInput['page'] = null, visual: MaterialApplicationPlanInput['visual'];
    if (query?.kind === 'document') {
      const doc = docs.get(query.id); need(doc); const points = [...doc.text]; need(query.start < points.length);
      const end = Math.min(points.length, query.start + 8000);
      page = { id: doc.id, category: doc.category, label: doc.label, hash: doc.hash, start: query.start, end, total: points.length,
        text: points.slice(query.start, end).join('') }; visual = doc.visual;
    }
    return { version: 'material-application-plan-input-v1', applicationHash: app.hash, evidenceHash: catalog.source.evidence.hash,
      request: app.planRequest, stage, notes: state.notes, required, page,
      catalog: query?.kind === 'catalog' ? materialPlanCatalogPage(docs, query) : stage === 'edit' && !page
        ? materialPlanCatalogPage(docs, { kind: 'catalog', offset: 0 }) : null,
      progress: { operations: state.operations.length, affected: state.proposal?.affectedChapters.length ?? 0,
        covered: this.covered(state), targets: catalog.targetIds.length, addressed: state.targetIndex, proposalHash: state.proposal?.hash ?? null },
      ...(visual ? { visual: structuredClone(visual) } : {}) };
  }
  private receivePage(state: State, input: MaterialApplicationPlanInput) {
    if (!input.page) return;
    const page = input.page, doc = this.documents(state).get(page.id); need(doc && doc.hash === page.hash);
    need([...doc.text].slice(page.start, page.end).join('') === page.text && [...doc.text].length === page.total);
    const spans = state.reads.get(page.id) ?? []; spans.push([page.start, page.end]); state.reads.set(page.id, spans);
    if (this.nextStart(state, page.id) === page.total) state.complete.add(page.id);
  }
  private finish(state: State, status: 'prepared' | 'unavailable', reason: string | null) {
    const catalog = this.catalog(), body = { version: 'material-application-plan-checkpoint-v1' as const,
      applicationHash: catalog.source.application.hash, evidenceHash: catalog.source.evidence.hash, status,
      draft: status === 'prepared' ? sealMaterialPlanOperationGroup(this.group(), state.operations, state.coverage, this.context(),
        materialPlanReadAuthority(catalog.documents, state.complete), [...state.coverageDocuments.values()].filter(doc => state.complete.has(`coverage:${doc.hash}`))) : null,
      targets: structuredClone(state.targets), reason };
    state.checkpoint = { ...body, hash: digest(body) };
  }
  private accept(state: State, scope: MaterialApplicationPlanScope, input: MaterialApplicationPlanInput, value: unknown) {
    const extra: Record<string, string[]> = { acknowledge: [], read: ['query'], operations: ['patch'], prepare: [], cover: ['item'], target: ['item'], finish: [], unavailable: ['reason'] };
    record(value, CODE, 'Planning submission'); need(typeof value.action === 'string' && Object.hasOwn(extra, value.action));
    exact(value, ['version', 'scopeHash', 'action', 'notes', ...extra[value.action]!]);
    need(value.version === 'material-application-plan-submission-v1' && value.scopeHash === scope.hash);
    string(value.notes, CODE, 'Working notes', true); need([...value.notes].length <= 4000);
    const encoded = JSON.stringify(value); need([...encoded].length <= 50000 && Buffer.byteLength(encoded) <= 200000, 'MATERIAL_APPLICATION_PLAN_OUTPUT_LIMIT');
    const submitted = value as unknown as MaterialApplicationPlanSubmission;
    this.receivePage(state, input); state.pending = null; state.notes = submitted.notes;
    if (submitted.action === 'unavailable') { string(submitted.reason, CODE, 'Unavailable reason'); need([...submitted.reason].length <= 1600);
      this.finish(state, 'unavailable', submitted.reason); return; }
    const catalog = this.catalog();
    if (input.stage === 'sources') {
      need(submitted.action === 'acknowledge');
      if (state.complete.has(catalog.mandatory[state.sourceIndex]!)) state.sourceIndex++;
      return;
    }
    if (submitted.action === 'acknowledge') { need(input.page !== null || input.catalog !== null); return; }
    if (submitted.action === 'read') {
      const query = submitted.query;
      exact(query, query?.kind === 'catalog' ? ['kind', 'offset'] : ['kind', 'id', 'start'], query?.kind === 'catalog' ? ['category', 'text'] : []);
      if (query.kind === 'catalog') {
        integer(query.offset, 0, CODE, 'Catalog offset');
        need(query.category === undefined || ['design','material','plan-node','plan-link','memory','assertion','network','manuscript','target','draft-chapter'].includes(query.category));
        if (query.text !== undefined) { string(query.text, CODE, 'Search'); need([...query.text].length <= 512); }
      } else { need(query.kind === 'document'); integer(query.start, 0, CODE, 'Document offset');
        const doc = this.documents(state).get(query.id); need(doc && query.start < [...doc.text].length); }
      state.pending = structuredClone(query); return;
    }
    if (submitted.action === 'operations') {
      need(input.stage === 'edit'); state.operations.push(appendMaterialPlanOperationBatch(this.group(), state.operations, submitted.patch)); return;
    }
    if (submitted.action === 'prepare') {
      need(input.stage === 'edit'); state.proposal = prepareMaterialPlanOperationProposal(this.group(), state.operations, this.context(),
        materialPlanReadAuthority(catalog.documents, state.complete)); return;
    }
    if (submitted.action === 'cover') {
      need(input.stage === 'coverage' && state.proposal && input.required?.purpose === 'chapter' && state.complete.has(input.required.id));
      const docs = [...state.coverageDocuments.values()].filter(doc => state.complete.has(`coverage:${doc.hash}`));
      state.coverage.push(appendMaterialPlanCoverageBatch(state.proposal, state.coverage, [submitted.item], docs)); return;
    }
    if (submitted.action === 'target') {
      need(input.stage === 'targets' && state.proposal && input.required?.purpose === 'target' && state.complete.has(input.required.id));
      const item = submitted.item; exact(item, ['targetHash', 'scopeEffect', 'chapters', 'rationale']);
      hash(item.targetHash, CODE, 'Impact target hash'); need(item.targetHash === input.required.hash);
      need(['future-only', 'rewrite-required', 'unavailable'].includes(item.scopeEffect)); string(item.rationale, CODE, 'Impact disposition');
      need([...item.rationale].length <= 1600 && Array.isArray(item.chapters) && item.chapters.length <= 10000 && new Set(item.chapters).size === item.chapters.length);
      for (const chapter of item.chapters) integer(chapter, 1, CODE, 'Target chapter');
      if (item.scopeEffect === 'unavailable') { need(item.chapters.length === 0); state.targets.push(structuredClone(item)); this.finish(state, 'unavailable', item.rationale); return; }
      need(item.chapters.length > 0); const basis = catalog.source.application.planRequest.basis;
      if (item.scopeEffect === 'rewrite-required') need(basis.mode === 'rewrite-from'
        && item.chapters.some(chapter => chapter >= basis.chapter && chapter <= basis.acceptedChapterCount), 'MATERIAL_APPLICATION_PLAN_SCOPE_CONFLICT');
      for (const chapter of item.chapters) {
        need(chapter >= basis.chapter && (item.scopeEffect !== 'future-only' || chapter > basis.acceptedChapterCount), 'MATERIAL_APPLICATION_PLAN_SCOPE_CONFLICT');
        need(state.proposal.plan.nodes.some(node => node.kind === 'chapter' && node.chapter === chapter), 'MATERIAL_APPLICATION_PLAN_TARGET_NOT_READ');
        const doc = [...this.documents(state).values()].find(doc => doc.id.startsWith('draft-chapter:') && doc.category === 'draft-chapter' &&
          (doc.value as { proposalHash?: string; chapter?: number }).proposalHash === state.proposal!.hash && (doc.value as { chapter?: number }).chapter === chapter);
        need(doc && state.complete.has(doc.id), 'MATERIAL_APPLICATION_PLAN_TARGET_NOT_READ');
      }
      state.targets.push(structuredClone(item)); state.targetIndex++; return;
    }
    need(submitted.action === 'finish' && input.stage === 'finish' && state.proposal);
    this.finish(state, 'prepared', null);
  }
  private replay(application: MaterialApplication, prior: readonly MaterialApplicationPlanAdoptedWork[]) {
    const source = this.catalog().source; need(application.id === source.evidence.applicationId && application.source.applicationHash === source.application.hash
      && application.impactEvidence?.hash === source.evidence.hash);
    // Persistence authenticates each complete scope/result/raw/bill and chained
    // workHash before adding it to prior. Reuse that verified prefix commitment
    // within this transaction; hashing every full prefix again is quadratic in
    // delivered source bytes. This cache never establishes execution authority.
    const cached = this.#replayCache;
    const reusable = cached && cached.count <= prior.length
      && (cached.count === 0 || prior[cached.count - 1]!.workHash === cached.workHash);
    const clone = (state: State): State => ({ ...state, reads: new Map([...state.reads].map(([id, spans]) => [id, spans.map(span => [...span] as [number, number])])),
      complete: new Set(state.complete), operations: [...state.operations], coverage: [...state.coverage],
      coverageDocuments: new Map(state.coverageDocuments), targets: [...state.targets] });
    const state = reusable ? clone(cached.state) : this.initial();
    for (let ordinal = reusable ? cached.count : 0; ordinal < prior.length; ordinal++) {
      const work = prior[ordinal]!;
      const expected = this.input(state); need(expected && work.scope.ordinal === ordinal && work.scope.applicationId === application.id
        && work.scope.applicationHash === source.application.hash && work.scope.evidenceHash === source.evidence.hash && same(work.scope.input, expected));
      this.accept(state, work.scope, expected, work.result.submission);
    }
    this.#replayCache = { count: prior.length, workHash: prior.at(-1)?.workHash ?? null, state: clone(state) };
    return state;
  }
  nextWork(application: MaterialApplication, prior: readonly MaterialApplicationPlanAdoptedWork[]): MaterialApplicationPlanWorkSpec | null {
    const input = this.input(this.replay(application, prior)); return input ? { input } : null;
  }
  validateSubmission(application: MaterialApplication, scope: MaterialApplicationPlanScope, value: unknown, prior: readonly MaterialApplicationPlanAdoptedWork[]): unknown {
    const state = this.replay(application, prior), input = this.input(state); need(input && scope.ordinal === prior.length && same(scope.input, input));
    this.accept(state, scope, input, value); return structuredClone(value);
  }
  checkpoint(application: MaterialApplication, prior: readonly MaterialApplicationPlanAdoptedWork[]): MaterialApplicationPlanCheckpoint | null {
    return this.replay(application, prior).checkpoint;
  }
}

/** Header version selects immutable historical semantics before replay. */
export class MaterialApplicationPlanWorkflow {
  private readonly legacy: MaterialApplicationPlanWorkflowV1;
  private readonly structural: MaterialApplicationPlanWorkflowV2;
  constructor(open: () => MaterialApplicationPlanCatalog) {
    this.legacy = new MaterialApplicationPlanWorkflowV1(open); this.structural = new MaterialApplicationPlanWorkflowV2(open);
  }
  private workflow(application: MaterialApplication) {
    return application.header.version === 'material-application-header-v2' ? this.structural : this.legacy;
  }
  nextWork(application: MaterialApplication, prior: readonly MaterialApplicationPlanAdoptedWork[]) { return this.workflow(application).nextWork(application, prior); }
  validateSubmission(application: MaterialApplication, scope: MaterialApplicationPlanScope, value: unknown, prior: readonly MaterialApplicationPlanAdoptedWork[]) {
    return this.workflow(application).validateSubmission(application, scope, value, prior);
  }
  checkpoint(application: MaterialApplication, prior: readonly MaterialApplicationPlanAdoptedWork[]) { return this.workflow(application).checkpoint(application, prior); }
}
