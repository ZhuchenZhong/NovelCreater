import type { Project } from './types';

// Never store excerpts or drafts in browser storage. An offset only applies to
// the specified edition of the chapter, within the same restoration generation.
export interface Anchor { source: string; offset: number; continuous: boolean }
interface Place extends Partial<Anchor> { id: string; generation: number; chapter: number; opened: number }
const key = 'novelcreater:reading-places';
let temporary: Place[] = [];
let useTemporary = false;
export function readingPlaces(): Place[] {
  if (useTemporary) return temporary;
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(data)) return data.filter(item => item && typeof item.id === 'string'
      && Number.isSafeInteger(item.generation) && Number.isSafeInteger(item.chapter) && item.chapter >= 0
      && Number.isFinite(item.opened) && Math.abs(item.opened) <= 8.64e15).slice(0, 50);
  } catch { /* Storage may be unavailable in a private browser. */ }
  return temporary;
}

export function readingPlace(project: Project, places = readingPlaces()) {
  return places.find(item => item.id === project.id && item.generation === (project.restoration?.generation ?? 0));
}

export function anchorFor(id: string, generation: number, source: string): Anchor | undefined {
  const item = readingPlaces().find(p => p.id === id && p.generation === generation && p.source === source);
  if (item && typeof item.offset === 'number' && Number.isSafeInteger(item.offset) && item.offset >= 0) {
    return { source, offset: item.offset, continuous: item.continuous === true };
  }
}

export function rememberPlace(id: string, generation: number, chapter: number, anchor?: Anchor) {
  const places = readingPlaces();
  const previous = places.find(p => p.id === id && p.generation === generation && p.chapter === chapter);
  temporary = [{ ...previous, ...anchor, id, generation, chapter, opened: Date.now() }, ...places.filter(item => item.id !== id)].slice(0, 50);
  try { localStorage.setItem(key, JSON.stringify(temporary)); }
  catch { useTemporary = true; }
}
