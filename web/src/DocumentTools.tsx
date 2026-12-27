import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, RefObject } from 'react';
import { Check, ChevronDown, FileText, FolderOpen, Contact, Minus, Plus, RotateCcw, Type, X } from 'lucide-react';
import { ChoiceStrip, isDismissKey, useViewSetting } from './StudioControls';
import type { ChapterSummary } from './types';

const tabLimit = 8;
type DocumentId = number | string;
function restoreTabs(key: string) {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    if (Array.isArray(saved)) return [...new Set<DocumentId>(saved.filter(n => typeof n === 'string' || Number.isSafeInteger(n) && n > 0))].slice(-tabLimit);
  } catch { /* No session storage. */ }
  return [];
}

// Open tabs are navigation state, not documents. Never cache the text or the
// accepted candidate ID here. The parent resolves each chapter's live edition.
export function ChapterTabs({ group, projectId, generation, chapters, current: activeChapter, section, select, resources, resource }: {
  group: string; projectId: string; generation: number; chapters: ChapterSummary[];
  current: number | null; section: string; select: (chapter: number | null) => void;
  resources: [string, string][]; resource: (id: string) => void;
}) {
  const key = 'novelcreater:tabs:' + projectId + ':' + generation;
  const [saved, save] = useState(() => restoreTabs(key));
  const ref = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const moveFocus = useRef(false);
  const titles = new Map(resources);
  const title = (n: DocumentId | null) => typeof n === 'string' ? titles.get(n)! : n ? '第 ' + n + ' 章' : '稿件';
  const current = activeChapter ?? (titles.has(section) ? section : null);
  const open = saved.filter(n => typeof n === 'string' ? titles.has(n) : chapters.some(ch => ch.chapter === n));
  if (current && !open.includes(current)) open.push(current);
  if (open.length > tabLimit) open.shift();
  const ids: (DocumentId | null)[] = current ? open : [null, ...open];
  const serialized = JSON.stringify(open);
  useLayoutEffect(() => {
    if (JSON.stringify(saved) !== serialized) save(open);
    try { sessionStorage.setItem(key, JSON.stringify(open.filter(id => typeof id !== 'string' || !id.startsWith('sheet:')))); } catch { /* In-memory tabs still work. */ }
    const active = ref.current?.querySelector<HTMLButtonElement>('[aria-selected=true]');
    if (!active) return;
    if (moveFocus.current) { moveFocus.current = false; active.focus({ preventScroll: true }); }
    const bar = ref.current!;
    const reveal = () => {
      const slot = active.parentElement;
      if (!slot || !bar.clientWidth) return;
      const extra = menu.current?.offsetWidth ?? 0;
      const room = bar.clientWidth + (extra ? extra + (parseFloat(getComputedStyle(bar.parentElement!).columnGap) || 0) : 0);
      const total = Array.from(bar.children).reduce((n, tab) => n + (tab as HTMLElement).offsetWidth, 0);
      bar.toggleAttribute('data-overflow', total > room + 1);
      const left = slot.offsetLeft, right = left + slot.offsetWidth;
      if (left < bar.scrollLeft) bar.scrollLeft = left;
      else if (right > bar.scrollLeft + bar.clientWidth) bar.scrollLeft = right - bar.clientWidth;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(bar);
    for (const slot of bar.children) observer.observe(slot);
    return () => observer.disconnect();
  }, [key, serialized, current, section]);
  function go(n: DocumentId | null) {
    if (menu.current) menu.current.open = false;
    if (current === n) { ref.current?.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus(); return; }
    moveFocus.current = true;
    if (typeof n === 'string') resource(n);
    else select(n);
  }
  function close(n: DocumentId) {
    const i = open.indexOf(n);
    const remaining = open.filter(item => item !== n);
    save(remaining);
    moveFocus.current = true;
    if (current === n) go(remaining[i] ?? remaining[i - 1] ?? null);
  }
  function keydown(event: KeyboardEvent<HTMLButtonElement>, n: DocumentId | null, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    if (event.key === 'Delete' && n) { event.preventDefault(); close(n); return; }
    const pos = event.key === 'ArrowRight' ? (index + 1) % ids.length
      : event.key === 'ArrowLeft' ? (index + ids.length - 1) % ids.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? ids.length - 1 : -1;
    if (pos >= 0) { event.preventDefault(); if (index !== pos) go(ids[pos]); }
  }
  return <><div className="document-tabs" ref={ref} role="tablist" aria-label="打开的文档">
    {ids.map((n, i) => {
      const label = title(n);
      const active = n === current;
      return <div className="tab-slot" key={n ?? 'section'} data-active={active} role="presentation"
        onAuxClick={event => { if (event.button === 1 && n && (n !== 'overview' || ids.length > 1)) { event.preventDefault(); close(n); } }}>
        <button className="tab-link" type="button" role="tab" tabIndex={active ? 0 : -1} aria-selected={active}
          id={active ? 'active-document-tab' : undefined} aria-controls="current-document" title={label}
          onClick={() => { if (!active) go(n); }} onKeyDown={event => keydown(event, n, i)}>
          {typeof n === 'string' ? n.startsWith('sheet:') ? <Contact size={14}/> : <FolderOpen size={14}/> : <FileText size={14}/>}<span className={active ? 'document-tab' : undefined}>{label}</span>
        </button>
        {n && (n !== 'overview' || ids.length > 1) ? <button type="button" aria-label={'关闭' + label + '标签'} className="close-tab"
          onClick={() => close(n)} tabIndex={active ? 0 : -1}><X size={13}/></button> : null}
      </div>;
    })}
  </div>
    {ids.length > 1 && <details className="tab-index" name={group} ref={menu}>
      <summary title="切换文档" aria-label="切换文档"><ChevronDown size={15}/></summary>
      <div className="open-documents">{ids.map(n =>
        <button key={n ?? 'section'} aria-current={n === current ? 'page' : undefined} onClick={() => go(n)}>
          <span>{title(n)}</span>{n === current && <Check size={14}/>}
        </button>)}</div>
    </details>}
  </>;
}

// Preserve native disclosures and form controls, including browser focus on
// Select. Close only the active toolbar popup, never a chapter review below.
export function useDocumentMenus(ref: RefObject<HTMLDivElement | null>, view: string) {
  const group = useId();
  useEffect(() => {
    const toolbar = ref.current;
    if (!toolbar) return;
    const menu = () => toolbar.querySelector<HTMLDetailsElement>('details[open]');
    const dismiss = (event: Event) => {
      const open = menu();
      if (open && event.target instanceof Node && !open.contains(event.target)) open.open = false;
    };
    function escape(event: globalThis.KeyboardEvent) {
      if (!isDismissKey(event) || document.querySelector('dialog[open]')) return;
      const open = menu();
      if (open) {
        event.stopPropagation();
        event.preventDefault();
        open.open = false;
        open.querySelector('summary')?.focus();
      }
    }
    // Resetting the layout disables the reset button and moves focus to
    // the document body. Escape should still dismiss the open toolbar menu.
    document.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
      const open = menu();
      if (open) open.open = false;
    };
  }, [view, ref]);
  return group;
}

