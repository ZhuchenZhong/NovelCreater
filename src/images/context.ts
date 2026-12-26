import type { DatabaseSync } from 'node:sqlite';
import type { Candidate, Project } from '../core/types.js';
import type { ChapterNarrativeContext } from '../narrative/persistence-types.js';
import { loadCreativeDesign, currentApprovedDesign } from '../creation/design-storage.js';
import { writerProjection } from '../creation/domain.js';
import { storedMaterialVersion, storedImagePreparation } from '../materials/persistence.js';
import { isImageExtraction } from '../materials/image-material.js';
import { imageOutputBytes, storedImageOutput } from './persistence.js';
import type { ImageContextInput, ImageTaskContext, ImageTarget, ImageTargetSelector, ImageSceneRef, ImageReferenceSelection, ImageSourceRef, ImageTaskReference } from './types.js';
import { imageTaskFail as fail, imageBytesHash, imageTaskHash, imageKeys, imageId, validateImageContextInput, validateImageTarget, validateImageTaskContext, validateImageScene } from './domain.js';

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;

/** Resolve an explicit UI selector against one host read transaction. Never
 * substitute the latest chapter for a stale or unreviewed selected candidate. */
export function resolveImageTarget(db: DatabaseSync, project: Project, selector: ImageTargetSelector): ImageTarget {
  imageKeys(selector, ['kind'], ['candidateId']);
  if (selector.kind === 'cover') {
    imageKeys(selector, ['kind']);
    const current = currentApprovedDesign(db, project);
    if (!current) fail('IMAGE_COVER_DESIGN_REQUIRED');
    const target: ImageTarget = { kind: 'cover', projectId: project.id, title: project.title, titleHash: imageBytesHash(project.title),
      creationRef: structuredClone(current.ref) };
    const design = loadCreativeDesign(db, project, target.creationRef);
    if (design.input.project.title !== project.title || !imageTargetCurrent(db, project, target)) fail('IMAGE_TARGET_CHANGED');
    validateImageTarget(target); return target;
  }
  if (selector.kind !== 'chapter') fail();
  imageKeys(selector, ['kind', 'candidateId']); imageId(selector.candidateId);
  const row = db.prepare('SELECT payload FROM candidates WHERE project_id=? AND id=?').get(project.id, selector.candidateId);
  if (!row) fail('IMAGE_SOURCE_SCOPE');
  const candidate = parse<Candidate>(row.payload);
  const official = db.prepare('SELECT 1 FROM accepted WHERE project_id=? AND candidate_id=? AND chapter=?')
    .get(project.id, selector.candidateId, candidate.chapter);
  const staged = official ? undefined : db.prepare(`SELECT s.job_id FROM revision_staged s
    JOIN revision_jobs r ON r.job_id=s.job_id AND r.project_id=s.project_id
    JOIN jobs j ON j.id=s.job_id AND j.project_id=s.project_id
    WHERE s.project_id=? AND s.candidate_id=? AND s.chapter=? AND r.status='staging' AND j.status NOT IN ('cancelled','completed')`)
    .get(project.id, selector.candidateId, candidate.chapter);
  if (!official && !staged) fail('IMAGE_CHAPTER_NOT_CURRENT');
  const linked = db.prepare(`SELECT n.payload FROM candidate_contexts c JOIN narrative_contexts n ON n.id=c.context_id
    WHERE c.candidate_id=? AND n.project_id=?`).get(candidate.id, project.id);
  const context = linked ? parse<ChapterNarrativeContext>(linked.payload) : null;
  const target: ImageTarget = { kind: 'chapter', projectId: project.id, visibility: official ? 'official' : 'private', chapter: candidate.chapter,
    candidateId: selector.candidateId, textHash: candidate.textHash, contextId: context?.id ?? null, contextHash: context?.manifest.textHash ?? null,
    revisionJobId: staged ? String(staged.job_id) : null };
  validateImageTarget(target); chapterSource(db, project.id, target);
  if (!imageTargetCurrent(db, project, target)) fail('IMAGE_TARGET_CHANGED');
  return target;
}

