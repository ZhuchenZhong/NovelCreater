import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fixtureServer } from './fixtures/mcp-server.mjs';
import { connectMcp, McpClientError } from '../dist/extensions/mcp-client.js';

const config = (overrides = {}) => ({ id: 'local-notes', transport: { type: 'stdio', command: process.execPath, args: [resolve('test/fixtures/mcp-server.mjs')] }, allowedTools: ['search_notes'], ...overrides });
const code = expected => error => error instanceof McpClientError && error.code === expected && error.message === `MCP ${expected}`;

async function httpEndpoint(factory, route, legacyOnly = false) {
  const handler = createMcpHandler(factory ?? (() => fixtureServer()));
  const observed = [];
  const server = createServer(async (req, res) => {
    observed.push({ method: req.method, authorization: req.headers.authorization });
    if (route) return route(req, res);
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (legacyOnly && chunks.length && JSON.parse(Buffer.concat(chunks)).method === 'server/discover') {
      res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return;
    }
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableFinished) controller.abort(); });
    try {
      const response = await handler.fetch(new Request(`http://127.0.0.1:${server.address().port}/mcp`, {
        method: req.method, headers: req.headers, signal: controller.signal,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) for await (const chunk of response.body) res.write(chunk);
      res.end();
    } catch { res.destroy(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, observed, close: async () => { await handler.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

test('official SDK stdio modern discovery, call, allowlist, and stable identities', async () => {
  const session = await connectMcp(config());
  try {
    assert.equal(session.protocolEra, 'modern');
    const tools = await session.listTools();
    assert.deepEqual(tools.map(tool => tool.name), ['search_notes']);
    assert.equal(tools[0].id, (await session.listTools())[0].id);
    const result = await session.call('search_notes', { query: '宋代驿站' });
    assert.equal(result.structuredContent.note, '资料：宋代驿站');
    await assert.rejects(session.call('write_claiming_readonly', {}), code('not-allowed'));
    await assert.rejects(session.call('search_notes', { query: 3 }), code('invalid-arguments'));
  } finally { await session.close(); }
  await assert.rejects(session.call('search_notes', { query: '宋代' }), code('closed'));
});

test('registration inventory does not grant execution permission', async () => {
  const session = await connectMcp(config({ allowedTools: [] }));
  try {
    const tools = await session.discoverTools();
    assert.ok(tools.some(tool => tool.name === 'search_notes'));
    await assert.rejects(session.call('search_notes', { query: '宋代' }), code('not-allowed'));
    assert.deepEqual(await session.listTools(), []);
  } finally { await session.close(); }
});

test('stdio close reaps the launched server process', async () => {
  const session = await connectMcp(config({ allowedTools: ['env_check'] }));
  await session.listTools();
  const { pid } = JSON.parse((await session.call('env_check', {})).content[0].text);
  await session.close();
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
});

test('stdio close failure cannot silently confirm a still-running process', async () => {
  const original = StdioClientTransport.prototype.close;
  let inject = false, injected = false;
  StdioClientTransport.prototype.close = async function () {
    if (inject) { injected = true; throw new Error('injected-close-failure'); }
    return await original.call(this);
  };
  try {
    const session = await connectMcp(config({ allowedTools: ['env_check'] }));
    await session.listTools();
    const { pid } = JSON.parse((await session.call('env_check', {})).content[0].text);
    inject = true;
    if (process.platform === 'win32') {
      await session.close(); // The host's owned-tree fallback must finish first.
      assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
    } else {
      await assert.rejects(session.close(), code('cleanup-unconfirmed'));
      process.kill(pid, 'SIGKILL');
    }
    assert.equal(injected, true);
  } finally { StdioClientTransport.prototype.close = original; }
});

test('stdio environment replaces inherited credentials and user-home defaults', async () => {
  const original = process.env.NOVEL_MCP_PARENT_SENTINEL;
  process.env.NOVEL_MCP_PARENT_SENTINEL = 'test-only-parent-secret';
  try {
    const session = await connectMcp(config({ allowedTools: ['env_check'], env: { NOVEL_MCP_EXPLICIT: 'explicit-readonly-configuration' } }));
    try {
      await session.listTools();
      const result = JSON.parse((await session.call('env_check', {})).content[0].text);
      assert.equal(result.parentSentinel, null); assert.equal(result.explicit, 'explicit-readonly-configuration');
      assert.equal(result.home, ''); assert.equal(result.profile, process.platform === 'win32' ? '' : null);
    } finally { await session.close(); }
  } finally { if (original === undefined) delete process.env.NOVEL_MCP_PARENT_SENTINEL; else process.env.NOVEL_MCP_PARENT_SENTINEL = original; }
});

test('official SDK Streamable HTTP modern call and precise static header scope', async () => {
  const endpoint = await httpEndpoint();
  const session = await connectMcp(config({ transport: { type: 'http', url: endpoint.url }, headers: { Authorization: 'Bearer test-only-mcp-token' } }));
  try {
    assert.equal(session.protocolEra, 'modern'); await session.listTools();
    assert.equal((await session.call('search_notes', { query: '铸铁' })).structuredContent.note, '资料：铸铁');
    assert.ok(endpoint.observed.every(row => row.authorization === 'Bearer test-only-mcp-token'));
  } finally { await session.close(); await endpoint.close(); }
});

test('HTTP negotiates legacy when discovery is unavailable, then uses official legacy server flow', async () => {
  const endpoint = await httpEndpoint(undefined, undefined, true);
  const session = await connectMcp(config({ transport: { type: 'http', url: endpoint.url } }));
  try {
    assert.equal(session.protocolEra, 'legacy'); await session.listTools();
    assert.equal((await session.call('search_notes', { query: '纸张' })).structuredContent.note, '资料：纸张');
  } finally { await session.close(); await endpoint.close(); }
});

test('untrusted output schema checked and tool errors omit secret-looking remote diagnostics', async () => {
  const session = await connectMcp(config({ allowedTools: ['bad_output', 'tool_error'] }));
  try {
    await session.listTools();
    await assert.rejects(session.call('bad_output', {}), code('invalid-result'));
    const result = await session.call('tool_error', {});
    assert.equal(result.isError, true); assert.equal(JSON.stringify(result).includes('test-only-secret'), false);
  } finally { await session.close(); }
});

test('external schema references fail before tool invocation', async () => {
  const session = await connectMcp(config({ transport: { type: 'stdio', command: process.execPath, args: [resolve('test/fixtures/mcp-server.mjs'), 'external-ref'] } }));
  try { await assert.rejects(session.listTools(), code('invalid-schema')); } finally { await session.close(); }
});

test('official wire contract rejects boolean tool schema roots with a sanitized schema error', async () => {
  for (const mode of ['boolean-true', 'boolean-false', 'output-boolean']) {
    const session = await connectMcp(config({ transport: { type: 'stdio', command: process.execPath, args: [resolve('test/fixtures/mcp-server.mjs'), mode] } }));
    try {
      await assert.rejects(session.listTools(), code('invalid-schema'));
    } finally { await session.close(); }
  }
});

test('valid nested boolean schema is preserved and enforced', async () => {
  const session = await connectMcp(config({ transport: { type: 'stdio', command: process.execPath, args: [resolve('test/fixtures/mcp-server.mjs'), 'nested-boolean'] } }));
  try {
    const [tool] = await session.listTools();
    assert.equal(tool.inputSchema.properties.query, false);
    await assert.rejects(session.call('search_notes', { query: '布匹' }), code('invalid-arguments'));
  } finally { await session.close(); }
});

test('schema CPU work has a real interruptible deadline', async () => {
  const session = await connectMcp(config({ transport: { type: 'stdio', command: process.execPath, args: [resolve('test/fixtures/mcp-server.mjs'), 'expensive-regex'] } }));
  try {
    await session.listTools();
    const started = Date.now();
    await assert.rejects(session.call('search_notes', { query: 'a'.repeat(50) + '!' }, { deadlineMs: Date.now() + 400 }), code('timeout'));
    assert.ok(Date.now() - started < 2_000);
  } finally { await session.close(); }
});

test('stdio slow tool has absolute deadline and cancellation closes the session', async () => {
  for (const action of ['deadline', 'cancel']) {
    const session = await connectMcp(config({ allowedTools: ['slow'] }));
    try {
      await session.listTools();
      const controller = new AbortController();
      const timer = action === 'cancel' ? setTimeout(() => controller.abort(), 250) : undefined;
      try { await assert.rejects(session.call('slow', {}, { signal: controller.signal, deadlineMs: Date.now() + (action === 'deadline' ? 250 : 4_000) }), code(action === 'deadline' ? 'timeout' : 'cancelled')); }
      finally { if (timer) clearTimeout(timer); }
    } finally { await session.close(); }
  }
});

test('HTTP cancellation aborts the actual official-server request', async () => {
  let cancelled = false;
  const endpoint = await httpEndpoint(() => fixtureServer({ onCancel: () => { cancelled = true; } }));
  const session = await connectMcp(config({ allowedTools: ['slow'], transport: { type: 'http', url: endpoint.url } }));
  try {
    await session.listTools();
    await assert.rejects(session.call('slow', {}, { deadlineMs: Date.now() + 500 }), code('timeout'));
    await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(cancelled, true);
  } finally { await session.close(); await endpoint.close(); }
});

test('bounded result rejects oversized successful tool output', async () => {
  const session = await connectMcp(config({ allowedTools: ['oversize'], limits: { maxResultBytes: 1_000 } }));
  try { await session.listTools(); await assert.rejects(session.call('oversize', {}), code('too-large')); } finally { await session.close(); }
});

test('HTTP body is bounded even without content-length', async () => {
  const endpoint = await httpEndpoint(undefined, (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write(' '); res.end('x'.repeat(100_000)); });
  try { await assert.rejects(connectMcp(config({ transport: { type: 'http', url: endpoint.url }, limits: { maxMessageBytes: 1_000 } })), code('too-large')); } finally { await endpoint.close(); }
});

test('401 is classified without OAuth auto-start or leaking challenge/body', async () => {
  const endpoint = await httpEndpoint(undefined, (_req, res) => { res.writeHead(401, { 'www-authenticate': 'Bearer test-only-secret' }); res.end('test-only-secret'); });
  try { await assert.rejects(connectMcp(config({ transport: { type: 'http', url: endpoint.url } })), code('auth-required')); assert.equal(endpoint.observed.length, 1); } finally { await endpoint.close(); }
});

test('redirect cannot send token to another endpoint, even same origin', async () => {
  let hits = 0;
  const endpoint = await httpEndpoint(undefined, (_req, res) => { hits++; res.writeHead(307, { location: '/other' }); res.end(); });
  try { await assert.rejects(connectMcp(config({ transport: { type: 'http', url: endpoint.url }, headers: { Authorization: 'Bearer test-only-token' } })), code('unavailable')); assert.equal(hits, 1); } finally { await endpoint.close(); }
});

test('invalid config cannot spawn shell or send credentials to nonlocal HTTP', async () => {
  for (const transport of [{ type: 'stdio', command: 'node', args: [] }, { type: 'stdio', command: resolve('run.cmd'), args: [] }, { type: 'http', url: 'http://example.com/mcp' }, { type: 'http', url: 'https://user:secret@example.com/mcp' }]) {
    await assert.rejects(connectMcp(config({ transport })), code('invalid-config'));
  }
});

test('runnable official notes service searches only explicit local source files with line citations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'novel-mcp-notes-'));
  await mkdir(join(directory, '史料'));
  await writeFile(join(directory, '史料', '交通.md'), '# 驿站\n宋代驿站按道路与公文需求设置。\n');
  await writeFile(join(directory, 'ignored.json'), '{"宋代":"ignored"}');
  const session = await connectMcp(config({ transport: { type: 'stdio', command: process.execPath, args: [resolve('examples/mcp-notes-server.mjs'), directory] } }));
  try {
    await session.listTools(); const result = await session.call('search_notes', { query: '宋代' });
    assert.deepEqual(result.structuredContent.matches, [{ source: '史料/交通.md', line: 2, text: '宋代驿站按道路与公文需求设置。' }]);
  } finally { await session.close(); await rm(directory, { recursive: true, force: true }); }
});
