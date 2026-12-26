import type { AcceptedChapter, Lease, NovelJob } from '../core/types.js';
import type { ModelBudget } from '../core/model-usage.js';

export const MAX_MANUSCRIPT_BYTES = 16 * 1024 * 1024;
export const MAX_MANUSCRIPT_SECTIONS = 2000;
export const MAX_ACCEPTED_EXPORT_BYTES = 64 * 1024 * 1024;
export type ManuscriptFormat = 'txt' | 'md';
export type ManuscriptEncoding = 'utf-8' | 'gb18030';
/** Unicode code-point ranges cover every character, including headings and whitespace. */
export interface ManuscriptSection { title: string; start: number; end: number }
export interface CreateImportJob {
  filename: string; format: ManuscriptFormat; encoding: ManuscriptEncoding;
  rawBase64: string; sections: ManuscriptSection[]; expectedProjectFingerprint: string;
}
export interface ManuscriptSourceSummary {
  id: string; projectId: string; filename: string; format: ManuscriptFormat; encoding: ManuscriptEncoding;
  normalization: 'lf-bom-v1'; rawBytes: number; rawHash: string; textHash: string;
  codePoints: number; hanCharacters: number; chapterCount: number; splitHash: string; createdAt: number;
}
export interface ManuscriptSource extends ManuscriptSourceSummary { text: string; sections: ManuscriptSection[] }
export interface JobImport {
  sourceId: string; sourceHash: string; splitHash: string; filename: string; format: ManuscriptFormat;
  chapterCount: number; allowRewrite: boolean; configured: boolean;
}
export interface ImportChapter {
  sourceId: string; sourceOrder: number; chapter: number; title: string;
  start: number; end: number; text: string; textHash: string; allowRewrite: boolean;
}
export interface ConfigureImportJob {
  expectedFence: number; connectionId: string; budget: ModelBudget; allowRewrite: boolean;
}
/** All official versions and metadata are copied from one read transaction. */
export interface AcceptedExportSnapshot {
  project: { id: string; title: string };
  chapters: (AcceptedChapter & { title?: string; sourceFormat?: ManuscriptFormat })[];
  createdAt: number;
}
export interface ManuscriptStoreApi {
  createImportJob(projectId: string, input: CreateImportJob): NovelJob;
  getJobImport(projectId: string, jobId: string): JobImport | null;
  getImportChapter(lease: Lease): ImportChapter;
  configureImportJob(projectId: string, jobId: string, input: ConfigureImportJob): NovelJob;
  listManuscriptSources(projectId: string): ManuscriptSourceSummary[];
  getManuscriptSource(projectId: string, sourceId: string): ManuscriptSource;
  getManuscriptSourceBytes(projectId: string, sourceId: string): Uint8Array;
  getAcceptedExportSnapshot(projectId: string): AcceptedExportSnapshot;
}
