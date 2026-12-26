import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { getBuiltinSkillPackages } from '../dist/extensions/builtin-skills.js';
import { normalizeSkillResourcePath, parseSkillPackage, SKILL_PACKAGE_LIMITS } from '../dist/extensions/skills.js';

const invalid = error => error?.code === 'INVALID_SKILL_PACKAGE';
const source = (fields = '', body = '# 正文\n按需读取 references/check.md。') =>
  `---\nname: sample-method\ndescription: 中文小说的场景修订。\n${fields}---\n${body}\n`;
const pack = (files = {}, manifest = source()) => ({ 'SKILL.md': manifest, ...files });

test('skill package parses real YAML multiline metadata while preserving the complete original document', () => {
  const raw = '\uFEFF---\r\nname: sample-method\r\ndescription: >-\r\n  用于中文小说。\r\n  保留人物声音。\r\nmetadata:\r\n  display-name: 场景方法\r\n  version: "1.0"\r\nlicense: MIT\r\ncompatibility: 文本方法\r\n---\r\n# 方法\r\n原文😀\r\n';
  const parsed = parseSkillPackage(pack({ 'references/check.md': '检查甲。' }, raw));
  assert.equal(parsed.name, 'sample-method');
  assert.equal(parsed.description, '用于中文小说。 保留人物声音。');
  assert.equal(parsed.skillMarkdown, raw);
  assert.equal(parsed.files['SKILL.md'], raw);
  assert.equal(parsed.body, '# 方法\n原文😀');
  assert.deepEqual(parsed.metadata, { 'display-name': '场景方法', version: '1.0' });
  assert.equal(parsed.license, 'MIT');
  assert.equal(parsed.compatibility, '文本方法');
  assert.equal(parsed.resources[0].bytes, Buffer.byteLength('检查甲。'));
  assert.equal(parsed.resources[0].sha256, createHash('sha256').update('检查甲。').digest('hex'));
});

test('catalog fields contain no resource prose; resource manifest preserves full paths and classifications', () => {
  const parsed = parseSkillPackage(pack({
    'references/a/check.md': '第一种检查的独有正文',
    'references/b/check.md': '另一种检查的独有正文',
    'assets/example.txt': '例子',
    'scripts/observe.py': 'print("not executed")',
    'extra.txt': '说明',
  }));
  assert.equal(parsed.resources.length, 5);
  assert.equal(parsed.resources.filter(item => item.kind === 'reference').length, 2);
  assert.equal(parsed.resources.find(item => item.path === 'assets/example.txt').kind, 'asset');
  assert.equal(parsed.resources.find(item => item.path === 'scripts/observe.py').kind, 'script');
  assert.equal(parsed.resources.find(item => item.path === 'extra.txt').kind, 'other');
  assert.ok(parsed.resources.every(item => !Object.hasOwn(item, 'body')));
  assert.ok(!JSON.stringify({ name: parsed.name, description: parsed.description, resources: parsed.resources }).includes('独有正文'));
  assert.ok(parsed.diagnostics.some(item => item.includes('cannot be executed')));
});

test('content hash is order independent but binds every original file, path, and newline', () => {
  const a = parseSkillPackage(pack({ 'references/a.md': '甲', 'references/b.md': '乙' }));
  const b = parseSkillPackage({ 'references/b.md': '乙', 'references/a.md': '甲', 'SKILL.md': source() });
  assert.equal(a.hash, b.hash);
  assert.notEqual(a.hash, parseSkillPackage(pack({ 'references/a.md': '丙', 'references/b.md': '乙' })).hash);
  assert.notEqual(a.hash, parseSkillPackage(pack({ 'references/c.md': '甲', 'references/b.md': '乙' })).hash);
  assert.notEqual(a.hash, parseSkillPackage(pack({ 'references/a.md': '甲', 'references/b.md': '乙' }, source().replaceAll('\n', '\r\n'))).hash);
  assert.match(a.hash, /^[a-f0-9]{64}$/u);
});