/** Read historical, immutable provenance. Current pointers are checked separately. */
function chapterSource(db: DatabaseSync, projectId: string, target: Extract<ImageTarget, { kind: 'chapter' }>) {
  const row = db.prepare('SELECT payload FROM candidates WHERE project_id=? AND id=?').get(projectId, target.candidateId);
  if (!row) fail('IMAGE_SOURCE_SCOPE');
  const candidate = parse<Candidate>(row.payload);
  if (candidate.chapter !== target.chapter || candidate.projectId !== projectId || candidate.id !== target.candidateId
    || candidate.textHash !== target.textHash || imageBytesHash(candidate.text) !== target.textHash) fail('IMAGE_SOURCE_SCOPE');
  const historical = target.visibility === 'official'
    ? db.prepare('SELECT 1 FROM chapter_versions WHERE project_id=? AND candidate_id=? AND chapter=? AND published=1').get(projectId, target.candidateId, target.chapter)
    : target.revisionJobId !== null && db.prepare(`SELECT 1 FROM revision_staged s JOIN revision_jobs r ON r.job_id=s.job_id
        WHERE s.project_id=? AND s.job_id=? AND s.candidate_id=? AND s.chapter=?`).get(projectId, target.revisionJobId, target.candidateId, target.chapter);
  if (!historical) fail('IMAGE_SOURCE_SCOPE');
  const linked = db.prepare(`SELECT n.payload FROM candidate_contexts c JOIN narrative_contexts n ON n.id=c.context_id
    WHERE c.candidate_id=? AND n.project_id=?`).get(target.candidateId, projectId);
  const context = linked ? parse<ChapterNarrativeContext>(linked.payload) : null;
  if (context ? !context.ready || context.text === null || context.id !== target.contextId || context.projectId !== projectId
    || context.chapter !== target.chapter || imageBytesHash(context.text) !== target.contextHash || context.manifest.textHash !== target.contextHash
    : target.contextId !== null || target.contextHash !== null) fail('IMAGE_SOURCE_SCOPE');
  return { candidate, context };
}

/** Reference identity is a stable version, never a current filename or an external URL. */
export function imageReferenceSource(db: DatabaseSync, projectId: string, selection: ImageReferenceSelection): { source: ImageSourceRef; data: Uint8Array; mimeType: 'image/png' } {
  if (selection.kind === 'material-image') {
    const version = storedMaterialVersion(db, projectId, selection.source);
    if (!isImageExtraction(version.extraction)) fail('IMAGE_SOURCE_SCOPE');
    const { artifact, view } = storedImagePreparation(db, projectId, version.extraction.artifactHash);
    if (artifact.status !== 'prepared' || !view) fail('IMAGE_SOURCE_SCOPE');
    return { source: { id: `material:${imageTaskHash(selection.source)}`, hash: artifact.view.hash, kind: 'material-image',
      purpose: version.imageReference?.description || version.title }, data: view, mimeType: 'image/png' };
  }
  const output = storedImageOutput(db, projectId, selection.outputId), view = imageOutputBytes(db, projectId, output.id, 'view');
  return { source: { id: `generated:${imageTaskHash({ projectId, outputId: output.id })}`, hash: view.hash,
    kind: 'generated-image', purpose: '用户明确选择的历史生成图片' }, data: view.data, mimeType: 'image/png' };
}

/** Resolve only frozen selections, checking the exact manifest before providing
 * pixels and user intent. A later material metadata edit never changes this read. */
export function imageTaskReferences(db: DatabaseSync, projectId: string, context: ImageTaskContext): ImageTaskReference[] {
  validateImageTaskContext(context);
  if (context.target.projectId !== projectId) fail('IMAGE_SOURCE_SCOPE');
  return context.references.map(selection => {
    const resolved = imageReferenceSource(db, projectId, selection);
    if (!context.sources.some(source => source.id === resolved.source.id && source.hash === resolved.source.hash && source.kind === resolved.source.kind)) fail('IMAGE_SOURCE_SCOPE');
    const intent = selection.kind === 'material-image' ? storedMaterialVersion(db, projectId, selection.source).imageReference ?? null : null;
    return { selection: structuredClone(selection), source: structuredClone(resolved.source), intent: structuredClone(intent), bytes: Uint8Array.from(resolved.data), mimeType: resolved.mimeType };
  });
}

