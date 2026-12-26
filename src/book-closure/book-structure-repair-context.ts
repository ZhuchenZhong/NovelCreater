import type { DatabaseSync } from 'node:sqlite';
import { hashText } from '../core/domain.js';
import { stable } from '../canon/search.js';
import { hashNarrativeValue as hash, validateNarrativePlan } from '../narrative/planning.js';
import type { NarrativePlan } from '../narrative/types.js';
import { loadStructureRevisionWriter, assertBookCompletionStructureExecution } from '../narrative/structure-revision-persistence.js';
import { materialPlanChapterBody } from '../creation/material-plan-operation-group.js';
import { reopenCompletedBookStructurePlan } from './repair-planning-persistence.js';
import { compileBookRepairTargetUniverse } from './repair-target-domain.js';
import type { BookRepairContextV3 } from './completion-types.js';
import type { BookRepairTargetDocument } from './repair-target-types.js';
import type { BookStructureRepairOutputWork, BookStructureRepairTargetDisposition } from './structure-repair-planning-types.js';
import type { BookRepairWorkChapterBinding } from './repair-work-types.js';
import type { BookStructureRepairSource, BookStructureRepairParent, BookStructureRepairWorkContext } from './book-structure-repair-types.js';
import { bookStructureRepairNeed as need, compileBookStructureRepairDocument, validateBookStructureRepairContext } from './book-structure-repair-domain.js';

/** The checkpoint commits to the entire disposition. Nearby instructions give the
 * writer both sides of a handoff without serializing every sibling's work. */
export function structureRepairTargetDocument(target: BookRepairTargetDocument, assignment: BookStructureRepairOutputWork,
  disposition: BookStructureRepairTargetDisposition, checkpointHash: string, version?: 2) {
  if (version === undefined) return { target, assignment, disposition,
    meaning: '这是旧稿的完整问题原件及本轮输出分配；原始引文不授予新候选引用权限。' };
  let previous: BookStructureRepairOutputWork | undefined, next: BookStructureRepairOutputWork | undefined;
  for (const other of disposition.outputs) {
    if (other.chapter < assignment.chapter && (!previous || other.chapter > previous.chapter)) previous = other;
    if (other.chapter > assignment.chapter && (!next || other.chapter < next.chapter)) next = other;
  }
  const neighbor = (work?: BookStructureRepairOutputWork) => work
    ? { chapter: work.chapter, nodeId: work.nodeId, instruction: work.instruction } : null;
  return { version: 'book-structure-target-document-v2', target, assignment,
    plan: { checkpointHash, targetIndex: disposition.targetIndex, outputCount: disposition.outputs.length,
      deletedSourceCount: disposition.deletedSourceIds.length, assignmentSummary: disposition.summary,
      previous: neighbor(previous), next: neighbor(next) },
    meaning: 'target是旧稿完整问题，assignment是本章的全部修改要求和验收标准。plan记录同一目标最近的前后两章安排，供衔接使用。完整分配保存在原结构方案中。旧稿引文只作编辑依据。' };
}

/** The caller supplies the real frozen completion step. This resolver reopens
 * only its ancestors and exact private chapter plan; it never queries mutable
 * completion progress or treats a planning read as writer delivery. */
