import { DOCUMENT_LIMITS, DocumentParseError } from './document-types.js';
import type { DocumentFormat, DocumentResult } from './document-types.js';
import { unreadableDocument, validateDocumentResult } from './document-contract.js';

// A private one-shot protocol. Source bytes never become a filename, URL, module,
// shell command, or console message. Content errors and runtime errors differ.
try {
  const chunks: Buffer[] = []; let size = 0;
  const maxInput = Math.ceil(DOCUMENT_LIMITS.rawBytes / 3) * 4 + 1024;
  for await (const chunk of process.stdin) {
    size += chunk.length; if (size > maxInput) throw Error('Input limit'); chunks.push(Buffer.from(chunk));
  }
  const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) as Record<string, unknown>;
  if (!input || Array.isArray(input) || Object.keys(input).length !== 3 || input.version !== 'document-worker-v1'
      || !['docx', 'pdf'].includes(String(input.format)) || typeof input.rawBase64 !== 'string') throw Error('Invalid input');
  const format = input.format as DocumentFormat, bytes = Buffer.from(input.rawBase64, 'base64');
  if (bytes.byteLength > DOCUMENT_LIMITS.rawBytes || bytes.toString('base64') !== input.rawBase64) throw Error('Invalid bytes');
  let result: DocumentResult;
  try {
    result = format === 'docx' ? await (await import('./docx-extract.js')).extractDocx(bytes) : await (await import('./pdf-extract.js')).extractPdf(bytes);
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    result = unreadableDocument(format, bytes, error.code);
  }
  validateDocumentResult(result, format, bytes);
  const output = JSON.stringify(result);
  if (Buffer.byteLength(output) > DOCUMENT_LIMITS.outputBytes) throw Error('Output limit');
  await new Promise<void>((resolve, reject) => process.stdout.write(output, error => error ? reject(error) : resolve()));
} catch {
  // Never echo dependency errors, paths or document contents into host logs.
  process.exitCode = 1;
}
