import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import type { PersonalPreview } from '../../src/app/desk-transfer';
import type { ProjectDetail } from './types';
import { api, messageOf } from './api';
import { deskUrl, downloadText, flushCopies } from './author-desk';
import { FilePicker } from './FilePicker';
import { time } from './labels';
import './personal-files.css';

type Group = { generation: number; drafts: number; marks: number; modified: number };
type Archive = { generation: number; copies: Group[] };
type Inspection = { file: unknown; preview: PersonalPreview; filename: string };

export function PersonalFiles({ detail, archived, busy, lock, imported }: {
  detail: ProjectDetail; archived: boolean; busy: boolean; lock: (active: boolean) => void; imported: () => void;
}) {
  const id = detail.project.id, base = deskUrl(id), generation = detail.restoration?.generation ?? 0;
  const [data, show] = useState<Group[]>();
  const [warning, warn] = useState('');
  const [error, fail] = useState('');
  const [selected, choose] = useState<Inspection | null>(null);
  useEffect(() => {
    const request = new AbortController(), signal = request.signal;
    void (async () => {
      const saved = await flushCopies(id);
      const archive = await api<Archive>(base + '/collections', { signal });
      if (signal.aborted) return;
      if (archive.generation !== generation) { fail('作品刚刚恢复过，请重新打开。'); return; }
      if (!saved) warn('有草稿尚未存入书库。请先回编辑器下载未保存的文字。');
      show(archive.copies);
    })().catch(reason => { if (!signal.aborted) fail(messageOf(reason)); });
    return () => request.abort();
  }, [id, base, generation]);
  async function download(group: Group) {
    fail(''); lock(true);
    try {
      const result = await api(base + '/download', { method: 'POST', body: { generation: group.generation } });
      const name = detail.project.title.slice(0, 48) + '-草稿与标记-' + group.generation + '.noveldesk';
      downloadText(name, JSON.stringify(result), true);
    } catch (reason) { fail(messageOf(reason)); } finally { lock(false); }
  }
  async function inspect(next: File) {
    choose(null); fail('');
    if (next.size > 32 * 1024 * 1024) { fail('请选择不超过 32 MiB 的草稿与标记文件。'); return; }
    lock(true);
    try {
      let file: unknown;
      try { file = JSON.parse(await next.text()); }
      catch { fail('无法读取这个文件。请选择下载的草稿与标记 JSON。'); return; }
      const preview = await api<PersonalPreview>(base + '/import', { method: 'POST', body: { generation, file, approval: null } });
      choose({ file, preview, filename: next.name });
    } catch (reason) { fail(messageOf(reason)); } finally { lock(false); }
  }
  async function apply() {
    if (!selected) return;
    lock(true); fail('');
    try {
      await api(base + '/import', { method: 'POST', body: { generation, file: selected.file, approval: selected.preview.approval } });
      imported();
    } catch (reason) { fail(messageOf(reason)); choose(null); } finally { lock(false); }
  }
  const current = data?.find(group => group.generation === generation);
  const earlier = data?.filter(group => group.generation < generation) ?? [];
  const preview = selected?.preview;
  return <section className="backup-section personal-files">
    <div className="section-line"><h3>草稿与标记</h3>
      {current && <button disabled={busy} onClick={() => void download(current)}><Download size={15}/>下载草稿与标记</button>}
    </div>
    {warning && <p className="warning">{warning}</p>}
    {data && <p className="muted">{current ? current.drafts + ' 份草稿，' + current.marks + ' 条书签和批注' : '还没有保存的草稿或标记'}</p>}
    {earlier.length > 0 && <details><summary>恢复作品前留下的草稿与标记</summary>
      {earlier.map(group => <div className="section-line" key={group.generation}>
        <small>{time(group.modified)} · {group.drafts} 份草稿，{group.marks} 条标记</small>
        <button disabled={busy} onClick={() => void download(group)}>下载旧副本</button>
      </div>)}
    </details>}
    {!archived && <details><summary>导入草稿与标记</summary>
      <FilePicker label="选择草稿与标记" hint="本书的 .noveldesk.json 文件 · 上限 32 MiB"
        accept=".json,application/json" disabled={busy || !!warning || !data} selection={selected?.filename} choose={file => void inspect(file)}/>
      {preview && <div className="personal-preview">
        <p>可补入 {preview.drafts} 份草稿和 {preview.marks} 条标记。</p>
        {!!preview.existing && <p>书库中已有 {preview.existing} 项相同内容。</p>}
        {!!preview.conflicts && <p>有 {preview.conflicts} 份草稿内容不同，保留本机版本。</p>}
        {!!preview.missing && <p>{preview.missing} 项找不到对应的稿件版本，将跳过。</p>}
        <button disabled={busy || !preview.drafts && !preview.marks} className="primary" onClick={() => void apply()}>确认导入草稿与标记</button>
      </div>}
    </details>}
    {error && <p role="alert" className="error-text">{error}</p>}
  </section>;
}
