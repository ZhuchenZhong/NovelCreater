import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, RefreshCw } from 'lucide-react';
import type { ReceivedModelSubmission, ReceivedModelSubmissionSummary } from '../../src/submissions/types';
import type { PublicJob } from './types';
import { api, messageOf, projectPath } from './api';
import { number, time } from './labels';
import { billingOperations } from './billing-format';
import { Modal, RawData } from './primitives';
import { downloadAttachment } from './backup-api';
import './received-results.css';

type ResultSummary = Pick<ReceivedModelSubmissionSummary, 'id' | 'requestId' | 'jobId' | 'chapter' | 'operation' | 'contextHash' | 'payloadHash' | 'codePoints' | 'bytes' | 'createdAt' | 'status' | 'toolNames' | 'callCount'>;
interface ResultPage { items: ResultSummary[]; total: number; offset: number; limit: number }
const toolLabels: Record<string, string> = { submit_text: '候选正文', submit_review: '审稿意见', submit_plan: '章节规划', submit_replan: '本章规划修订', submit_design: '开书设计', submit_material_intake: '材料整理', submit_book_intent: '收束判断' };
function resultTarget(row: Pick<ResultSummary, 'operation' | 'chapter'>) {
  return row.operation === 'book-intent' ? '本批发布后' : `第 ${row.chapter} 章`;
}
function textPayload(call: ReceivedModelSubmission['calls'][number]): string | null {
  return call.toolName === 'submit_text' && call.payload !== null && typeof call.payload === 'object' && !Array.isArray(call.payload) && 'text' in call.payload && typeof call.payload.text === 'string' ? call.payload.text : null;
}

export default function ReceivedResults({ projectId, jobs }: { projectId: string; jobs: PublicJob[] }) {
  const [offset, setOffset] = useState(0), [jobId, setJobId] = useState(''), [epoch, setEpoch] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [loaded, setLoaded] = useState<{ key: string; page: ResultPage }>(), [failure, setFailure] = useState<{ key: string; message: string }>();
  const base = `${projectPath(projectId)}/received-results`, query = new URLSearchParams({ offset: String(offset), limit: '20', ...(jobId ? { jobId } : {}) }).toString();
  const key = `${base}?${query}:${epoch}`;
  useEffect(() => {
    const controller = new AbortController();
    void api<ResultPage>(`${base}?${query}`, { signal: controller.signal })
      .then(page => { if (!controller.signal.aborted) { setLoaded({ key, page }); setFailure(undefined); } })
      .catch(error => { if (!controller.signal.aborted) setFailure({ key, message: messageOf(error) }); });
    return () => controller.abort();
  }, [base, query, key]);
  const page = loaded?.key === key ? loaded.page : undefined, error = failure?.key === key ? failure.message : undefined, busy = !page && !error;
  return <section className="received-results" aria-label="已接收结果">
    <div className="section-line"><h2>已接收结果</h2><button disabled={busy} onClick={() => { setOffset(0); setEpoch(value => value + 1); }}><RefreshCw size={14}/>刷新结果</button></div>
    <p className="muted">模型完整返回的创作提交会先保存在这里。任务取消或后续检查未通过时，仍可查看与下载。</p>
    <p className="form-hint">这里是收到内容时的记录，可能已被后续采用，也可能仍未通过检查；保存在这里不表示已经收录为正式章节。旧版本未保存的结果无法补回。</p>
    <label className="received-results-filter">查看任务<select aria-label="已接收结果的任务范围" value={jobId} onChange={event => { setJobId(event.target.value); setOffset(0); }}><option value="">这部小说的全部任务</option>{jobs.map(job => <option key={job.id} value={job.id}>第 {job.startChapter}–{job.startChapter + job.targetChapters - 1} 章 · {job.id.slice(0, 8)}</option>)}</select></label>
    {error ? <p className="error-text" role="alert">{error}</p> : busy ? <p role="status" className="muted">正在读取已接收结果…</p> : page ? <>
      {page.items.length ? <ol className="received-result-list">{page.items.map(row => <li key={row.id} data-received-result={row.id}>
        <div><strong>{resultTarget(row)} · {billingOperations[row.operation]}</strong><small>{time(row.createdAt)} · 提交数据 {number(row.codePoints)} 字符 · {number(row.callCount)} 项提交</small><p>{row.toolNames.map(name => toolLabels[name] ?? name).join('、')}</p></div>
        <button onClick={() => setSelected(row.id)}>查看结果</button>
      </li>)}</ol> : <p className="quiet-empty">{offset ? '这一页没有结果，请回到上一页或刷新。' : '此范围还没有已接收结果。模型完整返回的创作提交保存后会出现在这里。'}</p>}
      <div className="received-result-pagination"><button disabled={offset === 0 || busy} onClick={() => setOffset(value => Math.max(0, value - 20))}><ChevronLeft size={14}/>上一页</button><span>共 {number(page.total)} 条{page.items.length ? ` · 第 ${number(offset + 1)}–${number(offset + page.items.length)} 条` : ''}</span><button disabled={offset + page.items.length >= page.total || !page.items.length || busy} onClick={() => setOffset(value => value + 20)}>下一页<ChevronRight size={14}/></button></div>
    </> : null}
    {selected ? <ReceivedResultDetail key={`${base}:${selected}`} base={base} id={selected} close={() => setSelected(undefined)}/> : null}
  </section>;
}

