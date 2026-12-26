import { ZipFile } from 'yazl';

export const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
export const OFFICE_REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
export const docxRun = text => `<w:r><w:t>${text}</w:t></w:r>`;
export const docxParagraph = text => `<w:p>${text}</w:p>`;
export const docxDocument = body => `<w:document xmlns:w="${WORD_NS}" xmlns:r="${OFFICE_REL_NS}"><w:body>${body}</w:body></w:document>`;

export async function docxZip(entries, { compress = true } = {}) {
  const zip = new ZipFile(), chunks = [];
  const result = new Promise((resolve, reject) => { zip.outputStream.on('data', value => chunks.push(value)); zip.outputStream.on('error', reject); zip.outputStream.on('end', () => resolve(Buffer.concat(chunks))); });
  for (const [name, value] of entries) zip.addBuffer(Buffer.isBuffer(value) ? value : Buffer.from(value), name, { compress, mtime: new Date('2026-01-01T00:00:00Z') });
  zip.end(); return result;
}
export function docxParts(body, parts = {}) {
  return {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': `<Relationships xmlns="${PACKAGE_REL_NS}"><Relationship Id="main" Type="${OFFICE_REL_NS}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/document.xml': docxDocument(body), ...parts,
  };
}
export async function makeDocx(body = docxParagraph(docxRun('甲𠮷乙。')), parts = {}, options) { return docxZip(Object.entries(docxParts(body, parts)), options); }

// Generated fixtures are small non-ZIP64 archives. Locate headers by the actual
// EOCD directory, never by signatures which might appear inside XML text.
export function mutateZip(bytes, name, mutate) {
  const out = Buffer.from(bytes), eocd = out.length - 22;
  if (out.readUInt32LE(eocd) !== 0x06054b50) throw Error('Fixture must have no ZIP comment');
  const count = out.readUInt16LE(eocd + 10); let central = out.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (out.readUInt32LE(central) !== 0x02014b50) throw Error('Invalid fixture directory');
    const length = out.readUInt16LE(central + 28), current = out.subarray(central + 46, central + 46 + length).toString('utf8');
    if (current === name) { mutate(out, { central, local: out.readUInt32LE(central + 42), nameLength: length }); return out; }
    central += 46 + length + out.readUInt16LE(central + 30) + out.readUInt16LE(central + 32);
  }
  throw Error('Fixture entry not found');
}
