import type { Project } from './types';

// Only navigation metadata is persisted. Quotes, manuscript edits and instructions stay in memory.
interface Place { id: string; generation: number; chapter: number; opened: number }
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

export function rememberPlace(id: string, generation: number, chapter: number) {
  temporary = [{ id, generation, chapter, opened: Date.now() }, ...readingPlaces().filter(item => item.id !== id)].slice(0, 50);
  try { localStorage.setItem(key, JSON.stringify(temporary)); }
  catch { useTemporary = true; }
}
