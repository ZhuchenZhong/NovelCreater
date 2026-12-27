import { useContext, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { AgentWorkspace } from './WorkspacePanels';
import type { Connection, JobDetail, ProjectDetail, WritingPreferences } from './types';
import { activityLabel, number } from './labels';
import './writing-stages.css';

const stages = { creation: '开书', planning: '规划', writing: '正文', review: '审稿', other: '未分类' } as const;
const stageNames = Object.keys(stages) as (keyof typeof stages)[];
const display = (connection: Connection) => connection.displayName +
  (connection.kind === 'local' ? ' · ' + connection.profile.modelId : connection.kind === 'chatgpt' ? ' · ChatGPT 套餐' : connection.kind === 'copilot' ? ' · Copilot 订阅' : '');

export function StageChoices({ usable, saved }: { usable: Connection[]; saved?: WritingPreferences }) {
  const [writing, choose] = useState(saved?.connectionId ?? usable[0]?.id ?? '');
  const [planning, plan] = useState(saved && saved.planningId !== saved.connectionId ? saved.planningId : '');
  const [review, check] = useState(saved && saved.reviewId !== saved.connectionId ? saved.reviewId : '');
  function picker(name: string, title: string, value: string, change: (id: string) => void) {
    const missing = value && !usable.some(item => item.id === value);
    return <label>{title}
      <select name={name} value={missing ? 'missing' : value} aria-label={title} onChange={event => change(event.target.value)}>
        {missing && <option value="missing" disabled>原连接不可用，请重选</option>}
        {name !== 'connectionId' && <option value="">跟随写作模型</option>}
        {usable.map(item => <option key={item.id} value={item.id}>{display(item)}</option>)}
      </select>
    </label>;
  }
  const invalid = [writing, planning || writing, review || writing].some(id => !usable.some(row => row.id === id));
  return <>
    {picker('connectionId', '写作模型', writing, choose)}
    <details className="model-disclosure stage-choices" open={invalid || undefined}>
      <summary>分阶段模型{(planning || review) && <span>已指定</span>}</summary>
      {picker('planningId', '规划模型', planning, plan)}
      {picker('reviewId', '审稿模型', review, check)}
      <p className="form-hint">开书和章节规划共用规划模型。审稿模型检查候选稿，返修交给写作模型。</p>
    </details>
    {invalid && <p className="warning" role="alert">请重新选择失效的连接。<input type="hidden" name="invalidStage" value="1"/></p>}
  </>;
}

export function StageUsage({ detail, connections }: { detail: JobDetail; connections: Connection[] }) {
  const { writingRoute: route, usageByStage: usage } = detail;
  const label = (id: string) => id === 'fixture' ? '离线验证' : connections.find(item => item.id === id)?.profile.modelId ?? '连接不可用';
  const split = route && (route.planningId !== route.connectionId || route.reviewId !== route.connectionId);
  if (!split && !usage?.other && !stageNames.some(stage => usage?.[stage])) return null;
  return <>
    {split && <dl className="stage-models">
      <div><dt>规划</dt><dd>{label(route.planningId)}</dd></div>
      <div><dt>正文</dt><dd>{label(route.connectionId)}</dd></div>
      <div><dt>审稿</dt><dd>{label(route.reviewId)}</dd></div>
    </dl>}
    {usage && Object.keys(usage).length > 0 && <table className="stage-usage" aria-label="各阶段已知用量">
      <thead><tr><th>阶段</th><th>请求</th><th>输入</th><th>输出</th></tr></thead>
      {stageNames.map(stage => {
        const item = usage[stage];
        if (!item) return null;
        const known = item.knownInputTokens + item.knownOutputTokens > 0 || item.totalRequests > item.pendingRequests + item.unknownRequests;
        return <tbody key={stage}>
          <tr><th scope="row">{stages[stage]}</th><td>{number(item.totalRequests)}</td>
            <td>{known ? number(item.knownInputTokens) : '—'}</td><td>{known ? number(item.knownOutputTokens) : '—'}</td></tr>
          {(!!item.pendingRequests || !!item.unknownRequests) && <tr><td colSpan={4} className="stage-incomplete">
            {[item.pendingRequests && item.pendingRequests + ' 次待结算', item.unknownRequests && item.unknownRequests + ' 次未知'].filter(Boolean).join(' · ')}
          </td></tr>}
        </tbody>;
      })}
    </table>}
  </>;
}

export function WritingHint({ detail }: { detail: JobDetail }) {
  const { visit } = useContext(AgentWorkspace);
  const { job } = detail;
  if (job.kind !== 'append' || job.bookCompletionTaskId || job.materialUpdateTaskId || job.structurePlanTaskId ||
    !['paused', 'blocked'].includes(job.status) || detail.recovery?.needsConfiguration) return null;
  const chapter = job.startChapter + job.completedChapters;
  const design = job.reason === 'design-checkpoint';
  const opening = job.activity?.startsWith('creation-');
  const pending = detail.candidate && detail.candidateStatus === 'pending';
  const target = design || opening ? 'design' : pending ? 'candidate' : chapter > 1 ? chapter - 1 : 'jobs';
  const label = design || opening ? '查看开书设计' : pending ? '查看第 ' + detail.candidate!.chapter + ' 章候选稿' : chapter > 1 ? '读第 ' + (chapter - 1) + ' 章' : '查看任务记录';
  return <div className="writing-next">
    <button className="text-button" onClick={() => visit(target)}>{label}<ArrowUpRight size={13}/></button>
    {job.status === 'paused' && !design && job.reason !== 'chapter-checkpoint' &&
      <span>继续后{opening ? '处理' + activityLabel(job) : pending ? (job.phase === 'revise' ? '返修' : '复核') + '第 ' + chapter + ' 章' : '从第 ' + chapter + ' 章接着写'}</span>}
  </div>;
}

export function ModelStatus({ detail, task, connections }: { detail: ProjectDetail; task: JobDetail | null; connections: Connection[] }) {
  const current = task?.active || task?.recoverable ? task : null;
  if (current?.activeModel) {
    const { stage, modelId } = current.activeModel;
    return <span className="status-model" title={modelId}>{stage === 'other' ? '请求中' : stages[stage]} · {modelId}</span>;
  }
  const route = current?.writingRoute;
  const opening = current?.job.activity?.startsWith('creation-');
  const checking = current?.job.phase === 'check';
  const id = (opening ? route?.planningId : checking ? route?.reviewId : undefined) ?? current?.connectionId ?? detail.writingPreferences?.connectionId ?? task?.connectionId;
  if (!id) return null;
  const connection = connections.find(item => item.id === id);
  const name = id === 'fixture' ? '离线验证' : connection?.profile.modelId;
  if (!name) return null;
  return <span className="status-model" title={connection ? display(connection) : name}>{opening ? '规划' : checking ? '审稿' : '写作'} · {name}</span>;
}
