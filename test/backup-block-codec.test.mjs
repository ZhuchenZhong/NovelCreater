import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rm, rename, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { gzipSync } from 'node:zlib';
import { DomainError } from '../dist/core/domain.js';
import { BACKUP_FILE_LIMITS, createBackupSpool, encodeBackupFile, decodeBackupFile } from '../dist/backup/file-codec.js';
import { BACKUP_BLOCK_FORMAT, BACKUP_BLOCK_MAGIC, BACKUP_BLOCK_PROFILE, encodeBackupBlockRecord,
  measureBackupBlockRecord, createBackupBlockWriter, decodeBackupBlockFile } from '../dist/backup/block-codec.js';

const root = resolve('.test-runs/backup-block-codec');
const code = expected => error => error?.code === expected;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const magic = Buffer.from('NCBK3\r\n\x1a', 'ascii');
const header = () => ({ type: 'header', format: 'novelcreater-project-v3', schema: 17, backupId: 'block-example',
  projectId: 'novel-a', createdAt: 1_792_000_000_000, archived: false, tables: ['projects', 'candidates', 'empty_table'] });
const row = (table, content) => ({ type: 'row', table, row: content });
const line = value => Buffer.from(`${JSON.stringify(value)}\n`);
async function setup(t) {
  await mkdir(root, { recursive: true }); const directory = await mkdtemp(join(root, 'case-'));
  t.after(async () => {
    const child = relative(root, directory); assert.ok(child && !child.startsWith('..') && !isAbsolute(child));
    await rm(directory, { recursive: true, force: true });
  }); return directory;
}
// Independent wire producer; malformed fixtures never pass through the writer.
function recordSet(rows = [row('projects', { id: 'novel-a', title: '桥边' })], changes = {}) {
  const first = changes.header ?? header(), prefix = [first, ...rows], counts = Object.fromEntries(first.tables.map(table => [table, 0]));
  for (const item of rows) counts[item.table] = (counts[item.table] ?? 0) + 1;
  const raw = Buffer.concat(prefix.map(line));
  return [...prefix, { type: 'footer', rows: rows.length, bytes: raw.length, tableCounts: counts, sha256: hash(raw), ...changes.footer }];
}
function frame(raw, compressed = gzipSync(raw), declared = {}) {
  const prefix = Buffer.alloc(8); prefix.writeUInt32LE(declared.gzipBytes ?? compressed.length, 0);
  prefix.writeUInt32LE(declared.logicalBytes ?? raw.length, 4); return Buffer.concat([prefix, compressed]);
}
function wire(records = recordSet()) { return Buffer.concat([magic, ...records.map(record => frame(line(record)))]); }
async function file(directory, name, bytes) { const path = join(directory, name); await writeFile(path, bytes); return path; }

test('exact per-record measurement includes all framing and equals the actual Unicode backup file', async t => {
  const directory = await setup(t), destination = join(directory, 'book.blocks'), first = header();
  const rows = [row('projects', { id: 'novel-a', title: '𠮷与桥边😀' }),
    row('candidates', { text: '第一行\r\n\t　诗\n\n末行\u0000\\"', value: 2.5, nothing: null })];
  const writer = createBackupBlockWriter(destination, first); first.projectId = 'caller-changed';
  for (const item of rows) writer.write(item.table, item.row);
  const receipt = writer.finish(); assert.deepEqual(writer.finish(), receipt); writer.abort();
  const records = recordSet(rows), rawFile = await readFile(destination);
  const costs = records.map(record => measureBackupBlockRecord(record));
  assert.equal(BACKUP_BLOCK_FORMAT, header().format); assert.equal(BACKUP_BLOCK_MAGIC, magic.toString('ascii'));
  assert.match(BACKUP_BLOCK_PROFILE, /level6\/window15\/mem8\/default\/zlib-/); assert.ok(BACKUP_BLOCK_PROFILE.endsWith(process.versions.zlib));
  assert.equal(receipt.bytes, magic.length + costs.reduce((sum, cost) => sum + cost.frameBytes, 0));
  assert.equal(receipt.logicalBytes, costs.reduce((sum, cost) => sum + cost.logicalBytes, 0));
  assert.equal(receipt.bytes, rawFile.length); assert.equal(receipt.hash, hash(rawFile));
  assert.deepEqual(rawFile, Buffer.concat([magic, ...records.map(record => encodeBackupBlockRecord(record).frame)]));
  for (const cost of costs) assert.equal(cost.frameBytes, cost.gzipBytes + 8);
  const seen = [];
  const decoded = await decodeBackupBlockFile(destination, { onHeader: value => { value.projectId = 'callback-changed'; }, onRow: (table, value) => seen.push(row(table, value)) });
  assert.deepEqual(seen, rows); assert.deepEqual(decoded, receipt); assert.equal(decoded.header.projectId, 'novel-a');
});

