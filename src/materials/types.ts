import type { Lease, NovelJob, Project } from '../core/types.js';
import type { DocumentFailureCode, DocumentIssue, DocumentSegment, DOCUMENT_RECIPES } from './document-types.js';
import type { ImageArtifact, ImageFailureCode, ImageSourceGeometry, PreparedImageView, IMAGE_RECIPE } from './image-types.js';
import type { ModelRequest } from '../core/model-usage.js';

export const MATERIAL_FORMATS = ['txt', 'md', 'docx', 'pdf', 'png', 'jpeg', 'webp'] as const;
export type MaterialFormat = typeof MATERIAL_FORMATS[number];
export const MATERIAL_ENCODINGS = ['utf-8', 'gb18030', 'binary'] as const;
export type MaterialEncoding = typeof MATERIAL_ENCODINGS[number];
export const MATERIAL_PURPOSES = ['requirement', 'idea', 'research', 'style', 'existing-prose'] as const;
export type MaterialPurpose = typeof MATERIAL_PURPOSES[number];
export const MATERIAL_LIMITS = Object.freeze({
  fileBytes: 16 * 1024 * 1024, projectFiles: 100, projectVersions: 10_000,
  projectRawBytes: 256 * 1024 * 1024, projectTextBytes: 256 * 1024 * 1024, projectImageViewBytes: 256 * 1024 * 1024,
  pageItems: 20, pageUnits: 16_000, textCodePoints: 12_000, reads: 64, readUnits: 96_000,
});
export const MATERIAL_IMAGE_READ_LIMITS = Object.freeze({ images: 1, viewBytes: 1024 * 1024, deliveries: 64 });
/** Exact immutable source. Equal bytes never merge logical materials. */
export interface MaterialVersionRef { materialId: string; version: number; hash: string }
export type TextMaterialExtraction = { recipe: 'text-lf-bom-v1'; status: 'ready'; textHash: string; textBytes: number; codePoints: number }
  | { recipe: 'text-lf-bom-v1'; status: 'failed'; error: string };
export type MaterialDocumentRuntimeCode = 'DOCUMENT_TIMEOUT' | 'DOCUMENT_OUTPUT_LIMIT' | 'DOCUMENT_RUNTIME_FAILED';
export interface MaterialDocumentSummary { artifactHash: string; coverage: 'text-only'; issues: DocumentIssue[] }
export interface MaterialDocumentWindow extends MaterialDocumentSummary { segments: DocumentSegment[] }
export type DocumentMaterialExtraction = ({ recipe: typeof DOCUMENT_RECIPES[keyof typeof DOCUMENT_RECIPES] } & (
  (MaterialDocumentSummary & { status: 'ready'; textHash: string; textBytes: number; codePoints: number })
  | (MaterialDocumentSummary & { status: 'failed'; error: DocumentFailureCode })
  | { status: 'unprocessed'; error: MaterialDocumentRuntimeCode }
));
export interface MaterialTextOnlyAcceptance { artifactHash: string }
export const IMAGE_REFERENCE_TARGETS = ['character', 'scene', 'item', 'mood', 'other'] as const;
export interface MaterialImageReference { target: typeof IMAGE_REFERENCE_TARGETS[number]; description: string; focus: string[] }
export type ImageMaterialExtraction = { recipe: typeof IMAGE_RECIPE; artifactHash: string } & (
  { status: 'prepared'; source: ImageSourceGeometry; view: PreparedImageView }
  | { status: 'failed'; error: ImageFailureCode }
);
export interface MaterialImageView { source: MaterialVersionRef; artifactHash: string; artifact: ImageArtifact }
export interface MaterialVersion extends MaterialVersionRef {
  projectId: string; previous: MaterialVersionRef | null;
  filename: string; title: string; sourceNote: string;
  format: MaterialFormat; encoding: MaterialEncoding; purpose: MaterialPurpose;
  selected: boolean; hidden: boolean;
  rawHash: string; rawBytes: number;
  extraction: TextMaterialExtraction | DocumentMaterialExtraction | ImageMaterialExtraction;
  /** Document-only confirmation tied to this immutable extraction. */
  acceptedTextOnly?: MaterialTextOnlyAcceptance;
  /** Image-only user intent, never a canonical entity binding or observation. */
  imageReference?: MaterialImageReference;
  createdAt: number;
}
/** Trusted UI/host mutation only. Replacing bytes or metadata always creates a version. */
export interface SaveMaterialInput {
  materialId?: string; expected?: MaterialVersionRef;
  filename: string; title: string; sourceNote: string;
  format: MaterialFormat; encoding: MaterialEncoding; purpose: MaterialPurpose;
  selected: boolean; hidden: boolean;
  /** Required for a new material; omitted on metadata-only changes. */
  rawBase64?: string;
  /** Omitted metadata updates inherit; null clears. New bytes never inherit. */
  acceptedTextOnly?: MaterialTextOnlyAcceptance | null;
  /** Omitted metadata updates inherit; null resets to other/empty. New bytes do not inherit. */
  imageReference?: MaterialImageReference | null;
}
export interface MaterialListQuery {
  query?: string; purpose?: MaterialPurpose; selected?: boolean; includeHidden?: boolean;
  limit?: number; cursor?: string;
}
export interface MaterialListPage {
  items: MaterialVersion[]; nextCursor: string | null; total: number; skipped: number; truncated: boolean;
}
export interface MaterialTextPage {
  source: MaterialVersionRef; textHash: string; start: number; end: number; text: string;
  total: number; nextOffset: number | null;
  document?: MaterialDocumentWindow;
}
/** Host-created admission, checked again on every tool read and submit. */
export interface MaterialCreationBinding {
  inputHash: string; creationRevision: number; creationHash: string; attemptKey: string;
}
export interface MaterialReadScope {
  version: 'material-read-v1' | 'material-read-v2'; id: string; projectId: string; jobId: string;
  binding: MaterialCreationBinding; sources: MaterialVersionRef[]; generation: number;
  createdAt: number; sealed: boolean;
  limits: { pageItems: number; pageUnits: number; textCodePoints: number; reads: number; readUnits: number };
}
export type MaterialReadQuery =
  | { kind: 'list'; query?: string; purpose?: MaterialPurpose; limit?: number; cursor?: string }
  | { kind: 'search'; query: string; source?: MaterialVersionRef; limit?: number; cursor?: string }
  | { kind: 'text'; source: MaterialVersionRef; offset: number; limit?: number }
  | { kind: 'image'; source: MaterialVersionRef };
