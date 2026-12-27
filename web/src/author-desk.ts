import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { api, messageOf, projectPath } from './api';
import { DraftBuffer } from './draft-buffer';
import type { SavedDraft } from './draft-buffer';
import type { AcceptedChapter } from './types';

export type Passage = { source: string; start: number; end: number; quote: string; chapter?: number; textHash?: string; draftHash?: string | null; copy?: { draft: DraftBuffer; body: string } };
export type Mark = Passage & { id: string; chapter: number; created: number; note: string };
type DraftInfo = { chapter: number; source: string; characters: number; modified: number; version: number };
export type DeskIndex = { generation: number; drafts: DraftInfo[]; marks: Mark[] };
export type SelectionRequest = { chapter: number; source: string; at: number; end: number; action: 'edit' | 'read' | 'locate' | 'quote'; nonce: number };
export type Tool = 'search' | 'marks' | 'drafts' | 'commands';
export type EditSelection = { source: string; chapter: number; body: string; start: number; end: number;
  mode: import('../../src/core/selection').SelectionMode; draft?: DraftBuffer };
export interface DeskContext {
  projectId: string; generation: number; locked: boolean; title: string;
  spaced: boolean;
  discarded?: { source: string; version: number };
  discard: (item: { source: string; version: number }) => void;
  suggest: (input: EditSelection) => void;
  canSuggest: boolean;
  revisionOpen: boolean;
  setRevisionOpen: (active: boolean) => void;
  proposal: string | null;
  showProposal: (jobId: string | null) => void;
  view: (passage: Passage) => void;
  annotate: (passage: Passage, bookmark?: boolean) => void;
  navigate: (chapter: number, source: string, action: SelectionRequest['action'], at?: number, end?: number) => void;
  request: SelectionRequest | null; consume: (nonce: number) => boolean; open: (tool: Tool) => void;
  selection: (text: string) => void;
}
export const AuthorDesk = createContext<DeskContext | null>(null);
export function useDesk() {
  const desk = useContext(AuthorDesk);
  if (!desk) throw new Error('Missing manuscript workspace');
  return desk;
}
export function deskUrl(id: string) { return projectPath(id) + '/desk'; }
export function downloadText(title: string, text: string, json = false) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: (json ? 'application/json' : 'text/plain') + ';charset=utf-8' }));
  link.download = title.replace(/[\\\/:*?"<>|\u0000-\u001f]/gu, '_').slice(0, 100) + (json ? '.json' : '.txt');
  link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

const pending = new Map<string, DraftBuffer>();
export async function flushCopies(projectId: string) {
  const changes = Array.from(pending).filter(([key]) => JSON.parse(key)[0] === projectId).map(([, buffer]) => buffer);
  await Promise.all(changes.map(buffer => buffer.flush()));
  return !changes.some(buffer => buffer.dirty || buffer.snapshot().error);
}

function leave(event: BeforeUnloadEvent) {
  if (![...pending.values()].some(draft => draft.dirty)) return;
  event.preventDefault(); event.returnValue = true;
}

function retain(key: string, buffer: DraftBuffer) {
  // Retain an unsaved working copy across navigation, including failed writes.
  if (buffer.dirty) {
    if (!pending.size) window.addEventListener('beforeunload', leave);
    pending.set(key, buffer);
  } else if (pending.get(key) === buffer) {
    pending.delete(key);
    if (!pending.size) window.removeEventListener('beforeunload', leave);
  }
}

export function useDraft(chapter: AcceptedChapter, generation: number) {
  const { projectId, candidateId: source, chapter: number } = chapter;
  const { discarded } = useDesk();
  const key = JSON.stringify([projectId, generation, source]);
  const url = deskUrl(projectId);
  const [draft, setDraft] = useState<DraftBuffer | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const current = useRef<DraftBuffer | null>(null);
  useEffect(() => {
    if (discarded?.source === source) draft?.discarded(discarded.version);
  }, [draft, discarded, source]);
  useEffect(() => {
    let live = true;
    const abort = new AbortController();
    const retained = pending.get(key);
    setError('');
    if (retained) { current.current = retained; setDraft(retained); }
    else {
      setDraft(null);
      void api<SavedDraft & { generation: number }>(url + '/draft/' + encodeURIComponent(source), { signal: abort.signal }).then(saved => {
        if (!live) return;
        if (saved.generation !== generation) { setError('书库已恢复，请刷新后再编辑。'); return; }
        const buffer = new DraftBuffer(chapter.text, saved, (body, version) => api(url + '/draft', {
          method: 'POST', body: { generation, chapter: number, source, body, version },
        }));
        buffer.subscribe(() => retain(key, buffer));
        current.current = buffer;
        setDraft(buffer);
      }).catch(reason => { if (live) setError(messageOf(reason)); });
    }
    return () => { live = false; abort.abort(); void current.current?.flush(); };
  }, [url, key, source, generation, number, attempt, chapter.text]);
  function reload() {
    if (draft?.dirty && (draft.snapshot().saving || !confirm('放弃本窗口未保存的文字，重新读取书库中的草稿？'))) return;
    if (draft) { pending.delete(key); if (!pending.size) window.removeEventListener('beforeunload', leave); }
    current.current = null;
    setAttempt(n => n + 1);
  }
  return { draft, error, reload };
}
