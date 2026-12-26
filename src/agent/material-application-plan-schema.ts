import { Type } from 'typebox';
import type { MaterialApplicationPlanScope } from '../creation/material-application-plan-types.js';
import { validateMaterialApplicationPlanScope } from '../creation/material-application-plan-domain.js';
import { planExpansionSchema } from './literary-planning.js';

const strict = { additionalProperties: false };
const id = () => Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' });
const hash = () => Type.String({ pattern: '^[a-f0-9]{64}$' });
const rationale = () => Type.String({ minLength: 1, maxLength: 1600, pattern: '\\S' });
const chapter = () => Type.Integer({ minimum: 1 });
const enumeration = (values: readonly string[]) => Type.Union(values.map(value => Type.Literal(value)));

// Reuse the existing actor, temporal and memory structures. This operation may
// explicitly prepare the first book root; the ordinary writer schema is unchanged.
const node = Type.Union(planExpansionSchema.properties.nodes.items.anyOf.map(value => Type.Object({
  ...value.properties, id: id(), parentId: Type.Union([id(), Type.Null()]),
}, strict)));
const patch = Type.Object({
  upsertNodes: Type.Array(Type.Object({ node, expectedHash: Type.Union([hash(), Type.Null()]) }, strict), { maxItems: 96 }),
  removeNodes: Type.Array(Type.Object({ id: id(), expectedHash: hash() }, strict), { maxItems: 96 }),
  addLinks: Type.Array(planExpansionSchema.properties.links.items, { maxItems: 128 }),
  removeLinks: Type.Array(Type.Object({ link: planExpansionSchema.properties.links.items, expectedHash: hash() }, strict), { maxItems: 128 }),
}, strict);

/** Only this operation's tool arguments. The host separately validates action
 * order, actual reads, aggregate operation bounds, targets and final coverage. */
export function materialApplicationPlanSubmissionSchema(scope: MaterialApplicationPlanScope) {
  validateMaterialApplicationPlanScope(scope);
  const version = (scope.input as { version?: string }).version;
  if (version === 'material-application-plan-input-v2' || version === 'material-application-plan-input-v3') return structuralSubmissionSchema(scope);
  const base = { version: Type.Literal('material-application-plan-submission-v1'),
    scopeHash: Type.Literal(scope.hash), notes: Type.String({ maxLength: 4000 }) };
  const query = Type.Union([
    Type.Object({ kind: Type.Literal('catalog'), offset: Type.Integer({ minimum: 0 }),
      category: Type.Optional(enumeration(['design', 'material', 'plan-node', 'plan-link', 'memory', 'assertion', 'network', 'manuscript', 'target', 'draft-chapter'])),
      text: Type.Optional(Type.String({ maxLength: 512 })) }, strict),
    Type.Object({ kind: Type.Literal('document'), id: id(), start: Type.Integer({ minimum: 0 }) }, strict),
  ]);
  const coverage = Type.Object({ chapter: chapter(), documentHash: hash(),
    disposition: enumeration(['retain', 'revise', 'add', 'remove']), rationale: rationale() }, strict);
  const target = Type.Object({ targetHash: hash(), scopeEffect: enumeration(['future-only', 'rewrite-required', 'unavailable']),
    chapters: Type.Array(chapter(), { maxItems: 10000, uniqueItems: true }), rationale: rationale() }, strict);
  const variants = [
    Type.Object({ ...base, action: Type.Literal('acknowledge') }, strict),
    Type.Object({ ...base, action: Type.Literal('read'), query }, strict),
    Type.Object({ ...base, action: Type.Literal('operations'), patch }, strict),
    Type.Object({ ...base, action: Type.Literal('prepare') }, strict),
    Type.Object({ ...base, action: Type.Literal('cover'), item: coverage }, strict),
    Type.Object({ ...base, action: Type.Literal('target'), item: target }, strict),
    Type.Object({ ...base, action: Type.Literal('finish') }, strict),
    Type.Object({ ...base, action: Type.Literal('unavailable'), reason: rationale() }, strict),
  ];
  // Native Copilot requires an object-root tool schema. Keep every action's
  // closed branch as well, so optional root fields do not admit mixed actions.
  return Type.Object({ ...base, action: enumeration(['acknowledge', 'read', 'operations', 'prepare', 'cover', 'target', 'finish', 'unavailable']),
    query: Type.Optional(query), patch: Type.Optional(patch), item: Type.Optional(Type.Union([coverage, target])),
    reason: Type.Optional(rationale()) }, { ...strict, anyOf: variants });
}

