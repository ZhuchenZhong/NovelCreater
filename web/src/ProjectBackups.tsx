import { useEffect, useRef, useState } from 'react';
import { Modal } from './primitives';
import { FilePicker } from './FilePicker';
import { Archive, Download, RotateCcw, Upload } from 'lucide-react';
import type { BackupPreview, ProjectRestoration, RestorePoint, RestoreResult } from '../../src/backup/types';
import { MAX_BACKUP_BYTES } from '../../src/backup/types';
import type { Project, ProjectDetail } from './types';
import { api, messageOf, projectPath } from './api';
import { downloadBackup, inspectBackup } from './backup-api';
import { number, time } from './labels';
import { PersonalFiles } from './PersonalFiles';


interface Inspection { inspectionId: string; preview: BackupPreview }
export function BackupImport({ projects, close, restored }: { projects: Project[]; close: () => void; restored: (result: RestoreResult) => void }) {
  const [file, setFile] = useState<File>(); const [inspection, setInspection] = useState<Inspection>();
  const [mode, setMode] = useState<'import' | 'replace' | ''>(''); const [checking, setChecking] = useState(false), [saving, setSaving] = useState(false), [error, setError] = useState('');
  const alive = useRef(true), generation = useRef(0), pending = useRef<AbortController | null>(null), held = useRef<string | undefined>(undefined);
  function release(id = held.current) { if (held.current === id) held.current = undefined; if (id) void api(`/backups/inspections/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined); }
  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; pending.current?.abort(); release(); }; }, []);
  async function inspect(next: File) {
    pending.current?.abort(); release(); const current = ++generation.current, abort = new AbortController(), inspectionId = crypto.randomUUID(); pending.current = abort; held.current = inspectionId;
    setFile(next); setInspection(undefined); setMode(''); setChecking(true); setError('');
    try {
      if (next.size > MAX_BACKUP_BYTES) throw new Error('备份超过 256 MiB 的导入上限。请选择较小的完整备份。');
      const result = await inspectBackup<Inspection>(next, abort.signal, inspectionId);
      if (!alive.current || current !== generation.current) { release(inspectionId); return; }
      if (result.inspectionId !== inspectionId) throw new Error('备份检查编号不一致，请重新检查。');
      setInspection(result); setMode(result.preview.target ? '' : 'import');
    } catch (err) { release(inspectionId); if (alive.current && current === generation.current && !abort.signal.aborted) setError(err instanceof Error ? err.message : messageOf(err)); }
    finally { if (alive.current && current === generation.current) setChecking(false); }
  }
  async function submit() {
    if (!inspection || !mode) return; setSaving(true); setError('');
    try { const result = await api<RestoreResult>('/backups/import', { method: 'POST', body: { inspectionId: inspection.inspectionId, mode } }); held.current = undefined; if (alive.current) restored(result); }
    catch (err) { release(inspection.inspectionId); if (alive.current) { setInspection(undefined); setMode(''); setError(`${messageOf(err)} 请重新检查备份后再继续。`); } } finally { if (alive.current) setSaving(false); }
  }
  const preview = inspection?.preview;
  const existing = projects.find(project => project.id === preview?.project.id);
  return <Modal variant="backup" title="导入小说备份" close={close} locked={saving}>
    <p className="muted">恢复正文、历史版本、设定、规划与任务记录。草稿、书签和批注可在恢复后单独导入。模型账号和凭据留在原机。</p>
    <FilePicker label="选择小说备份" hint="压缩备份或 JSON · 上限 256 MiB"
      accept=".novelbackup,.novelbackup.json,.json,.gz,application/json,application/gzip" disabled={saving}
      selection={file ? file.name + ' · ' + number(file.size) + ' 字节' : undefined}
      choose={next => void inspect(next)}/>
    {checking ? <div role="status" className="backup-checking"><p>正在上传并检查完整性…</p><button onClick={() => { pending.current?.abort(); generation.current++; release(); setChecking(false); setError('已取消检查，小说库没有改变。'); }}>取消检查</button></div> : null}
    {preview ? <section aria-label="备份预览" className="backup-preview"><h3>{preview.project.title}</h3><p className="muted">备份时间 {time(preview.createdAt)}</p><p className="muted">{preview.format === 'novelcreater-project-v1' ? '早期 JSON 备份' : '压缩备份'} · 文件 {number(preview.bytes)} 字节{preview.logicalBytes !== undefined ? ` · 展开校验 ${number(preview.logicalBytes)} 字节` : ''}</p><dl className="backup-stats"><div><dt>正式章节</dt><dd>{number(preview.project.chapters)}</dd></div><div><dt>正文候选</dt><dd>{number(preview.counts.candidates)}</dd></div><div><dt>任务</dt><dd>{number(preview.counts.jobs)}</dd></div><div><dt>审稿报告</dt><dd>{number(preview.counts.reports)}</dd></div><div><dt>规划版本</dt><dd>{number(preview.counts.plans)}</dd></div><div><dt>资料读取</dt><dd>{number(preview.counts.extensionCalls)}</dd></div></dl><p className="form-hint">结构与关联检查已通过。未完成任务导入后保持暂停；全局方法与资料连接不会被覆盖。</p>
      {preview.warnings.length ? <ul className="backup-warnings">{preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul> : null}
      {preview.target ? <div className="backup-replace"><p>{existing ? `本机现有《${existing.title}》，${existing.acceptedChapterCount} 章正式稿件。` : '本机已有这部小说。'}这份备份含 {preview.project.chapters} 章。替换前会保留当前完整版本，可在“备份与归档”中撤回。</p><label className="extension-checkbox"><input type="checkbox" disabled={saving} checked={mode === 'replace'} onChange={event => setMode(event.target.checked ? 'replace' : '')}/>替换本机同一部小说，并保留撤回副本</label><p className="form-hint">若小说仍在写作，请先暂停并等待停止，再重新检查备份。</p></div> : <p className="notice">将作为一部小说加入本机小说库。</p>}
      <details><summary>校验信息</summary><p className="backup-identifier">备份 {preview.backupId}</p><p className="backup-identifier">小说 {preview.project.id}</p><p>正史版本 {preview.project.canonRevision}</p></details></section> : null}
    {error ? <p role="alert" className="error-text">{error}</p> : null}<div className="modal-actions">{file && !checking ? <button disabled={saving} onClick={() => void inspect(file)}>重新检查备份</button> : null}<button disabled={saving} onClick={close}>取消</button><button className="primary" disabled={!inspection || !mode || checking || saving} onClick={() => void submit()}>{saving ? '正在恢复…' : mode === 'replace' ? '替换并保留撤回副本' : '导入小说'}</button></div>
  </Modal>;
}

interface PointList { points: RestorePoint[]; restoration: ProjectRestoration }
export function ProjectBackups({ detail, close, restored, changed }: { detail: ProjectDetail; close: () => void; restored: (result: RestoreResult) => void; changed: (projectId: string) => void }) {
  const [data, setData] = useState<PointList>(); const [epoch, setEpoch] = useState(0), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [busy, setBusy] = useState<'export' | 'restore' | 'archive' | 'personal' | ''>(''), [selected, setSelected] = useState<string>();
  const exportAbort = useRef<AbortController | null>(null);
  const alive = useRef(true), base = projectPath(detail.project.id), archived = detail.archive?.archived ?? detail.project.archive?.archived ?? false;
  useEffect(() => { alive.current = true; return () => { alive.current = false; exportAbort.current?.abort(); }; }, []);
  useEffect(() => { const abort = new AbortController(); setData(undefined); void api<PointList>(`${base}/restore-points`, { signal: abort.signal }).then(value => { if (!abort.signal.aborted) setData(value); }).catch(err => { if (!abort.signal.aborted) setError(messageOf(err)); }); return () => abort.abort(); }, [base, epoch]);
  async function exportFile() { const abort = new AbortController(); exportAbort.current = abort; setBusy('export'); setError(''); setNotice(''); try { await downloadBackup(detail.project.id, abort.signal); if (alive.current) setNotice('已准备下载完整备份。'); } catch (err) { if (alive.current) { if (abort.signal.aborted) setNotice('已取消准备备份。'); else setError(messageOf(err)); } } finally { if (exportAbort.current === abort) exportAbort.current = null; if (alive.current) setBusy(''); } }
  async function restore(pointId: string) {
    if (!data) return; setBusy('restore'); setError('');
    try { const result = await api<RestoreResult>(`${base}/restore-points/${encodeURIComponent(pointId)}/restore`, { method: 'POST', body: { expectedProjectFingerprint: data.restoration.fingerprint } }); if (alive.current) restored(result); }
    catch (err) { if (alive.current) setError(messageOf(err)); } finally { if (alive.current) setBusy(''); }
  }
  async function archive() { setBusy('archive'); setError(''); try { await api(`${base}/archive`, { method: 'POST', body: { archived: !archived } }); if (alive.current) changed(detail.project.id); } catch (err) { if (alive.current) setError(messageOf(err)); } finally { if (alive.current) setBusy(''); } }
  return <Modal variant="backup" title="备份与归档" close={close} locked={busy === 'restore' || busy === 'archive' || busy === 'personal'}><h3>{detail.project.title}</h3><section className="backup-section"><h3>完整备份</h3><p className="muted">保留正文、版本关系、设定、规划、规则与任务记录。账号凭据和资料工具执行权限不随备份迁移。</p><p className="form-hint">包含正文和任务里的原文片段。草稿、书签和批注请另存一份。</p><button disabled={!!busy} onClick={() => void exportFile()}><Download size={15}/>{busy === 'export' ? '正在准备备份…' : '下载完整备份'}</button>{busy === 'export' ? <button onClick={() => exportAbort.current?.abort()}>取消准备备份</button> : null}</section>
    <PersonalFiles detail={detail} archived={archived} busy={!!busy} lock={value => setBusy(value ? 'personal' : '')}
      imported={() => changed(detail.project.id)}/>
    <section className="backup-section"><div className="section-line"><h3>可撤回的版本</h3><button disabled={!!busy} onClick={() => { setError(''); setSelected(undefined); setEpoch(value => value + 1); }}>刷新版本</button></div><p className="form-hint">替换前会自动保留旧版。恢复旧版时也会保留当前版本；已有任务不会自动继续。</p>{!data ? <p className="muted">正在读取…</p> : !data.points.length ? <p className="quiet-empty">还没有替换前保留的版本。</p> : <div className="restore-points">{data.points.map(point => <article key={point.id} data-restore-point={point.id}><div><strong>{point.title}</strong><small>{time(point.createdAt)} · {point.chapters} 章 · {number(point.bytes)} 字节</small></div><button disabled={!!busy} onClick={() => setSelected(point.id)}>选择此版本</button>{selected === point.id ? <div className="backup-replace"><p>恢复这份完整小说，并为当前内容保留另一个可撤回版本。若仍在写作，请先暂停。</p><button disabled={!!busy} onClick={() => setSelected(undefined)}>保留当前内容</button><button className="primary" disabled={!!busy} onClick={() => void restore(point.id)}><RotateCcw size={14}/>{busy === 'restore' ? '正在恢复…' : '恢复此版本并保留当前内容'}</button></div> : null}</article>)}</div>}</section>
    <section className="backup-section"><h3>{archived ? '已归档' : '归档小说'}</h3><p className="muted">{archived ? '稿件和历史仍可阅读。取消归档后可重新安排写作，任务不会自动继续。' : '归档会暂停后台写作，并将小说移到“已归档”。稿件和历史都会保留，随时可以取消归档。'}</p><button disabled={!!busy} onClick={() => void archive()}><Archive size={15}/>{busy === 'archive' ? '正在更新…' : archived ? '取消归档' : '暂停并归档'}</button></section>
    {notice ? <p role="status" className="notice">{notice}</p> : null}{error ? <p role="alert" className="error-text">{error}</p> : null}
  </Modal>;
}

export function ImportBackupButton({ open }: { open: () => void }) { return <button className="backup-import-link" onClick={open}><Upload size={15}/>导入备份</button>; }
