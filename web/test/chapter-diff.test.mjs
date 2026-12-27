import assert from 'node:assert/strict';
import test from 'node:test';
import { changeExcerpt, chapterDiff, selectionDiff } from '../src/chapter-diff.ts';

const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });

function compare(left, right) {
  const { runs, count } = chapterDiff(left, right);
  for (const [key, text] of Object.entries({ left, right })) {
    assert.equal(runs.map(run => run[key]).join(''), text);
    const boundaries = new Set([text.length]);
    for (const { index } of graphemes.segment(text)) boundaries.add(index);
    let offset = 0;
    for (const run of runs) {
      offset += run[key].length;
      assert(boundaries.has(offset), key + ' split a grapheme at ' + offset);
    }
  }
  let index = 0;
  for (const run of runs) {
    assert(run.left || run.right);
    assert.equal(run.change, run.left === run.right ? 0 : ++index);
  }
  assert.equal(count, index);
  assert.equal(count === 0, left === right);
  return runs.filter(run => run.change);
}

test('a chapter comparison preserves blank lines and numbers insertions and deletions in reading order', () => {
  compare('', '');
  compare('', '雨停了。\r\n');
  compare('灯灭了。\n', '');
  compare('同一行\n\n同一行\n', '同一行\n\n同一行\n');
  assert.deepEqual(compare('她在渡口等。\n\n雨停了。', '她在老渡口等。\n\n雨停。'), [
    { change: 1, left: '', right: '老' },
    { change: 2, left: '了', right: '' },
  ]);
});

test('long chapters keep both originals across repeated paragraphs and whole-chapter rewrites', () => {
  const repeated = '旧信在这里。\r\n'.repeat(220);
  assert.deepEqual(compare(repeated + '门开了。\n' + repeated, repeated + '门关了。\n' + repeated),
    [{ change: 1, left: '开', right: '关' }]);
  assert.equal(compare('甲'.repeat(100000), '乙'.repeat(100000)).length, 1);
});

test('500 reproducible comparisons keep supplementary characters, combining marks and emoji sequences intact', () => {
  const tokens = ['林', '青', '，', ' ', '𠮷', 'a\u0301', 'a\u0308', '👩‍💻', '👩‍🚀', '🌧️', '\r\n', '\n', ''];
  let seed = 20261212;
  const next = n => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed % n;
  };
  const token = () => tokens[next(tokens.length)];
  for (let i = 0; i < 500; i++) {
    const before = Array.from({ length: next(80) }, token);
    const after = [...before];
    for (let j = 0; j < 5; j++) after.splice(next(after.length + 1), next(4), token());
    compare(before.join(''), after.join(''));
  }
});

test('selection review keeps a short Chinese phrase together but leaves punctuation and separate actions alone', () => {
  const quote = '她把钥匙放进上衣口袋，沿石阶上山。';
  const suggestion = '她把钥匙收进挎包内袋，踩石阶上山。';
  const diff = selectionDiff(quote, suggestion);
  assert.equal(diff.count, 2);
  assert.deepEqual(changeExcerpt(diff.runs, 1, '潮水刚退。', '下一句。'), {
    change: 1, left: '放进上衣口', right: '收进挎包内', prefix: '她把钥匙', suffix: '袋，沿石阶上山。',
  });
  const second = changeExcerpt(diff.runs, 2, '', '她停了。');
  assert.equal(second.suffix, '石阶上山。');
  assert.equal(changeExcerpt(diff.runs, 2, '', '', { 1: 'use' }).prefix, '她把钥匙收进挎包内袋，');
  assert.equal(diff.runs.map(item => item.left).join(''), quote);
  assert.equal(diff.runs.map(item => item.right).join(''), suggestion);
  assert.equal(selectionDiff('甲，乙', '丙，丁').count, 2);
  assert.equal(selectionDiff('甲', '前甲后').count, 2);
  assert.equal(changeExcerpt([], 1, '', ''), null);
});

test('selection excerpts stop at the sentence boundary and retain complete graphemes', () => {
  const { runs } = selectionDiff('灯', '船');
  const from = '👩‍💻'.repeat(16), to = '𠮷'.repeat(16);
  const part = changeExcerpt(runs, 1, '旧句。那' + from, to + '。下一句');
  assert.equal(part.prefix, '…' + from);
  assert.equal(part.suffix, to + '…');
  assert.equal(changeExcerpt(runs, 1, '海上\r\n有一盏', '亮着！我看见了').suffix, '亮着！');
});
