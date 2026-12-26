import { Type } from 'typebox';

/** Schema-facing facade. Transport imports the pure validators directly so
 * isolated workers never load the tool-schema runtime. Keep the public API. */
export * from './repair-work-validation.js';

const strict = { additionalProperties: false }, txt = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '\\S' });
const common = { version: Type.Literal('book-repair-work-v1'), scopeId: txt(200), scopeHash: Type.String({ pattern: '^[a-f0-9]{64}$' }), summary: txt(4000) };
// Keep tool parameters an object; the domain validator enforces the exact
// changed/unchanged/unavailable discriminated union and rejects hidden text.
export const bookRepairApplySubmissionSchema = Type.Object({ ...common, stage: Type.Literal('apply'),
  status: Type.Union([Type.Literal('changed'), Type.Literal('unchanged'), Type.Literal('unavailable')]),
  revisedText: Type.Optional(txt(50000)) }, strict);
export const bookRepairVerifySubmissionSchema = Type.Object({ ...common, stage: Type.Literal('verify'),
  status: Type.Union([Type.Literal('satisfied'), Type.Literal('unresolved'), Type.Literal('unavailable')]), currentCandidateId: txt(200),
  textHash: Type.String({ pattern: '^[a-f0-9]{64}$' }), findings: Type.Array(txt(2000), { maxItems: 16 }) }, strict);
export const bookRepairVerifyVisualSubmissionSchema = Type.Object({ ...common, stage: Type.Literal('verify'),
  status: Type.Union([Type.Literal('satisfied'), Type.Literal('unresolved'), Type.Literal('unavailable')]), currentCandidateId: txt(200),
  textHash: Type.String({ pattern: '^[a-f0-9]{64}$' }), findings: Type.Array(txt(2000), { maxItems: 16 }),
  visualAssessment: Type.Object({ requirementHash: Type.String({ pattern: '^[a-f0-9]{64}$' }), observation: txt(2000),
    relation: Type.Union(['matches', 'conflicts', 'unclear'].map(value => Type.Literal(value))) }, strict) }, strict);
export const BOOK_REPAIR_WORK_INSTRUCTIONS = `每次只处理宿主绑定的一个修订目标文档页、一个已规划action和一个有权限的当前章全文。parent及目标、计划、摘要都是固定参考与权限描述，不等于已经阅读或完成其他页。document.page.text是canonical目标页而非原始provider回复；不能改写其中的身份、来源或任务权限。scratch是工作文本，不是Candidate。
parent.version=material-application-repair-v1或material-application-repair-v2时，本次来源是已实际采用的材料变更与私有新章纲。每章必须真实处理完整chapter-plan、design、author-material和适用impact-target文档页，不得假冒整书完成评审或因没有旧issues跳过。章纲、设计和材料是创作意图；旧影响目标引文仅是旧稿编辑参考，均不授予人物知识或当前正史引用权限。v2章位按封存的结构output映射，不能按旧章号寻找原稿；已核验删除的旧来源不要求虚构新章落实，当前章适用目标必须按其输出映射处理。
parent.version=book-completion-structure-work-v1时，repair固定实际整书终审与结构规划来源，chapterPlan和documents绑定本章当前私有计划及完整必读文档。完整处理chapter-plan、design和本章映射的repair-target各页；targetIndex是本章文档索引，identity.targetIndex才是原整书问题索引。已核验删除的旧来源不能被冒充为新章完成。旧稿和旧评审引文只作编辑背景，不能成为新前缀正史。
若scope.version为book-repair-work-scope-v2，这是宿主明确准入的同一候选重新核验；retry绑定前一次完整不可用结果和本次次数。旧尝试的结论仍保留，本次从全部目标首页重新读取；不能把旧页当成本次已读。仍提交book-repair-work-v1，previousStatus只表示本次尝试前页的状态。
apply的feedback若非null，是同一目标/action/页对上一份sourceCandidateId稿件已采用的真实核验结果，应针对其中未解决点修订当前scratch；它不证明本轮已修好，也不允许省略其他页。feedback为null表示本页没有可用的上一稿核验结果。verify的feedback恒为null，必须根据本轮固定稿件重新完整核验。
只提交一次book-repair-work-v1并准确照录scopeId、scopeHash和stage。apply仅有changed、unchanged、unavailable：changed提交完整revisedText且必须真正改变文本；unchanged与unavailable不得带revisedText。summary最多4000码点。不得修改当前章之外的内容。previousStatus为unavailable时必须继续unavailable，不得用后续页清除前面的失败。
verify只能针对本scope的currentCandidateId和scratch.textHash，完整照录二者，status为satisfied、unresolved或unavailable；findings最多16条，每条最多2000码点。satisfied仅允许findings=[]；其余状态须写具体未解决点或不可核实原因。previousStatus为unavailable须保持unavailable，为unresolved不得变成satisfied。不能修改稿件。任何一字修改会使此前verify失效，宿主必须针对新候选全文从第一个目标重新复核全部所需页。单页结果不能宣称整章或全书完成。输出最多50000序列化Unicode码点和200000字节。`;
