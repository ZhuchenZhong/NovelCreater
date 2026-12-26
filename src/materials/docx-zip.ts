import { posix } from 'node:path';
import { crc32 } from 'node:zlib';
import { fromBufferPromise } from 'yauzl';
import { DOCUMENT_LIMITS as LIMITS, DocumentParseError } from './document-types.js';
import type { DocumentIssue, DocumentIssueCode } from './document-types.js';

const WORD = new Set(['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main']);
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const OFFICE_DOCUMENT = new Set(['http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument', 'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument']);
const NAME = /^[\p{L}_][\p{L}\p{N}_.:-]*/u;
const bad = (): never => { throw new DocumentParseError('invalid-document'); };
const xmlLimit = (): never => { throw new DocumentParseError('xml-limit'); };
interface XmlSummary { root: { uri: string; local: string }; hasBody: boolean; mainTargets: string[] }
interface XmlBudget { nodes: number }

function unescapeAttribute(value: string): string {
  return value.replace(/&([^;]*);|&/gu, (all, entity: string | undefined) => {
    const predefined: Record<string, string> = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };
    if (entity && Object.hasOwn(predefined, entity)) return predefined[entity]!;
    if (entity && /^#(?:[0-9]+|x[0-9a-fA-F]+)$/u.test(entity)) {
      const n = Number.parseInt(entity.slice(entity[1] === 'x' ? 2 : 1), entity[1] === 'x' ? 16 : 10);
      if (n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)) return String.fromCodePoint(n);
    }
    return bad();
  });
}

/** Resource preflight, not an OOXML schema validator. The downstream XML parser
 * still validates document semantics. Namespaces prevent prefix-based omissions. */
