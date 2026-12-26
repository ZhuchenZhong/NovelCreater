import assert from 'node:assert/strict';
import { inflateRawSync, crc32 } from 'node:zlib';

// Independent, bounded reader for our small non-ZIP64 test artifacts; never used for product import.
export function readZip(bytes) {
  const end = bytes.length - 22;
  assert.ok(end >= 0); assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  assert.equal(bytes.readUInt16LE(end + 20), 0);
  const count = bytes.readUInt16LE(end + 10), start = bytes.readUInt32LE(end + 16);
  assert.equal(start + bytes.readUInt32LE(end + 12), end);
  const entries = new Map(); let position = start;
  for (let i = 0; i < count; i++) {
    assert.equal(bytes.readUInt32LE(position), 0x02014b50);
    const flags = bytes.readUInt16LE(position + 8), method = bytes.readUInt16LE(position + 10);
    const crc = bytes.readUInt32LE(position + 16), size = bytes.readUInt32LE(position + 20), rawSize = bytes.readUInt32LE(position + 24);
    const nameSize = bytes.readUInt16LE(position + 28), extraSize = bytes.readUInt16LE(position + 30), commentSize = bytes.readUInt16LE(position + 32);
    const offset = bytes.readUInt32LE(position + 42), name = bytes.subarray(position + 46, position + 46 + nameSize).toString('utf8');
    assert.equal(flags & 1, 0); assert.ok([0, 8].includes(method)); assert.ok(!entries.has(name));
    assert.ok(!name.startsWith('/') && !name.split('/').includes('..') && !name.includes('\\'));
    assert.equal(bytes.readUInt32LE(offset), 0x04034b50);
    assert.equal(bytes.readUInt16LE(offset + 8), method);
    const localNameSize = bytes.readUInt16LE(offset + 26), localExtraSize = bytes.readUInt16LE(offset + 28);
    assert.equal(bytes.subarray(offset + 30, offset + 30 + localNameSize).toString('utf8'), name);
    const payload = offset + 30 + localNameSize + localExtraSize;
    assert.ok(payload + size <= start); assert.ok(rawSize <= 512 * 1024 * 1024);
    const compressed = bytes.subarray(payload, payload + size);
    const data = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: rawSize });
    assert.equal(data.length, rawSize); assert.equal(crc32(data), crc);
    entries.set(name, { data, method, flags, offset, localExtraSize, centralExtraSize: extraSize });
    position += 46 + nameSize + extraSize + commentSize;
  }
  assert.equal(position, end);
  const mime = entries.get('mimetype'); assert.ok(mime);
  assert.equal(mime.offset, 0); assert.equal(mime.method, 0); assert.equal(mime.localExtraSize, 0); assert.equal(mime.centralExtraSize, 0);
  assert.equal(mime.data.toString('ascii'), 'application/epub+zip');
  return entries;
}

export function proseFromXhtml(source) {
  const raw = source.match(/<div class="prose" id="manuscript">([\s\S]*?)<\/div>/u)?.[1];
  assert.notEqual(raw, undefined);
  assert.ok(!/<[^>]*>/u.test(raw));
  return raw.replace(/&(?:amp|lt|gt|quot|apos|#13);/gu, entity => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#13;': '\r' })[entity]);
}
