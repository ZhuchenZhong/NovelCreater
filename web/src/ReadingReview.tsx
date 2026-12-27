import { useEffect, useRef, useState } from 'react';
import { BookOpen, Download, FileText, Upload } from 'lucide-react';
import type { ProjectDetail } from './types';
import { api, messageOf } from './api';
import { downloadAttachment } from './backup-api';
import { number, time } from './labels';
import { FilePicker } from './FilePicker';
import { Modal } from './primitives';
import { collectReadingReviews, createReadingPackage, downloadReadingSummary, openReadingPackage, readingTicketPath,
  readReviewFiles, releaseReadingPackage, validateReviewFiles } from './reading-api';
import type { ReadingPackageSummary, ReadingSummary } from './reading-api';
import './reading-review.css';

type PendingOperation = 'create' | 'open' | 'moderator' | 'reader' | 'reviews' | '';
const sourceLabels = { append: '续写任务', revision: '修订任务', import: '导入任务' };
const preferenceLabels: Record<string, string> = { first: '偏好首稿', final: '偏好接受稿', tie: '两稿相当', neither: '两稿都不理想', unassessable: '无法判断', identical: '正文相同' };
const originalPreferences = { A: '版本 A', B: '版本 B', tie: '两稿相当', neither: '两稿都不理想', unassessable: '无法判断' };

