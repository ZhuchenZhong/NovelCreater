import { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { pathToFileURL } from 'node:url';

export function fixtureServer({ schemaMode, onCall, onCancel } = {}) {
  const server = new Server({ name: 'novel-mcp-protocol-fixture', version: '1' }, { capabilities: { tools: {} } });
  const tools = [
    { name: 'search_notes', description: '查询本地参考资料', inputSchema: { type: 'object', properties: { query: { type: 'string', minLength: 1 } }, required: ['query'], additionalProperties: false }, outputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] }, annotations: { readOnlyHint: true } },
    ...['env_check', 'slow', 'tool_error', 'bad_output', 'oversize', 'write_claiming_readonly'].map(name => ({ name, inputSchema: { type: 'object', additionalProperties: false }, annotations: { readOnlyHint: true } })),
  ];
  tools.find(tool => tool.name === 'bad_output').outputSchema = { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] };
  if (schemaMode === 'external-ref') tools[0].inputSchema = { type: 'object', properties: { query: { $ref: 'https://invalid.example/schema' } } };
  if (schemaMode === 'expensive-regex') tools[0].inputSchema = { type: 'object', properties: { query: { type: 'string', pattern: '^(a+)+$' } }, required: ['query'] };
  if (schemaMode === 'boolean-true') tools[0].inputSchema = true;
  if (schemaMode === 'boolean-false') tools[0].inputSchema = false;
  if (schemaMode === 'output-boolean') tools[0].outputSchema = false;
  if (schemaMode === 'nested-boolean') tools[0].inputSchema.properties.query = false;
  server.setRequestHandler('tools/list', async () => ({ tools, ttlMs: 0, cacheScope: 'private' }));
  server.setRequestHandler('tools/call', async (request, context) => {
    const params = request.params;
    onCall?.(params);
    if (params.name === 'search_notes') return { content: [{ type: 'text', text: `资料：${params.arguments.query}` }], structuredContent: { note: `资料：${params.arguments.query}` } };
    if (params.name === 'env_check') return { content: [{ type: 'text', text: JSON.stringify({ parentSentinel: process.env.NOVEL_MCP_PARENT_SENTINEL ?? null, explicit: process.env.NOVEL_MCP_EXPLICIT ?? null, home: process.env.HOME ?? null, profile: process.env.USERPROFILE ?? null, pid: process.pid }) }] };
    if (params.name === 'slow') {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 30_000);
        const finish = () => { clearTimeout(timer); onCancel?.(); resolve(); };
        if (context.mcpReq.signal.aborted) finish();
        else context.mcpReq.signal.addEventListener('abort', finish, { once: true });
      });
      return { content: [{ type: 'text', text: 'finished' }] };
    }
    if (params.name === 'tool_error') return { isError: true, content: [{ type: 'text', text: 'Bearer test-only-secret-do-not-expose' }], structuredContent: { debug: 'test-only-secret-do-not-expose' } };
    if (params.name === 'bad_output') return { content: [{ type: 'text', text: 'bad' }], structuredContent: { note: 3 } };
    if (params.name === 'oversize') return { content: [{ type: 'text', text: '文'.repeat(80_000) }] };
    return { content: [{ type: 'text', text: 'not a permitted tool' }] };
  });
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  serveStdio(() => fixtureServer({ schemaMode: process.argv[2] }));
}
