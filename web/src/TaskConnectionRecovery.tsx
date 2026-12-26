import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { connectionRecoveryError, type ConnectionRecoveryView } from './connection-recovery';
import './task-connection-recovery.css';

export function TaskConnectionRecovery<Expectation>({ path, changed, settings, disabled, label, successMessage, inspectDisabled = false }: {
  path: string; changed(): void; settings(): void; disabled: boolean;
  label: string; successMessage: string; inspectDisabled?: boolean;
}) {
  const [open, setOpen] = useState(false), [value, setValue] = useState<ConnectionRecoveryView<Expectation>>();
  const [selected, setSelected] = useState(''), [acknowledged, setAcknowledged] = useState(false), [epoch, setEpoch] = useState(0);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (!open) return;
    const stop = new AbortController(); setValue(undefined); setSelected(''); setAcknowledged(false); setError('');
    void api<ConnectionRecoveryView<Expectation>>(`${path}/connection`, { signal: stop.signal })
      .then(result => { if (!stop.signal.aborted) setValue(result); }).catch(reason => { if (!stop.signal.aborted) setError(connectionRecoveryError(reason)); });
    return () => stop.abort();
  }, [open, path, epoch]);
  const source = value?.choices.find(choice => choice.id === selected);
  async function save() {
    if (!value || !source || !acknowledged || disabled || busy || value.reason) return;
    const stop = new AbortController(); pending.current = stop; setBusy(true); setError(''); setNotice('');
    try {
      const result = await api<ConnectionRecoveryView<Expectation>>(`${path}/connection`, { method: 'POST', signal: stop.signal, body: {
        expected: value.expectation, sourceConnectionId: source.id, sourceVersion: source.version, acknowledgeUnverifiedIdentity: true,
      } });
      if (!stop.signal.aborted) { setValue(result); setOpen(false); setNotice(successMessage); changed(); }
    } catch (reason) { if (!stop.signal.aborted) setError(connectionRecoveryError(reason)); }
    finally { if (!stop.signal.aborted) setBusy(false); }
  }
  return <section className="task-connection-recovery" aria-label={label}>
    <button disabled={busy || disabled && !inspectDisabled} onClick={() => setOpen(current => !current)}>{disabled && inspectDisabled ? '查看原模型连接' : '恢复缺失的模型连接'}</button>
    {open ? <div className="stack-form"><p>原连接在本机不存在。先在模型设置中配置你要使用的账号，再在这里明确选择。保存只恢复连接，不启动生成。</p>
      {value ? value.reason ? <p className="warning">{value.reason === 'present' ? '原连接已经存在，刷新任务即可继续检查。' : value.reason === 'unsupported' ? '此历史连接格式无法在当前工作台重建，已有内容和账目仍可查看。' : '任务正在执行、已结束或小说已归档，当前不能恢复连接。'}</p> : <>
        <p className="form-hint">{value.latest ? `历史请求使用模型 ${value.latest.modelId}；下方仅列出服务类型、模型和协议一致的连接。` : '本次任务没有可核对的历史请求，下方按原接入方式列出本机连接。'}</p>
        <p className="warning">历史记录未保存账号和服务地址，无法证明与原连接相同。后续请求将使用你现在选择的配置；同一原连接的其他任务也会使用它。旧账单不会改写。</p>
        <label>用于恢复的本机连接<select aria-label="用于恢复的本机连接" value={selected} disabled={busy || disabled} onChange={event => { setSelected(event.target.value); setAcknowledged(false); }}><option value="">请选择连接</option>{value.choices.map(choice => <option key={choice.id} value={choice.id}>{choice.displayName} · {choice.modelId}</option>)}</select></label>
        {source?.endpoint ? <p className="form-hint">将使用的服务地址：{source.endpoint}</p> : null}
        {!value.choices.length ? <p>没有匹配的本机连接，请先配置模型。</p> : null}
        <label className="task-connection-confirm"><input type="checkbox" checked={acknowledged} disabled={!source || busy || disabled} onChange={event => setAcknowledged(event.target.checked)}/><span>我确认后续使用所选连接的账号与配置，了解原账号和地址无法核对。</span></label>
        <button className="primary" disabled={!source || !acknowledged || busy || disabled} onClick={() => void save()}>{busy ? '正在恢复连接…' : '保存连接，不开始生成'}</button>
      </> : <p>正在核对原连接和历史请求…</p>}
      <div className="task-connection-actions"><button disabled={busy} onClick={settings}>配置模型连接</button><button disabled={busy} onClick={() => setEpoch(current => current + 1)}>重新读取连接</button></div>
    </div> : null}
    {error ? <p role="alert" className="error-text">{error}</p> : null}{notice ? <p role="status" className="notice">{notice}</p> : null}
  </section>;
}