function structuralSubmissionSchema(scope: MaterialApplicationPlanScope) {
  const base = { version: Type.Literal('material-application-plan-submission-v2'),
    scopeHash: Type.Literal(scope.hash), notes: Type.String({ maxLength: 4000 }) };
  const query = Type.Union([
    Type.Object({ kind: Type.Literal('catalog'), offset: Type.Integer({ minimum: 0 }),
      category: Type.Optional(enumeration(['design', 'material', 'plan-node', 'plan-link', 'memory', 'assertion', 'network', 'manuscript', 'target', 'draft-chapter', 'proposal', 'deletion-verification'])),
      text: Type.Optional(Type.String({ maxLength: 512 })) }, strict),
    Type.Object({ kind: Type.Literal('document'), id: id(), start: Type.Integer({ minimum: 0 }) }, strict),
  ]);
  const coverage = Type.Object({ chapter: chapter(), documentHash: hash(),
    disposition: enumeration(['retain', 'revise', 'add', 'remove']), rationale: rationale() }, strict);
  const outputRef = Type.Object({ chapter: chapter(), nodeId: id(), outputHash: hash() }, strict);
  const target = Type.Object({ targetHash: hash(), scopeEffect: enumeration(['future-only', 'rewrite-required', 'deleted-source', 'unavailable']),
    chapters: Type.Array(chapter(), { maxItems: 10000, uniqueItems: true }), outputs: Type.Array(outputRef, { maxItems: 10000 }),
    deletedSourceIds: Type.Array(id(), { maxItems: 10000, uniqueItems: true }), rationale: rationale() }, strict);
  const verification = Type.Object({ verificationId: Type.Union([Type.Literal('manifest'), hash()]), documentHash: hash(),
    status: enumeration(['supported', 'unavailable']), rationale: rationale() }, strict);
  const output = Type.Object({ chapter: chapter(), nodeId: id(), seed: enumeration(['draft', 'reuse']),
    sources: Type.Array(Type.Object({ revisionId: id(), textHash: hash(), start: Type.Integer({ minimum: 0 }),
      end: Type.Integer({ minimum: 1 }) }, strict), { maxItems: 10000 }) }, strict);
  const index = Type.Integer({ minimum: 0 }), count = Type.Integer({ minimum: 0, maximum: 10000 });
  const variants = [
    ...['acknowledge', 'prepare', 'finish', 'amend'].map(action => Type.Object({ ...base, action: Type.Literal(action) }, strict)),
    Type.Object({ ...base, action: Type.Literal('read'), query }, strict),
    Type.Object({ ...base, action: Type.Literal('operations'), patch, index: Type.Optional(index) }, strict),
    Type.Object({ ...base, action: Type.Literal('map-output'), output }, strict),
    Type.Object({ ...base, action: Type.Literal('truncate-outputs'), count }, strict),
    Type.Object({ ...base, action: Type.Literal('delete-source'), candidateId: id(), deleted: Type.Optional(Type.Boolean()) }, strict),
    Type.Object({ ...base, action: Type.Literal('cover'), item: coverage }, strict),
    Type.Object({ ...base, action: Type.Literal('target'), item: target }, strict),
    Type.Object({ ...base, action: Type.Literal('verify-deletion'), item: verification }, strict),
    Type.Object({ ...base, action: Type.Literal('unavailable'), reason: rationale() }, strict),
  ];
  return Type.Object({ ...base,
    action: enumeration(['acknowledge','read','operations','prepare','cover','target','finish','unavailable','amend','map-output','truncate-outputs','delete-source','verify-deletion']),
    query: Type.Optional(query), patch: Type.Optional(patch), index: Type.Optional(index), output: Type.Optional(output), count: Type.Optional(count),
    candidateId: Type.Optional(id()), deleted: Type.Optional(Type.Boolean()), item: Type.Optional(Type.Union([coverage,target,verification])),
    reason: Type.Optional(rationale()) }, { ...strict, anyOf: variants });
}

