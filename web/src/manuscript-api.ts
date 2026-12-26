import type { ManuscriptEncoding, ManuscriptFormat, ManuscriptSection } from '../../src/manuscript/types';
import { authenticatedFetch, projectPath } from './api';
import { backupResponse } from './backup-api';

export type SplitRule = 'auto' | 'single' | 'markdown-h1' | 'markdown-h2' | 'markdown-h3';
export interface ManuscriptPreview {
  filename: string; format: ManuscriptFormat; encoding: ManuscriptEncoding; rawBytes: number;
  rawHash: string; textHash: string; codePoints: number; hanCharacters: number;
  sections: ManuscriptSection[]; warnings: string[]; projectFingerprint: string;
}
export interface TextPage { offset: number; text: string; length: number; total: number; nextOffset: number | null }
export interface ManuscriptInspection { inspectionId: string; preview: ManuscriptPreview }
export const manuscriptPath = (projectId: string) => `${projectPath(projectId)}/manuscripts`;
export async function inspectManuscript(projectId: string, file: File, settings: { encoding: ManuscriptEncoding; format: ManuscriptFormat; split: SplitRule }, id: string, signal: AbortSignal): Promise<ManuscriptInspection> {
  const query = new URLSearchParams({ ...settings, filename: file.name });
  return backupResponse(await authenticatedFetch(`${manuscriptPath(projectId)}/inspect?${query}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Novel-Inspection': id }, body: file, signal }));
}
