import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync, gunzipSync } from 'node:zlib';
import { DomainError } from '../dist/core/domain.js';
import { BACKUP_FILE_LIMITS, createBackupSpool, encodeBackupFile, decodeBackupFile } from '../dist/backup/file-codec.js';

const root = resolve('.test-runs/backup-file-codec');
const code = expected => error => error?.code === expected;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const header = () => ({ type: 'header', format: 'novelcreater-project-v2', schema: 9,
  backupId: 'backup-example', projectId: 'novel-a', createdAt: 1_792_000_000_000, archived: false,
  tables: ['projects', 'candidates', 'empty_table'] });

async function setup(t) {
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'unit-'));
  t.after(async () => {
    const inside = relative(root, directory);
    assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

// Independent wire producer: no codec writer is involved in decoder adversarial cases.
function wire(records = [{ type: 'row', table: 'projects', row: { id: 'novel-a', title: '桥边' } }], changes = {}) {
  const first = changes.header ?? header();
  const prefix = Buffer.from([first, ...records].map(value => `${JSON.stringify(value)}\n`).join(''));
  const counts = Object.fromEntries(first.tables.map(table => [table, 0]));
  for (const row of records) counts[row.table] = (counts[row.table] ?? 0) + 1;
  const footer = { type: 'footer', rows: records.length, bytes: prefix.length, tableCounts: counts, sha256: digest(prefix), ...changes.footer };
  return Buffer.concat([prefix, Buffer.from(`${JSON.stringify(footer)}\n`)]);
}

async function packed(directory, name, raw) {
  const path = join(directory, name);
  await writeFile(path, gzipSync(raw));
  return path;
}

test('spool and gzip round trip preserve exact Unicode, values, empty tables, byte hashes and counts', async t => {
  const directory = await setup(t), spool = join(directory, 'book.jsonl'), destination = join(directory, 'book.gz');
  const first = header();
  const rows = [['projects', { id: 'novel-a', title: '桥边😀𠀀' }],
    ['candidates', { id: '候选', text: '第一行\r\n\t　诗句\n\n末行\u0000 <>&', score: 0.125, other: null }]];
  const writer = createBackupSpool(spool, first);
  first.projectId = 'caller-mutated';
  for (const [table, row] of rows) writer.write(table, row);
  const receipt = writer.finish();
  assert.deepEqual(writer.finish(), receipt);
  writer.abort();
  const raw = await readFile(spool);
  assert.equal(receipt.logicalBytes, raw.length);
  const lines = raw.toString('utf8').trimEnd().split('\n').map(JSON.parse);
  const footer = lines.at(-1), prefix = raw.subarray(0, raw.length - Buffer.byteLength(`${JSON.stringify(footer)}\n`));
  assert.equal(footer.sha256, digest(prefix));
  assert.equal(footer.bytes, prefix.length);
  assert.deepEqual(footer.tableCounts, { projects: 1, candidates: 1, empty_table: 0 });
  assert.equal(lines[0].projectId, 'novel-a');
  const encoded = await encodeBackupFile(spool, destination), compressed = await readFile(destination);
  assert.deepEqual(gunzipSync(compressed), raw);
  assert.equal(encoded.hash, digest(compressed));
  assert.equal(encoded.bytes, compressed.length);
  const seen = [];
  const decoded = await decodeBackupFile(destination, { onHeader: value => { value.projectId = 'callback-mutated'; },
    onRow: (table, row) => seen.push([table, row]) });
  assert.deepEqual(decoded, encoded);
  assert.deepEqual(seen, rows);
});

test('stream decoder keeps multi-byte Chinese and supplementary characters split across output chunks', async t => {
  const directory = await setup(t);
  const text = 'a'.repeat(16_380) + '𠀀😀雨'.repeat(80_000) + '\n终';
  const expected = { id: 'candidate-a', text };
  const source = await packed(directory, 'unicode.gz', wire([{ type: 'row', table: 'candidates', row: expected }]));
  const seen = [];
  const result = await decodeBackupFile(source, { onRow: (_table, row) => seen.push(row) });
  assert.deepEqual(seen, [expected]);
  assert.equal(result.rows, 1);
});

test('rejects second gzip member, trailing junk and zero padding even after a complete valid document', async t => {
  const directory = await setup(t), valid = gzipSync(wire());
  for (const [name, suffix] of [['second', gzipSync('anything')], ['junk', Buffer.from('garbage')], ['zeros', Buffer.alloc(32)]]) {
    const path = join(directory, `${name}.gz`);
    await writeFile(path, Buffer.concat([valid, suffix]));
    await assert.rejects(decodeBackupFile(path), code('INVALID_BACKUP'));
  }
});

test('rejects incomplete gzip headers, trailers and body corruption', async t => {
  const directory = await setup(t), valid = gzipSync(wire());
  const crc = Buffer.from(valid); crc[crc.length - 8] ^= 1;
  const deflate = Buffer.from(valid); deflate[15] ^= 128;
  for (const [name, bytes] of [['empty', Buffer.alloc(0)], ['header', valid.subarray(0, 6)],
    ['trailer', valid.subarray(0, -1)], ['body', valid.subarray(0, Math.floor(valid.length / 2))], ['crc', crc], ['deflate', deflate]]) {
    const path = join(directory, `${name}.gz`); await writeFile(path, bytes);
    await assert.rejects(decodeBackupFile(path), code('INVALID_BACKUP'));
  }
});

test('required footer detects row tampering, count and byte/hash alterations, missing LF and trailing records', async t => {
  const directory = await setup(t), valid = wire();
  const lines = valid.toString('utf8').trimEnd().split('\n');
  const cases = {
    noFooter: Buffer.from(`${lines.slice(0, -1).join('\n')}\n`),
    noFinalLf: valid.subarray(0, -1),
    tamper: Buffer.from(valid.toString().replace('桥边', '渡口')),
    count: wire(undefined, { footer: { rows: 4 } }),
    bytes: wire(undefined, { footer: { bytes: 1 } }),
    hash: wire(undefined, { footer: { sha256: '0'.repeat(64) } }),
    tableCount: wire(undefined, { footer: { tableCounts: { projects: 1, candidates: 0 } } }),
    duplicateFooter: Buffer.concat([valid, Buffer.from(`${lines.at(-1)}\n`)]),
    rowAfterFooter: Buffer.concat([valid, Buffer.from(`${lines[1]}\n`)]),
    blank: Buffer.concat([valid, Buffer.from('\n')]),
  };
  for (const [name, raw] of Object.entries(cases)) {
    await assert.rejects(decodeBackupFile(await packed(directory, `${name}.gz`, raw)), code('INVALID_BACKUP'), name);
  }
});

test('strict UTF-8 rejects malformed bytes and BOM without silently replacing characters', async t => {
  const directory = await setup(t), valid = wire();
  const corrupted = Buffer.from(valid);
  const chinese = corrupted.indexOf(Buffer.from('桥')); corrupted[chinese] = 0xff;
  for (const [name, bytes] of [['badUtf8', corrupted], ['bom', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid])]]) {
    await assert.rejects(decodeBackupFile(await packed(directory, `${name}.gz`, bytes)), code('INVALID_BACKUP'));
  }
});