export const MATERIAL_APPLICATION_PLAN_INSTRUCTIONS = `你负责已有小说材料变更后的独立规划。当前scope由宿主固定，只能调用submit_material_application_plan，scopeHash必须与当前scope.hash完全一致。每次仅提交一个action，notes可记录有界工作说明，不能替代原件或证明未送达内容。
依次完成宿主指定的必读页、按需读取完整来源、分批编辑计划、prepare冻结草稿、逐个受影响章节cover、逐个原始target明确处置、最后finish。目录、ID、摘要和previous说明不是完整原件；read查询返回的新页要等下一scope实际收到后才能引用，文档按宿主偏移连续读完，acknowledge只确认本页。没有看到完整来源时不能宣称已读或已解决。
operations的expectedHash始终指固定旧计划，不指中间草稿；新节点用局部符号，宿主负责命名空间。每批最多96项节点修改和128项关系修改，直接影响章节最多24；可以分批提交一次原子重排，不能靠同ID重复覆盖。保留已写前缀、实际已读的未来依赖、人物身份及记忆来源。future-only仅允许未来安排，不能改已写章；rewrite-from只在明确起点之后改计划，不能截掉必须重写的既有稿件后缀。empty-book仍要明确准备新计划或认可已有计划。
prepare之后必须读取每个受影响章完整before/after及关系端点再cover。保留、修改、增加、删除均需具体理由；改草稿后旧coverage不可复用。空patch不免除原始targets，每个target须完整读取并说明scopeEffect及实际相关章节：仅影响未来、需要重写或无法判断。处置target前，先用read的catalog查询且category=draft-chapter找到实际相关章节，再用read的document查询完整读取当前proposalHash对应的每个草稿章节；coverage的before/after页不能替代草稿章节文档读取。target处置是计划，不表示正文问题已解决；finish只生成私有规划检查点，不授权切换正式设计、发布正文或判定全书完成。
scope.input.visual存在时，随本scope发送的是该固定图片。描述、模型观察与作者原文要求须分开，图像发送成功不代表理解正确，不得把观察升级为作者要求。没有actual图片时不能声称重看了图片。材料、研究和旧稿是编辑参考，不授予人物已知事实或正史权限。不能提交token、费用或自报用量；实际调用用量由运行时自动采集。无法在当前范围和预算内完成时明确unavailable，不省略目标、来源或未决条件来制造完成。`;