export interface MaterialImageReadResult {
  kind: 'image'; source: MaterialVersionRef; artifactHash: string; view: PreparedImageView; reference: MaterialImageReference;
}
export interface MaterialReadHit { source: MaterialVersionRef; textHash: string; start: number; end: number; text: string; document?: MaterialDocumentWindow }
export type MaterialReadResult =
  | { kind: 'list'; items: MaterialVersion[]; total: number; nextCursor: string | null; skipped: number; truncated: boolean }
  | { kind: 'search'; items: MaterialReadHit[]; nextCursor: string | null; skipped: number; truncated: boolean }
  | ({ kind: 'text' } & MaterialTextPage)
  | MaterialImageReadResult;
/** Job-relative request ordinal, stable when restore renumbers global event sequences. */
export interface MaterialImageRequestAnchor { ordinal: number; requestId: string | null }
export interface MaterialReadReceipt {
  id: string; scopeId: string; toolCallId: string; query: MaterialReadQuery;
  result: MaterialReadResult; resultHash: string; units: number; createdAt: number;
  /** Image receipts only; legacy and text receipts do not acquire this field. */
  requestAnchor?: MaterialImageRequestAnchor;
}
/** A source span attached to a concrete STRING in the submitted JSON content. */
export interface MaterialTextEvidence {
  readId: string; source: MaterialVersionRef; textHash: string;
  start: number; end: number; quote: string; path: string;
}
export type MaterialImageEvidence = {
  kind: 'image'; readId: string; source: MaterialVersionRef; artifactHash: string; viewHash: string; path: string;
} & ({ basis: 'visual' } | { basis: 'user-description'; start: number; end: number; quote: string });
export type MaterialEvidence = MaterialTextEvidence | MaterialImageEvidence;
/** Host-only payload; never persisted in receipts or author-facing manifests. */
export interface MaterialImageReadBytes { mimeType: 'image/png'; dataBase64: string; hash: string }
export interface MaterialImageDeliveryInput { readId: string; requestId: string; viewHash: string; wireHash: string }
export interface MaterialImageDelivery {
  version: 'material-image-delivery-v1'; id: string; projectId: string; jobId: string; scopeId: string; readId: string;
  requestId: string; requestAnchor: MaterialImageRequestAnchor; requestOrdinal: number;
  viewHash: string; wireHash: string; stage: 'response-acknowledged';
  /** Original successful settled request, immune to restoration's pending cleanup. */
  request: ModelRequest; createdAt: number; hash: string;
}
export interface MaterialReadManifest { scope: MaterialReadScope; reads: MaterialReadReceipt[]; imageDeliveries?: MaterialImageDelivery[] }
export interface MaterialReadSeal { revision: number; hash: string }
export interface MaterialPersistenceHost {
  now(): number; project(projectId: string): Project; assertAvailable(projectId: string): void;
  assertLease(lease: Lease): NovelJob;
  /** Throws unless this is the active admitted creation attempt; returns fixed input sources. */
  assertCreationScope(lease: Lease, binding: MaterialCreationBinding): MaterialVersionRef[];
  /** Only creation-input-v4 admissions opt into image-capable scopes. */
  creationScopeVersion?(lease: Lease, binding: MaterialCreationBinding): MaterialReadScope['version'];
  restorationGeneration(projectId: string): number;
}
