import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link2 } from 'lucide-react';
import type { Connection, JobDetail, PublicRecovery } from './types';
import { api, messageOf, projectPath } from './api';

export function JobRecoveryPanel({ detail, connections, allowFixture, refresh, settings, extensions }: { detail: JobDetail; connections: Connection[]; allowFixture: boolean; refresh: () => void; settings: () => void; extensions: () => void }) {
  const recovery = detail.recovery;
  const [open, setOpen] = useState(false), [connectionId, setConnection] = useState(''), [bindings, setBindings] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [parent, setParent] = useState<{ id: string; connectionId: string }>(), [parentError, setParentError] = useState('');
  const materialParent = detail.job.materialUpdateTaskId, structureParent = detail.job.structurePlanTaskId;
  const parentId = structureParent ?? materialParent ?? detail.job.bookCompletionTaskId, projectId = detail.job.projectId;
  const parentKind = structureParent ? 'structure-plans' : materialParent ? 'material-updates' : 'book-completions';
  const parentKey = `${projectId}:${parentKind}:${parentId ?? ''}`;
  const alive = useRef(true); useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!parentId) return;
    const abort = new AbortController();
    setParent(undefined); setParentError('');
    void api<{ task: { connectionId?: string; settings?: { connectionId: string } } }>(`${projectPath(projectId)}/${parentKind}/${encodeURIComponent(parentId)}`, { signal: abort.signal })
      .then(value => { if (!abort.signal.aborted) { const fixed = structureParent || materialParent ? value.task.connectionId : value.task.settings?.connectionId; if (!fixed) throw new Error('未读取到父任务的固定模型连接。'); setParent({ id: parentKey, connectionId: fixed }); setParentError(''); } })
      .catch(reason => { if (!abort.signal.aborted) setParentError(messageOf(reason)); });
    return () => abort.abort();
  }, [parentId, parentKind, parentKey, materialParent, structureParent, projectId]);
  if (!recovery) return null;
  const fixedConnection = parent?.id === parentKey ? parent?.connectionId : undefined;
  const usable = connections.filter(item => (!parentId || item.kind !== 'local') && (item.kind !== 'api' || item.hasCredential) && (!parentId || item.id === fixedConnection));
  const fixtureAllowed = allowFixture && (!parentId || fixedConnection === 'fixture');
  const complete = !!connectionId && (!parentId || connectionId === fixedConnection) && recovery.mcp.every(item => item.matches.some(match => match.serverId === bindings[item.sourceServerId]));
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!recovery || !complete) return; setBusy(true); setError(''); setNotice('');
    try {
      await api<{ recovery: PublicRecovery }>(`${projectPath(detail.job.projectId)}/jobs/${encodeURIComponent(detail.job.id)}/reconnect`, { method: 'POST', body: {
        expectedFence: recovery.expectedFence, connectionId,
        mcpBindings: recovery.mcp.map(item => { const target = item.matches.find(match => match.serverId === bindings[item.sourceServerId])!; return { sourceServerId: item.sourceServerId, targetServerId: target.serverId, expectedVersionId: target.versionId }; }),
      } });
      if (alive.current) { setOpen(false); setNotice(structureParent ? '连接已保存，任务仍保持暂停。请回到“规划”的结构改稿中继续，规划和写作共用原总预算。' : materialParent ? '连接已保存，任务仍保持暂停。请回到“创作材料”的材料更新中继续，原总预算不变。' : parentId ? '连接已保存，任务仍保持暂停。请回到“整本审读”，按原总预算继续自动成书或修订。' : '连接已保存，任务仍保持暂停。检查预算后可继续写作。'); refresh(); }
    } catch (err) { if (alive.current) setError(messageOf(err)); } finally { if (alive.current) setBusy(false); }
  }
  return <section className="inspector-section job-recovery" aria-label="恢复任务的连接"><h3>恢复后的连接</h3><p className="form-hint">{recovery.needsConfiguration ? '这份备份没有账号或凭据。请为本任务明确选择本机模型和匹配的资料工具。' : '本任务已连接到你选择的本机模型与资料工具。历史用量和原始工具记录仍保留。'}</p>
    {parentId ? <p className="form-hint">{structureParent ? '此任务属于结构改稿，只能恢复原固定连接。资料工具仍需逐项匹配；保存后回到“规划”的结构改稿中继续，原总预算不变。' : materialParent ? '此任务由材料更新统一控制，只能恢复原固定连接。资料工具仍需逐项匹配；保存后回到“创作材料”的材料更新中继续，原总预算不变。' : '此任务由自动成书或修订统一控制，只能恢复父任务原固定连接。资料工具仍需逐项匹配；保存后回到“整本审读”继续，不会重置总预算。'}</p> : null}
    {!open ? <button onClick={() => { setConnection(''); setBindings({}); setError(''); setOpen(true); }}><Link2 size={15}/>{recovery.needsConfiguration ? '连接模型与资料' : '重新选择连接'}</button> : <form className="stack-form" aria-label="恢复任务连接" onSubmit={event => void save(event)}><fieldset disabled={busy}><label>本次使用的模型<select aria-label="恢复任务模型" required value={connectionId} onChange={event => setConnection(event.target.value)}><option value="">请选择本机模型</option>{usable.map(item => <option key={item.id} value={item.id}>{item.displayName}{item.kind === 'local' ? ' · ' + item.profile.modelId : item.kind === 'chatgpt' ? ' · ChatGPT 套餐' : item.kind === 'copilot' ? ' · Copilot 订阅' : ''}</option>)}{fixtureAllowed ? <option value="fixture">离线验证（模拟）</option> : null}</select></label>{!usable.length && !fixtureAllowed ? <><p className="form-hint">{parentId ? fixedConnection ? '原固定连接在本机不可用，请恢复该连接。' : '尚未读到父任务的固定连接。' : '暂无可用的模型连接。'}</p><button type="button" onClick={settings}>配置模型连接</button></> : null}
      {recovery.mcp.map(item => { const target = item.matches.find(match => match.serverId === bindings[item.sourceServerId]); return <div key={item.sourceServerId} className="recovery-mapping"><strong>{item.displayName}</strong><p className="form-hint">历史工具：{item.tools.map(tool => tool.name).join('、')}</p><label>允许用于这份历史任务的本机连接<select aria-label={`恢复资料连接 ${item.displayName}`} required value={bindings[item.sourceServerId] ?? ''} onChange={event => setBindings(current => ({ ...current, [item.sourceServerId]: event.target.value }))}><option value="">请选择匹配连接</option>{item.matches.map(match => <option key={match.serverId} value={match.serverId}>{match.displayName}</option>)}</select></label>{target ? <div className="recovery-target"><p>{target.transport.type === 'http' ? `服务：${target.transport.url}` : `本机程序：${target.transport.command}`}</p>{target.transport.type === 'stdio' ? <><p>参数：{JSON.stringify(target.transport.args)}</p>{target.transport.cwd ? <p>目录：{target.transport.cwd}</p> : null}</> : null}<small>{target.hasCredential ? '使用本机已保存的凭据' : '不使用凭据'} · 版本 {target.versionId.slice(0, 10)}</small></div> : null}{!item.matches.length ? <><p className="warning">没有工具要求一致的已启用连接。先配置资料连接，再刷新这里。</p><button type="button" onClick={extensions}>配置资料连接</button></> : null}</div>; })}
      <p className="form-hint">只允许历史任务已批准且要求一致的工具。保存连接不会发起写作或工具调用。</p><div className="recovery-actions"><button type="button" onClick={() => setOpen(false)}>取消</button><button type="button" onClick={refresh}>刷新本机连接</button><button className="primary" disabled={!complete}>{busy ? '正在保存…' : '保存连接，不立即写作'}</button></div></fieldset></form>}
    {notice ? <p role="status" className="notice">{notice}</p> : null}{error || parentError ? <p role="alert" className="error-text">{error || parentError}</p> : null}
  </section>;
}