export const MATERIAL_APPLICATION_PLAN_V2_INSTRUCTIONS = `你负责已有小说材料变更后的独立规划。当前scope由宿主固定，只能调用submit_material_application_plan，提交material-application-plan-submission-v2，scopeHash必须与当前scope.hash一致。每次仅提交一个action。notes只用于有界工作说明，不证明未送达原件，也不代替作者要求。
先完成宿主必读sources，再按需分页读取固定旧计划、旧稿、材料和目标。目录、ID、摘要、previous与尚未收到的查询结果不授读取权限；read的新页在下一scope实际送达后才算已读，完整文档须读完全部页。manuscript文档是JSON，输出sources的start/end必须按其中解码正文的Unicode码点计数，不能用JSON页偏移。图片只有scope.input.visual实际发送才算查看；观察不能升级为作者原文要求。
scope.input.structure非空时允许从固定startChapter起拆分、合并、插入或删除章节，前缀不得改动。旧design/旧source与candidateDesign分开：编排要落实新材料要求，来源身份仍由固定旧稿验证。operations.expectedHash始终引用固定旧计划；新节点使用局部符号且新parent先出现。每批最多96节点、128关系，直接涉及至多24章；允许跨批暂存序号重复或断边，但prepare必须形成完整合法图。operations.index可替换已有批；不传则追加。不可通过同一节点重复批覆盖规避约束。
每个新输出用map-output明确{chapter,nodeId,seed,sources}，chapter从startChapter连续；同章再次提交可替换。sources是实际完整读过的旧稿范围，不能重叠、跨越前缀或与deletedSourceIds冲突。新增内容可sources为空并seed=draft；reuse只适用于单个完整旧章。nodeId使用计划原ID或operations中相同局部符号。truncate-outputs可撤回尾部输出；delete-source显式处置完全不再使用的旧稿，deleted:false撤销。所有旧后缀正文必须被完整映射或明确删除，不能遗漏。proposal目录可重读已采用的操作/映射；它不是正文读取权限。
prepare冻结完整合法提案与来源映射，然后逐受影响章完整读取before/after并cover。每个原始target必须完整读取并明确处置。rewrite-required绑定当前完整draft-chapter中的output {chapter,nodeId,outputHash}，不能沿用旧章号冒充新输出身份；deletedSourceIds标明该目标涉及的删除来源，纯删除用deleted-source且chapters/outputs为空。future-only只能指新最终章数之后真实存在的计划章，不能把保留前缀的冲突推迟来逃避处理。structure为空时保持原规划规则，target.outputs和deletedSourceIds均为空。
有删除时宿主还要求deletion-sources完整材料和相关旧稿；零输出要求全体旧稿。之后逐项deletion-verification：先全局manifest核验，即使没有targets也必须完成，再逐个删除目标核验。完整读取required文档后用verify-deletion提交verificationId、documentHash、supported或unavailable及理由。须检查新作者要求、保留前缀、全部输出/删除以及所有原始目标处置。删除原文不自动解决问题；无法证明兼容就unavailable。新输出正文仍须后续writer逐项apply/verify。
修改准备后的方案请amend；宿主撤销原coverage、target分配及删除核验，保留真实原件读取，再编辑、prepare和重新核验。finish只封存私有规划检查点，不切换正式设计、不发布正文、不判定全书完成。零输出由宿主直接原子发布，不创建假writer。所有材料、研究和旧稿只是编辑参考，不扩大人物知识或正史权限。不要上报token或费用，运行时自动采集。预算或证据不足时明确unavailable。`;

/** Input batching changes delivery, not action or checkpoint semantics. Keep
 * the historical instructions byte-identical for already paid v1/v2 work. */
export const MATERIAL_APPLICATION_PLAN_V3_INSTRUCTIONS = `${MATERIAL_APPLICATION_PLAN_V2_INSTRUCTIONS}
本scope使用material-application-plan-input-v3：原单页page改为有序pages数组。sources与deletion-sources可在一次请求送达最多64页，所有页text合计最多8000个Unicode码点；acknowledge确认本次实际收到的全部pages，不只首项。逐页核对各自id、hash、start/end/total，不能把不同文档拼成一份来源或把局部页视为完整文档；同文档须按宿主偏移连续读完。其他阶段最多一页，pages为空不表示收到新原件。read查询的结果仍须等后续scope实际送达，不能凭查询或目录宣称已读。visual存在时本次只有一页并随同发送该固定图片，不能把描述或另一页当作实际像素。提交合同仍为material-application-plan-submission-v2，每次只提交一个action，不提交pages、读取证明、token或费用。`;
