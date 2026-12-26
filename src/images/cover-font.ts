import { readFile, lstat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { basename, isAbsolute, join } from 'node:path';
import { imageHash } from '../materials/image-contract.js';
import { COVER_FONT, CoverRuntimeError } from './cover-types.js';

export const coverFontDirectory = fileURLToPath(new URL('../../assets/fonts/noto-sans-cjk-sc', import.meta.url));
export const coverFontPath = join(coverFontDirectory, COVER_FONT.file);
const configText = '<?xml version="1.0"?>\n<fontconfig>\n  <dir prefix="relative">.</dir>\n  <cachedir prefix="xdg">fontconfig</cachedir>\n  <config><rescan><int>0</int></rescan></config>\n</fontconfig>\n';

export async function assertCoverFontConfiguration(): Promise<void> {
  try {
    const configuration = join(coverFontDirectory, 'fonts.conf'), info = await lstat(configuration);
    const cache = process.env.XDG_CACHE_HOME;
    if (process.env.FONTCONFIG_FILE !== configuration || process.env.FONTCONFIG_PATH !== coverFontDirectory
        || !cache || !isAbsolute(cache) || !/^NovelCreater-cover-[1-9][0-9]*-[A-Za-z0-9]{6}$/u.test(basename(cache))
        || !info.isFile() || info.isSymbolicLink() || info.size > 1024
        || (await readFile(configuration, 'utf8')).replaceAll('\r\n', '\n') !== configText) throw Error('Font configuration');
  } catch { throw new CoverRuntimeError('COVER_FONT_UNAVAILABLE'); }
}

/** Parse only the pinned file's full-Unicode format 12 cmap. Hash validation
 * happens first; no caller-controlled font data is accepted by this parser. */
export async function assertCoverGlyphs(text: string): Promise<void> {
  let data: Buffer;
  try {
    const info = await lstat(coverFontPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== COVER_FONT.bytes) throw Error('Font');
    data = await readFile(coverFontPath);
    if (data.length !== COVER_FONT.bytes || imageHash(data) !== COVER_FONT.sha256) throw Error('Font');
  } catch { throw new CoverRuntimeError('COVER_FONT_UNAVAILABLE'); }
  let cmap = -1, glyphs = 0;
  const tables = data.readUInt16BE(4);
  for (let i = 0; i < tables; i++) {
    const at = 12 + i * 16, tag = data.toString('ascii', at, at + 4), offset = data.readUInt32BE(at + 8);
    if (tag === 'cmap') cmap = offset;
    if (tag === 'maxp') glyphs = data.readUInt16BE(offset + 4);
  }
  if (cmap < 0 || !glyphs) throw new CoverRuntimeError('COVER_FONT_UNAVAILABLE');
  let unicode = -1;
  for (let i = 0; i < data.readUInt16BE(cmap + 2); i++) {
    const at = cmap + 4 + i * 8, offset = cmap + data.readUInt32BE(at + 4);
    if (data.readUInt16BE(at) === 3 && data.readUInt16BE(at + 2) === 10 && data.readUInt16BE(offset) === 12) unicode = offset;
  }
  if (unicode < 0) throw new CoverRuntimeError('COVER_FONT_UNAVAILABLE');
  const groups = data.readUInt32BE(unicode + 12);
  for (const character of text) {
    if (character === '\n') continue;
    const code = character.codePointAt(0)!;
    let low = 0, high = groups - 1, found = false;
    while (low <= high) {
      const middle = (low + high) >>> 1, at = unicode + 16 + middle * 12;
      const start = data.readUInt32BE(at), end = data.readUInt32BE(at + 4);
      if (code < start) high = middle - 1;
      else if (code > end) low = middle + 1;
      else { const glyph = data.readUInt32BE(at + 8) + code - start; found = glyph > 0 && glyph < glyphs; break; }
    }
    if (!found) throw new CoverRuntimeError('COVER_MISSING_GLYPH');
  }
}
