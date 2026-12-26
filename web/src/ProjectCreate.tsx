import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, messageOf } from './api';
import type { Project } from './types';
import { FolderOpen, PenLine } from 'lucide-react';
import { ChoiceStrip } from './StudioControls';
import { Modal } from './primitives';

const startingPoints = [
  { id: 'brief', label: '写下构思', icon: PenLine },
  { id: 'materials', label: '从材料开始', icon: FolderOpen },
] as const;

export const materialBrief = '根据我稍后添加的创作材料提出故事方向、人物世界与全书结构；保留未定事项，按材料用途区分明确要求、想法和参考。';

export function ProjectCreate({ close, created }: { close: () => void; created: (project: Project, fromMaterials: boolean) => void }) {
  const titleField = useRef<HTMLInputElement>(null);
  const [fromMaterials, setFromMaterials] = useState(false);
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy) return;
    const data = new FormData(event.currentTarget); setBusy(true); setError('');
    try { const { project } = await api<{ project: Project }>('/projects', { method: 'POST', body: { title: String(data.get('title')).trim(), brief: fromMaterials ? materialBrief : String(data.get('brief')).trim(), genres: String(data.get('genres')).split(/[,，、]/).map(value => value.trim()).filter(Boolean) } }); created(project, fromMaterials); }
    catch (err) { setError(messageOf(err)); } finally { setBusy(false); }
  }
  return <Modal title="新建小说" initialFocus={titleField} locked={busy} close={close}>
    <form onSubmit={submit} className="stack-form new-book-form">
      <fieldset disabled={busy}>
        <ChoiceStrip label="创作起点" className="start-choice" choices={startingPoints}
          value={fromMaterials ? 'materials' : 'brief'} onChoose={id => setFromMaterials(id === 'materials')}/>
        <label>小说名称<input ref={titleField} name="title" required maxLength={200}/></label>
        <label>题材<input name="genres" required maxLength={300} placeholder="悬疑、历史、科幻…"/></label>
        <label hidden={fromMaterials}>创作简述<textarea name="brief" disabled={fromMaterials} required={!fromMaterials} rows={5} maxLength={20000}
          placeholder="写下一段情节、一个人物，或故事的开头…"/></label>
        {fromMaterials ? <p className="materials-next" role="status">建好后，直接添加笔记、文档或参考图。</p> : null}
      </fieldset>
      {error ? <p role="alert" className="error-text">{error}</p> : null}
      <div className="form-actions">
        <button type="button" onClick={close} disabled={busy}>取消</button>
        <button className="primary" disabled={busy}>{busy ? '正在创建…' : '创建小说'}</button>
      </div>
    </form>
  </Modal>;
}
