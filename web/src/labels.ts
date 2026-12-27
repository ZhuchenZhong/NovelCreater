import type { PublicJob } from './types';
export const statuses: Record<PublicJob['status'], string> = { queued: '准备中', running: '写作中', paused: '已暂停', blocked: '需要处理', completed: '已完成', cancelled: '已取消' };
export const phases: Record<PublicJob['phase'], string> = { draft: '撰写候选', check: '检查与审稿', revise: '修订候选', commit: '接受稿件', done: '批次完成', intent: '判断续写或整书审读' };
export const creationStages = { direction: '构思与方向', foundation: '人物与世界', architecture: '全书与当前篇章', review: '设计评审' };
export function activityLabel(job: PublicJob): string {
  if (job.revision?.selection) return job.reason === 'selection-ready' ? '改稿建议已就绪' : '选段改稿';
  if (job.activity === 'creation-intake') return '整理创作材料';
  return job.activity?.startsWith('creation-') ? creationStages[job.activity.slice(9) as keyof typeof creationStages] : job.phase === 'draft' && !job.candidateId ? '起稿准备与写作' : phases[job.phase];
}
export const checkLabels = { continuity: '情节连续性', state: '正史与状态', style: '文风检查' };
export const layerLabels = { fact: '既定事实', knowledge: '人物所知', belief: '人物信念', reader: '读者所知', plan: '后续计划', rule: '世界规则', promise: '叙事承诺' };
const reasonLabels: Record<string, string> = {
  'design-checkpoint': '开书设计已通过。继续后将规划章节并起稿。',
  'chapter-checkpoint': '本章已保存。继续任务后再写下一章。',
  'local-account-changed': '本机账号已变更或原模型已下架，请切回原账号并检查模型。',
  'local-login-unavailable': '无法使用原来的本机登录，请检查客户端登录和网络后继续。',
  'model-request-limit': '本次请求额度已用完，可提高预算后继续。', 'model-token-limit': '已达到已知用量阈值，可提高预算后继续。', 'model-usage-unknown': '上次请求用量未知，任务已按预算策略停止。', 'cancelled': '本次任务已取消。', 'paused': '任务已暂停，可稍后继续。', 'revision-limit': '已达到返修次数上限，请查看候选与审稿意见。', 'provider-error': '模型请求未完成，请检查连接配置。', 'max-revisions': '已达到返修次数上限，请查看审稿意见。' };