export function resolveImageTaskContext(db: DatabaseSync, project: Project, target: ImageTarget, input: ImageContextInput): ImageTaskContext {
  validateImageTarget(target); validateImageContextInput(input);
  if (target.projectId !== project.id) fail('IMAGE_SOURCE_SCOPE');
  const sources: ImageSourceRef[] = [], requirements: string[] = [];
  let text: string;
  if (target.kind === 'cover') {
    const design = loadCreativeDesign(db, project, target.creationRef);
    if (target.title !== design.input.project.title) fail('IMAGE_SOURCE_SCOPE');
    // Only the existing public writer projection is public by contract. Names,
    // roles and world descriptions can themselves conceal a future revelation.
    const publicDesign = writerProjection(design.materials, design.ref.inputHash);
    const id = `design:${imageTaskHash(design.ref)}`;
    sources.push({ id, hash: imageTaskHash(publicDesign), kind: 'design', purpose: '已审定创作设计中的公开写作要求' });
    text = JSON.stringify({ title: target.title, design: { id, value: publicDesign } });
    requirements.push('生成不含书名和作者文字的封面底图，并为后续排字留出空间。', '不得把未公开的角色秘密、结局或未来事件画进封面。');
  } else {
    const { candidate } = chapterSource(db, project.id, target);
    const id = `text:${imageTaskHash({ projectId: project.id, candidateId: candidate.id })}`;
    sources.push({ id, hash: candidate.textHash, kind: 'text', purpose: `第${target.chapter}章的确切正文版本` });
    // The writer's context identifies provenance, but can contain planning.
    // Illustration content is anchored to what this prose actually reveals.
    text = JSON.stringify({ chapter: target.chapter, prose: { id, text: candidate.text } });
    requirements.push('场景必须引用本章正文中的确切片段，不得添加后续章节才揭示的事实。');
  }
  for (const selection of input.references) sources.push(imageReferenceSource(db, project.id, selection).source);
  const context: ImageTaskContext = { version: 'image-task-context-v1', target: structuredClone(target), text, sources, requirements,
    intent: input.intent, references: structuredClone(input.references) };
  validateImageTaskContext(context); return context;
}

export function imageTargetCurrent(db: DatabaseSync, project: Project, target: ImageTarget): boolean {
  validateImageTarget(target); if (target.projectId !== project.id) return false;
  if (target.kind === 'cover') {
    const current = currentApprovedDesign(db, project);
    return !!current && imageTaskHash(current.ref) === imageTaskHash(target.creationRef)
      && project.title === target.title && imageBytesHash(project.title) === target.titleHash;
  }
  chapterSource(db, project.id, target);
  if (target.visibility === 'official') return !!db.prepare('SELECT 1 FROM accepted WHERE project_id=? AND chapter=? AND candidate_id=?')
    .get(project.id, target.chapter, target.candidateId);
  return !!db.prepare(`SELECT 1 FROM revision_staged s JOIN jobs j ON j.id=s.job_id
    WHERE s.project_id=? AND s.job_id=? AND s.chapter=? AND s.candidate_id=? AND j.status NOT IN ('cancelled','completed')`)
    .get(project.id, target.revisionJobId!, target.chapter, target.candidateId);
}

export function validateImageSceneSource(db: DatabaseSync, projectId: string, target: ImageTarget, scene: ImageSceneRef | null): void {
  validateImageTarget(target); if (target.projectId !== projectId) fail('IMAGE_SOURCE_SCOPE');
  if (target.kind === 'cover') { if (scene !== null) fail('IMAGE_SOURCE_SCOPE'); return; }
  validateImageScene(scene);
  if (scene.candidateId !== target.candidateId || scene.textHash !== target.textHash) fail('IMAGE_SOURCE_SCOPE');
  const { candidate } = chapterSource(db, projectId, target), codepoints = [...candidate.text];
  if (scene.end > codepoints.length || imageBytesHash(codepoints.slice(scene.start, scene.end).join('')) !== scene.quoteHash) fail('IMAGE_SCENE_SOURCE');
}