test('frame decoder preserves multi-byte characters across streaming output buffers', async t => {
  const directory = await setup(t), text = 'a'.repeat(16_381) + '𠮷😀雨'.repeat(40_000), rows = [row('candidates', { text })];
  let returned;
  const receipt = await decodeBackupBlockFile(await file(directory, 'unicode', wire(recordSet(rows))), { onRow: (_table, value) => { returned = value.text; } });
  assert.equal(returned, text); assert.equal(receipt.rows, 1);
});

test('false frame lengths are rejected independently of valid gzip and footer hashes', async t => {
  const directory = await setup(t), records = recordSet(), raw = line(records[1]), packed = gzipSync(raw);
  const cases = [
    { gzipBytes: 0 }, { logicalBytes: 0 }, { gzipBytes: packed.length - 1 }, { gzipBytes: packed.length + 1 },
    { logicalBytes: raw.length - 1 }, { logicalBytes: raw.length + 1 },
    { gzipBytes: 0xffffffff }, { logicalBytes: 0xffffffff },
  ];
  for (const [index, lengths] of cases.entries()) {
    const bytes = Buffer.concat([magic, frame(line(records[0])), frame(raw, packed, lengths), frame(line(records[2]))]);
    await assert.rejects(decodeBackupBlockFile(await file(directory, `length-${index}`, bytes)), error => ['INVALID_BACKUP', 'BACKUP_TOO_LARGE'].includes(error.code), String(index));
  }
});

test('a frame accepts exactly one gzip member and rejects extra members, padding, corruption and multiple records', async t => {
  const directory = await setup(t), records = recordSet(), raw = line(records[1]), packed = gzipSync(raw);
  const corrupt = Buffer.from(packed); corrupt[corrupt.length - 8] ^= 1;
  const cases = [
    frame(raw, Buffer.concat([packed, gzipSync('')])),
    frame(raw, Buffer.concat([packed, Buffer.alloc(8)])),
    frame(raw, Buffer.concat([packed, Buffer.from('trailing')])),
    frame(raw, corrupt),
    frame(Buffer.concat([raw, raw])),
    frame(Buffer.concat([raw, Buffer.from('\n')])),
    frame(raw.subarray(0, -1)),
  ];
  for (const [index, middle] of cases.entries()) {
    const bytes = Buffer.concat([magic, frame(line(records[0])), middle, frame(line(records[2]))]);
    await assert.rejects(decodeBackupBlockFile(await file(directory, `member-${index}`, bytes)), code('INVALID_BACKUP'), String(index));
  }
});

test('strict framing rejects truncated magic, prefixes, bodies, trailer, missing footer and post-footer data', async t => {
  const directory = await setup(t), records = recordSet(), valid = wire(records);
  const cases = [Buffer.alloc(0), valid.subarray(0, 7), valid.subarray(0, 12), valid.subarray(0, 20), valid.subarray(0, -1),
    wire(records.slice(0, -1)), Buffer.concat([valid, Buffer.alloc(1)]), Buffer.concat([valid, Buffer.alloc(8)]),
    wire([...records, records.at(-1)]), wire([...records, records[1]]), Buffer.concat([valid, valid])];
  for (const [index, bytes] of cases.entries()) await assert.rejects(decodeBackupBlockFile(await file(directory, `trunc-${index}`, bytes)), code('INVALID_BACKUP'));
});

test('footer checks raw line bytes, row count, every table count and content hash', async t => {
  const directory = await setup(t), variants = [
    { sha256: '0'.repeat(64) }, { rows: 0 }, { bytes: 1 }, { tableCounts: { projects: 1, candidates: 0 } },
    { tableCounts: { projects: 0, candidates: 1, empty_table: 0 } },
  ];
  for (const [index, footer] of variants.entries()) await assert.rejects(decodeBackupBlockFile(await file(directory, `footer-${index}`, wire(recordSet(undefined, { footer })))), code('INVALID_BACKUP'));
  const records = recordSet(); records[1].row.title = '被替换的桥';
  await assert.rejects(decodeBackupBlockFile(await file(directory, 'tamper', wire(records))), code('INVALID_BACKUP'));
});