test('canonical archive paths accept Windows separators and NFC without reading a filesystem', () => {
  assert.equal(normalizeSkillResourcePath('references\\check.md'), 'references/check.md');
  assert.equal(normalizeSkillResourcePath('references/cafe\u0301.md'), 'references/café.md');
  const parsed = parseSkillPackage(pack({ 'references\\check.md': '文' }));
  assert.equal(parsed.files['references/check.md'], '文');
  assert.equal(parsed.hash, parseSkillPackage(pack({ 'references/check.md': '文' })).hash);
});

test('traversal, absolute, UNC, URL, control, Windows devices and ambiguous paths are rejected', () => {
  for (const path of ['../x', 'references/../x', './x', '/tmp/x', '\\server\\share\\x', 'C:\\x',
    'https://example.test/x', 'references//x', 'references/.hidden', 'references/x.', 'references/x ',
    'references/CON.txt', 'references/LPT1', 'references/x:y', 'references/x\n.md', 'references/x\0.md',
    'references/x?y', 'a/'.repeat(8) + 'x', 'x'.repeat(241)]) {
    assert.throws(() => parseSkillPackage(pack({ [path]: 'text' })), invalid, path);
  }
});

test('colliding normalized paths and multiple or incorrectly cased SKILL roots cannot be silently selected', () => {
  for (const files of [
    pack({ 'references/a.md': '甲', 'references\\a.md': '乙' }),
    pack({ 'references/A.md': '甲', 'references/a.md': '乙' }),
    pack({ 'references/café.md': '甲', 'references/cafe\u0301.md': '乙' }),
    pack({ 'child/SKILL.md': source() }),
    pack({ 'references/chapter': 'file', 'references/chapter/check.md': 'nested' }),
    { 'skill.md': source() },
    { 'child/SKILL.md': source() },
  ]) assert.throws(() => parseSkillPackage(files), invalid);
});

test('metadata and executable requests remain declarative and cannot install functions or permissions', () => {
  const parsed = parseSkillPackage(pack({ 'scripts/run.js': 'throw new Error("must not execute")' },
    source('allowed-tools: Bash(git:*) Read\ndisable-model-invocation: true\nvendor-option:\n  advice: hello\n')));
  assert.equal(parsed.allowedTools, 'Bash(git:*) Read');
  assert.equal(parsed.disableModelInvocation, true);
  assert.deepEqual(parsed.frontmatter['vendor-option'], { advice: 'hello' });
  assert.equal(parsed.diagnostics.length, 3);
  assert.ok(!Object.hasOwn(parsed, 'tools'));
  assert.equal(parsed.files['scripts/run.js'], 'throw new Error("must not execute")');
});

test('missing, invalid, duplicate, tagged, aliased and complex YAML fail with domain diagnostics', () => {
  const manifests = [
    '# no frontmatter', '---\nname: x', '---x\nname: x\n---\nbody',
    '---\n- name\n- description\n---\nbody',
    source('name: duplicate\n'),
    source('metadata: !!js/function function() {}\n'),
    source('metadata: &m {a: x}\nvendor: *m\n'),
    source('metadata: {version: 1}\n'),
    source('metadata: {constructor: x}\n'),
    source('vendor: {<<: {a: b}}\n'),
    source('disable-model-invocation: "false"\n'),
    source('vendor: .inf\n'),
    source(`vendor: ${'['.repeat(10)}x${']'.repeat(10)}\n`),
  ];
  for (const manifest of manifests) assert.throws(() => parseSkillPackage(pack({}, manifest)), invalid);
});

test('required fields and standard field limits are validated by Unicode characters', () => {
  for (const name of ['', 'Capital', '-bad', 'bad-', 'a--b', '含中文', 'a'.repeat(65)]) {
    assert.throws(() => parseSkillPackage(pack({}, `---\nname: "${name}"\ndescription: 描述\n---\n正文`)), invalid);
  }
  for (const description of ['', ' ', '文'.repeat(1025)]) {
    assert.throws(() => parseSkillPackage(pack({}, `---\nname: valid\ndescription: "${description}"\n---\n正文`)), invalid);
  }
  assert.equal(parseSkillPackage(pack({}, `---\nname: valid\ndescription: ${'😀'.repeat(1024)}\n---\n正文`)).description.length, 2048);
  assert.throws(() => parseSkillPackage(pack({}, source(`compatibility: ${'文'.repeat(501)}\n`))), invalid);
  assert.throws(() => parseSkillPackage(pack({}, source('description: true\n'))), invalid);
});