function inspectXml(bytes: Buffer, budget: XmlBudget, add: (code: DocumentIssueCode) => void): XmlSummary {
  if (bytes.length > LIMITS.xmlBytes) xmlLimit();
  // The pinned Mammoth recipe decodes XML as UTF-8. Do not silently decode a
  // UTF-16 part differently from the downstream parser.
  if (bytes.length >= 2 && (bytes.readUInt16LE() === 0xfeff || bytes.readUInt16LE() === 0xfffe)) throw new DocumentParseError('unsupported-document');
  let xml: string;
  try { xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return bad(); }
  const stack: { name: string; ns: Map<string, string> }[] = [];
  let root: XmlSummary['root'] | undefined, ended = false, hasBody = false, index = 0;
  const mainTargets: string[] = [];
  const count = () => { if (++budget.nodes > LIMITS.xmlNodes) xmlLimit(); };
  const nameAt = (start: number): string => { const name = NAME.exec(xml.slice(start))?.[0]; if (!name || name.split(':').length > 2) return bad(); return name; };
  const resolve = (name: string, ns: Map<string, string>) => {
    const [prefix, local] = name.split(':');
    if (local !== undefined && !ns.has(prefix!)) return bad();
    return { uri: ns.get(local === undefined ? '' : prefix!) ?? '', local: local ?? prefix! };
  };
  while (index < xml.length) {
    if (xml[index] !== '<') {
      const next = xml.indexOf('<', index), end = next < 0 ? xml.length : next, text = xml.slice(index, end);
      if (text.length) count();
      if (!stack.length && text.trim()) bad();
      index = end; continue;
    }
    count();
    if (xml.startsWith('<!--', index)) {
      const end = xml.indexOf('-->', index + 4); if (end < 0 || xml.slice(index + 4, end).includes('--')) bad(); index = end + 3; continue;
    }
    if (xml.startsWith('<![CDATA[', index)) {
      const end = xml.indexOf(']]>', index + 9); if (end < 0 || !stack.length) bad(); index = end + 3; continue;
    }
    if (xml.startsWith('<?', index)) {
      const end = xml.indexOf('?>', index + 2); if (end < 0) bad();
      const instruction = xml.slice(index + 2, end);
      if (/^xml\s/u.test(instruction)) {
        const encoding = /\bencoding\s*=\s*(['"])([^'"]+)\1/u.exec(instruction)?.[2];
        if (encoding && !/^utf-?8$/iu.test(encoding)) throw new DocumentParseError('unsupported-document');
      }
      index = end + 2; continue;
    }
    // No DTD, ENTITY declaration or other declaration is allowed, even in an unused part.
    if (xml.startsWith('<!', index)) throw new DocumentParseError('unsupported-document');
    if (xml.startsWith('</', index)) {
      const name = nameAt(index + 2); index += name.length + 2;
      while (/\s/u.test(xml[index] ?? '') && index < xml.length) index++;
      if (xml[index++] !== '>' || stack.pop()?.name !== name) bad();
      if (!stack.length) ended = true;
      continue;
    }
    if (ended) bad();
    const name = nameAt(index + 1); index += name.length + 1;
    const attributes = new Map<string, string>(); let selfClosing = false;
    for (;;) {
      const start = index; while (index < xml.length && /\s/u.test(xml[index]!)) index++;
      if (xml.startsWith('/>', index)) { selfClosing = true; index += 2; break; }
      if (xml[index] === '>') { index++; break; }
      if (index === start || index >= xml.length) bad();
      const attribute = nameAt(index); index += attribute.length; count();
      if (attributes.has(attribute)) bad();
      while (index < xml.length && /\s/u.test(xml[index]!)) index++;
      if (xml[index++] !== '=') bad();
      while (index < xml.length && /\s/u.test(xml[index]!)) index++;
      const quote = xml[index++]; if (quote !== '"' && quote !== "'") bad();
      const end = xml.indexOf(quote!, index); if (end < 0 || xml.slice(index, end).includes('<')) bad();
      attributes.set(attribute, unescapeAttribute(xml.slice(index, end))); index = end + 1;
    }
    const ns = new Map(stack.at(-1)?.ns ?? [['xml', 'http://www.w3.org/XML/1998/namespace']]);
    for (const [key, value] of attributes) if (key === 'xmlns') ns.set('', value); else if (key.startsWith('xmlns:')) ns.set(key.slice(6), value);
    const current = resolve(name, ns); root ??= current;
    if (stack.length + 1 > LIMITS.xmlDepth) xmlLimit();
    if (WORD.has(current.uri)) {
      const tag = current.local;
      if (tag === 'body' && stack.length === 1) hasBody = true;
      if (tag === 'footnote' || tag === 'endnote') add('notes-not-read');
      if (tag === 'comment') add('annotations-not-read');
      if (tag === 'hdr' || tag === 'ftr') add('headers-footers-not-read');
      if (tag === 'br' || tag === 'cr') add('line-breaks-omitted');
      if (tag === 'checkBox') add('checkboxes-not-read');
      if (tag === 'tbl') add('tables-linearized');
      if (tag === 'fldSimple' || tag === 'instrText') add('fields-not-read');
      if (['ins', 'del', 'moveFrom', 'moveTo'].includes(tag)) add('revisions-current-view');
      if (tag === 'altChunk' || tag === 'object') add('embedded-files-not-read');
      if (tag === 'drawing' || tag === 'pict') { add('images-not-read'); add('vector-graphics-not-read'); }
    }
    if (current.uri === 'http://schemas.microsoft.com/office/word/2010/wordml' && current.local === 'checkbox') add('checkboxes-not-read');
    if (current.uri === PACKAGE_REL && current.local === 'Relationship') {
      if (/\/image$/u.test(attributes.get('Type') ?? '')) add('images-not-read');
      // Mammoth resolves its XML parts from relationship targets, not extensions.
      // This recipe admits only canonical .xml targets so every parsed part has
      // passed the same XML resource checks, including non-default part paths.
      if (/\/(?:officeDocument|styles|numbering|footnotes|endnotes|comments)$/u.test(attributes.get('Type') ?? '')) {
        const target = (attributes.get('Target') ?? '').replace(/^\//u, '');
        if (!target.endsWith('.xml') || target.includes('\\') || target.split('/').some(part => part === '..' || part === '.') || target.includes(':')) throw new DocumentParseError('unsupported-document');
      }
      if (attributes.get('TargetMode') === 'External') add('external-resources-not-read');
      else if (OFFICE_DOCUMENT.has(attributes.get('Type') ?? '')) mainTargets.push(attributes.get('Target') ?? '');
    }
    if (current.uri === CONTENT_TYPES && /macroEnabled/iu.test(attributes.get('ContentType') ?? '')) throw new DocumentParseError('unsupported-document');
    if (selfClosing) { if (!stack.length) ended = true; }
    else stack.push({ name, ns });
  }
  if (stack.length || !root || !ended) return bad();
  return { root, hasBody, mainTargets };
}

function contentError(error: unknown): never {
  if (error instanceof DocumentParseError) throw error;
  // Keep programming failures and unknown library failures operational. Only
  // pinned yauzl input errors and zlib corruption become a document verdict.
  if (error instanceof Error) {
    if (error.message === 'strong encryption is not supported') throw new DocumentParseError('encrypted-document');
    if (/^(?:Invalid comment length\.|invalid (?:zip64 end|central directory|local file header)|multi-disk zip files|End of central directory|zip64 extended information|file data overflows|extra field length exceeds|unexpected EOF|too many bytes in the stream|not enough bytes in the stream|compressed\/uncompressed size mismatch|invalid characters in fileName|absolute path:|invalid relative path:)/u.test(error.message)
        || 'code' in error && ['Z_DATA_ERROR', 'Z_BUF_ERROR'].includes(String(error.code))) throw new DocumentParseError('invalid-document');
  }
  throw error;
}

export async function preflightDocx(bytes: Uint8Array): Promise<DocumentIssue[]> {
  if (bytes.byteLength > LIMITS.rawBytes) throw new DocumentParseError('zip-limit');
  if (bytes.byteLength < 4 || Buffer.from(bytes.buffer, bytes.byteOffset, 4).readUInt32LE() !== 0x04034b50) throw new DocumentParseError('unsupported-document');
  const counts = new Map<DocumentIssueCode, number>(), add = (code: DocumentIssueCode) => counts.set(code, Math.min(1_000_000, (counts.get(code) ?? 0) + 1));
  const xml = new Map<string, XmlSummary>(), names = new Set<string>(), budget = { nodes: 0 };
  let zip;
  try { zip = await fromBufferPromise(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { lazyEntries: true, decodeStrings: true, strictFileNames: true, validateEntrySizes: true }); }
  catch (error) { return contentError(error); }
  let total = 0, count = 0;
  try {
    if (zip.entryCount > LIMITS.zipEntries) throw new DocumentParseError('zip-limit');
    for await (const entry of zip.eachEntry()) {
      if (++count > LIMITS.zipEntries) throw new DocumentParseError('zip-limit');
      const name = entry.fileName;
      if (name.includes('\u0000') || /[\ud800-\udfff]/u.test(name) || names.has(name) || name.split('/').some(part => part === '.' || part === '..') || name.startsWith('/') || name.includes('\\')) bad();
      names.add(name);
      if (entry.isEncrypted()) throw new DocumentParseError('encrypted-document');
      if (![0, 8].includes(entry.compressionMethod)) throw new DocumentParseError('unsupported-document');
      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize > LIMITS.zipEntryBytes || (total += entry.uncompressedSize) > LIMITS.zipExpandedBytes) throw new DocumentParseError('zip-limit');
      const isXml = /\.(?:xml|rels)$/iu.test(name);
      if (isXml && entry.uncompressedSize > LIMITS.xmlBytes) xmlLimit();
      // Yauzl uses central-directory names; JSZip additionally reads local names.
      // Reject a divergent interpretation before handing the original bytes to it.
      const local = await zip.readLocalFileHeaderPromise(entry);
      if (!local.fileName.equals(entry.fileNameRaw) || local.compressionMethod !== entry.compressionMethod || local.generalPurposeBitFlag !== entry.generalPurposeBitFlag) bad();
      let actual = 0, checksum = 0; const chunks: Buffer[] = [];
      const stream = await zip.openReadStreamPromise(entry);
      for await (const value of stream) {
        const chunk = Buffer.from(value); actual += chunk.length;
        if (actual > entry.uncompressedSize || actual > LIMITS.zipEntryBytes) throw new DocumentParseError('zip-limit');
        checksum = crc32(chunk, checksum); if (isXml) chunks.push(chunk);
      }
      if (actual !== entry.uncompressedSize || checksum !== entry.crc32) bad();
      if (isXml) xml.set(name, inspectXml(Buffer.concat(chunks, actual), budget, add));
      if (/^word\/media\//u.test(name) && !name.endsWith('/')) add('images-not-read');
      if (/^word\/embeddings\//u.test(name) && !name.endsWith('/')) add('embedded-files-not-read');
      if (/vbaProject\.bin$/iu.test(name)) throw new DocumentParseError('unsupported-document');
    }
  } catch (error) { return contentError(error); } finally { zip.close(); }
  const contentTypes = xml.get('[Content_Types].xml');
  if (contentTypes?.root.uri !== CONTENT_TYPES || contentTypes.root.local !== 'Types') bad();
  const targets = xml.get('_rels/.rels')?.mainTargets ?? [];
  const main = targets.map(target => posix.normalize(target.replace(/^\//u, ''))).find(target => names.has(target)) ?? 'word/document.xml';
  const document = xml.get(main);
  if (!document || !WORD.has(document.root.uri) || document.root.local !== 'document' || !document.hasBody) bad();
  return [...counts].map(([code, count]) => ({ code, count }));
}
