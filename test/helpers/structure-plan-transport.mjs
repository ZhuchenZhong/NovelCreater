import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { createApiConnection } from '../../dist/agent/api-connection.js';
import { createApiStructurePlanSession, createChatGptStructurePlanSession, createCopilotStructurePlanSession } from '../../dist/agent/structure-plan-session.js';
import { hashNarrativeValue as hash } from '../../dist/narrative/planning.js';

export async function seedStructurePlanManuscript(store, { chapters = 1 } = {}) {
  const project = store.createProject({ title: '结构规划实链', genres: ['现实'], brief: '拆分已写首章，所有响应均为离线机制夹具。' });
  const fixture = new FixtureProvider();
  fixture.draft = async context => context.chapter === 1 ? '雨'.repeat(7998) + '𠮷看见灯亮。' : '第二章旧稿。灯亮后，他把伞交还给老顾。';
  fixture.review = async (_context, _candidate, kind) => ({ status: 'pass', issues: [], summary: '离线夹具，不评价文学质量。',
    ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) });
  const job = store.createJob(project.id, chapters, { inceptionMode: 'legacy' });
  const seeded = await new ChapterWorker(store, fixture).run(project.id, job.id, { leaseMs: 300000, heartbeatMs: 1000, providerTimeoutMs: 10000 });
  assert.equal(seeded.status, 'completed', seeded.reason);
  return project;
}

/** Learns all source identifiers and old nodes only from actual outgoing pages.
 * The retained fixture state is a scripted model, not evidence of model quality. */