/** Key this temporary workspace by projectId. Nothing here persists across a reload. */
export function ReadingReview({ projectId, chapters, close }: { projectId: string; chapters: ProjectDetail['chapters']; close: () => void }) {
  const [chapterNumber, setChapterNumber] = useState(() => chapters.at(-1)?.chapter ?? 1);
  const [contextChapters, setContextChapters] = useState(1);
  const [heldPackage, setHeldPackage] = useState<ReadingPackageSummary>();
  const [reviewFiles, setReviewFiles] = useState<File[]>([]), [summary, setSummary] = useState<ReadingSummary>();
  const [busy, setBusy] = useState<PendingOperation>(''), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const alive = useRef(true), generation = useRef(0), pending = useRef<AbortController | null>(null);
  const held = useRef<{ projectId: string; ticketId: string } | null>(null);
  const selected = chapters.find(chapter => chapter.chapter === chapterNumber) ?? chapters.at(-1);
  const locked = busy !== '';

  function release() {
    const previous = held.current; held.current = null;
    if (previous) releaseReadingPackage(previous.projectId, previous.ticketId);
  }
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; generation.current++; pending.current?.abort(); release(); };
  }, [projectId]);
  function start(operation: PendingOperation) {
    pending.current?.abort(); const id = ++generation.current, abort = new AbortController(); pending.current = abort;
    setBusy(operation); setError(''); setNotice('');
    return { id, abort, current: () => alive.current && id === generation.current && !abort.signal.aborted };
  }
  function finish(id: number) { if (alive.current && id === generation.current) { pending.current = null; setBusy(''); } }
  function cancel() {
    generation.current++; pending.current?.abort(); pending.current = null; setBusy('');
    setNotice('已取消本次操作。尚未下载保留的资料仍只在当前页面使用。');
  }
  function reset() {
    generation.current++; pending.current?.abort(); pending.current = null; release();
    setHeldPackage(undefined); setReviewFiles([]); setSummary(undefined); setBusy(''); setError(''); setNotice('');
  }
  function acceptPackage(result: ReadingPackageSummary, current: () => boolean, originProjectId: string) {
    if (!current()) { releaseReadingPackage(originProjectId, result.ticketId); return false; }
    release(); held.current = { projectId: originProjectId, ticketId: result.ticketId };
    setHeldPackage(result); setReviewFiles([]); setSummary(undefined); return true;
  }
  async function create() {
    if (!selected) return;
    const task = start('create'), originProjectId = projectId;
    try {
      const result = await createReadingPackage(originProjectId, { chapter: selected.chapter, contextChapters, expectedCandidateId: selected.candidateId }, task.abort.signal);
      if (acceptPackage(result.package, task.current, originProjectId)) setNotice('阅读包已在本次页面中准备好。请先下载主持记录，并自行确认文件已保存，再分发读者页面。');
    } catch (err) { if (task.current()) setError(messageOf(err)); }
    finally { finish(task.id); }
  }
  async function open(file: File) {
    const task = start('open'), originProjectId = projectId;
    try {
      const result = await openReadingPackage(originProjectId, file, task.abort.signal);
      if (acceptPackage(result.package, task.current, originProjectId)) setNotice('已从主持记录重新打开阅读包。可以分发读者页面或收集该包的评审意见。');
    } catch (err) { if (task.current()) setError(messageOf(err)); }
    finally { finish(task.id); }
  }
  async function download(kind: 'moderator' | 'reader') {
    if (!heldPackage) return;
    const task = start(kind), selectedPackage = heldPackage;
    try {
      await downloadAttachment(`${readingTicketPath(projectId, selectedPackage.ticketId)}/${kind}`,
        kind === 'moderator' ? `reading-moderator-${selectedPackage.packageId}.json` : `reading-${selectedPackage.chapter}.html`, task.abort.signal);
      if (task.current()) setNotice(kind === 'moderator'
        ? '已交给浏览器下载主持记录。请自行确认文件已保存；关闭窗口不会代为保留。'
        : '已交给浏览器下载读者页面。只分发这份 HTML，同一本书的每位读者只读一个章节包。');
    } catch (err) { if (task.current()) setError(messageOf(err)); }
    finally { finish(task.id); }
  }
  function chooseReviews(files: File[]) {
    setSummary(undefined); setError(''); setNotice('');
    try { validateReviewFiles(files); setReviewFiles(files); }
    catch (err) { setReviewFiles([]); setError(messageOf(err)); }
  }
  async function summarize() {
    if (!heldPackage || !reviewFiles.length) return;
    const task = start('reviews'), selectedPackage = heldPackage; setSummary(undefined);
    try {
      const reviews = await readReviewFiles(reviewFiles, task.abort.signal);
      const result = await collectReadingReviews(projectId, selectedPackage.ticketId, reviews, task.abort.signal);
      if (task.current()) { setSummary(result.summary); setNotice('已核对评审所属阅读包与原文引用。结果仅在当前页面，请下载汇总自行保留。'); }
    } catch (err) { if (task.current()) setError(messageOf(err)); }
    finally { finish(task.id); }
  }

  return <Modal title="独立阅读评审" close={close}><div className="reading-review" aria-label="独立阅读评审工作区">
    <p className="reading-review-intro">把同一任务的首稿与接受稿交给读者独立比较，保留具体感受和原文依据。这里不会调用模型或自动判定文学质量。</p>
    <p className="reading-review-retention">本页资料临时保留。下载后请确认文件已保存；关闭或刷新后，需要重新打开主持记录，并重新上传评审文件。</p>
    {!heldPackage ? <div className="reading-review-entry">
      <section className="reading-review-section" aria-labelledby="reading-create-title"><div className="reading-review-section-title"><BookOpen size={18}/><h3 id="reading-create-title">从正式章节准备</h3></div>
        <div className="reading-review-fields"><label>阅读章节<select aria-label="阅读章节" value={selected?.chapter ?? ''} disabled={locked || !chapters.length} onChange={event => setChapterNumber(Number(event.target.value))}>
          {!chapters.length ? <option value="">尚无正式章节</option> : chapters.map(chapter => <option key={chapter.candidateId} value={chapter.chapter}>第 {chapter.chapter} 章 · {number(chapter.characters)} 字符</option>)}
        </select></label><label>附带前文<select aria-label="附带前文" value={contextChapters} disabled={locked} onChange={event => setContextChapters(Number(event.target.value))}>
          <option value={0}>不附前文</option><option value={1}>最多前 1 章</option><option value={2}>最多前 2 章</option><option value={3}>最多前 3 章</option>
        </select></label></div><p className="form-hint">前文来自这份稿件写作时的版本。一次只准备一章；所选正式稿的对照不包含未完成或被阻塞的稿件。</p>
        <button className="primary" disabled={locked || !selected} onClick={() => void create()}>{busy === 'create' ? '正在准备阅读包…' : '创建阅读包'}</button>
      </section>
      <section className="reading-review-section reading-review-reopen" aria-labelledby="reading-open-title"><div className="reading-review-section-title"><Upload size={18}/><h3 id="reading-open-title">重新打开已有阅读包</h3></div>
        <p className="muted">选择你保留的主持记录 JSON，继续收集同一包的评审。主持记录包含稿件对应关系，请留给自己。</p>
        <FilePicker label="选择主持记录" hint="JSON · 上限 64 MiB" accept=".json,application/json"
          disabled={locked} choose={file => void open(file)}/>
        <p className="form-hint">读者 HTML 或评审意见不能代替主持记录。</p>
      </section>
    </div> : <>
      <section className="reading-review-package" aria-label="当前阅读包"><div className="reading-review-package-heading"><div><span className="reading-review-eyebrow">当前阅读包</span><h3>第 {heldPackage.chapter} 章</h3></div><button disabled={locked} onClick={reset}>重新选择</button></div>
        <p className="muted">{sourceLabels[heldPackage.sourceKind]} · 首次候选与接受稿 · {heldPackage.finalAttempt - heldPackage.firstAttempt} 次返修 · 附带 {heldPackage.contextChapters} 章前文</p>
        {heldPackage.historical ? <p className="reading-review-note">这份主持记录对应历史正式稿，当前小说内容已有更新。评审仍针对包内原稿。</p> : null}
        {heldPackage.identical ? <p className="reading-review-note">两份正文完全相同。本包保留这项观察，不会把 A/B 选择算成改写优劣。</p> : null}
        <div className="reading-review-downloads"><button disabled={locked} onClick={() => void download('moderator')}><Download size={16}/>{busy === 'moderator' ? '正在准备下载…' : '下载主持记录'}</button>
          <button disabled={locked} onClick={() => void download('reader')}><Download size={16}/>{busy === 'reader' ? '正在准备下载…' : '下载读者页面'}</button></div>
        <p className="form-hint">先保留主持记录，再只向读者分发 HTML。同一本书，每位读者只接收一个章节包，避免先读后文影响判断。</p>
        <details className="reading-review-package-meta"><summary>阅读包信息</summary><p>准备时间：{time(heldPackage.createdAt)}</p><p>临时访问截止：{time(heldPackage.expiresAt)}；到期后可重新打开主持记录。</p><p>编号：{heldPackage.packageId}</p></details>
      </section>
      <section className="reading-review-section" aria-labelledby="reading-collect-title"><div className="reading-review-section-title"><FileText size={18}/><h3 id="reading-collect-title">收集读者意见</h3></div>
        <FilePicker label="选择评审文件" hint="JSON · 可多选" accept=".json,application/json" multiple
          disabled={locked} choose={chooseReviews}/>
        <p className="form-hint">一次选择 1–100 份同包评审，每份最多 1 MiB，合计最多 8 MiB。每次汇总使用本次所选全部文件，重新选择会替换原文件列表。</p>
        {reviewFiles.length ? <div className="reading-review-files"><span>已选 {reviewFiles.length} 份文件</span><details><summary>查看文件名</summary><ul>{reviewFiles.map((file, index) => <li key={`${file.name}:${index}`}>{file.name}</li>)}</ul></details></div> : null}
        <button className="primary" disabled={locked || !reviewFiles.length} onClick={() => void summarize()}>{busy === 'reviews' ? '正在核验并汇总…' : '核验并汇总评审'}</button>
      </section>
    </>}
    {busy ? <div className="reading-review-pending" role="status"><span>{busy === 'open' ? '正在检查主持记录…' : busy === 'reviews' ? '正在核验评审文件与原文引用…' : busy === 'create' ? '正在准备阅读包…' : '正在准备下载…'}</span><button onClick={cancel}>取消操作</button></div> : null}
    {notice ? <p className="notice" role="status">{notice}</p> : null}{error ? <p className="error-text" role="alert">{error}</p> : null}
    {summary && heldPackage ? <ReadingResults summary={summary} ticket={readingTicketPath(projectId, heldPackage.ticketId)} download={() => { downloadReadingSummary(summary); setNotice('已交给浏览器下载评审汇总。请自行确认文件已保存。'); }}/> : null}
    <div className="reading-review-footer"><p className="form-hint">评审者身份与是否参与写作均为本人声明。引用匹配只证明原文可定位，不证明评价正确。</p><button onClick={close}>关闭</button></div>
  </div></Modal>;
}

