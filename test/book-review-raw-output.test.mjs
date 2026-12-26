import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { validateBookReviewRawOutput } from '../dist/book-closure/raw-output.js';
import { validateBookReviewRawOutput as legacyRawOutput } from '../dist/book-closure/leaf-domain.js';
import { DomainError } from '../dist/core/validation.js';
import { BookReviewRawCollector } from '../dist/agent/book-review-wire.js';

const raw = overrides => ({ protocol: 'openai-completions', terminal: 'stop', text: '', toolCalls: [], ...overrides });
const domainError = code => error => error instanceof DomainError && error.name === 'DomainError' && error.code === code
  && error.message === 'The book review leaf does not match its assigned source window.';
const chunk = (text, finish_reason = null) => ({ choices: [{ index: 0, delta: { content: text }, finish_reason }] });

test('raw transport and isolated worker entrypoints import without the schema runtime', () => {
  const script = `import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === 'typebox' || specifier.startsWith('typebox/')) throw new Error('RAW_TRANSPORT_LOADED_TYPEBOX');
      return next(specifier, context);
    } });
    await import(${JSON.stringify(new URL('../dist/agent/book-review-wire.js', import.meta.url).href)});
    await import(${JSON.stringify(new URL('../dist/book-closure/raw-output.js', import.meta.url).href)});
    await import(${JSON.stringify(new URL('../dist/agent/chatgpt-request-policy.js', import.meta.url).href)});
    await import(${JSON.stringify(new URL('../dist/agent/api-transport-worker.js', import.meta.url).href)});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr);
});

test('raw output keeps original malformed argument strings and accepted transport metadata unchanged', () => {
  assert.equal(legacyRawOutput, validateBookReviewRawOutput, 'the original export remains the same validator');
  const output = raw({ protocol: 'copilot-sdk-event', terminal: 'completed', text: '原始正文\n',
    toolCalls: [{ id: '', name: '', arguments: '{"unfinished":' }], diagnostic: 'retained extension' });
  const before = structuredClone(output);
  assert.equal(validateBookReviewRawOutput(output), undefined); assert.deepEqual(output, before);
  assert.doesNotThrow(() => validateBookReviewRawOutput(raw({ protocol: 'openai-responses', terminal: 'stop' })));
});

test('raw output preserves size-before-shape errors and the existing ID and call limits', () => {
  assert.throws(() => validateBookReviewRawOutput(undefined), domainError('BOOK_REVIEW_OUTPUT_LIMIT'));
  assert.throws(() => validateBookReviewRawOutput(null), domainError('BOOK_REVIEW_LEAF_INVALID'));
  assert.throws(() => validateBookReviewRawOutput(raw({ terminal: 'length', text: '雨'.repeat(50_001) })), domainError('BOOK_REVIEW_OUTPUT_LIMIT'));
  assert.throws(() => validateBookReviewRawOutput(raw({ terminal: 'length' })), domainError('BOOK_REVIEW_LEAF_INVALID'));
  assert.throws(() => validateBookReviewRawOutput(raw({ toolCalls: [{ id: 'call', name: 'tool', arguments: {} }] })), domainError('BOOK_REVIEW_LEAF_INVALID'));
  const call = { id: '𠮷'.repeat(128), name: 'n'.repeat(256), arguments: '{bad-json' };
  assert.doesNotThrow(() => validateBookReviewRawOutput(raw({ toolCalls: Array.from({ length: 32 }, () => call) })));
  assert.throws(() => validateBookReviewRawOutput(raw({ toolCalls: Array.from({ length: 33 }, () => call) })), domainError('BOOK_REVIEW_LEAF_INVALID'));
  for (const field of ['id', 'name']) assert.throws(() => validateBookReviewRawOutput(raw({ toolCalls: [{ ...call, [field]: call[field] + 'x' }] })), domainError('BOOK_REVIEW_LEAF_INVALID'));
});

test('streaming bounds count the serialized Unicode envelope and apply before any terminal arrives', () => {
  const text = '𠮷'.repeat(50_000 - [...JSON.stringify(raw())].length);
  assert.equal([...JSON.stringify(raw({ text }))].length, 50_000);
  assert(text.length > 50_000, 'UTF-16 length must not replace the Unicode point bound');
  const complete = new BookReviewRawCollector('openai-completions');
  assert.equal(complete.observe(chunk(text)), undefined);
  assert.deepEqual(complete.observe(chunk('', 'stop')), raw({ text }));
  const partial = new BookReviewRawCollector('openai-completions');
  assert.equal(partial.observe(chunk(text)), undefined);
  assert.throws(() => partial.observe(chunk('雨')), domainError('BOOK_REVIEW_OUTPUT_LIMIT'));
});

test('Responses final raw retains malformed JSON while invalid wire shapes and oversized terminals keep their error classes', () => {
  const response = (argumentsValue, text = '') => ({ type: 'response.completed', response: { status: 'completed', output: [
    { type: 'message', content: [{ type: 'output_text', text }] },
    { type: 'function_call', call_id: 'original', name: 'submit_book_assessment', arguments: argumentsValue },
  ] } });
  const retained = new BookReviewRawCollector('openai-responses').observe(response('{"unfinished":', '原文'));
  assert.deepEqual(retained, raw({ protocol: 'openai-responses', terminal: 'completed', text: '原文',
    toolCalls: [{ id: 'original', name: 'submit_book_assessment', arguments: '{"unfinished":' }] }));
  assert.throws(() => new BookReviewRawCollector('openai-responses').observe(response({})), { name: 'Error', message: 'BOOK_REVIEW_WIRE_INVALID' });
  assert.throws(() => new BookReviewRawCollector('openai-responses').observe(response('{}', '雨'.repeat(50_001))), domainError('BOOK_REVIEW_OUTPUT_LIMIT'));
});
