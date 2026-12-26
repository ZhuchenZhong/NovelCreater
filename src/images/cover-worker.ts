import { COVER_LIMITS, CoverRuntimeError } from './cover-types.js';
import type { ImageFormat } from '../materials/image-types.js';
import { normalizeCoverRecipe, validateCoverResult } from './cover-contract.js';
import { assertCoverFontConfiguration, assertCoverGlyphs } from './cover-font.js';

// Fixed one-shot protocol: arbitrary text never becomes markup, paths, module
// imports, URLs, process flags or diagnostics. Only known failure codes leave.
try {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length; if (size > Math.ceil(COVER_LIMITS.rawBytes / 3) * 4 + 4096) throw Error('Input limit'); chunks.push(Buffer.from(chunk));
  }
  const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) as Record<string, unknown>;
  if (!input || Array.isArray(input) || Object.keys(input).length !== 4 || input.version !== 'cover-worker-v1'
      || !['png', 'jpeg', 'webp'].includes(String(input.format)) || typeof input.rawBase64 !== 'string') throw Error('Invalid input');
  const format = input.format as ImageFormat, recipe = normalizeCoverRecipe(input.recipe), bytes = Buffer.from(input.rawBase64, 'base64');
  if (bytes.byteLength > COVER_LIMITS.rawBytes || bytes.toString('base64') !== input.rawBase64) throw Error('Invalid bytes');
  let result;
  try {
    await assertCoverFontConfiguration();
    await assertCoverGlyphs(recipe.title + recipe.author);
    result = await (await import('./cover-render.js')).renderCover(bytes, format, recipe); validateCoverResult(result, bytes, format, recipe);
  }
  catch (error) {
    if (!(error instanceof CoverRuntimeError) || !['COVER_FONT_UNAVAILABLE', 'COVER_MISSING_GLYPH', 'COVER_INVALID_BACKGROUND', 'COVER_TEXT_OVERFLOW', 'COVER_OUTPUT_LIMIT'].includes(error.code)) throw error;
    result = { error: error.code };
  }
  const output = JSON.stringify(result);
  if (Buffer.byteLength(output) > COVER_LIMITS.outputBytes) throw Error('Output limit');
  await new Promise<void>((resolve, reject) => process.stdout.write(output, error => error ? reject(error) : resolve()));
} catch { process.exitCode = 1; }