Object.assign(reasonLabels, { 'book-intent-provider-unavailable': '收束判断请求未完成，请检查模型连接后继续。', 'book-intent-timeout': '收束判断请求超时，已发布稿件仍保留。', 'book-intent-validation-failed': '收束判断未通过校验，尚未安排下一步。', 'book-intent-unavailable': 'Agent 尚不能判断续写或整书审读，已保存正文与判断记录。', 'book-intent-context-over-budget': '收束判断的必要资料超过处理范围，已有稿件保留。', 'book-intent-request-over-budget': '收束判断请求超过输入范围，尚未发送本次请求。' });
Object.assign(reasonLabels, { 'user-paused': '任务已按你的操作暂停。', 'Cancelled by user': '任务已按你的操作取消。', 'Paused by user': '任务已按你的操作暂停。', 'connection-unavailable': '模型连接暂时不可用，请检查连接设置后继续。', 'accounting-unavailable': '请求用量暂时无法结算，已保留现有稿件。', 'application-closed': '应用关闭时已暂停任务，可继续写作。', 'recovered-after-interruption': '上次执行被中断，已保留进度并准备恢复。', 'revision-limit-reached': '已达到返修次数上限，请查看候选与审稿意见。', 'required-check-unavailable': '必要的检查暂不可用，候选未被接受。', 'candidate-context-changed': '候选的项目上下文已改变，请检查当前设定。', 'worker-validation-failed': '生成结果未通过结构校验，候选未被接受。', 'draft-provider-unavailable': '撰写时模型请求未完成，请检查连接设置。', 'review-provider-unavailable': '审稿时模型请求未完成，请检查连接设置。', 'revise-provider-unavailable': '修订时模型请求未完成，请检查连接设置。', 'draft-timeout': '撰写请求超时，现有稿件已保留。', 'review-timeout': '审稿请求超时，候选未被接受。', 'revise-timeout': '修订请求超时，候选未被接受。' });
export function reasonLabel(reason: string | null): string { return reason ? reasonLabels[reason] ?? '任务已停止，请结合审稿意见与执行记录检查。' : ''; }
Object.assign(reasonLabels, {
  'worker-lease-expired': '本次执行中断，已保存稿件与用量。可继续处理剩余步骤。',
  BOOK_REPAIR_WORK_INCOMPLETE: '修订目标尚未全部应用并通过当前候选稿的检查，本轮修订尚未完成。已保存进度与正式稿保留。',
  'book-repair-work-incomplete': '本轮修订尚未完成，需要继续处理并检查剩余目标；已保存进度与正式稿保留。',
  'book-repair-work-unavailable': '部分修订目标暂时无法处理或核实，已保存进度与正式稿保留；直接继续不会清除已保存的不可用判断。',
  'book-repair-work-recovery-unavailable': '已有成功修订请求缺少完整的恢复依据，已停止重复请求；原始结果、费用和正式稿保留。',
  'book-repair-work-adoption-required': '已有修订结果等待核对和采用，暂不发起新的请求。',
  'book-repair-work-request-unsettled': '已有修订请求尚未完成结算，请查看费用与请求记录。',
  'book-repair-planning-incomplete': '修订目标尚未全部形成章节修改安排，已采用的规划进度保留。',
  'book-repair-planning-unavailable': '部分修订目标还不能形成可执行方案，完整目录与已采用的规划保留。',
});
Object.assign(reasonLabels, { 'project-capacity-exceeded': '小说容量已达上限，本次操作未继续。已保存内容和请求预留仍保留，请减少材料或拆分项目。', 'project-capacity-profile': '本机容量校验环境已变化，请重新打开工作台后继续。' });
Object.assign(reasonLabels, { 'designer-unavailable': '当前生成引擎尚不支持开书设计，请检查模型连接。', 'design-provider-unavailable': '开书设计请求未完成，已保存材料会保留；检查连接后可继续。', 'design-timeout': '开书设计请求超时，已保存材料会保留；可继续当前步骤。', 'design-validation-failed': '设计结果未通过检查，尚未进入正文；可查看材料后继续。', 'creation-review-unavailable': '设计评审暂不可用，尚未进入正文；可以继续评审。', 'creation-restart-prepared': '新的开书要求已保存。请核对连接与累计预算后继续。', 'creation-attempt-limit': '当前设计步骤已达到自动尝试上限。材料已保留，不能通过继续任务重置上限。', 'creation-revision-limit': '设计已达到自动返修上限，尚未进入正文。请查看设计评审与材料。', 'creation-basis-changed': '开书依据已改变，设计没有覆盖已有稿件。', 'creation-plan-binding-changed': '章节规划与本次创作约定不一致，任务已停止。', 'creation-state-missing': '开书记录不完整，无法继续，请检查备份。' });
Object.assign(reasonLabels, { 'planner-unavailable': '当前生成引擎尚不支持自动规划，请选择其他模型连接。', 'plan-provider-unavailable': '规划尚未完成，请检查模型连接后继续。', 'plan-timeout': '规划请求超时，已有稿件已保留。', 'narrative-context-unavailable': '本章必要资料缺失或超过限制，任务已暂停在正文生成之前。', 'narrative-input-over-budget': '本章资料总量超过当前处理范围，尚未发送正文请求。' });
export const number = (value: number) => value.toLocaleString('zh-CN');
reasonLabels['plan-validation-failed'] = '生成的规划未通过结构检查，尚未开始撰写正文。';
reasonLabels['planning-needs-replan'] = '评估已保留正文依据，需要先调整未来大纲；已有正式稿件保持不变。';
reasonLabels['planning-coverage-unavailable'] = '规划仍未覆盖当前章的执行需要，尚未开始起稿。已保存的覆盖评估与待处理事项可在“规划”查看。';
Object.assign(reasonLabels, {
  'planning-amendment-unavailable': 'Agent 暂未找到可行的未来剧情调整。原因已保存在“规划”，原规划保持不变。',
  'planning-amendment-attempt-limit': '这次改纲已达到自动尝试上限，继续任务不会重置次数。请查看已保存的调整原因。',
  'planning-amendment-protected': '这次调整会影响已写正文依赖的规划，原规划已保留。改变这些前提需要另外处理正文修订。',
  'planning-amendment-invalid': '未来剧情调整没有通过检查，尚未应用。已有稿件与规划保留。',
  'future-replanner-unavailable': '当前生成引擎不支持未来改纲，请检查模型连接。',
  'planning-amendment-basis-changed': '改纲期间正文或规划依据发生变化，需要按当前版本重新核对。',
});
reasonLabels['temporal-frame-required'] = '本章尚未声明时间参照，无法确定历史资料适用的时点。需要先调整场景规划。';
reasonLabels['temporal-plan-recovery-limit'] = '本章的两次起稿准备均未完成，已停止重试。请检查人物身份、故事时间的查证记录与创作要求后再安排任务。';
reasonLabels['temporal-plan-prefix-affected'] = '补全人物身份或故事时间会影响已有正式章节。请从受影响的较早章节发起修订，原正式稿件保持不变。';
reasonLabels['revision-prefix-affected'] = '修订规划影响了起点之前的章节。请取消此修订，从更早章节重新发起；原正式稿件保持不变。';
reasonLabels['revision-basis-changed'] = '正式稿件、规划或审稿政策已经变化。请取消此修订并重新发起，原正式稿件保持不变。';
reasonLabels['structure-writing-recovery-required'] = '已有写作请求尚未结清，或其结果保存在恢复点中。请先核对请求并恢复对应历史；系统不会自动重复生成。';
reasonLabels['structure-source-incomplete'] = '本次改稿所需的原文尚未完整送达模型，候选未被采用。请检查来源范围和上下文限制。';
reasonLabels['structure-writing-over-budget'] = '本次结构改稿超过来源读取或上下文上限，正式稿件保持不变。请缩小改稿范围后重试。';
Object.assign(reasonLabels, { 'replanner-unavailable': '当前生成引擎不支持章节规划调整，请选择支持该能力的连接。', 'replan-validation-failed': '章节规划调整未通过检查，已有正式稿已保留。', 'replan-timeout': '章节规划请求超时，可继续任务。', 'replan-provider-unavailable': '章节规划请求未完成，请检查模型连接。' });
export const time = (value: number) => new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
Object.assign(reasonLabels, { 'backup-restored': '任务已从备份恢复。请重新选择模型及资料连接后继续。', 'project-archived': '小说归档时已暂停任务，取消归档不会自动继续写作。' });
Object.assign(reasonLabels, { 'import-review-failed': '来源稿审查未通过，原文已保留。可查看审稿意见；只有明确允许改写后，Agent 才会修改候选。', 'import-context-over-budget': '当前来源章节与必要前文超过模型资料范围。任务已停止，没有删减原文或状态。', 'import-configuration-required': '来源稿已保存。请选择模型与审查预算后再启动。', 'import-configured': '审查设置已保存，任务保持暂停。明确开始后才会使用模型额度。' });

