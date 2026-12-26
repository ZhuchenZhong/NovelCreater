import type { BillingCost, BillingRow, BillingSource, CreationUpdateBillingStage } from '../../src/billing/types';

export const billingSources: Record<BillingSource, string> = { openrouter: 'OpenRouter', 'custom-api': '自定义 API', chatgpt: 'ChatGPT 套餐', copilot: 'Copilot 订阅', legacy: '历史来源未记录' };
export const billingOperations = { organize: '材料整理', design: '开书设计', plan: '章节规划', replan: '调整规划', draft: '正文起稿', review: '检查与审稿', revise: '正文修订', 'book-intent': '收束判断' };
export const imageBillingStages = { brief: '配图构思', generate: '生成图片', review: '图片审查' };
export const creationUpdateBillingStages: Record<CreationUpdateBillingStage, string> = {
  intake: '材料整理', direction: '创作方向调整', foundation: '设定调整', architecture: '结构调整', review: '更新设计审查',
};
export const requestStatuses = { pending: '结果未结算', succeeded: '已完成', failed: '请求失败', cancelled: '已取消' };
/** Format server decimal strings without rounding tiny real charges to zero. */
export function exactNumber(value: string | number): string {
  const [whole, fraction] = String(value).split('.');
  return `${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${fraction ? `.${fraction}` : ''}`;
}
export function usd(value: string | null): string { return value === null ? '—' : `US$ ${exactNumber(value)}`; }
export function costLabel(cost: BillingCost): string {
  return { actual: '服务商报告', estimated: '估算', unknown: '费用未知', conflict: '费用待核实' }[cost.status];
}
export function rowActivity(row: BillingRow): string {
  if (row.subject.kind === 'structure-plan') return '结构改稿规划';
  if (row.subject.kind === 'material-application-plan') return '材料应用规划';
  if (row.subject.kind === 'image-task') return imageBillingStages[row.subject.stage];
  if (row.subject.kind === 'book-review') return '整本审读';
  if (row.subject.kind === 'creation-update') return creationUpdateBillingStages[row.subject.stage];
  return row.activity ? billingOperations[row.activity.operation] : row.phase ? { draft: '起稿准备与写作', check: '检查与审稿', revise: '正文修订', intent: '收束判断' }[row.phase] : '写作请求';
}
export function rowTarget(row: BillingRow): string {
  if (row.subject.kind === 'structure-plan') return '结构改稿任务';
  if (row.subject.kind === 'material-application-plan') return '材料应用 · 规划调整';
  if (row.phase === 'intent') return '本批发布后';
  if (row.subject.kind === 'creation-update') return '材料更新任务';
  if (row.subject.kind === 'book-review') {
    if ('scopePurpose' in row.subject) return { 'book-reduce': '全书 · 整书归并', 'book-reconcile': '全书 · 交叉核对', 'book-final': '全书 · 最终评审', 'book-repair-plan': '全书 · 修订方案规划' }[row.subject.scopePurpose];
    return row.subject.stage === 'leaf' ? '全书 · 分段审读' : row.subject.stage === 'synthesis' ? '全书 · 来源综合' : '全书 · 议题复核';
  }
  if (row.subject.kind !== 'image-task') return `第 ${row.chapter} 章`;
  const target = row.subject.target;
  return target.kind === 'cover' ? '封面' : `第 ${target.chapter} 章${target.visibility === 'private' ? '私有稿' : ''}插图`;
}
export const billingDate = (value: number) => new Date(value).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
