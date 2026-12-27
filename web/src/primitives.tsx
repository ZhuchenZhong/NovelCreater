import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { AuthorDesk } from './author-desk';
import type { ReactNode, RefObject } from 'react';
import { X, FileText } from 'lucide-react';
import type { PublicJob } from './types';
import { statuses } from './labels';
import { isEvidenceFormat } from './review-format';

export function Status({ job }: { job: PublicJob }) {
  if (job.revision?.selection && job.reason === 'selection-ready') return <span className="status status-completed"><i/>建议已生成</span>;
  return <span className={`status status-${job.status}`}><i />{job.status === 'running' && job.activity?.startsWith('creation-') ? '设计中' : statuses[job.status]}</span>;
}
export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="empty"><FileText size={28}/><h3>{title}</h3>{children ? <p>{children}</p> : null}{action}</div>;
}
export function RawData({ value, label = '查看原始数据' }: { value: unknown; label?: string }) {
  const [open, setOpen] = useState(false);
  return <details className="raw-audit" onToggle={event => setOpen(event.currentTarget.open)}><summary>{label}</summary>{open ? <pre>{JSON.stringify(value, null, 2) ?? String(value)}</pre> : null}</details>;
}
type Citation = {
  revisionId?: string; sourceId?: string; candidateId?: string; textHash?: string;
  sourceHash?: string; start: number; end: number; quote: string;
};

export function EvidenceLink({ evidence, prose = true }: { evidence: Citation; prose?: boolean }) {
  const desk = useContext(AuthorDesk);
  const source = evidence.revisionId ?? evidence.sourceId ?? evidence.candidateId;
  if (!prose || !desk || !source) return null;
  const { start, end, quote, textHash, sourceHash } = evidence;
  return <button className="evidence-link" type="button" onClick={() => desk.view({
    source, start, end, quote, textHash: textHash ?? sourceHash,
  })}>查看原文</button>;
}
export function Evidence({ spans }: { spans: unknown }) {
  if (!isEvidenceFormat(spans)) return <div className="evidence incomplete-evidence"><p className="warning">原始依据格式不完整，不能作为已核实的正文依据展示。</p><RawData value={spans} label="查看原始依据"/></div>;
  return <div className="evidence">{spans.map((span, index) => <blockquote key={`${span.revisionId}-${span.start}-${index}`}><p>{span.quote}</p><footer>正文依据 · {span.start + 1}–{span.end} 字 <EvidenceLink evidence={span}/></footer></blockquote>)}</div>;
}
type ModalProps = {
  title: string;
  children: ReactNode;
  close: () => void;
  locked?: boolean;
  initialFocus?: RefObject<HTMLElement | null>;
  variant?: 'standard' | 'wide' | 'backup';
};

export function Modal({ title, children, close, initialFocus, locked = false, variant = 'standard' }: ModalProps) {
  const wide = variant !== 'standard';
  const className = wide ? 'modal extension-modal' + (variant === 'backup' ? ' backup-modal' : '') : 'modal';
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    // Close while mounted. Waiting until after removal loses the native
    // dialog's return-focus target, particularly after Escape.
    const element = dialog.current!;
    const previous = document.activeElement;
    element.showModal();
    initialFocus?.current?.focus({ preventScroll: true });
    return () => {
      element.close();
      if (previous instanceof HTMLElement && previous.isConnected && !previous.closest('[inert]')) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [initialFocus]);
  return <dialog ref={dialog} aria-label={title} className={className}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!locked) close(); }}>
    <div className="modal-head">
      <h2>{title}</h2>
      <button type="button" className="icon-button" onClick={close} disabled={locked}
        aria-label={wide ? '关闭' + title : '关闭窗口'}><X size={18} aria-hidden="true"/></button>
    </div>
    {wide ? <div className="extension-modal-body">{children}</div> : children}
  </dialog>;
}