test('wrapper rejects unexpected headers, tables and non-SQLite values before successful decoding', async t => {
  const directory = await setup(t);
  const badHeaders = [{ ...header(), schema: 999 },
    { ...header(), schema: 8 }, { ...header(), schema: 9.5 }, { ...header(), schema: '57' }, { ...header(), extra: true },
    { ...header(), tables: ['projects', 'projects'] }, { ...header(), tables: ['../projects'] },
    { ...header(), createdAt: -1 }, { ...header(), tables: [] }];
  for (let i = 0; i < badHeaders.length; i++) {
    await assert.rejects(decodeBackupFile(await packed(directory, `header-${i}.gz`, wire([], { header: badHeaders[i] }))), code('INVALID_BACKUP'));
  }
  for (const [i, row] of [{ type: 'row', table: 'unknown', row: {} },
    { type: 'row', table: 'projects', row: { nested: {} } },
    { type: 'row', table: 'projects', row: { bool: true } },
    { type: 'row', table: 'projects', row: { list: [] } },
    { type: 'row', table: 'projects', row: {}, extra: true }].entries()) {
    await assert.rejects(decodeBackupFile(await packed(directory, `row-${i}.gz`, wire([row]))), code('INVALID_BACKUP'));
  }
});

test('table order permits repeated rows and skipped empty tables but rejects backwards rows with a valid footer', async t => {
  const directory = await setup(t), first = header();
  const forward = [{ type: 'row', table: 'projects', row: { id: 'a' } },
    { type: 'row', table: 'projects', row: { id: 'b' } },
    { type: 'row', table: 'empty_table', row: { id: 'last' } }];
  const accepted = await decodeBackupFile(await packed(directory, 'ordered.gz', wire(forward)));
  assert.deepEqual(accepted.counts, { projects: 2, candidates: 0, empty_table: 1 });
  const spool = join(directory, 'ordered.jsonl'), writer = createBackupSpool(spool, first);
  for (const item of forward) writer.write(item.table, item.row);
  assert.deepEqual(writer.finish().counts, accepted.counts);
  await encodeBackupFile(spool, join(directory, 'writer-ordered.gz'));

  // The independent producer recalculates every count and the complete prefix hash.
  // Checksums alone cannot legitimize a return to an earlier table.
  const backwards = [forward[0], { type: 'row', table: 'candidates', row: { id: 'candidate' } }, forward[1]];
  const badRaw = wire(backwards), seen = [];
  await assert.rejects(decodeBackupFile(await packed(directory, 'backwards.gz', badRaw), {
    onRow: (table, row) => seen.push([table, row.id]),
  }), code('INVALID_BACKUP'));
  assert.deepEqual(seen, [['projects', 'a'], ['candidates', 'candidate']]);
  const badSpool = join(directory, 'bad.jsonl'), rejectedOutput = join(directory, 'bad-output.gz');
  await writeFile(badSpool, badRaw);
  await assert.rejects(encodeBackupFile(badSpool, rejectedOutput), code('INVALID_BACKUP'));
  assert.equal(existsSync(rejectedOutput), false);
  const writerPath = join(directory, 'writer-backwards.jsonl'), invalidWriter = createBackupSpool(writerPath, first);
  invalidWriter.write('candidates', { id: 'first' });
  assert.throws(() => invalidWriter.write('projects', { id: 'backwards' }), code('INVALID_BACKUP'));
  assert.equal(existsSync(writerPath), false);
});

