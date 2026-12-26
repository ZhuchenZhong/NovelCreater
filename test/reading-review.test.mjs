import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { buildReadingBundle, readingHash, summarizeReadingReviews, validateReadingBundle, validateReadingReview } from '../dist/evaluation/reading-review.js';
import { renderReadingHtml } from '../dist/evaluation/reading-html.js';

const material = (same = false) => ({ project: { brief: '谜底以及 private-brief-canary 不应给读者', genres: ['日常'] },
  pairs: [{ chapter: 2, context: [{ chapter: 1, text: '她把备用钥匙退了回去。' }],
    first: { text: '𠀀字招牌下，她想了很多。', textHash: hashText('𠀀字招牌下，她想了很多。') },
    final: { text: same ? '𠀀字招牌下，她想了很多。' : '𠀀字招牌下，她把钥匙推回桌心。', textHash: hashText(same ? '𠀀字招牌下，她想了很多。' : '𠀀字招牌下，她把钥匙推回桌心。') } }],
  jobs: [{ id: 'private-job-canary', report: 'private-report-canary', modelId: 'private-model-canary' }] });
const review = b => ({ format: 'novelcreater-reading-review-v1', packageId: b.packet.packageId, packetHash: b.packetHash,
  reviewerId: 'reader-one', reviewerKind: 'human', involvedInWriting: false,
  items: [{ sampleId: b.packet.samples[0].id, preference: 'A', dimension: '声线与对白', explanation: '这是离线工具夹具，不是文学评阅。',
    evidence: [{ source: 'A', quote: b.packet.samples[0].A }] }] });

