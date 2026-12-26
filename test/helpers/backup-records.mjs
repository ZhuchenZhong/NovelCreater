import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { BACKUP_BLOCK_MAGIC } from '../../dist/backup/block-codec.js';

/** Test-only small HTTP fixture decoder; production streaming decoders are tested separately. */
export function backupRecordText(bytes) {
  const magic = Buffer.from(BACKUP_BLOCK_MAGIC, 'ascii');
  if (!bytes.subarray(0, magic.length).equals(magic)) return gunzipSync(bytes, { rejectGarbageAfterEnd: true }).toString('utf8');
  const records = []; let offset = magic.length;
  while (offset < bytes.length) {
    assert.ok(offset + 8 <= bytes.length); const compressed = bytes.readUInt32LE(offset), expanded = bytes.readUInt32LE(offset + 4); offset += 8;
    assert.ok(offset + compressed <= bytes.length);
    const record = gunzipSync(bytes.subarray(offset, offset + compressed), { rejectGarbageAfterEnd: true });
    assert.equal(record.length, expanded); records.push(record); offset += compressed;
  }
  return Buffer.concat(records).toString('utf8');
}
