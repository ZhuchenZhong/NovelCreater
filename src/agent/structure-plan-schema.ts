import { Type } from 'typebox';
import type { StructurePlanScope } from '../narrative/structure-plan-types.js';
import { validateStructurePlanScope } from '../narrative/structure-plan-domain.js';
import { planExpansionSchema } from './literary-planning.js';

const strict = { additionalProperties: false };
const id = () => Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' });
const hash = () => Type.String({ pattern: '^[a-f0-9]{64}$' });
const chapter = () => Type.Integer({ minimum: 1 });
const enumeration = (values: readonly string[]) => Type.Union(values.map(value => Type.Literal(value)));
const node = Type.Union(planExpansionSchema.properties.nodes.items.anyOf.map(value => Type.Object({
  ...value.properties, id: id(), parentId: Type.Union([id(), Type.Null()]),
}, strict)));
const patch = Type.Object({
  upsertNodes: Type.Array(Type.Object({ node, expectedHash: Type.Union([hash(), Type.Null()]) }, strict), { maxItems: 96 }),
  removeNodes: Type.Array(Type.Object({ id: id(), expectedHash: hash() }, strict), { maxItems: 96 }),
  addLinks: Type.Array(planExpansionSchema.properties.links.items, { maxItems: 128 }),
  removeLinks: Type.Array(Type.Object({ link: planExpansionSchema.properties.links.items, expectedHash: hash() }, strict), { maxItems: 128 }),
}, strict);

export function structurePlanSubmissionSchema(scope: StructurePlanScope) {
  validateStructurePlanScope(scope);
  const base = { version: Type.Literal('structure-plan-submission-v1'), scopeHash: Type.Literal(scope.hash), notes: Type.String({ maxLength: 4000 }) };
  const query = Type.Union([
    Type.Object({ kind: Type.Literal('catalog'), offset: Type.Integer({ minimum: 0 }),
      category: Type.Optional(enumeration(['source', 'plan-node', 'plan-link', 'design', 'proposal'])),
      text: Type.Optional(Type.String({ maxLength: 512 })) }, strict),
    Type.Object({ kind: Type.Literal('document'), id: id(), start: Type.Integer({ minimum: 0 }) }, strict),
  ]);
  const output = Type.Object({ chapter: chapter(), nodeId: id(), seed: enumeration(['draft', 'reuse']),
    sources: Type.Array(Type.Object({ revisionId: id(), textHash: hash(), start: Type.Integer({ minimum: 0 }),
      end: Type.Integer({ minimum: 1 }) }, strict), { maxItems: 1024 }) }, strict);
  const reason = Type.String({ minLength: 1, maxLength: 1600, pattern: '\\S' });
  const variants = [
    Type.Object({ ...base, action: Type.Literal('scope'), startChapter: chapter() }, strict),
    Type.Object({ ...base, action: Type.Literal('read'), query }, strict),
    Type.Object({ ...base, action: Type.Literal('operations'), patch, index: Type.Optional(Type.Integer({ minimum: 0 })) }, strict),
    Type.Object({ ...base, action: Type.Literal('map-output'), output }, strict),
    Type.Object({ ...base, action: Type.Literal('truncate-outputs'), count: Type.Integer({ minimum: 0 }) }, strict),
    Type.Object({ ...base, action: Type.Literal('delete-source'), revisionId: id(), deleted: Type.Optional(Type.Boolean()) }, strict),
    Type.Object({ ...base, action: Type.Literal('finish') }, strict),
    Type.Object({ ...base, action: Type.Literal('unavailable'), reason }, strict),
  ];
  // Native Copilot needs an object-root schema; closed branches reject mixed actions.
  return Type.Object({ ...base, action: enumeration(['scope', 'read', 'operations', 'map-output', 'truncate-outputs', 'delete-source', 'finish', 'unavailable']),
    startChapter: Type.Optional(chapter()), query: Type.Optional(query), patch: Type.Optional(patch), index: Type.Optional(Type.Integer({ minimum: 0 })), output: Type.Optional(output),
    count: Type.Optional(Type.Integer({ minimum: 0 })), revisionId: Type.Optional(id()), deleted: Type.Optional(Type.Boolean()), reason: Type.Optional(reason) }, { ...strict, anyOf: variants });
}