test('reader projection excludes private brief, labels and provenance; multiple chapters are refused', () => {
  const b = buildReadingBundle(material()); validateReadingBundle(b);
  const publicText = JSON.stringify(b.packet) + renderReadingHtml(b.packet);
  for (const secret of ['private-brief-canary', 'private-job-canary', 'private-report-canary', 'private-model-canary', 'firstLabel', 'identical']) assert.ok(!publicText.includes(secret));
  const multi = material(); multi.pairs.push({ ...multi.pairs[0], chapter: 3 });
  assert.throws(() => buildReadingBundle(multi), { code: 'READING_REVIEW_INVALID' });
  const again = buildReadingBundle(material()); assert.notEqual(again.packet.packageId, b.packet.packageId);
  assert.notEqual(again.packet.samples[0].id, b.packet.samples[0].id);
});
test('preferences are mapped to frozen versions and disagreement is preserved without a pass score', () => {
  const b = buildReadingBundle(material()), one = review(b), two = structuredClone(one);
  one.items[0].preference = b.mappings[0].firstLabel;
  two.reviewerId = 'reader-two'; two.reviewerKind = 'model'; two.involvedInWriting = true;
  two.items[0].preference = b.mappings[0].firstLabel === 'A' ? 'B' : 'A';
  const result = summarizeReadingReviews(b, [one, two]);
  assert.equal(result.reviewers[0].counts.first, 1); assert.equal(result.reviewers[1].counts.final, 1);
  assert.equal(result.literaryPass, null); assert.equal(result.reviewers[1].involvedInWriting, true);
  assert.throws(() => summarizeReadingReviews(b, [one, one]), { code: 'READING_REVIEW_DUPLICATE_REVIEWER' });
});
test('unchanged chapters remain represented and cannot become revision wins', () => {
  const b = buildReadingBundle(material(true)); const r = summarizeReadingReviews(b, [review(b)]);
  assert.equal(r.identicalSamples, 1); assert.equal(r.reviewers[0].counts.identical, 1); assert.equal(r.reviewers[0].counts.final, 0);
  const uncertain = review(b); uncertain.items[0].preference = 'unassessable'; uncertain.items[0].evidence = [];
  const u = summarizeReadingReviews(b, [uncertain]); assert.equal(u.reviewers[0].counts.identical, 1); assert.equal(u.reviewers[0].counts.unassessable, 1);
  const blank = review(b); blank.items = []; const partial = summarizeReadingReviews(b, [blank]);
  assert.equal(partial.reviewers[0].counts.missing, 1);
});
test('cross-package results, duplicate samples, invented or wrongly attributed evidence are refused', () => {
  const b = buildReadingBundle(material()), r = review(b); validateReadingReview(b.packet, r);
  for (const alter of [x => { x.packetHash = 'wrong'; }, x => { x.packageId = 'other'; }, x => { x.items.push(x.items[0]); },
    x => { x.items[0].evidence[0].quote = '没有这句话'; }, x => { x.items[0].evidence[0].source = 'context-1'; }, x => { x.items[0].sampleId = 'other'; }]) {
    const modified = structuredClone(r); alter(modified); assert.throws(() => validateReadingReview(b.packet, modified));
  }
  r.items[0].preference = 'unassessable'; r.items[0].evidence = []; assert.doesNotThrow(() => validateReadingReview(b.packet, r));
});
test('rehashing a tampered assignment still fails against frozen source texts', () => {
  const b = buildReadingBundle(material()); b.mappings[0].firstLabel = b.mappings[0].firstLabel === 'A' ? 'B' : 'A';
  assert.throws(() => validateReadingBundle(b), { code: 'READING_BUNDLE_INVALID' });
  const other = buildReadingBundle(material()); other.packet.samples[0].context[0].text = '替换前文'; other.packetHash = readingHash(other.packet);
  assert.throws(() => validateReadingBundle(other), { code: 'READING_BUNDLE_INVALID' });
});
test('review payload is a strict contract and rejects coercible labels and unbounded extra fields', () => {
  const b = buildReadingBundle(material());
  for (const change of [r => { r.items[0].unexpectedPayload = 'x'.repeat(1024 * 1024); }, r => { r.extra = true; },
    r => { r.items[0].evidence[0].extra = true; }, r => { r.reviewerKind = ['human']; }, r => { r.items[0].preference = ['A']; }]) {
    const r = review(b); change(r); assert.throws(() => summarizeReadingReviews(b, [r]), { code: 'READING_REVIEW_INVALID' });
  }
});
test('HTML stores hostile novel text as escaped data and has no moderator material', () => {
  const m = material(); m.pairs[0].first.text = '</script><img src="https://invalid.test/" onerror="alert(1)">𠀀'; m.pairs[0].first.textHash = hashText(m.pairs[0].first.text);
  const html = renderReadingHtml(buildReadingBundle(m).packet);
  assert.ok(!html.includes('</script><img')); assert.ok(html.includes('\\u003c/script\\u003e'));
  assert.ok(html.includes("default-src 'none'")); assert.ok(html.includes("script-src 'sha256-"));
});
test('CLI exports real store snapshots into separate delivery trees and collects an offline review', () => {
  const base = resolve('.test-runs'); mkdirSync(base, { recursive: true }); const dir = mkdtempSync(join(base, 'reading-cli-'));
  const db = join(dir, 'novels.sqlite'); const store = new NovelStore(db);
  const p = store.createProject({ title: '工具验证', brief: 'private-brief-canary', genres: ['日常'] });
  const job = store.createJob(p.id, 2, { planningMode: 'legacy' }); const lease = store.claimJob(p.id, job.id);
  for (let n = 1; n <= 2; n++) {
    const project = store.getProject(p.id); const c = store.saveCandidate(lease, { text: `第${n}次，她收好钥匙。`, baseCanonRevision: project.canonRevision, policyHash: project.policyHash });
    for (const kind of project.policy.requiredChecks) store.recordCheck(lease, { projectId: p.id, candidateId: c.id, kind, status: 'pass', issues: [], summary: '离线夹具',
      textHash: c.textHash, baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
    store.commitCandidate(lease, { candidateId: c.id, operationId: c.id });
  }
  store.close();
  const cli = (...args) => spawnSync(process.execPath, ['dist/cli/reading.js', ...args], { cwd: resolve('.'), encoding: 'utf8', timeout: 15000 });
  const out = join(dir, 'delivery'); const command = ['export', '--database', db, '--project', p.id, '--from', '1', '--to', '2', '--context', '1', '--out', out];
  const exported = cli(...command); assert.equal(exported.status, 0, exported.stderr);
  assert.deepEqual(readdirSync(join(out, 'reader', 'chapter-0001')).sort(), ['input.json', 'reading.html']);
  const packet = readFileSync(join(out, 'reader', 'chapter-0001', 'input.json'), 'utf8'); assert.ok(!packet.includes('private-brief-canary'));
  assert.notEqual(cli(...command).status, 0);
  const bundlePath = join(out, 'moderator', 'chapter-0001.json'), b = JSON.parse(readFileSync(bundlePath, 'utf8'));
  const reviews = join(dir, 'returned'); mkdirSync(reviews); writeFileSync(join(reviews, 'one.json'), JSON.stringify(review(b)));
  const summaryPath = join(dir, 'summary.json'); const summarized = cli('summarize', '--bundle', bundlePath, '--reviews', reviews, '--out', summaryPath);
  assert.equal(summarized.status, 0, summarized.stderr); assert.equal(JSON.parse(readFileSync(summaryPath)).literaryPass, null);
  writeFileSync(join(reviews, 'oversize.json'), ' '.repeat(1024 * 1024 + 1));
  const limited = cli('summarize', '--bundle', bundlePath, '--reviews', reviews, '--out', join(dir, 'invalid-summary.json'));
  assert.notEqual(limited.status, 0); assert.match(limited.stderr, /READING_FILE_TOO_LARGE/u);
  const reopened = new NovelStore(db); assert.equal(reopened.getProject(p.id).acceptedChapterCount, 2); assert.equal(reopened.getModelUsage(p.id, job.id).totalRequests, 0); reopened.close();
});
