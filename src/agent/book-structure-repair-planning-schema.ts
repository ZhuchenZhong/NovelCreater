import { Type } from 'typebox';
import { planExpansionSchema } from './literary-planning.js';
const strict={additionalProperties:false};
const id=()=>Type.String({minLength:1,maxLength:256,pattern:'^[^\\s\\u0000-\\u001f\\u007f]+$'});
const digest=()=>Type.String({pattern:'^[a-f0-9]{64}$'});
const enumeration=(items:string[])=>Type.Union(items.map(item=>Type.Literal(item)));
const node=Type.Union(planExpansionSchema.properties.nodes.items.anyOf.map(value=>Type.Object({...value.properties,id:id(),parentId:Type.Union([id(),Type.Null()])},strict)));
const patch=Type.Object({upsertNodes:Type.Array(Type.Object({node,expectedHash:Type.Union([digest(),Type.Null()])},strict),{maxItems:96}),
  removeNodes:Type.Array(Type.Object({id:id(),expectedHash:digest()},strict),{maxItems:96}),addLinks:Type.Array(planExpansionSchema.properties.links.items,{maxItems:128}),
  removeLinks:Type.Array(Type.Object({link:planExpansionSchema.properties.links.items,expectedHash:digest()},strict),{maxItems:128})},strict);
const query=Type.Union([Type.Object({kind:Type.Literal('catalog'),offset:Type.Integer({minimum:0}),category:Type.Optional(enumeration(['source','plan-node','plan-link','design','target','proposal','verification']))},strict),
  Type.Object({kind:Type.Literal('document'),id:Type.String({minLength:1,maxLength:1024}),start:Type.Integer({minimum:0})},strict)]);
const output=Type.Object({chapter:Type.Integer({minimum:1}),nodeId:id(),seed:enumeration(['draft','reuse']),sources:Type.Array(Type.Object({revisionId:id(),textHash:digest(),start:Type.Integer({minimum:0}),end:Type.Integer({minimum:1})},strict),{maxItems:1024})},strict);
const targetOutput=Type.Object({chapter:Type.Integer({minimum:1}),nodeId:id(),outputHash:digest(),instruction:Type.String({minLength:1,maxLength:4000}),criteria:Type.Array(Type.String({minLength:1,maxLength:1000}),{minItems:1,maxItems:8})},strict);
const base={version:Type.Literal('book-repair-planning-v2'),scopeId:id(),scopeHash:digest(),summary:Type.String({minLength:1,maxLength:4000,pattern:'\\S'})};
const variant=(action:string,fields:Record<string,ReturnType<typeof Type.String>|object>={})=>Type.Object({...base,action:Type.Literal(action),...fields},strict);
const variants=[variant('read',{query}),variant('acknowledge'),variant('operations',{patch,index:Type.Optional(Type.Integer({minimum:0}))}),variant('map-output',{output}),
  variant('truncate-outputs',{count:Type.Integer({minimum:0,maximum:10000})}),variant('delete-source',{revisionId:id(),deleted:Type.Optional(Type.Boolean())}),variant('prepare'),variant('amend'),variant('finish'),
  variant('assign-target',{outputs:Type.Array(targetOutput,{maxItems:16}),deletedSourceIds:Type.Array(id(),{maxItems:10000}),complete:Type.Optional(Type.Boolean())}),
  variant('verify',{verificationId:id(),documentHash:digest(),supported:Type.Boolean()}),variant('unavailable',{reason:Type.String({minLength:1,maxLength:1600})})];
/** Native Copilot requires object-root; closed alternatives reject mixed actions. */
export const bookStructureRepairPlanningSubmissionSchema=Type.Object({...base,action:enumeration(['read','acknowledge','operations','map-output','truncate-outputs','delete-source','prepare','amend','finish','assign-target','verify','unavailable']),
  query:Type.Optional(query),patch:Type.Optional(patch),index:Type.Optional(Type.Integer({minimum:0})),output:Type.Optional(output),count:Type.Optional(Type.Integer({minimum:0,maximum:10000})),revisionId:Type.Optional(id()),deleted:Type.Optional(Type.Boolean()),
  outputs:Type.Optional(Type.Array(targetOutput,{maxItems:16})),deletedSourceIds:Type.Optional(Type.Array(id(),{maxItems:10000})),complete:Type.Optional(Type.Boolean()),verificationId:Type.Optional(id()),documentHash:Type.Optional(digest()),supported:Type.Optional(Type.Boolean()),reason:Type.Optional(Type.String({minLength:1,maxLength:1600}))},{...strict,anyOf:variants});

