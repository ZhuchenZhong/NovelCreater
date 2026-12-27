import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { BookOpen, Plus, Settings2, ChevronRight, X, RefreshCw, ReceiptText, Layers, PanelRight, ChevronsUpDown, BookCopy, Archive, CircleArrowDown } from 'lucide-react';
import { ChoiceStrip, isDismissKey, NavigationRail } from './StudioControls';
import { statuses } from './labels';
import { useWorkbench } from './useWorkbench';
import { Bookshelf } from './Bookshelf';
import type { RevisionDraft } from './ChapterRevision';
import { ProjectCreate } from './ProjectCreate';
import { ModelStatus } from './WritingStages';
import { WritingControl } from './WritingControl';
import { Extensions, ExtensionsInfo } from './Extensions';
import { BackupImport, ImportBackupButton, ProjectBackups } from './ProjectBackups';
import type { BillingStart } from './BillingCenter';
import type { RestoreResult } from '../../src/backup/types';
import { AgentWorkspace, WorkspacePanel, useWorkspacePanel, type VisitTarget } from './WorkspacePanels';
const Connections = lazy(() => import('./Connections').then(module => ({ default: module.Connections })));
const ProjectWorkspace = lazy(() => import('./ProjectWorkspace').then(module => ({ default: module.ProjectWorkspace })));
const BillingCenter = lazy(() => import('./BillingCenter'));
const SoftwareUpdates = lazy(() => import('./SoftwareUpdates'));