test('valid rehashed footer cannot legalize backwards tables, an undeclared table or another header', async t => {
  const directory = await setup(t), backwards = [row('candidates', { id: 'c' }), row('projects', { id: 'p' })];
  const cases = [recordSet(backwards), recordSet([row('unknown', {})]), [header(), ...recordSet()]];
  for (const [index, records] of cases.entries()) await assert.rejects(decodeBackupBlockFile(await file(directory, `order-${index}`, wire(records))), code('INVALID_BACKUP'));
  const path = join(directory, 'writer'), writer = createBackupBlockWriter(path, header()); writer.write('candidates', {});
  assert.throws(() => writer.write('projects', {}), code('INVALID_BACKUP')); assert.equal(existsSync(path), false);
});

test('UTF-8, BOM and scalar-row validation do not silently normalize bad input', async t => {
  const directory = await setup(t), records = recordSet(), raw = line(records[1]), corrupted = Buffer.from(raw);
  corrupted[corrupted.indexOf(Buffer.from('桥'))] = 0xff;
  for (const [index, content] of [corrupted, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw])].entries()) {
    const bytes = Buffer.concat([magic, frame(line(records[0])), frame(content), frame(line(records[2]))]);
    await assert.rejects(decodeBackupBlockFile(await file(directory, `utf-${index}`, bytes)), code('INVALID_BACKUP'));
  }
  for (const value of [Infinity, true, [], {}, undefined]) assert.throws(() => encodeBackupBlockRecord(row('projects', { value })), code('INVALID_BACKUP'));
  for (const first of [{ ...header(), format: 'novelcreater-project-v2' }, { ...header(), schema: 999 },
    { ...header(), schema: 8 }, { ...header(), schema: 9.5 }, { ...header(), schema: '57' },
    { ...header(), schema: '17' }, { ...header(), tables: ['projects', 'projects'] }, { ...header(), tables: ['../projects'] }, { ...header(), extra: 1 }]) {
    assert.throws(() => measureBackupBlockRecord(first), code('INVALID_BACKUP'));
  }
});

test('all resource limits apply at inclusive exact boundaries including magic and frame prefixes', async t => {
  const directory = await setup(t), records = recordSet([row('projects', { id: 'a' }), row('projects', { id: 'b' }), row('candidates', { text: '雨'.repeat(1000) })]);
  const destination = await file(directory, 'limits', wire(records)), bytes = (await readFile(destination)).length;
  const sizes = records.map(record => line(record).length), logicalBytes = sizes.reduce((a, b) => a + b, 0), recordBytes = Math.max(...sizes);
  const limits = { compressedBytes: bytes, expandedBytes: logicalBytes, recordBytes, totalRows: 3, tableRows: 2, tables: 3 };
  await decodeBackupBlockFile(destination, { limits });
  for (const key of Object.keys(limits)) await assert.rejects(decodeBackupBlockFile(destination, { limits: { ...limits, [key]: limits[key] - 1 } }), code('BACKUP_TOO_LARGE'), key);
  for (const limits of [{ compressedBytes: BACKUP_FILE_LIMITS.compressedBytes + 1 }, { toString: 1 }, { tables: 0 }]) {
    await assert.rejects(decodeBackupBlockFile(destination, { limits }), code('INVALID_BACKUP'));
  }
  const first = header(), onlyHeader = magic.length + measureBackupBlockRecord(first).frameBytes, incomplete = join(directory, 'footer-limit');
  const writer = createBackupBlockWriter(incomplete, first, { limits: { compressedBytes: onlyHeader } });
  assert.throws(() => writer.finish(), code('BACKUP_TOO_LARGE')); assert.equal(existsSync(incomplete), false);
});

test('decompression expansion is checked against the declared frame length as bytes arrive', async t => {
  const directory = await setup(t), records = recordSet(), large = line(row('candidates', { text: '雨'.repeat(400_000) }));
  const bytes = Buffer.concat([magic, frame(line(records[0])), frame(large, gzipSync(large), { logicalBytes: 100 }), frame(line(records[2]))]);
  assert.ok(bytes.length < 5000);
  await assert.rejects(decodeBackupBlockFile(await file(directory, 'expansion', bytes)), code('INVALID_BACKUP'));
});

test('writer never overwrites other files and abort only removes its own unfinished destination', async t => {
  const directory = await setup(t), path = await file(directory, 'existing', Buffer.from('keep'));
  assert.throws(() => createBackupBlockWriter(path, header()), code('BACKUP_FILE_EXISTS')); assert.equal(await readFile(path, 'utf8'), 'keep');
  const unfinished = join(directory, 'abort'), writer = createBackupBlockWriter(unfinished, header()); writer.abort();
  await writeFile(unfinished, 'new owner'); writer.abort(); assert.equal(await readFile(unfinished, 'utf8'), 'new owner');
  const done = join(directory, 'done'), completed = createBackupBlockWriter(done, header()), result = completed.finish(); completed.abort();
  assert.equal((await readFile(done)).length, result.bytes);
  const failed = join(directory, 'invalid'), bad = createBackupBlockWriter(failed, header());
  assert.throws(() => bad.write('projects', { number: Infinity }), code('INVALID_BACKUP')); assert.equal(existsSync(failed), false);
});

