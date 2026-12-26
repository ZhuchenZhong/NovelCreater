import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import sharp from 'sharp';
import { ImageConnectionStore } from '../dist/app/image-connection-store.js';
import { freezeImageRequest, ImageProviderClient } from '../dist/agent/image-provider.js';
import { composeCover } from '../dist/images/cover-host.js';

test('image components join saved credential, frozen reference edit, real HTTP decode and editable local cover text', async t => {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'image-components-'));
  const key = randomBytes(32), auth = {
    async protect(value, scope) { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv); c.setAAD(Buffer.from(scope)); const bytes = Buffer.concat([c.update(value), c.final()]); return Buffer.concat([iv, c.getAuthTag(), bytes]).toString('base64'); },
    async unprotect(value, scope) { const bytes = Buffer.from(value, 'base64'), c = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); c.setAAD(Buffer.from(scope)); c.setAuthTag(bytes.subarray(12, 28)); return Buffer.concat([c.update(bytes.subarray(28)), c.final()]).toString(); },
  };
  const store = new ImageConnectionStore(join(dir, 'image-connections.sqlite'), { vault: auth });
  const reference = await sharp({ create: { width: 60, height: 90, channels: 3, background: '#224477' } }).png().toBuffer();
  const original = await sharp({ create: { width: 800, height: 1200, channels: 3, background: '#183442' } }).jpeg().toBuffer();
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const requests = [], errors = [], events = [], observations = [], outcomes = [];
  const http = createServer(async (req, res) => {
    try {
      assert.equal(events[0], 'reserved'); assert.equal(events[1], 'credential');
      assert.equal(req.url, '/v1/images/edits'); assert.equal(req.headers.authorization, 'Bearer synthetic-integration-key');
      const chunks = []; for await (const b of req) chunks.push(b); const body = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(body.model, 'component-fixture'); assert.equal(body.n, 1); assert.equal(body.stream, false);
      assert.equal(body.images[0].image_url, `data:image/png;base64,${reference.toString('base64')}`); requests.push(body);
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: [{ b64_json: original.toString('base64'), media_type: 'image/jpeg' }], usage: { input_tokens: 14, output_tokens: 22, total_tokens: 36 } }));
    } catch (error) { errors.push(error); res.writeHead(500).end(); }
  });
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  t.after(async () => { http.closeAllConnections(); await new Promise(r => http.close(r)); store.close(); const p = relative(root, dir); assert.ok(p && !p.startsWith('..') && !isAbsolute(p)); rmSync(dir, { recursive: true, force: true }); });
  const saved = await store.upsertCustom({ displayName: '组件实测', modelId: 'component-fixture', baseUrl: `http://127.0.0.1:${http.address().port}/v1`, apiKey: 'synthetic-integration-key',
    capabilities: { operations: ['generate', 'reference-edit'], parameters: { n: { type: 'range', min: 1, max: 1 }, input_references: { type: 'range', min: 0, max: 1 } }, supportsStreaming: false } });
  const profile = saved.profile;
  const request = freezeImageRequest({ connectionId: saved.id, connectionRevision: saved.revision, protocol: profile.protocol, baseUrl: profile.baseUrl,
    modelId: profile.modelId, endpoint: profile.endpoint, briefHash: hash('test-fixture-brief'), prompt: '组件测试：保留书名留白。',
    references: [{ id: 'reference-v1', bytes: reference, mimeType: 'image/png', expectedHash: hash(reference) }] });
  const read = store.credentialReader(saved.id, saved.revision);
  const reply = await new ImageProviderClient().generate(request, {
    // This fixture only checks component wiring; it is not the future novel
    // task, capacity reservation or billing persistence implementation.
    reserve: snapshot => { assert.equal(snapshot.bodyHash, request.bodyHash); events.push('reserved'); return 'component-request'; },
    getApiKey: async () => { events.push('credential'); return read(); },
    observe: (id, value) => { assert.equal(id, 'component-request'); observations.push(value); },
    settle: (id, value) => { assert.equal(id, 'component-request'); outcomes.push(value); },
  });
  assert.deepEqual(errors, []); assert.equal(requests.length, 1); assert.equal(reply.rawHash, hash(original)); assert.equal(reply.mimeType, 'image/jpeg');
  assert.equal(outcomes.length, 1); assert.equal(outcomes[0].status, 'succeeded');
  assert.equal(observations.at(-1).usage.inputTokens, 14); assert.equal(observations.at(-1).cost, undefined);
  const recipe = { title: '山海与星河', author: '林间客 著', layout: 'top', ink: 'light', width: 800, height: 1200 };
  const first = await composeCover(reply.raw, 'jpeg', recipe), changed = await composeCover(reply.raw, 'jpeg', { ...recipe, title: '山海与长夜' });
  assert.equal(first.manifest.background.hash, reply.rawHash); assert.equal(changed.manifest.background.hash, reply.rawHash);
  assert.notEqual(first.manifest.view.hash, changed.manifest.view.hash); assert.equal(requests.length, 1, 'Text edits do not dispatch another model request');
  assert.equal(JSON.stringify([request, first.manifest, observations]).includes('synthetic-integration-key'), false);
});