test('expanded limit stops a compressed bomb independently from compressed and record limits', async t => {
  const directory = await setup(t);
  const raw = wire([{ type: 'row', table: 'candidates', row: { text: '雨'.repeat(700_000) } }]);
  const path = await packed(directory, 'bomb.gz', raw);
  assert.ok((await readFile(path)).length < 10_000);
  await assert.rejects(decodeBackupFile(path, { limits: { expandedBytes: 1024 * 1024, recordBytes: 4 * 1024 * 1024 } }), code('BACKUP_TOO_LARGE'));
});

test('record, compressed bytes, row and table limits are enforced independently with inclusive boundaries', async t => {
  const directory = await setup(t), records = [
    { type: 'row', table: 'projects', row: { id: 'a' } },
    { type: 'row', table: 'projects', row: { id: 'b' } },
    { type: 'row', table: 'candidates', row: { text: '雨'.repeat(1_000) } },
  ];
  const raw = wire(records), path = await packed(directory, 'limits.gz', raw), compressed = await readFile(path);
  const largest = Math.max(...raw.toString('utf8').trimEnd().split('\n').map(line => Buffer.byteLength(`${line}\n`)));
  await decodeBackupFile(path, { limits: { recordBytes: largest, expandedBytes: raw.length, compressedBytes: compressed.length, totalRows: 3, tableRows: 2, tables: 3 } });
  for (const limits of [{ recordBytes: largest - 1 }, { expandedBytes: raw.length - 1 },
    { compressedBytes: compressed.length - 1 }, { totalRows: 2 }, { tableRows: 1 }, { tables: 2 }]) {
    await assert.rejects(decodeBackupFile(path, { limits }), code('BACKUP_TOO_LARGE'));
  }
  await assert.rejects(decodeBackupFile(path, { limits: { compressedBytes: BACKUP_FILE_LIMITS.compressedBytes + 1 } }), code('INVALID_BACKUP'));
  await assert.rejects(decodeBackupFile(path, { limits: { toString: 1 } }), code('INVALID_BACKUP'));
});

