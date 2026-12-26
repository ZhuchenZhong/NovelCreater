import { useRef, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { Connection, JobDetail } from './types';
import { api, messageOf, projectPath } from './api';
import { BudgetFields, readBudget } from './WritingControl';

export function ImportReviewControl({ detail, connections, allowFixture, refresh, settings }: { detail: JobDetail; connections: Connection[]; allowFixture: boolean; refresh: () => void; settings: () => void }) {
  const source = detail.import;
  const [open, setOpen] = useState(!source?.configured), [connectionId, setConnection] = useState(''), [allowRewrite, setAllowRewrite] = useState(source?.allowRewrite ?? false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const alive = useRef(true); useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { if (detail.job.status !== 'paused') setNotice(''); }, [detail.job.status]);
  const usable = connections.filter(item => item.kind !== 'api' || item.hasCredential);
  if (!source) return null;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!connectionId) return; const budget = readBudget(new FormData(event.currentTarget)); setBusy(true); setError('');
    try { await api(`${projectPath(detail.job.projectId)}/jobs/${encodeURIComponent(detail.job.id)}/import-config`, { method: 'POST', body: { expectedFence: detail.importExpectedFence, connectionId, budget, allowRewrite } }); if (alive.current) { setOpen(false); setNotice('审查设置已保存，任务仍保持暂停。点击“开始审查”后才会使用模型额度。'); refresh(); } }
    catch (err) { if (alive.current) setError(messageOf(err)); } finally { if (alive.current) setBusy(false); }
  }
  return <section className="inspector-section import-review-control" aria-label="来源稿审查设置"><h3>来源稿审查</h3><p className="form-hint">{source.filename} · {source.chapterCount} 章。Agent 按顺序审查，通过后才收录；下一章依据已接受的前文。</p>{open ? <form className="stack-form" aria-label="配置来源稿审查" onSubmit={event => void save(event)}><fieldset disabled={busy}><label>审查模型<select aria-label="审查模型" name="connectionId" required value={connectionId} onChange={event => setConnection(event.target.value)}><option value="">请选择本机模型</option>{usable.map(item => <option key={item.id} value={item.id}>{item.displayName}{item.kind === 'local' ? ' · ' + item.profile.modelId : item.kind === 'chatgpt' ? ' · ChatGPT 套餐' : item.kind === 'copilot' ? ' · Copilot 订阅' : ''}</option>)}{allowFixture ? <option value="fixture">离线验证（模拟）</option> : null}</select></label>{!usable.length && !allowFixture ? <button type="button" onClick={settings}>配置模型连接</button> : null}<label className="extension-checkbox"><input type="checkbox" checked={allowRewrite} onChange={event => setAllowRewrite(event.target.checked)}/>允许 Agent 根据审稿意见改写来源稿</label><p className="form-hint">{allowRewrite ? '改写会生成关联的新候选，并重新审稿。原始来源文件保留。' : '默认保留原文。审稿失败会停下等待处理，不自动改写。'}</p><BudgetFields budget={detail.budget ?? undefined}/><div className="recovery-actions">{source.configured ? <button type="button" onClick={() => setOpen(false)}>取消修改</button> : null}<button className="primary" disabled={!connectionId}>{busy ? '正在保存…' : '保存审查设置，不立即启动'}</button></div></fieldset></form> : <><p className="notice">{source.allowRewrite ? '已允许 Agent 改写；原始来源仍保留。' : '保留原文，审稿失败后停止。'}</p><button onClick={() => { setConnection(''); setAllowRewrite(source.allowRewrite); setError(''); setOpen(true); }}>修改审查设置</button></>}{notice ? <p role="status" className="notice">{notice}</p> : null}{error ? <p role="alert" className="error-text">{error}</p> : null}</section>;
}
