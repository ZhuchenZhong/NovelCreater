import { createContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { PanelDivider, type PanelId } from './PanelDivider';
import { X } from 'lucide-react';
import { isDismissKey } from './StudioControls';

export type WritingEntryRef = { jobId: string; sequence: number };
export function entryRef(event: import('./types').JobEvent): WritingEntryRef | null {
  if (typeof event.data.candidateId !== 'string' || !['check.recorded', 'chapter.staged', 'candidate.saved', 'chapter.committed'].includes(event.type)) return null;
  return { jobId: event.jobId, sequence: event.sequence };
}
export type AgentTarget = WritingEntryRef | 'suggestion' | 'jobs' | 'design' | 'plan' | 'canon' | 'materials' | 'candidate' | number;
export type VisitTarget = (target: AgentTarget) => void;
export const AgentWorkspace = createContext<{
  host: HTMLDivElement | null; open: () => void; visit: VisitTarget;
  destination?: { current: VisitTarget | null };
}>({ host: null, open: () => {}, visit: () => {} });

const compactQuery = matchMedia('(max-width: 900px)');

export function useWorkspacePanel(side: 'left' | 'right') {
  const [compact, setCompact] = useState(compactQuery.matches);
  const preference = 'novelcreater:panel:' + side;
  const desktopOpen = () => {
    try { return localStorage.getItem(preference) !== 'closed'; }
    catch { return true; }
  };
  const [open, setOpen] = useState(() => !compactQuery.matches && desktopOpen());
  useEffect(() => {
    if (compact) return;
    try { localStorage.setItem(preference, open ? 'open' : 'closed'); } catch { /* Keep working without storage. */ }
  }, [preference, compact, open]);
  useEffect(() => {
    // Update both together. A visible desktop pane must never briefly open as
    // a drawer, especially over a dialog that already owns focus.
    const changed = () => {
      setCompact(compactQuery.matches);
      setOpen(!compactQuery.matches && desktopOpen());
    };
    compactQuery.addEventListener('change', changed);
    return () => compactQuery.removeEventListener('change', changed);
  }, []);
  useEffect(() => {
    if (compact) return;
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.shiftKey || event.code !== 'KeyB'
        || !(event.ctrlKey || event.metaKey) || event.altKey !== (side === 'right')) return;
      if (document.querySelector('dialog[open], .studio-project.focus-mode')) return;
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest('input, textarea, select'))) return;
      const trigger = document.querySelector<HTMLButtonElement>(side === 'left'
        ? 'button[aria-controls="project-navigator"]' : 'button[aria-controls="agent-panel"]');
      if (!trigger) return;
      event.preventDefault();
      trigger.focus({ preventScroll: true });
      setOpen(value => !value);
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [compact, side]);
  return { compact, open, setOpen };
}

// The same subtree remains mounted when a desktop pane becomes a modal mobile drawer.
// This preserves unfinished instructions and the task controls across viewport changes.
export function WorkspacePanel({ id, label, className, compact, open, close, children }: {
  id: PanelId; label: string; className: string; compact: boolean; open: boolean; close: () => void; children: ReactNode;
}) {
  const [interactive, setInteractive] = useState(false);
  useEffect(() => setInteractive(true), []);
  const element = useRef<HTMLElement>(null), closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const panel = element.current;
    if (!panel || !compact || !open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const inerted: { element: HTMLElement; inert: boolean }[] = [];
    let branch: HTMLElement = panel;
    while (branch.parentElement && branch.parentElement !== document.documentElement) {
      for (const sibling of branch.parentElement.children) {
        if (sibling !== branch && sibling instanceof HTMLElement) {
          inerted.push({ element: sibling, inert: sibling.inert }); sibling.inert = true;
        }
      }
      branch = branch.parentElement;
    }
    panel.showPopover();
    panel.querySelector<HTMLButtonElement>('.panel-dismiss')?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (isDismissKey(event)) { event.preventDefault(); event.stopPropagation(); closeRef.current(); }
      if (event.key !== 'Tab') return;
      const focusable = [...panel.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex="0"]')].filter(node => node.getClientRects().length);
      const first = focusable[0], last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    panel.addEventListener('keydown', keydown);
    return () => {
      panel.removeEventListener('keydown', keydown);
      if (panel.matches(':popover-open')) panel.hidePopover();
      for (const saved of inerted) saved.element.inert = saved.inert;
      if (previous?.isConnected && !previous.inert) previous.focus({ preventScroll: true });
    };
  }, [compact, open]);
  return <aside ref={element} id={id} className={`workspace-panel ${className}`} hidden={!open} inert={!open} data-ready={interactive}
    popover={compact ? 'manual' : undefined} role={compact ? 'dialog' : undefined}
    aria-modal={compact && open ? true : undefined} aria-label={label}
    onClick={event => { if (compact && event.target === event.currentTarget) close(); }}>
    <div className="panel-surface"><button className="icon-button panel-dismiss" aria-label={`收起${label}`} onClick={close}><X size={18}/></button>{children}</div>
    {!compact ? <PanelDivider panel={id} label={label}/> : null}
  </aside>;
}
