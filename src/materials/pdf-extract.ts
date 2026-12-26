import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { assembleDocument, documentCodePoints } from './document-contract.js';
import { DOCUMENT_LIMITS, DocumentParseError } from './document-types.js';
import type { DocumentIssue, DocumentIssueCode, DocumentResult } from './document-types.js';

let active = false;

/** Child-process-only adapter: a process handles exactly one document at a time.
 * PDF.js warning capture is process global, hence concurrent direct calls fail.
 * The host enforces wall-clock/process limits; this function cannot preempt a
 * synchronous decoder by racing a Promise or by using an AbortSignal. */
export async function extractPdf(bytes: Uint8Array): Promise<DocumentResult> {
  if (active) throw Error('PDF extraction requires an isolated process');
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > DOCUMENT_LIMITS.rawBytes) throw new DocumentParseError('invalid-document');
  active = true;
  const originalConsole = { warn: console.warn, info: console.info, log: console.log, error: console.error };
  let warnings = 0, pageIssues: Set<DocumentIssueCode> | undefined, assetFailure: Error | undefined;
  let forbiddenAsset: DocumentParseError | undefined;
  let imageLimit = false;
  const observeWarning = (...values: unknown[]) => {
    warnings = Math.min(warnings + 1, 1_000_000); pageIssues?.add('parser-warning');
    if (values[0] === 'Warning: Image exceeded maximum allowed size and was removed.') imageLimit = true;
  };
  // Protect the worker's JSON-only stdout even if an optional decoder logs.
  console.warn = console.info = console.log = console.error = observeWarning;
  let loading: { destroy(): Promise<void> } | undefined;
  try {
    // Load the matching API and worker from the product dependency. No viewer,
    // JavaScript sandbox, URL source, user font directory or remote font loader.
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    if (pdfjs.version !== '6.4.299' || !globalThis.DOMMatrix) throw Error('PDF dependency unavailable');
    const require = createRequire(import.meta.url), root = dirname(require.resolve('pdfjs-dist/package.json'));
    const directories = { cMapUrl: join(root, 'cmaps'), standardFontDataUrl: join(root, 'standard_fonts') };
    const allowed = {
      cMapUrl: new Set(await readdir(directories.cMapUrl)),
      standardFontDataUrl: new Set(await readdir(directories.standardFontDataUrl)),
    };
    class LocalBinaryDataFactory {
      async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
        if ((kind !== 'cMapUrl' && kind !== 'standardFontDataUrl') || typeof filename !== 'string'
            || !/^[A-Za-z0-9_.-]+$/u.test(filename)) {
          forbiddenAsset = new DocumentParseError('unsupported-document'); throw forbiddenAsset;
        }
        if (!allowed[kind].has(filename)) { assetFailure = Error('PDF dependency assets unavailable'); throw assetFailure; }
        try { return new Uint8Array(await readFile(join(directories[kind], filename))); }
        catch { assetFailure = Error('PDF dependency assets unavailable'); throw assetFailure; }
      }
    }
    const task = pdfjs.getDocument({
      // PDF.js may transfer this buffer. Keep original bytes intact for hashing.
      data: new Uint8Array(bytes), BinaryDataFactory: LocalBinaryDataFactory,
      useWorkerFetch: false, useSystemFonts: false, disableFontFace: true,
      enableXfa: false, useWasm: false, isOffscreenCanvasSupported: false,
      // In 6.4.299 getOperatorList resolves its last chunk before rejecting a
      // strict parse error. Recover-with-warning preserves observable failures;
      // every warning qualifies the artifact, and image-limit warnings reject.
      isImageDecoderSupported: false, stopAtErrors: false, maxImageSize: DOCUMENT_LIMITS.imagePixels,
      disableAutoFetch: true, disableStream: true, disableRange: true,
      verbosity: pdfjs.VerbosityLevel.WARNINGS,
    });
    loading = task;
    const document = await task.promise;
    if (!Number.isSafeInteger(document.numPages) || document.numPages < 1) throw new DocumentParseError('invalid-document');
    if (document.numPages > DOCUMENT_LIMITS.pdfPages) throw new DocumentParseError('page-limit');
    const issues: DocumentIssue[] = [{ code: 'layout-not-preserved', count: 1 }, { code: 'reading-order-unverified', count: 1 }];
    const metadata = await document.getMetadata();
    const info = metadata.info as Record<string, unknown>;
    if (info.IsAcroFormPresent || info.IsXFAPresent) issues.push({ code: 'forms-not-read', count: 1 });
    const attachments = await document.getAttachments();
    if (attachments?.size) issues.push({ code: 'embedded-files-not-read', count: Math.min(attachments.size, 1_000_000) });
    const images = new Set([
      pdfjs.OPS.paintImageMaskXObject, pdfjs.OPS.paintImageMaskXObjectGroup,
      pdfjs.OPS.paintImageXObject, pdfjs.OPS.paintInlineImageXObject,
      pdfjs.OPS.paintInlineImageXObjectGroup, pdfjs.OPS.paintImageXObjectRepeat,
      pdfjs.OPS.paintImageMaskXObjectRepeat, pdfjs.OPS.paintSolidColorImageMask,
    ]);
    const vectors = new Set([pdfjs.OPS.constructPath, pdfjs.OPS.shadingFill, pdfjs.OPS.rawFillPath]);
    const parts: { text: string; issues: DocumentIssueCode[] }[] = [];
    let itemCount = 0, codePoints = 0, textBytes = 0;
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber);
      pageIssues = new Set<DocumentIssueCode>();
      try {
        const chunks: string[] = [];
        const reader = page.streamTextContent({ disableNormalization: true }).getReader();
        try {
          for (;;) {
            const next = await reader.read(); if (next.done) break;
            for (const item of next.value.items) {
              itemCount++;
              if (itemCount > DOCUMENT_LIMITS.pdfTextItems) throw new DocumentParseError('text-limit');
              if (typeof item.str !== 'string') continue;
              const text = item.str + (item.hasEOL ? '\n' : '');
              codePoints += documentCodePoints(text); textBytes += Buffer.byteLength(text);
              if (codePoints > DOCUMENT_LIMITS.codePoints || textBytes > DOCUMENT_LIMITS.textBytes) throw new DocumentParseError('text-limit');
              if (/[\uFFFD\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u.test(text)) pageIssues.add('text-mapping-uncertain');
              chunks.push(text);
            }
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        const operators = await page.getOperatorList({ annotationMode: pdfjs.AnnotationMode.DISABLE });
        if (imageLimit) throw new DocumentParseError('image-limit');
        if (operators.fnArray.some((op: number) => images.has(op))) pageIssues.add('images-not-read');
        if (operators.fnArray.some((op: number) => vectors.has(op))) pageIssues.add('vector-graphics-not-read');
        if ((await page.getAnnotations({ intent: 'any' })).length) pageIssues.add('annotations-not-read');
        const text = chunks.join('');
        if (!text.trim()) pageIssues.add('empty-segments');
        parts.push({ text, issues: [...pageIssues] });
      } finally { page.cleanup(); pageIssues = undefined; }
    }
    if (assetFailure) throw assetFailure;
    if (forbiddenAsset) throw forbiddenAsset;
    // Recovery warnings may occur before page processing (e.g. a repaired xref).
    // Do not persist library messages, paths, document text or unstable timings.
    if (warnings) issues.push({ code: 'parser-warning', count: 1 });
    return assembleDocument('pdf', bytes, parts, issues);
  } catch (error) {
    if (assetFailure) throw assetFailure;
    if (forbiddenAsset) throw forbiddenAsset;
    if (error instanceof DocumentParseError) throw error;
    if (error instanceof Error) {
      if (error.name === 'PasswordException') throw new DocumentParseError('encrypted-document');
      if (error.message === 'Image exceeded maximum allowed size and was removed.') throw new DocumentParseError('image-limit');
      if (['InvalidPDFException', 'FormatError'].includes(error.name)) throw new DocumentParseError('invalid-document');
    }
    // Dependency failures, permission denials and unknown programming errors are
    // runtime failures; they cannot be replayed as conclusions about this file.
    throw error;
  } finally {
    try { await loading?.destroy(); }
    finally { Object.assign(console, originalConsole); active = false; }
  }
}
