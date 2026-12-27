export interface SavedDraft { version: number; body: string | null; modified?: number }
export interface Entry { body: string; start: number; end: number }
export type SaveDraft = (body: string | null, version: number) => Promise<{ version: number; modified: number }>;
type State = { current: Entry; saving: boolean; modified?: number; error?: unknown; serial: number };
const position = (body: string): Entry => ({ body, start: 0, end: 0 });

// Keep at most one write in flight. Advancing through snapshots (rather than
// aborting a request) makes the server's version check work across tabs.
export class DraftBuffer {
  private past: Entry[] = [];
  private future: Entry[] = [];
  private groupedAt = 0;
  private listeners = new Set<() => void>();
  private writing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private composing = false;
  private state: State;
  private version: number;
  private onDisk: string;
  constructor(readonly original: string, saved: SavedDraft, private save: SaveDraft) {
    this.version = saved.version;
    this.onDisk = saved.body ?? original;
    this.state = { current: position(this.onDisk), saving: false, modified: saved.modified, serial: 0 };
  }
  snapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  get dirty() { return this.state.current.body !== this.onDisk || !!this.writing; }
  get canUndo() { return !!this.past.length; }
  get canRedo() { return !!this.future.length; }
  discarded(version: number) {
    if (this.dirty || version <= this.version) return;
    this.version = version;
    this.past = []; this.future = []; this.onDisk = this.original;
    this.update({ current: position(this.original), error: undefined, modified: undefined, serial: this.state.serial + 1 });
  }
  private update(change: Partial<State>) {
    this.state = { ...this.state, ...change };
    this.listeners.forEach(listener => listener());
  }
  edit(next: Entry, prev: Pick<Entry, 'start' | 'end'>, group = false, composing = false) {
    this.composing = composing;
    clearTimeout(this.timer);
    const current = this.state.current;
    if (current.body === next.body) { if (!composing) void this.flush(); return; }
    const now = Date.now();
    if (!group || !this.groupedAt || now - this.groupedAt > 950 || prev.start !== current.start || prev.end !== current.end) {
      this.past.push({ ...current, start: prev.start, end: prev.end });
      if (this.past.length > 60) this.past.shift();
    }
    this.future = [];
    this.groupedAt = group ? now : 0;
    this.update({ current: next, serial: this.state.serial + 1 });
    if (composing || group) {
      if (!this.state.error) this.update({ saving: true });
      if (!composing) this.timer = setTimeout(() => { void this.flush(); }, 280);
    } else void this.flush();
  }
  step(undo: boolean) {
    const from = undo ? this.past : this.future, to = undo ? this.future : this.past;
    const entry = from.pop();
    if (!entry) return;
    to.push(this.state.current);
    this.groupedAt = 0;
    this.update({ current: entry, serial: this.state.serial + 1 });
    void this.flush();
  }
  async flush(retry = false) {
    this.composing = false;
    clearTimeout(this.timer);
    if (retry) this.update({ error: undefined });
    if (this.writing) return this.writing;
    if (!this.dirty || this.state.error) {
      if (this.state.saving) this.update({ saving: false });
      return;
    }
    this.update({ saving: true });
    this.writing = Promise.resolve().then(async () => {
      try {
        while (!this.composing && this.onDisk !== this.state.current.body) {
          const next = this.state.current.body;
          const result = await this.save(next === this.original ? null : next, this.version);
          this.version = result.version;
          this.onDisk = next;
          this.update({ modified: result.modified });
        }
      } catch (error) { this.update({ error }); }
      finally { this.writing = undefined; this.update({ saving: false }); }
    });
    return this.writing;
  }
}

export function findInText(body: string, query: string) {
  if (!query) return [];
  const hits: number[] = [];
  for (let i = body.indexOf(query); i >= 0; i = body.indexOf(query, i + query.length)) hits.push(i);
  return hits;
}

export function replaceText(body: string, start: number, end: number, value: string) {
  const next = body.slice(0, start) + value + body.slice(end);
  if (next.length > 100000 || !next.isWellFormed()) return null;
  return { body: next, start, end: start + value.length };
}
