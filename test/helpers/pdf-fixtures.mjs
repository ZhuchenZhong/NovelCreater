import { createHash } from 'node:crypto';

// Synthetic PDFs kept in source so tests do not depend on a converter, font
// installation, third-party copyrighted documents, or a network download.
export function pdfObjects(objects, { root = 1, trailer = '', brokenXref = false } = {}) {
  const parts = [Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets = [0]; let length = parts[0].length;
  for (let i = 0; i < objects.length; i++) {
    offsets.push(length);
    const part = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i], 'latin1'), Buffer.from('\nendobj\n')]);
    parts.push(part); length += part.length;
  }
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root ${root} 0 R ${trailer} >>\nstartxref\n${brokenXref ? 1 : length}\n%%EOF\n`));
  return Buffer.concat(parts);
}

export function pdfStream(data, dictionary = '') {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1');
  return Buffer.concat([Buffer.from(`<< /Length ${bytes.length} ${dictionary} >>\nstream\n`), bytes, Buffer.from('\nendstream')]);
}

const literal = text => `(${text.replace(/([\\()])/gu, '\\$1')})`;
export const pdfText = (text, { x = 50, y = 700, size = 12 } = {}) => `BT /F1 ${size} Tf ${x} ${y} Td ${literal(text)} Tj ET`;

const imageGlyphs = {
  N: ['10001', '11001', '11001', '10101', '10011', '10011', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  ' ': Array(7).fill('00000'),
};
// A real image-only requirement; its letters never occur in a PDF text object.
const imageRequirement = Array.from({ length: 7 }, (_, row) => [...'NO DEATH'].map(char => imageGlyphs[char][row] + '0').join('')).join('');

/** Each page may supply text, raw content, image/vector flags, and annotations. */
export function textPdf(pages = [{ text: 'PDF material' }], options = {}) {
  const objects = ['', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const pageRefs = [];
  for (const page of pages) {
    const pageId = objects.length + 1; objects.push(''); pageRefs.push(pageId);
    let content = page.content ?? (page.text ? pdfText(page.text) : '');
    let resources = '/Font << /F1 3 0 R >>';
    if (page.image) {
      const imageId = objects.length + 1;
      const width = page.imageWidth ?? 48; const height = page.imageHeight ?? 7;
      // Optional dimensions exercise limits before image decoding.
      objects.push(pdfStream(Buffer.from([...imageRequirement].map(bit => bit === '1' ? 0 : 255)), `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8`));
      resources += ` /XObject << /Im1 ${imageId} 0 R >>`;
      content += '\nq 200 0 0 200 50 300 cm /Im1 Do Q';
    }
    if (page.vector) content += '\n0 0 0 rg 50 50 100 100 re f';
    let annotations = '';
    if (page.annotation) {
      const annotationId = objects.length + 1;
      objects.push('<< /Type /Annot /Subtype /Text /Rect [50 50 100 100] /Contents (ANNOTATION_REQUIREMENT_CANARY) >>');
      annotations = `/Annots [${annotationId} 0 R]`;
    }
    const contentId = objects.length + 1; objects.push(pdfStream(content));
    objects[pageId - 1] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${resources} >> /Contents ${contentId} 0 R ${annotations} >>`;
  }
  objects[0] = `<< /Type /Catalog /Pages 2 0 R ${options.catalog ?? ''} >>`;
  objects[1] = `<< /Type /Pages /Count ${pageRefs.length} /Kids [${pageRefs.map(id => `${id} 0 R`).join(' ')}] >>`;
  return pdfObjects(objects, options);
}

export function unicodePdf(text = '中文设定\u{1F30A}e\u0301', { builtInCMap = false } = {}) {
  const utf16hex = value => Buffer.from(value, 'utf16le').swap16().toString('hex').toUpperCase();
  const characters = [...text];
  const codes = characters.map((_, i) => (i + 1).toString(16).padStart(4, '0'));
  const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /NovelCreaterUnicode def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${characters.length} beginbfchar\n${characters.map((c, i) => `<${codes[i]}> <${utf16hex(c)}>`).join('\n')}\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`;
  const content = `BT /F1 12 Tf 50 700 Td <${builtInCMap ? utf16hex(text) : codes.join('')}> Tj ET`;
  return pdfObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>',
    `<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /${builtInCMap ? 'UniGB-UCS2-H' : 'Identity-H'} /DescendantFonts [5 0 R] ${builtInCMap ? '' : '/ToUnicode 6 0 R'} >>`,
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 /FontDescriptor 8 0 R >>',
    pdfStream(cmap), pdfStream(content),
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 >>',
  ]);
}

function rc4(key, bytes) {
  const state = Uint8Array.from({ length: 256 }, (_, i) => i); let j = 0;
  for (let i = 0; i < 256; i++) { j = (j + state[i] + key[i % key.length]) & 255; [state[i], state[j]] = [state[j], state[i]]; }
  let i = 0; j = 0;
  return Buffer.from(bytes.map(value => { i = (i + 1) & 255; j = (j + state[i]) & 255; [state[i], state[j]] = [state[j], state[i]]; return value ^ state[(state[i] + state[j]) & 255]; }));
}

export function encryptedPdf() {
  const padding = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');
  const padded = password => Buffer.concat([Buffer.from(password), padding]).subarray(0, 32);
  const md5 = bytes => createHash('md5').update(bytes).digest();
  const owner = rc4(md5(padded('owner')).subarray(0, 5), padded('secret'));
  const id = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  const permissions = Buffer.alloc(4); permissions.writeInt32LE(-4);
  const key = md5(Buffer.concat([padded('secret'), owner, permissions, id])).subarray(0, 5);
  const user = rc4(key, padding); const objectKey = md5(Buffer.concat([key, Buffer.from([4, 0, 0, 0, 0])])).subarray(0, 10);
  return pdfObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    pdfStream(rc4(objectKey, Buffer.from(pdfText('Encrypted requirement')))),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Filter /Standard /V 1 /R 2 /Length 40 /O <${owner.toString('hex')}> /U <${user.toString('hex')}> /P -4 >>`,
  ], { trailer: `/Encrypt 6 0 R /ID [<${id.toString('hex')}> <${id.toString('hex')}>]` });
}

/** Metadata is valid, but reading the attachment would require decoding an
 * invalid compressed stream. Catalog and annotation paths reference the same
 * file without making its bytes part of the page text. */
export function attachedPdf({ annotation = false } = {}) {
  return pdfObjects([
    '<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(constraint.txt) 6 0 R] >> >> >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R ${annotation ? '/Annots [8 0 R]' : ''} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    pdfStream(pdfText('Page text beside an unread attachment')),
    '<< /Type /Filespec /F (constraint.txt) /Desc (Unprocessed requirement) /EF << /F 7 0 R >> >>',
    pdfStream(Buffer.from('INVALID_COMPRESSED_ATTACHMENT_CANARY'), '/Type /EmbeddedFile /Filter /FlateDecode'),
    '<< /Type /Annot /Subtype /FileAttachment /Rect [50 50 70 70] /FS 6 0 R >>',
  ]);
}