export function getBookStructureRepairContext(db: DatabaseSync, projectId: string, jobId: string, repair: BookRepairContextV3,
  chapterBinding?: BookRepairWorkChapterBinding): BookStructureRepairWorkContext {
  need(db.isTransaction);
  assertBookCompletionStructureExecution(db, projectId, repair, jobId, 'write');
  const writer = loadStructureRevisionWriter(db, projectId, jobId); need(writer);
  const completed = reopenCompletedBookStructurePlan(db, projectId, repair.source.runId);
  need(hash(completed.descriptor) === hash(repair.planning) && hash(completed.checkpoint.targetSet) === hash(repair.targets));
  const job = db.prepare('SELECT * FROM jobs WHERE project_id=? AND id=?').get(projectId, jobId);
  const bound = db.prepare('SELECT plan_id,plan_revision,mode FROM narrative_jobs WHERE project_id=? AND job_id=?').get(projectId, jobId);
  need(job && bound && bound.mode === 'required');
  const range = { startChapter: Number(job.start_chapter), endChapter: Number(job.start_chapter) + Number(job.target_chapters) - 1 };
  need(range.startChapter === writer.preparation.startChapter && range.endChapter === writer.manifest.finalChapterCount);
  const chapter = chapterBinding?.chapter ?? Math.min(range.endChapter, range.startChapter + Number(job.completed_chapters));
  const revision = chapterBinding?.planRevision ?? Number(bound.plan_revision);
  need(revision !== null && Number.isSafeInteger(revision) && revision >= writer.binding.initialPlanRef.revision);
  const row = db.prepare('SELECT plan_id,payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, revision);
  const initialRow = db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, writer.binding.initialPlanRef.revision);
  need(row && initialRow);
  const plan = JSON.parse(String(row.payload)) as NarrativePlan, initial = JSON.parse(String(initialRow.payload)) as NarrativePlan;
  validateNarrativePlan(plan, projectId); const planHash = hash(plan);
  need(plan.id === row.plan_id && plan.revision === revision && hash(initial) === writer.binding.initialPlanRef.hash
    && hash(plan.creationRef ?? null) === hash(writer.manifest.targetDesignRef));
  if (chapterBinding) need(chapterBinding.projectId === projectId && chapterBinding.jobId === jobId
    && chapterBinding.planHash === planHash && hash(chapterBinding.authorizedRange) === hash(range));
  else need(plan.id === bound.plan_id);
  const output = writer.manifest.outputs.find(item => item.chapter === chapter);
  const current = materialPlanChapterBody(plan, chapter), adopted = materialPlanChapterBody(initial, chapter);
  need(output && current && adopted && plan.nodes.some(node => node.id === output.nodeId && node.kind === 'chapter' && node.chapter === chapter));
  const workSources: BookStructureRepairSource[] = [], actions: { instruction: string; criteria: string[] }[] = [];
  const add = (role: BookStructureRepairSource['identity']['role'], targetIndex: number | null, value: unknown,
    instruction: string, criteria: string[], visual?: BookStructureRepairSource['visual'], visualRequirement?: BookStructureRepairSource['visualRequirement']) => {
    const text = stable(value); workSources.push({ kind: 'book-structure-document', identity: {
      kind: 'book-structure-document', role, chapter, targetIndex, hash: hashText(text) }, text,
      ...(visual ? { visual } : {}), ...(visualRequirement ? { visualRequirement } : {}) }); actions.push({ instruction, criteria });
  };
  add('chapter-plan', null, { version: 'book-structure-chapter-original-v1', chapter, adopted, current, output,
    meaning: '采用的新章纲及当前重规划是创作意图。映射旧稿只作编辑材料，不是当前前缀正史或人物知识。' },
  '完整处理本章采用章纲、当前重规划和输出映射，保持本轮结构修改的意图。', ['新章位与output一致，不能套用同号旧章。', '旧稿后文不作为新稿前缀事实。']);
  add('design', null, { design: completed.design, repairPlan: repair.plan,
    meaning: '完整冻结设计与本轮整书修改要求；未读其他页不能视为已满足。' },
  '完整读取冻结设计和整书修改要求，落实本章适用的创作意图。', ['保留未受问题影响的创作方向；冲突或不可落实项须如实报告。']);
  const universe = compileBookRepairTargetUniverse(repair.targets.basis, completed.workSources);
  need(hash(universe.commitment) === hash(repair.targets));
  for (const disposition of completed.checkpoint.targets) {
    const assignment = disposition.outputs.find(item => item.chapter === chapter); if (!assignment) continue;
    const target = universe.targets[disposition.targetIndex];
    need(target && hash(target.identity) === hash(disposition.targetIdentity) && assignment.nodeId === output.nodeId && assignment.outputHash === hash(output));
    const visualRequirement = 'visualRequirement' in target ? target.visualRequirement : undefined;
    const document = structureRepairTargetDocument(target, assignment, disposition, completed.checkpoint.hash, repair.structure.targetDocumentVersion);
    add('repair-target', disposition.targetIndex, document,
    assignment.instruction, assignment.criteria, visualRequirement?.image, visualRequirement);
  }
  const parent: BookStructureRepairParent = { version: 'book-completion-structure-work-v1', repair: structuredClone(repair), projectId, jobId,
    initialPlan: writer.binding.initialPlanRef, chapterPlan: { chapter, revision, hash: planHash }, range,
    documents: { count: workSources.length, hash: hash(workSources.map(source => ({ identity: source.identity,
      visual: source.visual ?? null, visualRequirement: source.visualRequirement ?? null }))) } };
  const result: BookStructureRepairWorkContext = { parent, workSources, plans: workSources.map((source, index) => ({
    version: 'book-structure-work-plan-v1', parentHash: hash(parent), chapterCount: range.endChapter, targetIndex: index,
    targetIdentity: source.identity, manifest: compileBookStructureRepairDocument(parent, source).manifest,
    resultSetHash: repair.planning.resultSetHash, actions: [{ startChapter: chapter, endChapter: chapter, ...actions[index]! }] })) };
  validateBookStructureRepairContext(result); return result;
}