test('spool rejects oversize, invalid rows, row caps and cancellation without leaving unfinished files', async t => {
  const directory = await setup(t);
  for (const [name, options, action, expected] of [
    ['record', { limits: { recordBytes: 400 } }, writer => writer.write('projects', { text: '雨'.repeat(500) }), 'BACKUP_TOO_LARGE'],
    ['rows', { limits: { totalRows: 1 } }, writer => { writer.write('projects', {}); writer.write('projects', {}); }, 'BACKUP_TOO_LARGE'],
    ['tableRows', { limits: { tableRows: 1 } }, writer => { writer.write('projects', {}); writer.write('projects', {}); }, 'BACKUP_TOO_LARGE'],
    ['invalid', {}, writer => writer.write('projects', { value: Infinity }), 'INVALID_BACKUP'],
  ]) {
    const path = join(directory, name), writer = createBackupSpool(path, header(), options);
    assert.throws(() => action(writer), code(expected));
    assert.equal(existsSync(path), false);
  }
  const controller = new AbortController(), path = join(directory, 'cancel');
  const writer = createBackupSpool(path, header(), { signal: controller.signal });
  controller.abort();
  assert.throws(() => writer.finish(), code('BACKUP_CANCELLED'));
  assert.equal(existsSync(path), false);
});

test('spool and encoder never overwrite existing destinations; abort does not remove successful spool', async t => {
  const directory = await setup(t), existing = join(directory, 'existing'), spool = join(directory, 'spool');
  await writeFile(existing, 'keep this exact content');
  assert.throws(() => createBackupSpool(existing, header()), code('BACKUP_FILE_EXISTS'));
  const writer = createBackupSpool(spool, header()); writer.finish(); writer.abort();
  await assert.rejects(encodeBackupFile(spool, existing), code('BACKUP_FILE_EXISTS'));
  assert.equal(await readFile(existing, 'utf8'), 'keep this exact content');
  await access(spool);
});

test('spool abort is idempotent and footer-limit failure removes the unfinished spool', async t => {
  const directory = await setup(t), path = join(directory, 'spool');
  const writer = createBackupSpool(path, header()); writer.abort();
  await writeFile(path, 'a later owner');
  writer.abort();
  assert.equal(await readFile(path, 'utf8'), 'a later owner');
  const short = join(directory, 'short'), headerBytes = Buffer.byteLength(`${JSON.stringify(header())}\n`);
  const limited = createBackupSpool(short, header(), { limits: { expandedBytes: headerBytes } });
  assert.throws(() => limited.finish(), code('BACKUP_TOO_LARGE'));
  assert.equal(existsSync(short), false);
});

test('encoder validates the raw spool and removes destinations after malformed or oversized input', async t => {
  const directory = await setup(t), spool = join(directory, 'spool'), output = join(directory, 'output');
  await writeFile(spool, wire().subarray(0, -1));
  await assert.rejects(encodeBackupFile(spool, output), code('INVALID_BACKUP'));
  assert.equal(existsSync(output), false);
  await writeFile(spool, wire());
  await assert.rejects(encodeBackupFile(spool, output, { limits: { compressedBytes: 10 } }), code('BACKUP_TOO_LARGE'));
  assert.equal(existsSync(output), false);
});

test('in-flight encode cancellation waits for cleanup and returns no successful artifact', async t => {
  const directory = await setup(t), spool = join(directory, 'large-spool'), output = join(directory, 'cancelled.gz');
  const writer = createBackupSpool(spool, header());
  for (let index = 0; index < 80; index++) writer.write('candidates', { id: String(index), text: randomBytes(64 * 1024).toString('hex') });
  writer.finish();
  const controller = new AbortController();
  const pending = encodeBackupFile(spool, output, { signal: controller.signal });
  const rejected = assert.rejects(pending, code('BACKUP_CANCELLED'));
  for (let attempt = 0; attempt < 1_000 && !existsSync(output); attempt++) await delay(1);
  assert.equal(existsSync(output), true);
  controller.abort();
  await rejected;
  assert.equal(existsSync(output), false);
  await access(spool);
});

test('decoder cancellation and callback errors never yield a receipt or continue later rows', async t => {
  const directory = await setup(t), path = await packed(directory, 'callbacks.gz', wire([
    { type: 'row', table: 'projects', row: { id: 'a' } }, { type: 'row', table: 'projects', row: { id: 'b' } },
  ]));
  const controller = new AbortController(); let calls = 0;
  await assert.rejects(decodeBackupFile(path, { signal: controller.signal, onRow: () => { calls++; controller.abort(); } }), code('BACKUP_CANCELLED'));
  assert.equal(calls, 1);
  await assert.rejects(decodeBackupFile(path, { onRow: () => { throw new DomainError('DOMAIN_STAGE_REJECTED', 'stage rejected'); } }), code('DOMAIN_STAGE_REJECTED'));
  await assert.rejects(decodeBackupFile(path, { signal: AbortSignal.abort() }), code('BACKUP_CANCELLED'));
});
