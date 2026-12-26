import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decodeManuscript, suggestSections, validateSections, sliceCodePoints, textPage } from '../dist/manuscript/parser.js';
import { MAX_MANUSCRIPT_BYTES } from '../dist/manuscript/types.js';
const code = expected => error => error?.code === expected;
const utf8 = text => Buffer.from(text, 'utf8');

test('source decoding preserves original bytes hash and only normalizes one BOM and line endings', () => {
  const bytes = utf8('\uFEFF\uFEFF第一章\r\n  𠀀风\r\t诗行  \n');
  const decoded = decodeManuscript(bytes, 'utf-8');
  assert.equal(decoded.text, '\uFEFF第一章\n  𠀀风\n\t诗行  \n');
  assert.equal(decoded.rawHash, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(decoded.textHash, createHash('sha256').update(decoded.text).digest('hex'));
  assert.equal(decoded.codePoints, [...decoded.text].length);
  assert.equal(decoded.hanCharacters, 7);
  assert.equal(decodeManuscript(Buffer.from('d6d0cec490308130', 'hex'), 'gb18030').text, '中文𐀀');
  assert.notEqual(decodeManuscript(Buffer.from('c3a9', 'hex'), 'utf-8').text, decodeManuscript(Buffer.from('c3a9', 'hex'), 'gb18030').text);
});

test('malformed, unsupported, empty, control-character and oversized source files fail explicitly', () => {
  for (const [bytes, encoding] of [[Buffer.from([0xff]),'utf-8'],[Buffer.from([0x81]),'gb18030'],[Buffer.from([0xff,0xfe,0x41,0]),'utf-8']])
    assert.throws(() => decodeManuscript(bytes,encoding),code('MANUSCRIPT_ENCODING'));
  for (const text of ['', '\r\n \t']) assert.throws(() => decodeManuscript(utf8(text),'utf-8'),code('MANUSCRIPT_EMPTY'));
  for (const text of ['正文\u0000', '正文\u000B', '正文\uFFFF']) assert.throws(() => decodeManuscript(utf8(text),'utf-8'),code('MANUSCRIPT_CONTROL_CHARACTER'));
  assert.throws(() => decodeManuscript(Buffer.alloc(MAX_MANUSCRIPT_BYTES+1),'utf-8'),code('MANUSCRIPT_TOO_LARGE'));
});

test('TXT splitting preserves short preface, duplicate numbers, supplementary characters and volume headings', () => {
  const text = '短序𠀀\n\n第一卷 浪潮\n\n第一章 雨\n她回头。\n第2章 雨\n\n第2章 雨\n雨停。\n尾声\n  诗行\n';
  const sections = suggestSections(text,'txt');
  assert.deepEqual(sections.map(section=>section.title),['前言','第一章 雨','第2章 雨','第2章 雨','尾声']);
  assert.equal(sections.map(section=>sliceCodePoints(text,section.start,section.end)).join(''),text);
  assert.ok(sliceCodePoints(text,sections[1].start,sections[1].end).startsWith('第一卷'));
  assert.equal(suggestSections('\n  第三回 书信\n正文\n','txt')[0].start,0);
  assert.equal(suggestSections('Chapter IV: Rain\nprose\nCHAPTER V\nlast','txt').length,2);
  assert.equal(suggestSections('她说第一章只是回忆。\n正文。','txt').length,1);
});

test('Markdown split uses selected ATX heading level and ignores fenced/indented fake headings', () => {
  const text = '# 书名\n短引言\n## 第一章\n段落\n```md\n## 假章节\n```\n~~~\n## 也是假\n~~~\n    ## 缩进文本\n### 小节\n## 第二章 ##\n末章𠀀';
  const sections = suggestSections(text,'md');
  assert.deepEqual(sections.map(section=>section.title),['前言','第一章','第二章']);
  assert.equal(sections.map(section=>sliceCodePoints(text,section.start,section.end)).join(''),text);
  assert.deepEqual(suggestSections(text,'md','markdown-h3').map(section=>section.title),['前言','小节']);
  assert.equal(suggestSections(text,'md','single').length,1);
  assert.throws(()=>suggestSections(text,'txt','markdown-h2'),code('MANUSCRIPT_FORMAT'));
  assert.equal(suggestSections('正文\n```\n# 未关闭代码\n','md').length,1);
});

test('manual split validates exact coverage, metadata and nonempty chapters without changing prose', () => {
  const text='序𠀀\n正文\n', section={title:'自定',start:0,end:[...text].length};
  validateSections(text,[section]);
  validateSections(text,[{...section,title:'𠀀😀'}]);
  for (const title of ['\ud800', '\udfff', '错误\uffff', '错误\ufffe'])
    assert.throws(()=>validateSections(text,[{...section,title}]),code('MANUSCRIPT_SECTIONS'));
  for (const sections of [[],[{...section,start:1}],[{...section,end:2}], [{...section,end:2},{...section,start:1}], [{...section,title:''}], [{...section,title:'x',extra:true}], [null]])
    assert.throws(()=>validateSections(text,sections),code('MANUSCRIPT_SECTIONS'));
  assert.throws(()=>validateSections(' \n正文',[{title:'空',start:0,end:2},{title:'文',start:2,end:4}]),code('MANUSCRIPT_EMPTY_SECTION'));
});

test('automatic directory titles flatten tabs while preserving original heading bytes and text ranges', () => {
  for (const [text, format, title] of [['第一章\t渡口\n原文。', 'txt', '第一章 渡口'], ['## 第一章\t渡口\n原文。', 'md', '第一章 渡口']]) {
    const sections = suggestSections(text, format); assert.equal(sections.length, 1); assert.equal(sections[0].title, title);
    assert.equal(sliceCodePoints(text, sections[0].start, sections[0].end), text);
  }
});

test('codepoint pages and slices never split a supplementary character or silently exceed source', () => {
  const text='甲𠀀乙\n丙';
  assert.equal(sliceCodePoints(text,1,2),'𠀀');
  assert.equal(sliceCodePoints(text,5,5),'');
  assert.deepEqual(textPage(text,1,2),{offset:1,text:'𠀀乙',length:2,total:5,nextOffset:3});
  assert.deepEqual(textPage(text,5,2),{offset:5,text:'',length:0,total:5,nextOffset:null});
  for (const [start,end] of [[-1,1],[0,6],[2,1],[1.1,2]]) assert.throws(()=>sliceCodePoints(text,start,end),code('MANUSCRIPT_RANGE'));
  assert.throws(()=>textPage(text,0,40001),code('MANUSCRIPT_RANGE'));
});
