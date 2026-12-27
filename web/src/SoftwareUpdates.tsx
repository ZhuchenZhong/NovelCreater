import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, Download, Feather, RefreshCw } from 'lucide-react';
import type { UpdateStatus } from '../../src/updates/service';
import { api, messageOf } from './api';
import { Modal } from './primitives';
import './software-updates.css';

const releases = 'https://github.com/ZhuchenZhong/NovelCreater/releases';
const errors = {
  invalid: '发布信息不完整，请到 GitHub 查看版本。',
  integrity: '校验未通过，已保留当前版本。请重新检查。',
  network: '未能连接 GitHub，请检查网络后重试。',
  limited: 'GitHub 暂时限制了访问，请稍后再试。',
  missing: '未找到正式版或对应的 Windows 下载包。',
  storage: '请检查程序目录的写入权限和磁盘空间。',
  dependency: '运行组件准备失败，请检查网络后重试。',
};
const busyStates = ['checking', 'downloading', 'verifying', 'preparing'];
const size = (bytes: number = 0) => (bytes / 1024 ** 2).toFixed(1) + ' MB';

function description(status: UpdateStatus) {
  switch (status.state) {
    case 'idle': return status.portable ? 'Windows · x64' : '源码版';
    case 'checking': return '正在检查更新…';
    case 'current': return '已是最新版本';
    case 'available': return '发现新版本 v' + status.latest + ' · ' + size(status.bytes);
    case 'downloading': return '正在下载 v' + status.latest + ' · ' + size(status.received) + ' / ' + size(status.bytes);
    case 'verifying': return '正在校验更新包…';
    case 'preparing': return '正在准备运行组件…';
    case 'ready': return 'v' + status.latest + ' 已准备好';
    case 'failed': return errors[status.error ?? 'network'];
  }
}

export default function SoftwareUpdates({ close }: { close: () => void }) {
  const [status, setStatus] = useState<UpdateStatus>();
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const active = !!status && busyStates.includes(status.state);
  async function sync(action?: 'check' | 'install' | 'cancel') {
    pending.current?.abort();
    const stop = new AbortController();
    pending.current = stop;
    setSending(!!action); setError('');
    try {
      const state = await api<UpdateStatus>('/updates' + (action ? '/' + action : ''), {
        signal: stop.signal,
        ...(action && { method: 'POST', body: action === 'install' ? { version: status?.latest, sha256: status?.sha256 } : {} }),
      });
      if (!stop.signal.aborted) setStatus(state);
    } catch (e) {
      if (!stop.signal.aborted) setError(messageOf(e));
    } finally { if (!stop.signal.aborted) setSending(false); }
  }
  useEffect(() => { void sync(); return () => pending.current?.abort(); }, []);
  useEffect(() => {
    if (!active || sending || error) return;
    const timer = setTimeout(() => void sync(), 600);
    return () => clearTimeout(timer);
  }, [status, sending, error]);

  const downloadable = status?.state === 'available' && status.portable;
  return <Modal title="软件更新" close={close}>
    <section className="software-updates">
      <header><Feather aria-hidden="true" size={22}/><strong>NovelCreater</strong>
        {status && <span>v{status.current}</span>}</header>
      <div role="status" className={error || status?.state === 'failed' ? 'error-text' : ''}>
        {status?.state === 'current' || status?.state === 'ready' ? <Check size={15} aria-hidden="true"/> : null}
        {error || (status ? description(status) : '正在读取版本…')}
      </div>
      {status?.state === 'downloading' && <progress value={status.received} max={status.bytes} aria-label="下载进度"/>}
      {status?.state === 'ready' && <p>在启动窗口按 Enter 退出，重新打开后启用新版。</p>}
      {status?.current === '0.2.0' && <section className="update-changes" aria-label="这一版的变化">
        <p><strong>编辑正文</strong>　选中几句话就能改稿。修改先存进草稿，送审通过后才替换正式稿。</p>
        <p><strong>跨章阅读</strong>　打开“连读”接着往下看。按 Ctrl + Shift + F 搜索全书，点审稿引文回到原句。</p>
        <p><strong>开书与用量</strong>　设计通过后可以先停一停。规划、正文和审稿可以各选模型，共用本批预算。</p>
      </section>}
      <footer>
        <a href={status?.latest ? releases + '/tag/v' + status.latest : releases} target="_blank" rel="noopener noreferrer">
          {status?.state === 'available' && !status.portable ? '到 GitHub 下载' : '更新日志'} <ArrowUpRight size={14}/>
        </a>
        {error ? <button onClick={() => void sync()}>重新读取</button> :
          status?.state === 'ready' ? <button className="primary" onClick={close}>完成</button> :
          active ? <button disabled={sending} onClick={() => void sync('cancel')}>取消</button> :
          <button className="primary" disabled={sending || !status} onClick={() => void sync(downloadable ? 'install' : 'check')}>
            {downloadable ? <Download size={15}/> : <RefreshCw size={14}/>}
            {downloadable ? '下载更新' : status?.state === 'failed' ? '重新检查' : '检查更新'}
          </button>}
      </footer>
    </section>
  </Modal>;
}