test('cancellation removes unfinished output and decoder stops before later provisional callbacks', async t => {
  const directory = await setup(t), stop = new AbortController(), path = join(directory, 'cancel');
  const writer = createBackupBlockWriter(path, header(), { signal: stop.signal }); writer.write('projects', {}); stop.abort();
  assert.throws(() => writer.finish(), code('BACKUP_CANCELLED')); assert.equal(existsSync(path), false);
  const source = await file(directory, 'source', wire(recordSet([row('projects', { id: 'a' }), row('projects', { id: 'b' })])));
  const controller = new AbortController(); let calls = 0;
  await assert.rejects(decodeBackupBlockFile(source, { signal: controller.signal, onRow: () => { calls++; controller.abort(); } }), code('BACKUP_CANCELLED'));
  assert.equal(calls, 1); assert.ok(existsSync(source));
  await assert.rejects(decodeBackupBlockFile(source, { signal: AbortSignal.abort() }), code('BACKUP_CANCELLED'));
  await assert.rejects(decodeBackupBlockFile(source, { onRow: () => { throw new DomainError('DOMAIN_STAGE_REJECTED', 'fixture'); } }), code('DOMAIN_STAGE_REJECTED'));
});

test('an active writer cannot delete or publish another file after its destination is replaced', async t => {
  const directory = await setup(t);
  for (const action of ['abort', 'finish']) {
    const path = join(directory, action), moved = join(directory, `${action}-moved`), writer = createBackupBlockWriter(path, header());
    writer.write('projects', { id: 'original' });
    await rename(path, moved); await writeFile(path, 'successor-owned', { flag: 'wx' });
    if (action === 'finish') assert.throws(() => writer.finish(), code('BACKUP_IO_ERROR'));
    else writer.abort();
    writer.abort();
    assert.equal(await readFile(path, 'utf8'), 'successor-owned'); assert.ok(existsSync(moved));
  }
});

test('a symlink back to the original inode cannot masquerade as the owned writer path', async t => {
  const directory = await setup(t), path = join(directory, 'link'), moved = join(directory, 'moved');
  const writer = createBackupBlockWriter(path, header()); await rename(path, moved);
  try { await symlink(moved, path, 'file'); }
  catch (error) {
    writer.abort();
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) { t.skip('Creating file symlinks requires local Windows permission.'); return; }
    throw error;
  }
  assert.throws(() => writer.finish(), code('BACKUP_IO_ERROR')); writer.abort();
  assert.ok(existsSync(path)); assert.ok(existsSync(moved));
});

test('old v2 logical spool converts to blocks without changing any rows or weakening old gzip rejection', async t => {
  const directory = await setup(t), spool = join(directory, 'old.jsonl'), oldFile = join(directory, 'old.gz'), newFile = join(directory, 'new.blocks');
  const oldHeader = { ...header(), format: 'novelcreater-project-v2', schema: 9 };
  const oldWriter = createBackupSpool(spool, oldHeader); oldWriter.write('projects', { id: 'novel-a', title: '旧百万字结构兼容样本' });
  // Mechanism sample, not a claim to rerun the original 400-chapter historical DB.
  for (let chapter = 1; chapter <= 400; chapter++) oldWriter.write('candidates', { id: `chapter-${chapter}`, chapter, text: '江边的邮差读完来信，却没有认出第二位沈澄。'.repeat(125) });
  const oldReceipt = oldWriter.finish(); await encodeBackupFile(spool, oldFile);
  let blocks; const before = createHash('sha256');
  await decodeBackupFile(oldFile, { onHeader: first => { blocks = createBackupBlockWriter(newFile, { ...first, format: BACKUP_BLOCK_FORMAT }); },
    onRow: (table, value) => { before.update(line(row(table, value))); blocks.write(table, value); } });
  const receipt = blocks.finish(), after = createHash('sha256');
  await decodeBackupBlockFile(newFile, { onRow: (table, value) => after.update(line(row(table, value))) });
  assert.equal(before.digest('hex'), after.digest('hex')); assert.equal(receipt.rows, 401);
  assert.deepEqual(receipt.counts, oldReceipt.counts); assert.equal(receipt.logicalBytes, oldReceipt.logicalBytes);
  const oldBytes = await readFile(oldFile); await writeFile(oldFile, Buffer.concat([oldBytes, gzipSync('')]));
  await assert.rejects(decodeBackupFile(oldFile), code('INVALID_BACKUP'));
});
