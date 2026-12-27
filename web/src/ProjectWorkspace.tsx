import { lazy, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { AuthorTools, DeskButtons } from './AuthorTools';
import { ReaderText } from './ReaderText';
import { ContinuousReader } from './ContinuousReader';
import { BookOpen } from 'lucide-react';
import { ChapterTabs, ReadingStyleMenu, useReadingStyle, useDocumentMenus } from './DocumentTools';
import { ChoiceStrip } from './StudioControls';
import { readingPlace, rememberPlace } from './reading-place';
import { BookOpenCheck, Download, Maximize2, Minimize2, ArrowUpRight, Check, FileText, History, PanelLeft, Search, ChevronDown, Upload, Archive, ListTree, Files, BookText, GitBranch, NotebookPen, Network, FileSearch, Images, Waypoints, Layers, FolderOpen } from 'lucide-react';
import type { AcceptedChapter, CheckReport, Connection, JobDetail, ProjectDetail } from './types';
import { api, messageOf, projectPath } from './api';
import { checkLabels, layerLabels, number, activityLabel, time } from './labels';
import { Empty, Evidence, Status } from './primitives';
import { Planning } from './Planning';
import { ChapterComparison } from './ChapterComparison';
import { ChapterRevision, type RevisionDraft } from './ChapterRevision';
import { NetworkRevisionHistory } from './NetworkRevision';
import { ProjectExtensions, JobExtensionHistory } from './ProjectExtensions';
import { Checks } from './CheckReports';
import { CanonReadHistory } from './CanonReadHistory';
import { ManuscriptImport } from './ManuscriptImport';
import { ManuscriptSources } from './ManuscriptSources';
import { downloadAttachment } from './backup-api';
import { ReadingReview } from './ReadingReview';
import { CreationDesign, creationStatus } from './CreationDesign';
import './reading-export.css';
import { AgentWorkspace, WorkspacePanel, useWorkspacePanel, entryRef, type WritingEntryRef } from './WorkspacePanels';

import type { NetworkSheet } from './StoryNetwork';
const StoryNetwork = lazy(() => import('./StoryNetwork'));
const NetworkSheetView = lazy(() => import('./StoryNetwork').then(module => ({ default: module.NetworkSheetView })));
const CreationMaterials = lazy(() => import('./CreationMaterials'));
const MaterialUpdates = lazy(() => import('./MaterialUpdates'));
const StructureRevisions = lazy(() => import('./StructureRevisions'));
const ReceivedResults = lazy(() => import('./ReceivedResults'));
const ImageStudio = lazy(() => import('./ImageStudio'));
const ChapterArtwork = lazy(() => import('./ChapterArtwork'));
const BookReview = lazy(() => import('./BookReview'));

type Tab = 'record' | 'images' | 'network' | 'overview' | 'manuscript' | 'sources' | 'materials' | 'plan' | 'canon' | 'jobs' | 'extensions' | 'book-review';
const sectionIcons = { record: Network, overview: BookText, images: Images, plan: Waypoints, manuscript: FileText, jobs: History,
  sources: FolderOpen, materials: NotebookPen, canon: GitBranch, network: Network, 'book-review': FileSearch, extensions: Layers };

export function ProjectWorkspace({ focusMode, toggleFocus, draftCache, detail, jobDetail, selectJob, connections, allowFixture, allowExtensions = false, allowImages = false, imageSettings = () => {}, imageBilling = () => {}, reviewBilling = () => {}, completionBilling = () => {}, structureBilling = () => {}, materialBilling = () => {}, materialUpdate = () => {}, materialFocus, structureFocus, jobBilling = () => {}, refresh, backups }: { focusMode: boolean; toggleFocus: () => void; draftCache: RefObject<Map<string, RevisionDraft>>; detail: ProjectDetail; jobDetail: JobDetail | null; selectJob: (id: string) => void; connections: Connection[]; allowFixture: boolean; allowExtensions?: boolean; allowImages?: boolean; imageSettings?: () => void; imageBilling?: (taskId?: string) => void; reviewBilling?: (taskId: string) => void; completionBilling?: (taskId: string) => void; structureBilling?: (taskId: string) => void; materialBilling?: (taskId: string) => void; materialUpdate?: (taskId: string) => void; materialFocus?: { taskId?: string; nonce: number }; structureFocus?: { taskId: string; nonce: number }; jobBilling?: (jobId: string) => void; refresh: () => void; backups: () => void }) {
  const [tab, setTab] = useState<Tab>(() => materialFocus ? 'materials' : detail.chapters.length ? 'manuscript' : 'overview');
  const { compact, open: navOpen, setOpen: setNavOpen } = useWorkspacePanel('left');
  const [navGroup, setNavGroup] = useState<'chapters' | 'resources'>(materialFocus ? 'resources' : 'chapters');
  const [continuous, setContinuous] = useState(() => !!readingPlace(detail.project)?.continuous);
  const [preferredChapter, setChapterNumber] = useState<number>(() => readingPlace(detail.project)?.chapter || detail.chapters.at(-1)?.chapter || 1);
  const chapterNumber = detail.chapters.some(item => item.chapter === preferredChapter) ? preferredChapter : detail.chapters.at(-1)?.chapter ?? 1;
  const archiveState = detail.archive?.archived ?? detail.project.archive?.archived ?? false;
  const currentChapter = detail.chapters.length ? chapterNumber : 0;
  useEffect(() => {
    if (!archiveState) rememberPlace(detail.project.id, detail.restoration?.generation ?? 0, currentChapter);
  }, [detail.project.id, detail.restoration?.generation, currentChapter, archiveState]);
  const toolbar = useRef<HTMLDivElement>(null);
  const menuGroup = useDocumentMenus(toolbar, tab + ':' + currentChapter);
  const reading = useReadingStyle();
  const scroll = useRef<HTMLDivElement>(null);
  const [returnPoint, setReturnPoint] = useState<{ tab: Tab; top: number } | null>(null);
  const [sheets, setSheets] = useState<NetworkSheet[]>([]);
  const [sheetId, setSheetId] = useState('');
  const sheetKey = (sheet: NetworkSheet) => 'sheet:' + sheet.fixed.scopeKey + ':' + sheet.kind + ':' + sheet.id;
  const sheet = sheets.find(item => sheetKey(item) === sheetId);
  function openSheet(item: NetworkSheet) {
    if (item.fixed.projectId !== detail.project.id) return;
    const id = sheetKey(item);
    setSheets(rows => rows.some(row => sheetKey(row) === id) ? rows : [...rows, item].slice(-8));
    setSheetId(id); setNavGroup('resources'); navigate('record');
  }
  const sheetTitles = sheets.map((item, index): [string, string] => {
    const previous = sheets.slice(0, index).filter(other => other.label === item.label).length;
    return [sheetKey(item), previous ? item.label + ' · ' + (previous + 1) : item.label];
  });
  const displayed = tab === 'manuscript' ? returnPoint?.tab ?? tab : tab;
  const restoreTop = useRef(0);
  useEffect(() => {
    if (scroll.current && (tab !== 'manuscript' || !continuous)) scroll.current.scrollTop = restoreTop.current;
    restoreTop.current = 0;
    if (tab !== 'manuscript') setReturnPoint(null);
  }, [tab, chapterNumber, continuous, sheetId]);
  const [search, setSearch] = useState('');
  const [chapterVisit, setChapterVisit] = useState(0);
  useEffect(() => {
    if (tab !== 'manuscript' || !navOpen || navGroup !== 'chapters') return;
    const current = document.querySelector<HTMLElement>('.chapter-list button[aria-current="page"]');
    const list = current?.closest<HTMLElement>('.navigator-body');
    if (!current || !list) return;
    const row = current.getBoundingClientRect(), area = list.getBoundingClientRect();
    if (row.top < area.top || row.bottom > area.bottom) list.scrollTop += row.top - area.top - area.height / 2;
  }, [tab, navGroup, navOpen, currentChapter]);
  function navigate(value: Tab) { if (value === 'manuscript') setChapterVisit(value => value + 1); setTab(value); if (compact) setNavOpen(false); }
  const filtered = detail.chapters.filter(item => !search.trim() || `第${item.chapter}章`.includes(search.replace(/\s+/gu, '')));
  const sectionLink = ([value, label]: [Tab, string]) => {
    const Icon = sectionIcons[value];
    return <button key={value} className={tab === value ? 'selected' : ''} aria-current={tab === value ? 'page' : undefined}
      onClick={() => navigate(value)}><Icon size={16} strokeWidth={1.6}/>{label}</button>;
  };
  const sections: [Tab, string][] = [['overview', '概览'], ['sources', '来源稿'], ['materials', '创作材料'], ['plan', '规划'], ['canon', '设定'], ['network', '故事网络'], ['book-review', '整本审读'], ['jobs', '任务'], ...(allowImages ? [['images', '封面与插图'] as [Tab, string]] : []), ...(allowExtensions ? [['extensions', '方法与资料'] as [Tab, string]] : [])];
  useEffect(() => { if (structureFocus) setTab('plan'); }, [structureFocus?.nonce, structureFocus?.taskId]);
  useEffect(() => {
    if (materialFocus) { setNavGroup('resources'); setTab('materials'); }
  }, [materialFocus?.nonce, materialFocus?.taskId]);
  const [exporting, setExporting] = useState(false); const [error, setError] = useState('');
  const [importing, setImporting] = useState(false), [sourceEpoch, setSourceEpoch] = useState(0), [exportFormat, setExportFormat] = useState<'txt' | 'md' | 'epub'>('txt');
  const [exportImages, setExportImages] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [reviewFocus, setReviewFocus] = useState<{ taskId: string; nonce: number }>();
  function openMaterialChild(kind: 'review' | 'write', id: string) {
    if (kind === 'write') { selectJob(id); setTab('jobs'); }
    else { setReviewFocus({ taskId: id, nonce: Date.now() }); setTab('book-review'); }
  }
  const [imageFocus, setImageFocus] = useState<{ candidateId: string; nonce: number }>();
  function chapterImage(candidateId: string) { setImageFocus({ candidateId, nonce: Date.now() }); setTab('images'); }
  const archived = archiveState;
  const fullConnections = useMemo(() => connections.filter(item => item.kind !== 'local'), [connections]);
  async function exportText() {
    setExporting(true); setError('');
    try { await downloadAttachment(`${projectPath(detail.project.id)}/export?format=${exportFormat}${allowImages && exportImages && exportFormat !== 'txt' ? '&images=1' : ''}`, `${detail.project.title}.${exportImages && exportFormat === 'md' ? 'zip' : exportFormat}`); }
    catch (err) { setError(messageOf(err)); } finally { setExporting(false); }
  }
  function jump(chapter: number) {
    if (tab !== 'manuscript') setReturnPoint({ tab, top: scroll.current?.scrollTop ?? 0 });
    setContinuous(false); setChapterNumber(chapter); setNavGroup('chapters'); navigate('manuscript');
  }
  function switchMode() {
    setContinuous(previous => !previous); setNavGroup('chapters'); navigate('manuscript');
  }
  const { destination } = useContext(AgentWorkspace);
  const [entry, inspect] = useState<WritingEntryRef | null>(null);
  const [proposal, showProposal] = useState<string | null>(null);
  const [candidateVisit, visitCandidate] = useState(-1);
  const [locateDesign, requestDesign] = useState(0);
  useEffect(() => {
    const pane = scroll.current;
    if (!pane || tab !== 'plan' || !locateDesign) return;
    const focus = () => {
      const title = pane.querySelector<HTMLElement>('.planning-page .creation-design:not([aria-busy="true"]) h2');
      if (!title) return;
      observer.disconnect();
      title.tabIndex = -1;
      title.focus({ preventScroll: true });
      title.scrollIntoView({ block: 'start' });
      requestDesign(0);
    };
    const observer = new MutationObserver(focus);
    observer.observe(pane, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-busy'] });
    focus();
    return () => observer.disconnect();
  }, [tab, locateDesign]);
  useLayoutEffect(() => {
    if (!destination) return;
    destination.current = target => {
      if (typeof target === 'object') { inspect(target); return; }
      if (target === 'suggestion') {
        if (jobDetail?.selection) { showProposal(jobDetail.job.id); jump(jobDetail.selection.chapter); }
        return;
      }
      if (typeof target === 'number' && detail.chapters.some(row => row.chapter === target)) { jump(target); return; }
      if (target === 'candidate' && jobDetail?.candidate) {
        visitCandidate(chapterVisit + 1);
        jump(jobDetail.candidate.chapter);
        return;
      }
      setNavGroup('resources');
      if (target === 'design') { requestDesign(value => value + 1); navigate('plan'); return; }
      navigate(target === 'candidate' || typeof target === 'number' ? 'jobs' : target);
    };
    return () => { destination.current = null; };
  });
  return <AuthorTools detail={detail} jobDetail={jobDetail} entry={entry} closeEntry={() => inspect(null)}
    proposal={proposal} showProposal={showProposal} current={currentChapter} jump={jump} switchMode={switchMode} spaced={reading.spacing !== '0'}
    connections={connections} allowFixture={allowFixture} started={id => { selectJob(id); refresh(); }}
    sections={sections.map(([value, name]) => ({ name, run: () => { setNavGroup('resources'); navigate(value); } }))}>
    <div className={`project-workspace studio-project ${focusMode && tab === 'manuscript' ? 'focus-mode' : ''} ${navOpen ? '' : 'navigator-collapsed'}`}>
    <WorkspacePanel compact={compact} id="project-navigator" label="章节与资料" className="project-navigator" open={navOpen} close={() => setNavOpen(false)}>
      <div className="project-identity"><h1 title={detail.project.title}>{detail.project.title}</h1><p>{detail.project.genres.join(' · ') || '新的故事'}</p></div>
      <ChoiceStrip className="navigator-tabs" role="navigation" label="小说内容" value={navGroup}
        choices={[{ id: 'chapters', label: '稿件', icon: ListTree }, { id: 'resources', label: '资料', icon: Files }]}
        onChoose={group => { setNavGroup(group); if (group === 'chapters') setTab('manuscript'); }}/>
      <div className="navigator-body">{navGroup === 'chapters' ? <>
        <label className="chapter-search"><Search size={15}/><input type="search" aria-label="查找章节" placeholder="查找章节" value={search} onChange={event => setSearch(event.target.value)}/></label>
        <DeskButtons/>
        <div className="chapter-list" aria-label="正式章节">
          {filtered.map(item => <button key={item.chapter} className={tab === 'manuscript' && item.chapter === chapterNumber ? 'selected' : ''}
            aria-current={tab === 'manuscript' && item.chapter === chapterNumber ? 'page' : undefined}
            onClick={() => { setChapterNumber(item.chapter); navigate('manuscript'); }}>
            <FileText size={16}/><span>第 {item.chapter} 章</span><small>{number(item.characters)} 字</small>
          </button>)}
          {!filtered.length ? <p className="navigator-empty">{search.trim() ? '没有匹配的章节' : '暂无章节'}</p> : null}
        </div>
        <div className="navigator-shortcuts">{sections.filter(([value]) => ['overview', 'plan', 'book-review', 'jobs'].includes(value)).map(sectionLink)}</div>
      </> : <nav className="resource-list" aria-label="小说资料">{sections.map(sectionLink)}</nav>}</div>
      <div className="navigator-footer">
        <button disabled={archived} onClick={() => { if (compact) setNavOpen(false); setImporting(true); }}><Upload size={16}/>导入稿件</button>
        <button onClick={() => { if (compact) setNavOpen(false); backups(); }}><Archive size={16}/>备份与归档</button>
      </div>
    </WorkspacePanel>
    <section className="document-workspace" aria-label="当前文档"><div className="document-tabbar" ref={toolbar}><button className="icon-button" aria-label={navOpen ? '收起章节目录' : '展开章节目录'} title={compact ? "章节目录" : "章节目录 (Ctrl+B)"} aria-keyshortcuts="Control+B" aria-expanded={navOpen} aria-controls="project-navigator" onClick={() => setNavOpen(value => !value)}><PanelLeft size={17}/></button>
      <ChapterTabs group={menuGroup} projectId={detail.project.id} generation={detail.restoration?.generation ?? 0} chapters={detail.chapters}
        current={tab === 'manuscript' && currentChapter ? currentChapter : null}
        section={tab === 'record' ? sheetId : tab} resources={[...sections, ...sheetTitles]}
        resource={id => {
          const sheet = sheets.find(item => sheetKey(item) === id);
          if (sheet) { openSheet(sheet); return; }
          const found = sections.find(([key]) => key === id); if (found) { setNavGroup('resources'); navigate(found[0]); }
        }}
        select={chapter => {
          if (chapter == null) { navigate('overview'); return; }
          setChapterNumber(chapter); setNavGroup('chapters'); navigate('manuscript');
        }}/>
      <div className="document-actions">
        <DeskButtons commands/>
        {tab === 'manuscript' && currentChapter ? <button className="icon-button continuous-toggle" title={continuous ? '退出连读' : '连读'} aria-label={continuous ? '退出连读' : '连读'} aria-pressed={continuous} onClick={switchMode}><BookOpen size={16}/></button> : null}
        <button className="open-review" aria-label="阅读评审" title="阅读评审" onClick={() => setReviewing(true)}><BookOpenCheck size={15}/><span>阅读评审</span></button>
        {tab === 'manuscript' && currentChapter ? <ReadingStyleMenu group={menuGroup} settings={reading}/> : null}
        <details name={menuGroup} className="export-menu"><summary aria-label="导出" title="导出"><Download size={15}/><span>导出</span><ChevronDown size={12}/></summary><div className="export-options"><div className="reading-export"><select aria-label="正文导出格式" value={exportFormat} disabled={exporting} onChange={event => setExportFormat(event.target.value as 'txt' | 'md' | 'epub')}><option value="txt">TXT</option><option value="md">Markdown</option><option value="epub">EPUB</option></select>{allowImages ? <label className="reading-export-images"><input type="checkbox" checked={exportImages && exportFormat !== 'txt'} disabled={exporting || exportFormat === 'txt'} onChange={event => setExportImages(event.target.checked)}/>包含已采用封面与插图</label> : null}<button disabled={exporting || !detail.chapters.length} onClick={() => { void exportText(); }}><Download size={16}/>{exporting ? '正在导出…' : '导出正文'}</button></div></div></details>
      {tab === 'manuscript' ? <button className="icon-button focus-toggle" title={focusMode ? '退出专注模式 (Esc)' : '专注模式'}
        aria-label={focusMode ? '退出专注模式' : '专注模式'} aria-pressed={focusMode} onClick={event => {
          const menu = event.currentTarget.parentElement?.querySelector('details');
          if (menu) menu.open = false;
          toggleFocus();
        }}>{focusMode ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}</button> : null}
    </div></div>
    {returnPoint && tab === 'manuscript' && <div className="return-document">
      <button type="button" onClick={() => {
        restoreTop.current = returnPoint.top;
        setNavGroup('resources'); navigate(returnPoint.tab);
      }}>← 返回{returnPoint.tab === 'record' ? sheet?.label : sections.find(([id]) => id === returnPoint.tab)?.[1]}</button>
    </div>}
    <div className="document-scroll" id="current-document" role="tabpanel" aria-labelledby="active-document-tab" tabIndex={0} ref={scroll} style={reading.style} data-page={tab === 'manuscript' ? reading.theme : undefined}>{archived ? <p className="backup-state-banner">已归档 · 稿件可阅读与导出</p> : detail.restoration?.restoredAt ? <p className="backup-state-banner">已从备份恢复 · 继续任务前请确认模型连接</p> : null}{error ? <p className="error-text" role="alert">{error}</p> : null}
    <div className="manuscript-view" hidden={tab !== 'manuscript'}>{continuous && currentChapter ? (tab === 'manuscript' && <ContinuousReader key={chapterVisit} pane={scroll} detail={detail}
      initial={currentChapter} activeChapter={setChapterNumber} typography={reading.style}/>) : <Manuscript openCandidate={candidateVisit === chapterVisit} drafts={draftCache} refresh={refresh} generation={detail.restoration?.generation ?? 0} active={tab === 'manuscript'} chapterVisit={chapterVisit} chapterNumber={chapterNumber} artwork={allowImages} image={allowImages ? chapterImage : undefined} readOnly={archived} projectId={detail.project.id} chapters={detail.chapters} jobDetail={jobDetail} connections={connections} allowFixture={allowFixture} hasOpenJob={detail.jobs.some(job => !['completed', 'cancelled'].includes(job.status))} started={id => { selectJob(id); refresh(); }}/> }</div>
    <div className="resource-view" hidden={tab === 'manuscript'}>
      {displayed === 'book-review' ? <Suspense fallback={<div className="loading-state">正在打开整本审读…</div>}><BookReview key={reviewFocus?.nonce ?? detail.project.id} focusTaskId={reviewFocus?.taskId} projectId={detail.project.id} chapters={detail.chapters} jobs={detail.jobs} connections={fullConnections} readOnly={archived} settings={imageSettings} billing={reviewBilling} completionBilling={completionBilling} materialUpdate={materialUpdate} refresh={refresh} writing={id => { selectJob(id); setTab('jobs'); }}/></Suspense>
        : displayed === 'images' ? <Suspense fallback={<div className="loading-state">正在打开封面与插图…</div>}><ImageStudio key={imageFocus?.nonce ?? detail.project.id} detail={detail} jobDetail={jobDetail} connections={fullConnections} readOnly={archived} initialCandidateId={imageFocus?.candidateId} settings={imageSettings} billing={imageBilling} changed={refresh}/></Suspense>
        : displayed === 'overview' ? <Overview detail={detail} jobDetail={jobDetail} viewManuscript={chapter => { if (chapter) setChapterNumber(chapter); navigate('manuscript'); }} viewJobs={() => setTab('jobs')} viewPlan={() => setTab('plan')} viewMaterials={() => setTab('materials')}/>
        : displayed === 'manuscript' ? null
        : displayed === 'sources' ? <ManuscriptSources key={`${detail.project.id}:${sourceEpoch}`} projectId={detail.project.id} jobDetail={jobDetail} readOnly={archived} openImport={() => setImporting(true)}/>
        : displayed === 'materials' ? <Suspense fallback={<div className="loading-state">正在打开创作材料…</div>}><CreationMaterials key={detail.project.id + ':' + (detail.restoration?.generation ?? 0)} projectId={detail.project.id} readOnly={archived} changed={refresh}/><div id="material-updates" className="page-padding"><MaterialUpdates key={`${detail.project.id}:${detail.restoration?.generation ?? 0}:${materialFocus?.nonce ?? 0}`} detail={detail} connections={fullConnections} readOnly={archived} changed={refresh} billing={materialBilling} settings={imageSettings} focusTaskId={materialFocus?.taskId} openChild={openMaterialChild}/></div></Suspense>
        : displayed === 'plan' ? <><Planning detail={detail}/><div className="page-padding"><Suspense fallback={<p className="muted">正在打开结构改稿…</p>}><StructureRevisions focusTaskId={structureFocus?.taskId} key={`${detail.project.id}:${detail.restoration?.generation ?? 0}:${structureFocus?.nonce ?? 0}`} detail={detail} connections={fullConnections} readOnly={archived} changed={refresh} billing={structureBilling} writing={id => { selectJob(id); setTab('jobs'); }}/></Suspense></div></>
        : displayed === 'canon' ? <Canon detail={detail}/>
        : displayed === 'record' && sheet ? <Suspense fallback={<div className="loading-state">正在打开资料…</div>}>
          <NetworkSheetView key={sheetId} sheet={sheet} open={openSheet} back={() => navigate('network')}/>
        </Suspense>
        : displayed === 'network' ? <Suspense fallback={<div className="loading-state">正在打开故事网络…</div>}><StoryNetwork pin={openSheet} detail={detail} connections={connections} allowFixture={allowFixture} readOnly={archived} started={id => { selectJob(id); setTab('jobs'); refresh(); }}/></Suspense>
        : displayed === 'extensions' ? <ProjectExtensions readOnly={archived} key={detail.project.id} projectId={detail.project.id}/> : <><Jobs detail={detail} jobDetail={jobDetail} selectJob={selectJob} network={() => setTab('network')} billing={jobBilling}/><div className="page-padding"><Suspense fallback={<p className="muted">正在打开已接收结果…</p>}><ReceivedResults key={detail.project.id} projectId={detail.project.id} jobs={detail.jobs}/></Suspense></div>{jobDetail ? <div className="page-padding"><CanonReadHistory key={jobDetail.job.id} projectId={detail.project.id} jobId={jobDetail.job.id}/></div> : null}{allowExtensions && jobDetail ? <div className="page-padding"><JobExtensionHistory key={jobDetail.job.id} projectId={detail.project.id} jobId={jobDetail.job.id}/></div> : null}</>}
    </div>
    </div></section>
    {importing ? <ManuscriptImport projectId={detail.project.id} close={() => setImporting(false)} saved={job => { setImporting(false); setSourceEpoch(value => value + 1); setTab('sources'); selectJob(job.id); refresh(); }}/>: null}
    {reviewing ? <ReadingReview key={detail.project.id} projectId={detail.project.id} chapters={detail.chapters} close={() => setReviewing(false)}/>: null}
    </div>
  </AuthorTools>;
}
function Overview({ detail, jobDetail, viewManuscript, viewJobs, viewPlan, viewMaterials }: { detail: ProjectDetail; jobDetail: JobDetail | null; viewManuscript: (chapter?: number) => void; viewJobs: () => void; viewPlan: () => void; viewMaterials: () => void }) {
  const characters = detail.chapters.reduce((total, chapter) => total + chapter.characters, 0);
  const hasManuscript = detail.chapters.length > 0;
  return <div className="page-padding overview">
    <h2>创作简述</h2>
    <p className="story-brief">{detail.project.brief}</p>
    {hasManuscript ? <p className="edition-summary">{detail.project.acceptedChapterCount} 章 · {number(characters)} 字符 · {number(detail.canon.entries.length)} 条设定</p> : null}
    <section className="creation-overview">
      <div className="section-line"><h2>开书设计</h2><button className="text-button" onClick={viewPlan}>查看设计与规划<ArrowUpRight size={15}/></button></div>
      {detail.activeDesignRef && 'taskId' in detail.activeDesignRef ? <p>材料更新后的创作设计已生效。</p> :
        detail.creationSummary ? <p>{creationStatus(detail.creationSummary)}</p> : null}
      <button className="text-button" onClick={viewMaterials}>添加创作材料<ArrowUpRight size={15}/></button>
    </section>
    {jobDetail ? <section className="overview-section">
      <div className="section-line"><h2>写作进展</h2><button className="text-button" onClick={viewJobs}>查看任务<ArrowUpRight size={15}/></button></div>
      <button className="progress-row" onClick={viewJobs}><div><Status job={jobDetail.job}/>
        <h3>第 {jobDetail.job.startChapter}–{jobDetail.job.startChapter + jobDetail.job.targetChapters - 1} 章</h3>
        <p>{activityLabel(jobDetail.job)} · 已{jobDetail.job.kind === 'revision' ? '复核' : '接受'} {jobDetail.job.completedChapters} 章</p>
      </div><ArrowUpRight size={20}/></button>
    </section> : null}
    {hasManuscript ? <section className="overview-section">
      <div className="section-line"><h2>正式稿件</h2><button className="text-button" onClick={() => viewManuscript()}>阅读稿件<ArrowUpRight size={15}/></button></div>
      <div className="chapter-preview-list">{detail.chapters.slice(-5).map(chapter =>
        <button key={chapter.chapter} onClick={() => viewManuscript(chapter.chapter)}><span>第 {chapter.chapter} 章</span><small>{number(chapter.characters)} 字符</small><Check size={15}/></button>)}</div>
    </section> : null}
    <details className="review-policy"><summary>审稿设置</summary>
      <p>{detail.project.policy.requiredChecks.map(kind => checkLabels[kind]).join('、')} · 最多 {detail.project.policy.maxRevisions} 次返修</p>
    </details>
  </div>;
}
function Manuscript({ openCandidate, refresh, drafts, generation, active, chapterVisit, chapterNumber, projectId, chapters, jobDetail, connections, allowFixture, hasOpenJob, started, readOnly, image, artwork }: { openCandidate: boolean; refresh: () => void; drafts: RefObject<Map<string, RevisionDraft>>; generation: number; active: boolean; chapterVisit: number; chapterNumber: number; image?: (candidateId: string) => void; artwork: boolean; readOnly: boolean; projectId: string; chapters: ProjectDetail['chapters']; jobDetail: JobDetail | null; connections: Connection[]; allowFixture: boolean; hasOpenJob: boolean; started: (id: string) => void }) {
  const [mode, setMode] = useState<'accepted' | 'candidate'>('accepted');
  useEffect(() => { setMode(openCandidate ? 'candidate' : 'accepted'); }, [chapterNumber, chapterVisit, openCandidate]);
  const selected = chapters.find(chapter => chapter.chapter === chapterNumber) ?? chapters.at(-1);
  const [chapter, setChapter] = useState<AcceptedChapter | null>(null); const [chapterChecks, setChapterChecks] = useState<CheckReport[]>([]); const [error, setError] = useState('');
  useEffect(() => {
    if (!selected || !active) return;
    const abort = new AbortController(); let current = true;
    void api<{ chapter: AcceptedChapter; checks: CheckReport[] }>(`${projectPath(projectId)}/chapters/${selected.chapter}`, { signal: abort.signal }).then(result => { if (current) { setChapter(result.chapter); setChapterChecks(result.checks); setError(''); } }).catch(err => { if (current) setError(messageOf(err)); });
    return () => { current = false; abort.abort(); };
  }, [projectId, selected?.chapter, selected?.candidateId, active]);
  const textRef = useRef<HTMLDivElement>(null);
  const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);
  const tools = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = tools.current;
    if (!row) return;
    const fit = () => row.parentElement?.style.setProperty('--toolbar-height', row.offsetHeight + 'px');
    const observer = new ResizeObserver(fit);
    observer.observe(row); fit();
    return () => observer.disconnect();
  }, []);
  const candidate = jobDetail?.candidate;
  // Retain the exact text node for quote offsets. When the document already
  // starts with its own chapter number, typeset that line as the heading.
  const firstNumber = chapter?.text.match(/^[ \t]*第[ \t]*(\d+)[ \t]*章[ \t]*\r?\n/u);
  const numbered = firstNumber && Number(firstNumber[1]) === chapter?.chapter;
  return <div className="manuscript"><div ref={tools} className="manuscript-toolbar">
    <ChoiceStrip className="edition-choice" label="查看稿件" value={mode} onChoose={setMode}
      choices={[{ id: 'accepted', label: '正式稿件' }, { id: 'candidate', label: '当前候选' }]}/>
    <div className="manuscript-actions" ref={setActionsHost}/>{image && !readOnly && (mode === 'accepted' ? selected : jobDetail?.candidateStatus === 'staged') ? <button className="chapter-image-action" onClick={() => image(mode === 'accepted' ? selected!.candidateId : candidate!.id)}>为本章配图</button> : null}</div>{error ? <p className="error-text" role="alert">{error}</p> : null}
    {chapter && chapter.candidateId === selected?.candidateId ? <ChapterRevision jobDetail={jobDetail} refresh={refresh} generation={generation} active={active && mode === 'accepted'} draftCache={drafts} actionsHost={actionsHost} textRef={textRef} readOnly={readOnly} key={JSON.stringify([projectId, generation, chapter.candidateId])} chapter={chapter} finalChapter={chapters.at(-1)?.chapter ?? chapter.chapter} hasOpenJob={hasOpenJob} connections={connections} allowFixture={allowFixture} started={started}><><article className="reading-pane" data-edition={chapter.candidateId}><div className="reading-meta">正式稿件 · {time(chapter.committedAt)} 接受</div><h2 className={numbered ? "sr-only" : undefined}>第 {chapter.chapter} 章</h2><div className={numbered ? "prose numbered" : "prose"} ref={textRef}><ReaderText body={chapter.text}/></div>{artwork ? <Suspense fallback={null}><ChapterArtwork projectId={projectId} candidateId={chapter.candidateId}/></Suspense> : null}<p className="reading-end">第 {chapter.chapter} 章 · 完</p></article><details className="checks-section"><summary>本章审稿 · {chapterChecks.length} 项</summary><Checks checks={chapterChecks}/></details></></ChapterRevision> : null}
    {mode === 'accepted' ? !chapters.length ? <Empty title="还没有正式稿件">候选通过审稿后，正文会自动收录在这里。</Empty> : chapter && chapter.candidateId === selected?.candidateId ? null : <div className="loading-state">正在读取正文…</div> : candidate ? <><div className={`candidate-banner ${jobDetail?.candidateAccepted ? 'candidate-accepted' : ''}`}><History size={17}/><span>第 {candidate.chapter} 章候选 · 第 {candidate.attempt} 次返修 · {jobDetail?.candidateStatus === 'discarded' ? '已取消的修订稿' : jobDetail?.candidateStatus === 'staged' ? '修订稿已复核，尚未发布' : jobDetail?.candidateStatus === 'historical' ? '历史版本' : jobDetail?.candidateAccepted ? '已接受' : '尚未接受'}<small>{jobDetail?.candidateStatus === 'discarded' ? '此修订已取消，稿件仅保留查阅，不会发布；原正式版本保持不变。' : jobDetail?.candidateStatus === 'staged' ? '这份稿件保存在修订工作区。全部后文通过后才会一起发布。' : jobDetail?.candidateStatus === 'historical' ? '这份稿件曾被接受，当前正式版已更新；此处保留当时的审稿意见。' : jobDetail?.candidateAccepted ? '这份候选已收录为正式稿件，下方保留对应审稿意见。' : '候选尚未收录为正式稿件，请结合下方审稿意见阅读。'}</small></span></div><article className="reading-pane candidate-prose">
      {chapter && chapter.candidateId === selected?.candidateId && candidate.jobId === jobDetail.job.id
        ? <ChapterComparison key={candidate.id} current={chapter} other={candidate} label={jobDetail.candidateStatus === 'historical' ? '历史稿' : '候选稿'}/> : null}
      <h2>第 {candidate.chapter} 章</h2><div className="prose">{candidate.text}</div>{artwork && jobDetail?.candidateStatus === 'staged' ? <Suspense fallback={null}><ChapterArtwork projectId={projectId} candidateId={candidate.id}/></Suspense> : null}</article><div className="checks-section"><h2>审稿意见</h2><Checks checks={jobDetail?.checks ?? []}/></div></> : <Empty title="暂无候选">Agent 生成的正文候选及审稿意见会在这里留存。</Empty>}
  </div>;
}
function Canon({ detail }: { detail: ProjectDetail }) {
  const [filter, setFilter] = useState('all');
  const entries = detail.canon.entries.filter(entry => filter === 'all' || entry.layer === filter);
  return <div className="page-padding"><div className="section-line"><div><h2>故事正史</h2><p className="muted">随正式稿件更新，保留每一项变更的正文依据。</p></div><span className="revision-label">版本 {detail.canon.revision}</span></div><div className="filter-row"><label>查看范围<select value={filter} onChange={event => setFilter(event.target.value)}><option value="all">全部条目</option>{Object.entries(layerLabels).map(([layer, label]) => <option key={layer} value={layer}>{label}</option>)}</select></label><span className="muted">{entries.length} 项</span></div>{entries.length ? <div className="canon-list">{entries.map(entry => <details key={entry.id} className="canon-entry"><summary><span className="layer-label">{layerLabels[entry.layer]}</span><strong>{entry.subject}</strong>{entry.holder ? <small>{entry.holder}</small> : null}</summary><p>{entry.value}</p><h4>正文依据</h4><Evidence spans={entry.evidence}/></details>)}</div> : <Empty title="暂无正史条目">已接受章节中的事实、人物认知与叙事承诺会收录在这里。</Empty>}</div>;
}
const eventLabels: Record<string, string> = { 'material.image-read': '读取参考图片', 'creation.restarted': '保存新一轮开书要求', 'job.reopened-for-creation': '按新要求重新打开原开书任务', 'creation.attempted': '开始开书设计步骤', 'creation.submitted': '保存开书设计或评审', 'job.restored': '从备份恢复任务', 'job.archived': '归档并暂停任务', 'job.restoration-configured': '保存恢复后的本机连接', 'network.revision-requested': '从故事网络发起修订', 'extension.started': '开始读取方法或资料', 'extension.finished': '保存读取结果', 'revision.created': '创建修订工作区', 'chapter.staged': '完成一章复核', 'revision.published': '发布整批修订', 'revision.discarded': '取消修订，保留原正式版', 'plan.chapter-replanned': '调整本章规划', 'plan.staged': '保存修订规划', 'plan.revision-published': '发布修订规划', 'plan.created': '制定近期规划', 'plan.activated': '扩展或更新规划', 'context.compiled': '整理本章写作资料', 'job.created': '创建任务', 'job.claimed': '开始执行', 'job.recovered': '恢复中断的任务', 'job.paused': '暂停任务', 'job.resumed': '继续任务', 'job.cancelled': '取消任务', 'job.blocked': '任务需要处理', 'candidate.saved': '保存正文候选', 'check.recorded': '保存审稿报告', 'chapter.committed': '接受正式章节', 'job.completed': '批次完成', 'model.budget-changed': '更新任务预算', 'model.request-started': '发送模型请求', 'model.request-settled': '模型请求已结算' };
Object.assign(eventLabels, { 'planning.coverage-recorded': '保存规划覆盖评估', 'plan.amendment-started': '开始调整未来剧情', 'plan.amendment-applied': '保存未来剧情调整', 'plan.amendment-unavailable': '保存尚未解决的改纲原因' });
function Jobs({ detail, jobDetail, selectJob, network, billing }: { detail: ProjectDetail; jobDetail: JobDetail | null; selectJob: (id: string) => void; network: () => void; billing: (jobId: string) => void }) {
  const { visit } = useContext(AgentWorkspace);
  const drafts = new Map(jobDetail?.events.filter(event => event.type === 'candidate.saved').map(({ data }) => [data.candidateId, data]));
  return <div className="page-padding jobs-page"><div className="section-line"><h2>写作任务</h2><span className="muted">{detail.jobs.length} 个批次</span></div>{!detail.jobs.length ? <Empty title="还没有写作任务">在右侧设置本次章节数与预算，开始第一批写作。</Empty> : <><div className="jobs-list">{detail.jobs.map(job => <button key={job.id} data-job-id={job.id} className={`job-row ${job.id === jobDetail?.job.id ? 'selected' : ''}`} onClick={() => selectJob(job.id)}><div><strong>{job.revision?.selection ? '选段改稿 · ' : job.kind === 'import' ? '导入审查 · ' : job.kind === 'revision' ? '修订 · ' : ''}第 {job.startChapter}–{job.startChapter + job.targetChapters - 1} 章</strong><small>{activityLabel(job)}{!job.revision?.selection && <> · {job.completedChapters}/{job.targetChapters} 章{job.kind === 'revision' ? '已复核' : '已接受'}</>}</small></div><Status job={job}/></button>)}</div>{jobDetail ? <section className="job-inspection">{jobDetail.networkRevisionSourceHash ? <NetworkRevisionHistory key={jobDetail.job.id + jobDetail.networkRevisionSourceHash} projectId={detail.project.id} sourceHash={jobDetail.networkRevisionSourceHash} jobDetail={jobDetail} back={network} billing={() => billing(jobDetail.job.id)}/> : null}<CreationDesign key={`${detail.project.id}:${jobDetail.job.id}`} projectId={detail.project.id} jobId={jobDetail.job.id} summary={jobDetail.creation?.state} designRef={jobDetail.creation?.design} restorationGeneration={detail.restoration?.generation} readOnly={!!(detail.archive?.archived ?? detail.project.archive?.archived) || jobDetail.job.status === 'cancelled' || jobDetail.creation?.state?.hash !== detail.creationSummary?.hash}/><h2>本次正文审稿</h2><Checks checks={jobDetail.checks}/><h2>执行记录</h2><ol className="event-list">{[...jobDetail.events].reverse().map(event => {
    const entry = entryRef(event), draft = drafts.get(event.data.candidateId), kind = event.data.kind;
    const label = event.type === 'check.recorded' && (kind === 'state' || kind === 'continuity' || kind === 'style')
      ? checkLabels[kind] + (event.data.status === 'fail' ? ' · 未通过' : event.data.status === 'pass' ? ' · 通过' : ' · 暂无结果')
      : eventLabels[event.type] ?? event.type;
    const chapter = event.data.chapter ?? draft?.chapter;
    return <li key={event.sequence}><i/><span>{entry
      ? <button className="text-button" onClick={() => visit(entry)}>{typeof chapter === 'number' ? '第 ' + chapter + ' 章 · ' : ''}{typeof draft?.attempt === 'number' ? '第 ' + (draft.attempt + 1) + ' 稿 · ' : ''}{label} ↗</button>
      : label}</span><time>{time(event.createdAt)}</time></li>;
  })}</ol>{!jobDetail.events.length ? <p className="muted">暂无执行记录。</p> : null}</section> : null}</>}</div>;
}
