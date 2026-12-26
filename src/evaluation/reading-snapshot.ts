import { DomainError, hashPolicy, hashText } from '../core/domain.js';
import type { AcceptedChapter, Candidate, CheckReport, NovelJob, Project, QualityPolicy } from '../core/types.js';
import type { ModelBudget, ModelRequest, ModelUsageSummary } from '../core/model-usage.js';
import type { JobExtensions } from '../extensions/types.js';
import type { ChapterNarrativeContext } from '../narrative/persistence-types.js';
import type { NarrativePlan } from '../narrative/types.js';
import { hashNarrativeValue } from '../narrative/planning.js';

export interface ReadingSnapshotOptions { fromChapter: number; toChapter: number; contextChapters: number }
export interface ReadingCheckSummary {
  id: string; kind: CheckReport['kind']; status: CheckReport['status']; summary: string; createdAt: number;
  issues: { code: string; severity: CheckReport['issues'][number]['severity'] }[];
}
export interface ReadingCandidate {
  candidateId: string; jobId: string; chapter: number; parentId: string | null; attempt: number;
  text: string; textHash: string; baseCanonRevision: number; createdAt: number;
  policyHash: string; policy: QualityPolicy;
  contextId: string | null; contextTextHash: string | null; contextManifestHash: string | null;
  planId: string | null; planRevision: number | null; planHash: string | null;
  checks: ReadingCheckSummary[];
}
export interface ReadingContextChapter {
  chapter: number; candidateId: string; canonRevision: number; text: string; textHash: string;
}
export interface ReadingPair {
  chapter: number;
  /** Shared immutable prefix at both candidates' original base, not today's manuscript. */
  context: ReadingContextChapter[];
  first: ReadingCandidate; final: ReadingCandidate;
  accepted: { candidateId: string; canonRevision: number; committedAt: number };
  /** No rewrite is retained as a real observation, never manufactured into a preference. */
  unchanged: boolean;
}
export interface ReadingJobMetadata {
  id: string; kind: NovelJob['kind']; planningMode: NovelJob['planningMode']; status: NovelJob['status'];
  startChapter: number; targetChapters: number; completedChapters: number;
  /** Whole-job accounting at capture time; not attributed to an individual chapter or variant. */
  budget: ModelBudget; usage: ModelUsageSummary; requests: ModelRequest[];
  extensions: {
    snapshotId: string; hash: string; createdAt: number;
    skills: { id: string; versionId: string; name: string; hash: string }[];
    servers: { id: string; versionId: string; displayName: string; hash: string; toolNames: string[] }[];
  };
}
/** Private host record. Only an explicit blind projection may be shown to reviewers. */
export interface ReadingSnapshot {
  version: 'reading-snapshot-v1'; capturedAt: number;
  project: Project;
  projectContract: { title: string; brief: string; genres: string[] };
  range: ReadingSnapshotOptions;
  inventory: { acceptedChapterCount: number; jobs: Pick<ReadingJobMetadata, 'id' | 'kind' | 'planningMode' | 'status' | 'startChapter' | 'targetChapters' | 'completedChapters'>[] };
  pairs: ReadingPair[]; jobs: ReadingJobMetadata[];
}

/** Read-only callbacks must all execute within the caller's single database read transaction. */
export interface ReadingSnapshotReader {
  project(): Project;
  jobs(): NovelJob[];
  accepted(chapter: number): AcceptedChapter;
  candidate(id: string): Candidate;
  /** Resolves a historical canonical revision, including obsolete published ancestry. */
  version(revision: number): AcceptedChapter | undefined;
  policy(hash: string): QualityPolicy;
  checks(candidateId: string): CheckReport[];
  context(candidateId: string): ChapterNarrativeContext | null;
  plan(revision: number): NarrativePlan;
  job(id: string): NovelJob;
  budget(jobId: string): ModelBudget;
  usage(jobId: string): ModelUsageSummary;
  requests(jobId: string): ModelRequest[];
  extensions(jobId: string): JobExtensions;
}
function corrupt(condition: unknown): asserts condition {
  if (!condition) throw new DomainError('CORRUPT_READING_SNAPSHOT', 'Reading material has a missing or inconsistent immutable source.');
}
function candidateValid(candidate: Candidate, projectId: string, id: string): void {
  corrupt(candidate.id === id && candidate.projectId === projectId && candidate.textHash === hashText(candidate.text)
    && Number.isSafeInteger(candidate.chapter) && candidate.chapter >= 1
    && Number.isSafeInteger(candidate.baseCanonRevision) && candidate.baseCanonRevision >= 0
    && Number.isSafeInteger(candidate.attempt) && candidate.attempt >= 0 && candidate.attempt <= 10);
}
export function validateReadingSnapshotOptions(options: ReadingSnapshotOptions): void {
  if (!options || Object.keys(options).some(key => !['fromChapter', 'toChapter', 'contextChapters'].includes(key))
    || !Number.isSafeInteger(options.fromChapter) || options.fromChapter < 1
    || !Number.isSafeInteger(options.toChapter) || options.toChapter < options.fromChapter
    || options.toChapter - options.fromChapter >= 20 || !Number.isSafeInteger(options.contextChapters)
    || options.contextChapters < 0 || options.contextChapters > 3) {
    throw new DomainError('INVALID_READING_RANGE', 'Choose 1..20 accepted chapters and 0..3 preceding chapters.');
  }
}