export const BOOK_STRUCTURE_REPAIR_PLANNING_INSTRUCTIONS=`你是中文多题材小说整书终审后的结构修订规划者。只调用一次submit_book_synthesis，提交book-repair-planning-v2并原样绑定scopeId/scopeHash。本次沿既有整书审读任务逐步规划；不能提交token、费用或自报阅读证明。summary为至多4000码点的接续笔记，不能代替原件。
全局action固定最早改写章K；K前正文和其使用的计划依赖受保护。先read目录与source/plan-node/plan-link/design原件；长文按start/end码点分页，只有下一次实际收到的page才被记录。图片必须与指定page的真实像素一起理解，图片描述或目录不代替视觉证据。catalog只是索引。operations可分批暂存中间不完整结构，index替换已有批；expectedHash指冻结旧记录，新父节点须先声明。每批最多96节点、128关系及50个直接章位；完整合法性在首次map-output和prepare再次检查。read proposal目录可恢复完整当前提案，提案不授予源阅读权。
map-output从K起连续映射本轮真实输出章；同章可替换，truncate-outputs保留前count项。每个output含chapter/nodeId/seed/sources；draft真实重写，reuse只允许单份完整旧章，不能按旧章号猜原稿。sources明确revisionId/textHash/start/end，其原文范围必须实际收到且不重叠。旧后缀每章均须至少有一个实际采用的来源范围或明确delete-source；draft可选摘旧文作为改写材料，这不代表逐字保留旧稿，也不证明读过未送达部分。deleted:false撤销删除。删除须先读完旧章，零输出还须读完整本旧稿；作者设计也须完整读取。prepare冻结通过严格校验的manifest并进入所有完整问题逐项规划，之后改动必须amend，重新清除旧分配与核验。
targets阶段按宿主次序读完每个target文档；非末页acknowledge，末页assign-target。outputs逐项写精确chapter/nodeId/outputHash以及instruction和criteria（1至8项），身份必须匹配冻结manifest。read proposal:output:<章号>页可核对宿主提供的{output,outputHash,manifestHash}；prepare后manifestHash非空，output.nodeId已是宿主改名后的身份，直接复制outputHash，不自行计算或使用文档hash。prepare前manifestHash为空的提案身份不能当作冻结输出。deletedSourceIds只能引用真正删除旧稿。每个目标至少有输出或删除处置，不能用未来规划或摘要跳过问题，也不能把旧chapter编号直接当成新输出。若保护前缀冲突或仍需正文却无输出，应unavailable。
同一target需要超过16个输出时，使用多次assign-target：每批最多16个outputs，complete:false保留当前target，最后一批complete:true（默认true）才封存并推进。已分配的输出/删除数见progress.targetOutputs和targetDeletedSources，read proposal:target:<targetIndex>可按页查回{disposition,complete}，不能依赖summary恢复完整分配。完全相同的输出重复项和重复删除ID跨批去重，同一输出若指令或criteria冲突会拒绝；修改既有分配需amend并重新规划。最后可用空批complete:true封存已有非空分配。累计每目标最多10000输出、100000删除，且只能引用manifest中的实际对象；每目标处置JSON最多2MiB，所有目标合计16MiB。超过合同须amend或unavailable，不能省略其余目标，也不能声称所有规模均可完成。
verification阶段自动分页给出完整manifest全局核验，再逐个核验涉及删除的目标。所有非末页acknowledge；末页verify绑定verificationId/documentHash并supported:true或false。supported必须依据完整作者要求、实际已读原文、保留前缀和每项目标，不能因删章就假定问题消失；false会如实停止。全部核验后finish只封存规划，零输出发布也不意味着成书通过，宿主仍须完整复评。不要声称已经写完、发布或解决整书。完整输出限16000序列化码点/64000字节。`;