function ReceivedResultDetail({ base, id, close }: { base: string; id: string; close: () => void }) {
  const [receipt, setReceipt] = useState<ReceivedModelSubmission>(), [error, setError] = useState(''), [downloadError, setDownloadError] = useState('');
  const [epoch, setEpoch] = useState(0), [downloading, setDownloading] = useState<'json' | 'txt'>();
  const downloadAbort = useRef<AbortController | undefined>(undefined);
  const path = `${base}/${encodeURIComponent(id)}`;
  useEffect(() => {
    const controller = new AbortController(); setError('');
    void api<{ receipt: ReceivedModelSubmission }>(path, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setReceipt(value.receipt); })
      .catch(reason => { if (!controller.signal.aborted) setError(messageOf(reason)); });
    return () => controller.abort();
  }, [path, epoch]);
  useEffect(() => () => downloadAbort.current?.abort(), []);
  async function download(format: 'json' | 'txt') {
    const controller = new AbortController(); downloadAbort.current = controller; setDownloading(format); setDownloadError('');
    try { await downloadAttachment(`${path}/export?format=${format}`, `已接收结果.${format}`, controller.signal); }
    catch (reason) { if (!controller.signal.aborted) setDownloadError(messageOf(reason)); }
    finally { if (!controller.signal.aborted) setDownloading(undefined); }
  }
  const singleText = receipt?.calls.length === 1 && textPayload(receipt.calls[0]!) !== null;
  return <Modal variant="backup" title="查看已接收结果" close={close}><section className="received-result-detail" aria-label="已接收结果详情">
    <p className="notice">这是模型当时提交的原始内容，尚不代表已通过校验或正式发布。继续写作、采用正文与变更设定仍按原任务流程进行。</p>
    {error ? <><p className="error-text" role="alert">{error}</p><button onClick={() => setEpoch(value => value + 1)}>重新读取</button></> : receipt ? <>
      <h3>{resultTarget(receipt)} · {billingOperations[receipt.operation]}</h3><p className="muted">{time(receipt.createdAt)} · 提交数据 {number(receipt.codePoints)} 字符 / {number(receipt.bytes)} 字节</p>
      <div className="received-result-actions"><button disabled={!!downloading} onClick={() => void download('json')}><Download size={15}/>{downloading === 'json' ? '正在下载…' : '下载完整 JSON'}</button>{singleText ? <button disabled={!!downloading} onClick={() => void download('txt')}><Download size={15}/>{downloading === 'txt' ? '正在下载…' : '下载候选正文 TXT'}</button> : null}</div>
      {downloadError ? <p className="error-text" role="alert">{downloadError}</p> : null}
      {receipt.calls.map((call, index) => <article key={`${call.toolCallId}:${index}`} className="received-result-call"><h4>{toolLabels[call.toolName] ?? call.toolName}{receipt.calls.length > 1 ? ` · ${index + 1}` : ''}</h4>{textPayload(call) !== null ? <div className="received-result-prose" aria-label="已接收候选正文">{textPayload(call)}</div> : <pre className="received-result-json" aria-label="已接收结构化内容">{JSON.stringify(call.payload, null, 2)}</pre>}</article>)}
      <details className="received-result-identifiers"><summary>来源与当时依据</summary><dl><div><dt>写作任务</dt><dd>{receipt.jobId}</dd></div><div><dt>模型请求</dt><dd>{receipt.requestId}</dd></div><div><dt>内容摘要编号</dt><dd>{receipt.payloadHash}</dd></div></dl><RawData value={receipt.binding} label="查看当时任务依据"/></details>
    </> : <p role="status" className="muted">正在读取结果内容…</p>}
  </section></Modal>;
}