/** Collects existing evidence only. It neither invokes providers nor creates evaluation results. */
export function collectReadingSnapshot(reader: ReadingSnapshotReader, options: ReadingSnapshotOptions, capturedAt: number): ReadingSnapshot {
  validateReadingSnapshotOptions(options);
  const project = reader.project();
  if (options.toChapter > project.acceptedChapterCount) throw new DomainError('INVALID_READING_RANGE', 'The requested range must contain only current accepted chapters.');
  const jobs = new Map<string, ReadingJobMetadata>();
  const getCandidate = (id: string): Candidate => {
    let candidate: Candidate;
    try { candidate = reader.candidate(id); } catch { throw new DomainError('CORRUPT_READING_SNAPSHOT', 'A candidate in the reading lineage is missing.'); }
    candidateValid(candidate, project.id, id); return candidate;
  };
  const describe = (candidate: Candidate): ReadingCandidate => {
    const policy = reader.policy(candidate.policyHash); corrupt(hashPolicy(policy) === candidate.policyHash);
    const context = reader.context(candidate.id);
    let plan: NarrativePlan | null = null;
    if (context) {
      corrupt(context.projectId === project.id && context.jobId === candidate.jobId && context.chapter === candidate.chapter
        && context.canonRevision === candidate.baseCanonRevision && context.policyHash === candidate.policyHash
        && context.ready && context.text !== null && context.manifest.textHash === hashText(context.text));
      plan = reader.plan(context.planRevision);
      corrupt(plan.id === context.planId && plan.projectId === project.id && plan.revision === context.planRevision);
    } else corrupt(reader.job(candidate.jobId).planningMode !== 'required');
    const checks = reader.checks(candidate.id).map(report => {
      corrupt(report.projectId === project.id && report.candidateId === candidate.id && report.textHash === candidate.textHash
        && report.policyHash === candidate.policyHash && report.baseCanonRevision === candidate.baseCanonRevision);
      return { id: report.id, kind: report.kind, status: report.status, summary: report.summary, createdAt: report.createdAt,
        issues: report.issues.map(issue => ({ code: issue.code, severity: issue.severity })) };
    });
    return { candidateId: candidate.id, jobId: candidate.jobId, chapter: candidate.chapter, parentId: candidate.parentId,
      attempt: candidate.attempt, text: candidate.text, textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision,
      createdAt: candidate.createdAt, policyHash: candidate.policyHash, policy,
      contextId: context?.id ?? null, contextTextHash: context?.manifest.textHash ?? null,
      contextManifestHash: context ? hashNarrativeValue(context.manifest) : null,
      planId: plan?.id ?? null, planRevision: plan?.revision ?? null, planHash: plan ? hashNarrativeValue(plan) : null, checks };
  };
  const pairs: ReadingPair[] = [];
  for (let chapter = options.fromChapter; chapter <= options.toChapter; chapter++) {
    const accepted = reader.accepted(chapter), final = getCandidate(accepted.candidateId);
    corrupt(accepted.projectId === project.id && accepted.chapter === chapter && final.chapter === chapter
      && accepted.text === final.text && accepted.textHash === final.textHash && accepted.canonRevision > final.baseCanonRevision);
    let first = final;
    const seen = new Set<string>([first.id]);
    while (first.parentId !== null) {
      corrupt(!seen.has(first.parentId));
      const parent = getCandidate(first.parentId); seen.add(parent.id);
      corrupt(parent.jobId === final.jobId && parent.chapter === chapter && parent.attempt === first.attempt - 1
        && parent.baseCanonRevision === final.baseCanonRevision);
      first = parent;
    }
    corrupt(first.attempt === 0);
    const context: ReadingContextChapter[] = [];
    let revision = final.baseCanonRevision;
    for (let number = chapter - 1; number >= Math.max(1, chapter - options.contextChapters); number--) {
      const ancestor = reader.version(revision); corrupt(ancestor && ancestor.projectId === project.id && ancestor.chapter === number && ancestor.canonRevision === revision);
      const candidate = getCandidate(ancestor.candidateId);
      corrupt(candidate.chapter === number && candidate.baseCanonRevision < revision && candidate.textHash === ancestor.textHash && candidate.text === ancestor.text);
      context.unshift({ chapter: number, candidateId: candidate.id, canonRevision: revision, text: candidate.text, textHash: candidate.textHash });
      revision = candidate.baseCanonRevision;
    }
    if (chapter <= options.contextChapters + 1) corrupt(revision === 0);
    if (!jobs.has(final.jobId)) {
      const job = reader.job(final.jobId), extensions = reader.extensions(final.jobId);
      corrupt(job.projectId === project.id && job.id === final.jobId && extensions.projectId === project.id && extensions.jobId === job.id);
      const requests = reader.requests(job.id);
      corrupt(requests.every(request => request.projectId === project.id && request.jobId === job.id));
      jobs.set(job.id, { id: job.id, kind: job.kind, planningMode: job.planningMode, status: job.status,
        startChapter: job.startChapter, targetChapters: job.targetChapters, completedChapters: job.completedChapters,
        budget: reader.budget(job.id), usage: reader.usage(job.id), requests,
        extensions: { snapshotId: extensions.id, hash: extensions.hash, createdAt: extensions.createdAt,
          skills: extensions.skills.map(skill => ({ id: skill.skillId, versionId: skill.id, name: skill.name, hash: skill.hash })),
          servers: extensions.servers.map(server => ({ id: server.serverId, versionId: server.id, displayName: server.displayName,
            hash: server.hash, toolNames: server.tools.map(tool => tool.name) })) } });
    }
    const firstDescription = describe(first), finalDescription = describe(final);
    if (firstDescription.policyHash !== finalDescription.policyHash || firstDescription.contextTextHash !== finalDescription.contextTextHash
      || firstDescription.contextManifestHash !== finalDescription.contextManifestHash || firstDescription.planHash !== finalDescription.planHash) {
      throw new DomainError('READING_COMPARISON_BASIS_CHANGED', 'The first and accepted candidates were written with different policy or narrative context.');
    }
    pairs.push({ chapter, context, first: firstDescription, final: finalDescription,
      accepted: { candidateId: accepted.candidateId, canonRevision: accepted.canonRevision, committedAt: accepted.committedAt },
      unchanged: first.textHash === final.textHash });
  }
  const inventory = { acceptedChapterCount: project.acceptedChapterCount, jobs: reader.jobs().map(job => {
    corrupt(job.projectId === project.id);
    return { id: job.id, kind: job.kind, planningMode: job.planningMode, status: job.status,
      startChapter: job.startChapter, targetChapters: job.targetChapters, completedChapters: job.completedChapters };
  }) };
  return structuredClone({ version: 'reading-snapshot-v1', capturedAt, project, inventory,
    projectContract: { title: project.title, brief: project.brief, genres: project.genres }, range: options, pairs, jobs: [...jobs.values()] });
}

