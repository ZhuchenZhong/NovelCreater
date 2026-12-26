import { NovelStore } from '../../dist/core/store.js';
const [path, projectId, leaseJson, limit] = process.argv.slice(2);
const store = new NovelStore(path, { now: () => 10000, capacityLimits: { totalRows: Number(limit) } });
process.send('ready');
process.once('message', () => {
  let result;
  try { result = { id: store.beginModelRequest(JSON.parse(leaseJson), { connectionId: 'fixture', modelId: 'fixture', protocol: 'openai-completions' }).id }; }
  catch (error) { result = { code: error.code }; }
  store.close(); process.send(result); process.disconnect();
});