// Host limits and final model-packet limits are distinct from request-count/token budgets.
Object.assign(reasonLabels, {
  'planning-context-over-budget': '规划所需的设计与必要资料超过单次处理范围，已停止规划；已保存内容保留。',
  'replanning-context-over-budget': '调整章节规划所需的必要资料超过单次处理范围，已停止调整；原正式稿件保留。',
  'draft-context-over-budget': '起稿所需的场景与必要资料超过单次处理范围，尚未发送这次正文请求；已保存内容保留。',
  'review-context-over-budget': '审稿所需的必要资料超过单次处理范围，已停止这次审稿；候选与已保存意见保留。',
  'revise-context-over-budget': '修订所需的必要资料超过单次处理范围，已停止这次修订；原候选与正式稿件保留。',
  'planning-request-over-budget': '本次规划请求整体超过单次处理范围，尚未发送；已保存的设计与规划保留。',
  'replanning-request-over-budget': '本次章节规划调整请求整体超过单次处理范围，尚未发送；原规划与正式稿件保留。',
  'draft-request-over-budget': '本次正文请求整体超过单次处理范围，尚未发送；已保存内容保留。',
  'review-request-over-budget': '审稿资料与候选稿合计超过单次处理范围，尚未发送这次审稿请求；候选保持未接受。',
  'revise-request-over-budget': '修订资料、候选稿与审稿意见合计超过单次处理范围，尚未发送这次修订请求；原稿保留。',
  'model-input-over-budget': '模型请求的资料、附加内容或对话记录超过输入上限，本次发送已停止。已保存内容保留；增加请求次数预算不能消除此限制。',
});

Object.assign(reasonLabels, { 'material-organizer-unavailable': '当前生成引擎尚不支持材料整理。', 'organize-provider-unavailable': '材料整理请求未完成，已保存的整理结果会保留。', 'organize-timeout': '材料整理超时，可继续未完成的批次。', 'organize-validation-failed': '本批材料整理未通过来源或完整性检查，尚未进入设计。', 'material-conflict-unresolved': '材料中的硬性要求存在冲突，请在开书设计中作出取舍后继续。', 'creation-intake-attempt-limit': '当前材料批次达到自动尝试上限，已有结果保留。' });

Object.assign(reasonLabels, {
  'material-image-unsupported': '当前模型尚未确认支持图片输入，请检查连接设置或选择支持读图的模型。',
  'material-image-copilot-size': 'Copilot 会改变这张图的尺寸。请将长边缩小至 2000 像素以内后重新上传，或选择支持读图的 API 连接。',
  'material-image-read-limit': '图片预览超过读图的 1 MiB 上限，请缩小原图后重新上传。',
  'material-image-transport': '无法确认模型收到了原参考图，整理已停止，材料已保留。',
  'material-image-delivery': '图片依据缺少匹配的发送记录，本次结果未接受。',
});