export function structurePlanResponder(mode = 'split') {
  const catalog = new Map(), documents = new Map();
  return scope => {
    const input = scope.input;
    const submit = (action, fields = {}) => ({ version: 'structure-plan-submission-v1', scopeHash: scope.hash,
      notes: '已收页按冻结版本核对；拆成两个draft，未发布正文。', action, ...fields });
    if (input.catalog?.query.offset === 0 && input.catalog.nextOffset === null && !input.catalog.query.text
      && (!input.catalog.query.category || input.catalog.query.category === 'proposal')) {
      const current = new Set(input.catalog.items.map(item => item.id));
      for (const [id, item] of catalog) if (item.kind === 'proposal' && !current.has(id)) { catalog.delete(id); documents.delete(id); }
    }
    for (const item of input.catalog?.items ?? []) {
      if (item.kind === 'proposal' && catalog.get(item.id)?.hash !== item.hash) documents.delete(item.id);
      catalog.set(item.id, item);
    }
    if (input.page) {
      const page = input.page, current = documents.get(page.id) ?? { points: [], complete: false, meta: page };
      if (page.start < current.points.length) assert.equal(current.points.slice(page.start, page.end).join(''), page.text, 'A repeated exact scope must repeat the original page');
      else { assert.equal(page.start, current.points.length); current.points.push(...page.text); }
      current.complete = page.end === page.total;
      documents.set(page.id, current);
    }
    if (input.startChapter === null) return submit('scope', { startChapter: 1 });
    if (input.catalog?.nextOffset !== null && input.catalog?.nextOffset !== undefined)
      return submit('read', { query: { kind: 'catalog', offset: input.catalog.nextOffset } });
    const unread = [...catalog.values()].find(item => !documents.get(item.id)?.complete);
    if (unread) return submit('read', { query: { kind: 'document', id: unread.id, start: documents.get(unread.id)?.points.length ?? 0 } });
    const nodes = [...documents.values()].filter(item => item.meta.kind === 'plan-node').map(item => JSON.parse(item.points.join('')));
    const volume = nodes.find(node => node.kind === 'volume'), chapter = nodes.find(node => node.kind === 'chapter' && node.chapter === 1);
    const plannedSecond = nodes.find(node => node.kind === 'chapter' && node.chapter === 2);
    const original = [...documents.values()].find(item => item.meta.kind === 'source');
    assert.ok(volume && chapter && original); assert.ok(original.points.length > 8000);
    if (mode === 'swap' || mode === 'incomplete-swap') {
      assert.ok(plannedSecond); assert.equal(input.sourceChapterCount, 2);
      if (input.progress.patches < (mode === 'incomplete-swap' ? 1 : 2)) {
        // Both hashes describe frozen originals. Batch one deliberately leaves
        // duplicate second chapter/order; only batch two closes the complete graph.
        const first = input.progress.patches === 0, node = first ? chapter : plannedSecond, destination = first ? 2 : 1;
        return submit('operations', { patch: { upsertNodes: [
          { node: { ...node, chapter: destination, order: first ? plannedSecond.order : chapter.order }, expectedHash: hash(node) },
          ...nodes.filter(item => item.kind === 'scene' && item.parentId === node.id).map(scene => ({
            node: { ...scene, storyTime: destination }, expectedHash: hash(scene),
          })),
        ], removeNodes: [], addLinks: [], removeLinks: [] } });
      }
      if (mode === 'incomplete-swap') return submit('finish');
      if (input.progress.outputs < 2) {
        const destination = input.progress.outputs + 1, sourceChapter = destination === 1 ? 2 : 1;
        const source = [...documents.values()].find(item => item.meta.kind === 'source' && item.meta.label.startsWith(`第${sourceChapter}章`));
        assert.ok(source);
        return submit('map-output', { output: { chapter: destination, nodeId: destination === 1 ? plannedSecond.id : chapter.id, seed: 'reuse',
          sources: [{ revisionId: source.meta.id.slice('source:'.length), textHash: source.meta.hash, start: 0, end: source.points.length }] } });
      }
      return submit('finish');
    }
    if (mode === 'delete') {
      if (!input.progress.patches) return submit('operations', { patch: { upsertNodes: [],
        removeNodes: nodes.filter(node => node.kind === 'chapter' || node.kind === 'scene').map(node => ({ id: node.id, expectedHash: hash(node) })), addLinks: [], removeLinks: [] } });
      if (!input.progress.deletedSources) return submit('delete-source', { revisionId: original.meta.id.slice('source:'.length) });
      return submit('finish');
    }
    if (!input.progress.patches) return submit('operations', { patch: { upsertNodes: plannedSecond ? [
      { node: { ...plannedSecond, title: '灯亮以后', intent: '从拆出的新章节位置继续行动。' }, expectedHash: hash(plannedSecond) },
    ] : [
      { node: { id: 'split-second', kind: 'chapter', parentId: volume.id, order: 2, title: '灯亮以后', intent: '从新的章节位置继续行动。', chapter: 2, targetCharacters: 1500 }, expectedHash: null },
      { node: { id: 'split-second-scene', kind: 'scene', parentId: 'split-second', order: 0, title: '门口', intent: '观察灯光。', storyTime: 2,
        actors: [], viewpoint: null, intendedChange: '决定走近。', requiredMemoryIds: [] }, expectedHash: null },
    ], removeNodes: [], addLinks: [], removeLinks: [] } });
    if (input.progress.outputs < 2) {
      const second = input.progress.outputs === 1;
      return submit('map-output', { output: { chapter: second ? 2 : 1, nodeId: second ? plannedSecond?.id ?? 'split-second' : chapter.id, seed: 'draft',
        sources: [{ revisionId: original.meta.id.slice('source:'.length), textHash: original.meta.hash,
          start: second ? 4000 : 0, end: second ? original.points.length : 4000 }] } });
    }
    return submit('finish');
  };
}