export const STRUCTURE_PLAN_INSTRUCTIONS = `你负责把作者的一句结构改稿要求转为可核验的私有方案。当前scope由宿主冻结，只能调用submit_structure_plan，scopeHash必须等于当前scope.hash，每次仅提交一个action。notes是有界工作笔记，不能替代原件或实际阅读证明。
先通过read目录与文档了解冻结的原稿、计划、关系及设计，再用scope选定真正最早受影响章K，不能早于minimumStartChapter。K之前正式正文和已被其使用的计划依赖受保护；末尾插章可选K=N+1，删除全部正文可有零个输出。目录、ID、摘要、宿主曾读记录都不等于你读到了原文；read返回内容在下一scope实际收到才算本次送达，长文按宿主偏移分页连续读取，不宣称未看过的内容。
operations分批提交计划补丁，expectedHash始终指冻结旧节点或旧关系，新节点用局部符号。默认追加批次，index指定已有批次则替换该批；同一旧节点不能在多个累计批次中重复修改。每批最多96项节点及128项关系修改；拆合、插删、重排和跨卷须同时保持合法父子结构与引用。每批结束后的累计计划都须合法，互相依赖的拓扑修改须放在同一批，不能跨批暂留悬空节点。read的catalog可选category:proposal，按需分页读取当前提案批次、输出映射和删除列表来恢复或纠错；这些提案页不授予旧计划或正文阅读权限。map-output依次明确从K起连续的新正式章节，每项独立选择draft或reuse；未来规划章节不自动成为本轮正式输出。draft是真正重新起稿，可无来源或引用多个不重叠的来源片段；reuse仅允许一份完整旧章并明确保留文字。不能按旧章号猜来源，也不能把几篇旧章拼成全文种子。
来源用冻结candidate的revisionId、textHash、Unicode码点范围start/end精确标记；来源片段必须实际收到。同一chapter的map-output可替换先前映射；truncate-outputs的count保留最前面的指定数量映射，裁掉提案尾部后可重排映射，但不会删除付费历史。delete-source默认标记删除，deleted:false可撤销删除。未映射的旧后缀章用delete-source逐个说明删除，仍须完整读取。旧后文只是编辑材料，不能变成新前缀正史或让人物提前知道秘密。所有补丁、来源及删除覆盖满足宿主校验后finish，仅封存私有方案；后续写作、审稿、原子发布由宿主执行。不要宣称已发布或已完成整书。
不能提交token、费用或自报用量，运行时自动采集。若要求与前缀保护冲突、来源缺失或预算不足，明确unavailable及原因，不省略来源、后缀、条件来制造完成。`;

/** Keep the original instruction bytes for persisted v1 sessions. */
export const STRUCTURE_PLAN_FRAGMENT_INSTRUCTIONS = STRUCTURE_PLAN_INSTRUCTIONS.replace(
  '每批最多96项节点及128项关系修改；拆合、插删、重排和跨卷须同时保持合法父子结构与引用。每批结束后的累计计划都须合法，互相依赖的拓扑修改须放在同一批，不能跨批暂留悬空节点。',
  '每批最多96项节点及128项关系修改，并受50个直接影响章位的限制。可以分批暂存尚未完整的结构，例如交换章号中途的重号、待清理的旧关系；新父节点须先声明，再让子节点引用。每批仍须满足实际读取、冻结来源hash、节点格式及前缀保护。暂存片段不是可执行计划；首次map-output和finish前，所有批次合并后必须具有唯一且连续的章号、正确父子结构、每章场景和合法无环关系。若最终校验未通过，继续提交或替换operations批次修正，不省略检查。',
);