function ReadingResults({ summary, ticket, download }: { summary: ReadingSummary; ticket: string; download: () => void }) {
  const missing = summary.reviewers.reduce((total, reviewer) => total + reviewer.counts.missing, 0);
  return <section className="reading-review-results" aria-labelledby="reading-results-title"><div className="reading-review-section-title"><h3 id="reading-results-title">逐人阅读意见</h3><button onClick={download}><Download size={15}/>下载评审汇总</button></div>
    <p className="reading-review-results-count">{summary.reviewers.length} 份评审 · {missing} 项缺评{summary.identicalSamples ? ` · ${summary.identicalSamples} 项同文对照` : ''}</p>
    <p className="form-hint">{summary.scope}</p>
    <div className="reading-review-people">{summary.reviewers.map(reviewer => <details key={reviewer.reviewerId} className="reading-review-person" open={summary.reviewers.length === 1}>
      <summary><span className="reading-review-reviewer"><strong>{reviewer.reviewerId}</strong><small>{reviewer.reviewerKind === 'human' ? '自报人工评审' : '自报模型评审'} · {reviewer.involvedInWriting ? '自报参与过写作' : '自报未参与写作'}</small></span>
        <span className="reading-review-verdict">{reviewer.items.length ? preferenceLabels[reviewer.items[0].interpreted] ?? '已提交意见' : '缺评'}</span></summary>
      {reviewer.counts.missing ? <p className="reading-review-note">缺少 {reviewer.counts.missing} 项评价。本份评审不提供对该章节的偏好结论。</p> : null}
      {reviewer.items.map(item => <article className="reading-review-opinion" key={item.sampleId}><div className="reading-review-opinion-heading"><strong>第 {item.chapter} 章 · {preferenceLabels[item.interpreted] ?? item.interpreted}</strong><span>{item.dimension}</span></div>
        <p className="reading-review-original-choice">读者原选择：{originalPreferences[item.preference]}{item.identical ? '。两稿正文相同，不计为首稿或接受稿胜出。' : ''}</p>
        <p className="reading-review-explanation">{item.explanation}</p>
        {item.evidence.length ? <div className="reading-review-quotes" aria-label={`${reviewer.reviewerId} 的原文引用`}>{item.evidence.map((evidence, index) => <blockquote key={index}><p>{evidence.quote}</p><footer>{evidence.source === 'A' || evidence.source === 'B' ? `版本 ${evidence.source}` : `前文 ${evidence.source.replace('context-', '')}`} <SampleLink ticket={ticket} sampleId={item.sampleId} {...evidence}/></footer></blockquote>)}</div> : <p className="form-hint">未提供原文引用。</p>}
      </article>)}
    </details>)}</div>
    <p className="reading-review-conclusion">这些意见用于辅助判断。本页不合并人工与模型评分，也不生成文学“通过”结论。</p>
  </section>;
}