export function App() {
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const { compact, open: agentOpen, setOpen: setAgentOpen } = useWorkspacePanel('right');
  const [focusMode, setFocusMode] = useState(false);
  const [agentView, setAgentView] = useState<'agent' | 'tasks'>('agent');
  const destination = useRef<VisitTarget | null>(null);
  const [revisionHost, setRevisionHost] = useState<HTMLDivElement | null>(null);
  const libraryDialog = useRef<HTMLDialogElement>(null);
  const openAgent = useCallback(() => { setFocusMode(false); setAgentView('agent'); setAgentOpen(true); }, []);
  const work = useWorkbench(); const [settings, setSettings] = useState(false); const [extensions, setExtensions] = useState(false); const [creating, setCreating] = useState(false); const [mobileNav, setMobileNav] = useState(false);
  const [importing, setImporting] = useState(false), [backups, setBackups] = useState(false), [archivedView, setArchivedView] = useState(false), [notice, setNotice] = useState('');
  const [billing, setBilling] = useState<(BillingStart & { key: number }) | null>(null);
  const [materialFocus, setMaterialFocus] = useState<{ projectId: string; generation: number; taskId?: string; nonce: number }>();
  const [structureFocus, setStructureFocus] = useState<{ projectId: string; generation: number; taskId: string; nonce: number }>();
  const leaveAgent = () => { if (compact) { setAgentOpen(false); requestAnimationFrame(() => document.getElementById('main')?.focus()); } };
  const openStructurePlan = (taskId: string) => { if (!work.detail) return; leaveAgent(); setSettings(false); setExtensions(false); setBilling(null); setMobileNav(false); setStructureFocus({ projectId: work.detail.project.id, generation: work.detail.restoration?.generation ?? 0, taskId, nonce: Date.now() }); };
  const openMaterialUpdate = (taskId: string) => { if (!work.detail) return; leaveAgent(); setSettings(false); setExtensions(false); setBilling(null); setMobileNav(false); setMaterialFocus({ projectId: work.detail.project.id, generation: work.detail.restoration?.generation ?? 0, taskId, nonce: Date.now() }); };
  const openBilling = (initial: BillingStart = {}) => { leaveAgent(); setSettings(false); setExtensions(false); setMobileNav(false); setBilling({ ...initial, key: Date.now() }); };
  const openSettings = () => { leaveAgent(); setSettings(true); setExtensions(false); setBilling(null); setMobileNav(false); };
  const selectedProject = work.projects.find(project => project.id === work.selected);
  const inLibrary = !settings && !extensions && !billing && !work.selected;
  const shelfLayout = inLibrary || settings;
  const hasActivity = !!(work.detail?.jobs.length || work.detail?.chapters.length);
  useEffect(() => {
    if (!focusMode) return;
    function exitFocus(event: KeyboardEvent) {
      if (isDismissKey(event) && !document.querySelector('dialog[open]')) {
        setFocusMode(false);
      }
    }
    document.addEventListener('keydown', exitFocus);
    return () => document.removeEventListener('keydown', exitFocus);
  }, [focusMode]);
  useEffect(() => { setFocusMode(false); }, [work.selected, settings, billing, extensions]);
  const [shelfArchive, setShelfArchive] = useState(false);
  const drafts = useRef(new Map<string, RevisionDraft>());
  const visibleProjects = work.projects.filter(project => !!project.archive?.archived === archivedView);
  const generation = work.detail?.restoration?.generation ?? selectedProject?.restoration?.generation ?? 0;
  const workspaceKey = `${work.selected}:${generation}:${work.detail?.archive?.archived ?? false}`;
  useEffect(() => {
    setMaterialFocus(current => current && current.projectId === work.selected && current.generation === generation ? current : undefined);
    setStructureFocus(undefined);
  }, [work.selected, generation]);
  useEffect(() => { if (work.detail) setArchivedView(!!(work.detail.archive?.archived ?? work.detail.project.archive?.archived)); }, [work.selected, work.detail?.archive?.archived]);
  useEffect(() => { const dialog = libraryDialog.current; if (mobileNav && dialog && !dialog.open) dialog.showModal(); else if (!mobileNav && dialog?.open) dialog.close(); }, [mobileNav]);
  function toLibrary(archived = false) {
    setSettings(false); setExtensions(false); setBilling(null); setMobileNav(false); setNotice('');
    setShelfArchive(archived); work.selectProject(null); work.refresh();
  }
  function openProject(id: string) {
    setSettings(false); setExtensions(false); setBilling(null); setMobileNav(false); setNotice('');
    setAgentView('agent'); work.selectProject(id);
  }
  function restored(result: RestoreResult) { setImporting(false); setBackups(false); setSettings(false); setExtensions(false); setBilling(null); setMobileNav(false); setMaterialFocus(undefined); setStructureFocus(undefined); setAgentView('tasks'); setNotice('小说已恢复。账号与凭据未导入，未完成任务保持暂停。可在任务详情重新连接模型与资料。'); work.reopenProject(result.projectId); }
  return <AgentWorkspace.Provider value={{ host: revisionHost, open: openAgent, destination, visit: target => { leaveAgent(); destination.current?.(target); } }}><div className={`app-shell studio-shell ${shelfLayout ? 'shelf-shell' : ''} ${agentOpen && !shelfLayout ? '' : 'agent-collapsed'}`}>
    <a className="skip-link" href="#main" onClick={event => { event.preventDefault(); document.getElementById('main')?.focus(); }}>跳至主要内容</a>
    <NavigationRail primary={[
      { label: '我的小说', short: '书架', icon: BookOpen, active: inLibrary && !shelfArchive, run: () => toLibrary() },
      ...(shelfLayout ? [{ label: '已归档', short: '归档', icon: Archive, active: inLibrary && shelfArchive, run: () => toLibrary(true) }] : []),
      ...(!inLibrary ? [{ label: '新建小说', short: '新建', icon: Plus, run: () => setCreating(true) }] : []),
    ]} utility={[
      ...(work.capabilities?.extensions ? [{ label: '方法与资料', short: '资料', icon: Layers, active: extensions, run: () => {
        leaveAgent(); setExtensions(true); setSettings(false); setBilling(null);
      } }] : []),
      { label: '用量与费用', short: '用量', icon: ReceiptText, active: !!billing, run: () => openBilling() },
      { label: '模型连接', short: '模型', icon: Settings2, active: settings, run: openSettings },
      { label: '软件更新', short: '更新', icon: CircleArrowDown, run: () => setUpdatesOpen(true) },
    ]}/>
    {updatesOpen && <Suspense fallback={null}><SoftwareUpdates close={() => setUpdatesOpen(false)}/></Suspense>}
    <dialog className="library-dialog" ref={libraryDialog} aria-label="我的小说" onClose={() => setMobileNav(false)} onClick={event => { if (event.target === event.currentTarget) setMobileNav(false); }}><aside className="library-panel" aria-label="小说导航">
    <div className="brand"><BookOpen size={36} strokeWidth={1.5}/><div><strong>NovelCreater</strong><span>小说工作台</span></div><button className="icon-button" aria-label="收起导航" onClick={() => setMobileNav(false)}><X size={20}/></button></div>
    <button className="primary new-project" onClick={() => { setCreating(true); setMobileNav(false); }}><Plus size={19}/>新建小说</button>
    <ImportBackupButton open={() => { setImporting(true); setMobileNav(false); }}/><div className="library-filter" aria-label="小说归档筛选"><button className={!archivedView ? 'active' : ''} onClick={() => setArchivedView(false)}>我的小说 <span>{work.projects.filter(project => !project.archive?.archived).length}</span></button><button className={archivedView ? 'active' : ''} onClick={() => setArchivedView(true)}>已归档 <span>{work.projects.filter(project => project.archive?.archived).length}</span></button></div><nav className="project-list">{visibleProjects.map(project => <button className={`project-link ${work.selected === project.id && !settings && !extensions && !billing ? 'selected' : ''}`} key={project.id} onClick={() => openProject(project.id)}><BookOpen size={17}/><span><strong>{project.title}</strong><small>{project.acceptedChapterCount} 章正式稿件</small></span></button>)}{!visibleProjects.length ? <p className="sidebar-empty">{work.loading ? '正在读取项目…' : archivedView ? '没有已归档的小说' : '还没有小说项目'}</p> : null}</nav>
  </aside></dialog><div className="workspace-column">{!shelfLayout ? <header className="topbar"><button aria-label="切换小说" title="切换小说" className="workspace-brand" onClick={() => setMobileNav(true)}><span>NovelCreater</span>
      <ChevronsUpDown className="brand-chevron" size={15} strokeWidth={1.5}/><BookCopy className="brand-switch" size={17} strokeWidth={1.6}/>
    </button><div className="breadcrumb"><button className={billing || extensions ? 'return-workspace' : undefined}
      aria-label={billing || extensions ? '工作台' : '返回书架'} title={(billing || extensions) && selectedProject ? '返回《' + selectedProject.title + '》' : '返回书架'}
      onClick={() => {
      if (billing || extensions) { setExtensions(false); setBilling(null); } else toLibrary(archivedView);
    }}>{billing || extensions ? '工作台' : '我的小说'}</button><ChevronRight size={13}/><span>{billing ? '用量与费用' : settings ? '模型连接' : extensions ? '方法与资料' : selectedProject?.title ?? '我的小说'}</span></div><button className={`icon-button agent-toggle ${agentOpen ? 'active' : ''}`} aria-label={agentOpen ? '收起 Agent' : !hasActivity && !billing && !extensions ? '展开写作面板' : '展开 Agent'} aria-expanded={agentOpen} aria-controls="agent-panel" onClick={() => setAgentOpen(value => !value)} title={compact ? "Agent" : "Agent (Ctrl+Alt+B)"} aria-keyshortcuts="Control+Alt+B"><PanelRight size={18}/>
      {!agentOpen && !billing && !extensions ? <span>{hasActivity ? 'Agent' : '写作'}</span> : null}
    </button></header> : null}
    {work.error ? <div className="error-banner" role="alert"><span>{work.error}</span><button onClick={work.refresh}><RefreshCw size={14}/>重试</button></div> : null}
    {notice ? <div className="notice backup-notice" role="status"><span>{notice}</span><button aria-label="收起恢复提示" className="icon-button" onClick={() => setNotice('')}><X size={16}/></button></div> : null}
    <main id="main" tabIndex={-1}>{billing ? <Suspense fallback={<div className="loading-state">正在打开费用中心…</div>}><BillingCenter key={billing.key} projects={work.projects} initial={billing}/></Suspense> : extensions ? <Extensions/> : settings ? <Suspense fallback={<div className="loading-state">正在打开模型连接…</div>}><Connections returnProject={selectedProject ? { title: selectedProject.title, open: () => setSettings(false) } : undefined} localEnabled={work.capabilities?.localModels === true} connections={work.connections} refresh={work.refresh} imagesEnabled={work.capabilities?.images ?? false} chatgptEnabled={work.capabilities?.chatgpt ?? false} copilotEnabled={work.capabilities?.copilot ?? false}/></Suspense> : work.loading ? <div className="loading-state">正在打开工作台…</div> : work.selected ? work.detail ? <Suspense fallback={<div className="loading-state">正在打开小说…</div>}><ProjectWorkspace focusMode={focusMode} toggleFocus={() => setFocusMode(value => !value)} draftCache={drafts} key={workspaceKey} structureFocus={structureFocus?.projectId === work.detail.project.id && structureFocus.generation === generation ? structureFocus : undefined} materialFocus={materialFocus?.projectId === work.detail.project.id && materialFocus.generation === generation ? materialFocus : undefined} materialUpdate={openMaterialUpdate} structureBilling={taskId => openBilling({ projectId: work.detail!.project.id, structurePlanTaskId: taskId })} materialBilling={taskId => openBilling({ projectId: work.detail!.project.id, creationUpdateTaskId: taskId })} allowImages={work.capabilities?.images ?? false} imageSettings={openSettings} jobBilling={jobId => openBilling({ projectId: work.detail!.project.id, jobId })} reviewBilling={taskId => openBilling({ projectId: work.detail!.project.id, bookReviewTaskId: taskId })} completionBilling={taskId => openBilling({ projectId: work.detail!.project.id, bookCompletionTaskId: taskId })} imageBilling={taskId => openBilling({ projectId: work.detail!.project.id, ...(taskId ? { imageTaskId: taskId } : {}) })} backups={() => setBackups(true)} detail={work.detail} jobDetail={work.jobDetail} selectJob={work.setJobId} connections={work.connections} allowFixture={work.capabilities?.fixture ?? false} allowExtensions={work.capabilities?.extensions ?? false} refresh={work.refresh}/></Suspense> : <div className="loading-state">正在读取小说…</div> : <Bookshelf version={work.version} changes={() => setUpdatesOpen(true)} key={shelfArchive ? 'archive' : 'active'} projects={work.projects} images={work.capabilities?.images ?? false} archived={shelfArchive}
      open={openProject} create={() => setCreating(true)} importBackup={() => setImporting(true)} viewArchive={() => toLibrary(true)}/>}</main>
  </div>{!shelfLayout ? <><WorkspacePanel compact={compact} id="agent-panel" label="Agent" className="agent-panel" open={agentOpen} close={() => setAgentOpen(false)}><div className="agent-header">
    {billing || extensions ? <strong>{billing ? '费用说明' : '方法与资料'}</strong> :
      !hasActivity ? <strong>任务控制</strong> :
      <ChoiceStrip className="agent-tabs" label="右侧工具" value={agentView} onChoose={setAgentView}
        choices={[{ id: 'agent', label: 'Agent' }, { id: 'tasks', label: '任务控制' }]}/>}
    </div>
    <div className="agent-body" data-view={agentView}>
      {!billing && !extensions && agentView === 'tasks' && work.detail && work.detail.jobs.length > 1 ?
        <label className="task-switch">写作任务
          <select aria-label="查看写作任务" value={work.jobDetail?.job.id ?? ''} onChange={event => work.setJobId(event.target.value)}>
            {work.detail.jobs.map((job, index) => <option key={job.id} value={job.id}>
              {work.detail!.jobs.length - index} · {job.revision?.selection ? '选段改稿' : job.kind === 'append' ? '续写' : job.kind === 'import' ? '导入' : '修订'} · 第 {job.startChapter} 章起 · {job.reason === 'selection-ready' ? '建议已就绪' : statuses[job.status]}
            </option>)}
          </select>
        </label> : null}
      {billing ? <aside className="inspector billing-info"><h2>费用口径</h2><p className="muted">服务商报告是请求返回或事后核对的金额；估算使用请求当时的报价。两者分别显示。</p><p className="muted">未知不是零。失败与取消也可能产生费用，原记录会保留。</p><p className="muted">ChatGPT、Copilot 订阅用量单列，不换算成 API 金额。当前连接变更不会改写历史来源。</p><p className="form-hint">此处只统计本应用记录，不是整个账号或银行卡账单。</p></aside> : extensions ? <ExtensionsInfo/> : work.detail ? <WritingControl showActivity={agentView === 'agent'} structurePlan={openStructurePlan} materialUpdate={openMaterialUpdate} key={`${workspaceKey}:${work.jobDetail?.job.id ?? "none"}`} detail={work.detail} jobDetail={work.jobDetail} connections={work.connections} allowFixture={work.capabilities?.fixture ?? false} refresh={work.refresh} selectJob={work.setJobId} billing={() => openBilling({ projectId: work.detail!.project.id, ...(work.jobDetail?.job.structurePlanTaskId ? { structurePlanTaskId: work.jobDetail.job.structurePlanTaskId } : work.jobDetail?.job.materialUpdateTaskId ? { creationUpdateTaskId: work.jobDetail.job.materialUpdateTaskId } : work.jobDetail ? { jobId: work.jobDetail.job.id } : {}) })} settings={openSettings} extensions={() => { leaveAgent(); setExtensions(true); setSettings(false); setBilling(null); }}/> : null}
    <div className="revision-host" ref={setRevisionHost} hidden={agentView !== 'agent' || settings || extensions || !!billing}/>
  </div></WorkspacePanel></> : null}
  <footer className="statusbar">
    <span><i className={work.error ? 'offline' : ''}/>{work.error ? '连接中断' : work.loading ? '正在读取' : '就绪'}</span>
    <span id="writer-status"/><span id="selection-status"/>
    {work.detail && !settings && !billing && !extensions && <ModelStatus detail={work.detail} task={work.jobDetail} connections={work.connections}/>}
    {work.detail && !settings && !billing && !extensions ?
      <span>{work.detail.chapters.length} 章 <span className="status-separator"/> {work.detail.chapters.reduce((sum, chapter) => sum + chapter.characters, 0).toLocaleString('zh-CN')} 字</span>
      : <span>NovelCreater</span>}
  </footer>
  {importing ? <BackupImport projects={work.projects} close={() => setImporting(false)} restored={restored}/> : null}
  {backups && work.detail ? <ProjectBackups key={work.selected} detail={work.detail} close={() => setBackups(false)} restored={restored} changed={id => { setBackups(false); work.reopenProject(id); }}/> : null}
  {creating ? <ProjectCreate close={() => setCreating(false)} created={(project, fromMaterials) => {
    setCreating(false);
    openProject(project.id);
    if (fromMaterials) setMaterialFocus({ projectId: project.id, generation: 0, nonce: Date.now() });
    work.refresh();
  }}/> : null}
  </div></AgentWorkspace.Provider>;
}