export async function structurePlanTransport(t, source, choose, options = {}) {
  const actual = [], writingActual = [], requests = [], errors = [], modelId = source === 'copilot' ? 'gpt-4.1' : 'fixture-model';
  const select = async body => {
    requests.push(body);
    const users = (body.input ?? body.messages).filter(message => message.role === 'user');
    const packets = users.map(message => typeof message.content === 'string' ? message.content : message.content.find(part => ['input_text', 'text'].includes(part.type))?.text)
      .map(text => { try { return JSON.parse(text?.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n?/u, '') ?? ''); } catch { return null; } });
    const packet = packets.find(value => value?.operation === 'structure-plan');
    if (!packet) {
      assert.equal(typeof options.writing, 'function', 'A writer request must have an explicitly supplied fixture responder');
      const result = body.input?.findLast(item => item.type === 'function_call_output') ?? body.messages?.findLast(item => item.role === 'tool');
      if (!result) return { name: 'read_context', args: {} };
      const serialized = result.output ?? (typeof result.content === 'string' ? result.content : result.content.map(part => part.text).join(''));
      const payload = JSON.parse(serialized), call = await options.writing(payload);
      writingActual.push({ payload, call }); return call;
    }
    const tools = body.tools.flatMap(tool => tool.type === 'namespace' ? tool.tools : [tool]);
    assert.deepEqual(tools.map(tool => tool.name ?? tool.function.name), ['submit_structure_plan']);
    const submission = await choose(packet.scope); actual.push({ body, scope: packet.scope, submission }); return { name: 'submit_structure_plan', args: submission };
  };
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()), { name, args: submission } = await select(body), sequence = requests.length;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
      if (source === 'api') {
        const base = { id: `plan-${sequence}`, object: 'chat.completion.chunk', created: 1, model: modelId };
        emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `plan-call-${sequence}`, type: 'function',
          function: { name, arguments: JSON.stringify(submission) } }] }, finish_reason: null }] });
        emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 30 } });
        response.end('data: [DONE]\n\n');
      } else {
        const item = { id: `fc-${sequence}`, call_id: `call-${sequence}`, type: 'function_call', name, namespace: 'novel', arguments: '', status: 'in_progress' };
        emit({ type: 'response.created', response: { id: `response-${sequence}`, status: 'in_progress', output: [] } });
        emit({ type: 'response.output_item.added', output_index: 0, item });
        const serialized = JSON.stringify(submission), final = { ...item, arguments: serialized, status: 'completed' };
        emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: serialized });
        emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: serialized });
        emit({ type: 'response.output_item.done', output_index: 0, item: final });
        emit({ type: 'response.completed', response: { id: `response-${sequence}`, status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 30 } } }); response.end();
      }
    } catch (error) { errors.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`, connectionId = `${source}-structure-plan`;
  const auth = { async useAccessToken(_id, operation, signal) { return operation('synthetic-structure-token', signal ?? new AbortController().signal, { expiresAt: null }); } };
  const shared = { displayName: 'Local structure fixture', connectionRevision: 1, leaseMs: 300000, timeoutMs: 15000 };
  return { connectionId, baseUrl, actual, writingActual, requests, errors, start(store, extra = {}) {
    return source === 'api' ? createApiStructurePlanSession(store, { id: connectionId, protocol: 'openai-completions', modelId, baseUrl },
      extra.apiKey ?? 'synthetic-structure-key', { ...shared, ...extra })
      : source === 'chatgpt' ? createChatGptStructurePlanSession(store, { id: connectionId, registrationId: 'oaiapp_structure_fixture', modelId }, auth,
        { ...shared, ...extra, createTransport: (profile, key, settings) => createApiConnection({ ...profile, baseUrl }, key, settings) })
        : createCopilotStructurePlanSession(store, { id: connectionId, accountId: 'synthetic-structure-account', modelId }, auth,
          { ...shared, ...extra, experimental: true, testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-key' },
            fetch: async (_url, settings) => {
              try { const { name, args: submission } = await select(JSON.parse(settings.body)); return Response.json({ id: `plan-${requests.length}`, model: modelId, object: 'chat.completion', created: 1,
                choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: `call-${requests.length}`, type: 'function',
                  function: { name, arguments: JSON.stringify(submission) } }] } }], usage: { prompt_tokens: 100, completion_tokens: 30 } }); }
              catch (error) { errors.push(error); throw error; }
            } } });
  } };
}