function SampleLink({ ticket, sampleId, source, quote }: { ticket: string; sampleId: string; source: string; quote: string }) {
  const [open, show] = useState(false), [text, setText] = useState(''), [offset, at] = useState(-1), [error, setError] = useState('');
  const mark = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    setError(''); setText(''); at(-1);
    void api<{ text: string }>(ticket + '/sample', { method: 'POST', signal: ctrl.signal, body: { sampleId, source } })
      .then(({ text }) => {
        if (ctrl.signal.aborted) return;
        const index = text.indexOf(quote);
        if (index < 0) setError('这份阅读材料里找不到对应引文。');
        else { setText(text); at(index); }
      }).catch(err => { if (!ctrl.signal.aborted) setError(messageOf(err)); });
    return () => ctrl.abort();
  }, [open, ticket, sampleId, source, quote]);
  useEffect(() => { mark.current?.scrollIntoView({ block: 'center' }); }, [offset]);
  const next = text.indexOf(quote, offset + 1), previous = offset > 0 ? text.lastIndexOf(quote, offset - 1) : -1;
  return <><button type="button" className="evidence-link" onClick={() => show(true)}>查看样本原文</button>
    {open && <Modal title={'评审样本 · ' + source} close={() => show(false)}>
      {error ? <p role="alert">{error}</p> : offset < 0 ? <p>正在打开样本…</p> : <>
        <div className="source-passage prose">{text.slice(0, offset)}<mark ref={mark}>{quote}</mark>{text.slice(offset + quote.length)}</div>
        {(next >= 0 || previous >= 0) && <div className="source-actions">
          <span>这句话出现了多次</span><button disabled={previous < 0} onClick={() => at(previous)}>上一处</button>
          <button disabled={next < 0} onClick={() => at(next)}>下一处</button>
        </div>}
      </>}
    </Modal>}
  </>;
}