const sizes = ['14', '15', '16', '17', '18', '19', '20', '21', '22', '23', '24'] as const;
export function useReadingStyle() {
  const [font, setFont] = useViewSetting('reading-font', ['serif', 'sans'] as const, 'serif');
  const [size, setSize] = useViewSetting('reading-size', sizes, '16');
  const [leading, setLeading] = useViewSetting('reading-height', ['1.65', '1.9', '2.25'] as const, '1.9');
  const [width, setWidth] = useViewSetting('reading-width', ['650', '800', '1024'] as const, '800');
  const [theme, setTheme] = useViewSetting('reading-paper', ['white', 'warm', 'night'] as const, 'white');
  const [spacing, setSpacing] = useViewSetting('reading-gap', ['0', '8', '16'] as const, '0');
  const style = {
    '--reader-family': font === 'serif' ? 'var(--serif)' : '"Noto Sans SC Variable", "Microsoft YaHei", sans-serif',
    '--reader-size': size + 'px', '--reader-height': leading, '--reader-width': width + 'px', '--reader-gap': spacing + 'px',
  } as CSSProperties;
  return { style, font, size, leading, setFont, setSize, setLeading, theme, setTheme, width, setWidth, spacing, setSpacing };
}

export function ReadingStyleMenu({ group, settings }: { group: string; settings: ReturnType<typeof useReadingStyle> }) {
  const { font, setFont, size, setSize, leading, setLeading, theme, setTheme, width, setWidth } = settings;
  const i = sizes.indexOf(size);
  const normal = font === 'serif' && size === '16' && leading === '1.9' && theme === 'white' && width === '800' && settings.spacing === '0';
  return <details name={group} className="reader-menu">
    <summary aria-label="阅读排版" title="阅读排版"><Type size={16}/></summary>
    <div className="reader-options" role="group" aria-label="阅读排版设置">
      <div><strong>阅读排版</strong>
        <button className="reset-layout" disabled={normal} onClick={() => { setFont('serif'); setSize('16'); setLeading('1.9'); setWidth('800'); setTheme('white'); settings.setSpacing('0'); }}>
          {normal ? <Check size={13}/> : <RotateCcw size={13}/>}默认排版
        </button>
      </div>
      <div>字体<ChoiceStrip className="font-choice" label="正文字体" value={font} onChoose={setFont}
        choices={[{ id: 'serif', label: '宋体' }, { id: 'sans', label: '黑体' }]}/></div>
      <div>字号<div className="reader-size">
        <button className="icon-button" aria-label="减小字号" disabled={!i} onClick={() => setSize(sizes[i - 1])}><Minus size={15}/></button>
        <output aria-label="正文字号">{size}</output>
        <button className="icon-button" aria-label="增大字号" disabled={i === sizes.length - 1} onClick={() => setSize(sizes[i + 1])}><Plus size={15}/></button>
      </div></div>
      <div>行距<ChoiceStrip className="leading-choice" label="正文行距" value={leading} onChoose={setLeading}
        choices={[{ id: '1.65', label: '紧凑' }, { id: '1.9', label: '适中' }, { id: '2.25', label: '宽松' }]}/></div>
      <div>栏宽<ChoiceStrip className="leading-choice" label="正文栏宽" value={width} onChoose={setWidth}
        choices={[{ id: '650', label: '窄' }, { id: '800', label: '适中' }, { id: '1024', label: '宽' }]}/></div>
      <div>段距<ChoiceStrip className="leading-choice" label="正文段距" value={settings.spacing} onChoose={settings.setSpacing}
        choices={[{ id: '0', label: '原稿' }, { id: '8', label: '8 px' }, { id: '16', label: '16 px' }]}/></div>
      <div>纸色<ChoiceStrip className="leading-choice" label="阅读纸色" value={theme} onChoose={setTheme}
        choices={[{ id: 'white', label: '白纸' }, { id: 'warm', label: '暖色' }, { id: 'night', label: '夜间' }]}/></div>
    </div>
  </details>;
}
