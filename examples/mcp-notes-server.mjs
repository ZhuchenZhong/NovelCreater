// npm install (includes the pinned development-only official MCP server SDK).
// node examples/mcp-notes-server.mjs E:/MyNovel/ResearchNotes
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { readdir, realpath, lstat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const directory = process.argv[2];
if (!directory || !isAbsolute(directory)) throw new Error('Provide one absolute reference-notes directory.');
const root = await realpath(directory);
if (!(await lstat(root)).isDirectory()) throw new Error('Reference-notes path must be a directory.');

async function listNotes() {
  const files = [];
  const stack = [root];
  let visited = 0;
  while (stack.length) {
    const folder = stack.pop();
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (++visited > 2_000) throw new Error('Reference directory has too many entries.');
      if (entry.isSymbolicLink()) continue;
      const path = resolve(folder, entry.name);
      const resolved = await realpath(path);
      const rel = relative(root, resolved);
      if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) continue;
      if (entry.isDirectory()) stack.push(resolved);
      else if (entry.isFile() && /\.(txt|md)$/i.test(entry.name) && (await lstat(resolved)).size <= 262_144) files.push({ path: resolved, source: rel.split(sep).join('/') });
      if (files.length > 256) throw new Error('Reference directory has too many text files.');
    }
  }
  return files.sort((a, b) => a.source.localeCompare(b.source));
}

serveStdio(() => {
  const server = new McpServer({ name: 'novel-reference-notes', version: '0.1.0' });
  server.registerTool('search_notes', {
    description: 'Search explicitly configured local .md/.txt reference notes; returns matching lines and relative source names. Does not modify notes.',
    inputSchema: fromJsonSchema({ type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 200 }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['query'], additionalProperties: false }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ query, limit = 10 }) => {
    const matches = [];
    const needle = query.toLocaleLowerCase();
    let bytes = 0;
    for (const file of await listNotes()) {
      const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let data;
      try {
        if (!(await handle.stat()).isFile()) continue;
        const buffer = Buffer.alloc(262_145);
        let length = 0;
        while (length < buffer.length) {
          const read = await handle.read(buffer, length, buffer.length - length, null);
          if (!read.bytesRead) break;
          length += read.bytesRead;
        }
        data = buffer.subarray(0, length);
      } finally { await handle.close(); }
      bytes += data.byteLength;
      if (data.byteLength > 262_144 || bytes > 8_388_608) throw new Error('Reference notes exceed the read limit.');
      const lines = data.toString('utf8').split(/\r?\n/);
      for (let index = 0; index < lines.length; index++) {
        if (!lines[index].toLocaleLowerCase().includes(needle)) continue;
        matches.push({ source: file.source, line: index + 1, text: lines[index].slice(0, 1_000) });
        if (matches.length >= limit) return { content: [{ type: 'text', text: JSON.stringify({ matches }) }], structuredContent: { matches } };
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify({ matches }) }], structuredContent: { matches } };
  });
  return server;
});