test('file count, UTF-8 byte and total size limits prevent unbounded text imports', () => {
  assert.throws(() => parseSkillPackage(pack(Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`references/${i}.md`, 'x'])))), invalid);
  assert.throws(() => parseSkillPackage(pack({}, source('', 'x'.repeat(SKILL_PACKAGE_LIMITS.maxManifestBytes)))), invalid);
  assert.throws(() => parseSkillPackage(pack({ 'references/large.md': '中'.repeat(Math.ceil(SKILL_PACKAGE_LIMITS.maxResourceBytes / 3)) })), invalid);
  assert.throws(() => parseSkillPackage(pack(Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`references/${i}.md`, 'x'.repeat(SKILL_PACKAGE_LIMITS.maxResourceBytes)])))), invalid);
  assert.throws(() => parseSkillPackage(pack({}, source(`ignored: ${'x'.repeat(SKILL_PACKAGE_LIMITS.maxFrontmatterBytes)}\n`))), invalid);
  assert.throws(() => parseSkillPackage(pack({}, source('', '"'.repeat(SKILL_PACKAGE_LIMITS.maxManifestJsonBytes / 2)))), invalid);
  assert.throws(() => parseSkillPackage(pack(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`references/${'目'.repeat(180)}-${i}.md`, 'x'])))), invalid);
});

test('non-text, invalid Unicode and non-record package inputs fail instead of lossy decoding', () => {
  for (const input of [null, [], new Map(), { 'SKILL.md': 42 }, pack({ 'references/a.md': '\ud800' }), pack({ 'references/a.md': '\0' })]) {
    assert.throws(() => parseSkillPackage(input), invalid);
  }
});

test('six original builtin packages parse with distinct pinned hashes and resolvable references', () => {
  const packages = getBuiltinSkillPackages();
  assert.equal(packages.length, 6);
  const expected = ['long-form-design', 'character-and-relationship', 'scene-and-dialogue', 'continuity-and-evidence', 'prose-specificity', 'revision-impact'];
  const parsed = packages.map(item => parseSkillPackage(item.files));
  assert.deepEqual(parsed.map(item => item.name), expected);
  assert.equal(new Set(parsed.map(item => item.hash)).size, 6);
  assert.ok(parsed.every(item => item.metadata.version === '1.0.0' && item.metadata.author === 'NovelCreater'));
  assert.ok(parsed.every(item => item.resources.length && item.resources.every(resource => resource.kind === 'reference')));
  for (const item of parsed) {
    const linked = [...item.body.matchAll(/\]\((references\/[^)]+)\)/gu)].map(match => match[1]);
    assert.deepEqual([...linked].sort(), item.resources.map(resource => resource.path).sort());
    for (const path of linked) assert.equal(typeof item.files[path], 'string');
  }
  assert.ok(parsed.reduce((sum, item) => sum + [...item.description].length + item.name.length, 0) < 900);
});

test('builtin callers receive isolated copies and retained examples allow multiple prose styles', () => {
  const first = getBuiltinSkillPackages();
  first[0].files['SKILL.md'] = 'corrupted';
  assert.equal(parseSkillPackage(getBuiltinSkillPackages()[0].files).name, 'long-form-design');
  const prose = parseSkillPackage(getBuiltinSkillPackages().find(item => item.id === 'builtin:prose-specificity').files);
  assert.match(prose.files['references/diagnosis.md'], /有意重复/u);
  assert.match(prose.body, /不.*固定删除比例/u);
  assert.match(prose.body, /不输出AI概率/u);
});
