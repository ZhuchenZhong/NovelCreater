import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import type { ManuscriptSource, ManuscriptSourceSummary } from '../../src/manuscript/types';
import type { JobDetail } from './types';
import { api, messageOf } from './api';
import { downloadAttachment } from './backup-api';
import { manuscriptPath } from './manuscript-api';
import type { TextPage } from './manuscript-api';
import { Empty } from './primitives';
import { number, time } from './labels';

type SourceDetails = Omit<ManuscriptSource, 'text'>;
const PAGE = 12_000;
export function ManuscriptSources({ projectId, jobDetail, readOnly, openImport }: { projectId: string; jobDetail: JobDetail | null; readOnly: boolean; openImport: () => void }) {
  const [sources, setSources] = useState<ManuscriptSourceSummary[]>(), [selected, setSelected] = useState(''), [source, setSource] = useState<SourceDetails>();
  const [sectionIndex, setSectionIndex] = useState(0), [offset, setOffset] = useState(0), [page, setPage] = useState<TextPage>(), [error, setError] = useState(''), [downloading, setDownloading] = useState(false);
  const base = manuscriptPath(projectId), section = source?.sections[sectionIndex];
  useEffect(() => { const abort = new AbortController(); void api<{ sources: ManuscriptSourceSummary[] }>(base, { signal: abort.signal }).then(result => { if (!abort.signal.aborted) { setSources(result.sources); setSelected(current => result.sources.some(item => item.id === current) ? current : result.sources[0]?.id ?? ''); } }).catch(err => { if (!abort.signal.aborted) setError(messageOf(err)); }); return () => abort.abort(); }, [base]);
  useEffect(() => { setSource(undefined); setPage(undefined); setSectionIndex(0); if (!selected) return; const abort = new AbortController(); void api<{ source: SourceDetails }>(`${base}/${encodeURIComponent(selected)}`, { signal: abort.signal }).then(result => { if (!abort.signal.aborted) { setSource(result.source); setOffset(result.source.sections[0]?.start ?? 0); setError(''); } }).catch(err => { if (!abort.signal.aborted) setError(messageOf(err)); }); return () => abort.abort(); }, [base, selected]);
  useEffect(() => {
    setPage(undefined); if (!section || !source) return; const abort = new AbortController(), start = Math.max(section.start, Math.min(offset, section.end));
    void api<TextPage>(`${base}/${encodeURIComponent(source.id)}/text?offset=${start}&limit=${Math.max(1, Math.min(PAGE, section.end - start))}`, { signal: abort.signal }).then(result => { if (!abort.signal.aborted) setPage(result); }).catch(err => { if (!abort.signal.aborted) setError(messageOf(err)); }); return () => abort.abort();
  }, [base, source?.id, section?.start, section?.end, offset]);
  async function download() { if (!source) return; setDownloading(true); setError(''); try { await downloadAttachment(`${base}/${encodeURIComponent(source.id)}/original`, source.filename); } catch (err) { setError(messageOf(err)); } finally { setDownloading(false); } }
  const associated = jobDetail?.import?.sourceId === selected ? jobDetail.job : null;
  return <section className="page-padding manuscript-sources"><div className="section-line"><div><h2>来源稿</h2><p className="muted">原始文件与拆章方案会保留。来源文字尚不等于正式稿，也不自动成为正史。</p></div><button disabled={readOnly} onClick={openImport}>导入稿件</button></div>
    {sources === undefined ? <p role="status">正在读取来源稿…</p> : !sources.length ? <Empty title="还没有来源稿">可导入已有的 TXT 或 Markdown 小说，再安排 Agent 逐章审查。</Empty> : <><label className="source-select">查看来源<select aria-label="查看来源稿" value={selected} onChange={event => setSelected(event.target.value)}>{sources.map(item => <option key={item.id} value={item.id}>{item.filename} · {item.chapterCount} 章 · {time(item.createdAt)}</option>)}</select></label>{source ? <><div className="source-metadata"><p>{source.encoding.toUpperCase()} · {number(source.rawBytes)} 原始字节 · {number(source.codePoints)} 字符 · {number(source.hanCharacters)} 汉字</p><button disabled={downloading} onClick={() => void download()}><Download size={15}/>{downloading ? '正在下载…' : '下载原始文件'}</button></div>{associated ? <p className="notice">本次审查已接受 {associated.completedChapters}/{associated.targetChapters} 章。{associated.status === 'completed' ? '本批来源审查完成。' : '任务状态和审稿意见可在“任务”中查看。'}</p> : <p className="form-hint">这里始终展示导入时的原文；修订后的正式内容请到“稿件”中阅读。</p>}<details className="source-hashes"><summary>来源完整性信息</summary><p>原始文件 SHA-256：{source.rawHash}</p><p>统一换行后的文本 SHA-256：{source.textHash}</p><p>拆章方案 SHA-256：{source.splitHash}</p></details><label className="source-select">来源章节<select aria-label="查看来源章节" value={sectionIndex} onChange={event => { const next = Number(event.target.value); setSectionIndex(next); setOffset(source.sections[next]!.start); }}>{source.sections.map((item, index) => <option key={`${item.start}:${index}`} value={index}>{index + 1}. {item.title} · {number(item.end - item.start)} 字符</option>)}</select></label>{section ? <><article className="source-reading"><h3>{section.title}</h3>{page ? <div className="prose">{page.text}</div> : <p role="status">正在读取原文…</p>}</article><div className="source-pages"><button disabled={offset <= section.start} onClick={() => setOffset(Math.max(section.start, offset - PAGE))}>上一段原文</button><small>第 {number(Math.max(0, offset - section.start) + 1)}–{number(Math.min(section.end, offset + PAGE) - section.start)} 字符</small><button disabled={offset + PAGE >= section.end} onClick={() => setOffset(offset + PAGE)}>下一段原文</button></div></> : null}</> : <p role="status">正在读取拆章方案…</p>}</>}{error ? <p className="error-text" role="alert">{error}</p> : null}
  </section>;
}