/** Only immutable writing sources are attested; historical ledgers and capture metadata are file claims. */
export function verifyReadingSnapshot(reader: ReadingSnapshotReader, value: unknown,
  published: (candidateId: string) => AcceptedChapter | undefined): void {
  const object = (input: unknown): input is Record<string, unknown> => input !== null && typeof input === 'object' && !Array.isArray(input);
  try {
    corrupt(object(value) && value.version === 'reading-snapshot-v1' && object(value.project)
      && object(value.projectContract) && object(value.range) && Array.isArray(value.pairs) && value.pairs.length === 1);
    const project = reader.project(), pair = value.pairs[0];
    corrupt(value.project.id === project.id && object(pair) && object(pair.first) && object(pair.final)
      && typeof pair.final.candidateId === 'string' && pair.final.candidateId.length > 0);
    validateReadingSnapshotOptions(value.range as unknown as ReadingSnapshotOptions);
    const range = value.range as unknown as ReadingSnapshotOptions;
    corrupt(Number.isSafeInteger(pair.chapter) && (pair.chapter as number) >= range.fromChapter && (pair.chapter as number) <= range.toChapter);
    const accepted = published(pair.final.candidateId);
    corrupt(accepted && accepted.projectId === project.id && accepted.chapter === pair.chapter && accepted.candidateId === pair.final.candidateId);
    // Rebuild this exact published version, including after its current slot was
    // deleted. The range authority is the stored publication, never file metadata.
    const rebuilt = collectReadingSnapshot({ ...reader,
      project: () => ({ ...project, acceptedChapterCount: accepted.chapter, canonRevision: accepted.canonRevision }), accepted: chapter => {
      corrupt(chapter === accepted.chapter); return accepted;
    } }, { fromChapter: accepted.chapter, toChapter: accepted.chapter, contextChapters: range.contextChapters }, 0);
    const expected = rebuilt.pairs[0]!;
    const same = (left: unknown, right: unknown) => hashNarrativeValue(left) === hashNarrativeValue(right);
    const contract = { title: project.title, brief: project.brief, genres: project.genres };
    corrupt(same(value.projectContract, contract) && same({ title: value.project.title, brief: value.project.brief, genres: value.project.genres }, contract));
    // Report collections can grow after capture. Candidate identity, prose, policy,
    // context and plan are immutable; compare each required field, never an uploaded hash alone.
    for (const role of ['first', 'final'] as const) {
      const source = pair[role] as Record<string, unknown>;
      for (const [key, actual] of Object.entries(expected[role])) if (key !== 'checks') corrupt(same(source[key], actual));
    }
    corrupt(same(pair.context, expected.context) && same(pair.accepted, expected.accepted) && pair.unchanged === expected.unchanged);
  } catch { throw new DomainError('READING_SOURCE_MISMATCH', 'The reading materials do not match this project\'s published sources.'); }
}
