import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { TemporalPersistence } from '../../dist/temporal/persistence.js';
import { hashText } from '../../dist/core/validation.js';
import { prepareFixtureActors, saveFixturePlan } from './actor-preparation.mjs';

// Manual reports and network interpretations are mechanism fixtures, not model results.
export function createStoryNetworkUiFixture(store, path) {
  const materials = JSON.parse(readFileSync(new URL('../../evaluation/story-network/fixtures.json', import.meta.url), 'utf8'));
  const project = store.createProject({ title: '桥下的两张回执 · 浏览验证', genres: ['现实'], brief: '八章原创开发材料，检查身份、版本与来源浏览。' });
  const empty = store.createProject({ title: '尚未整理的旧书', genres: ['现实'], brief: '空网络不能自动编造人物与故事线。' });
  const oldJob = store.createJob(empty.id, 1, { planningMode: 'legacy' }), oldLease = store.claimJob(empty.id, oldJob.id);
  const oldCandidate = store.saveCandidate(oldLease, { text: '渡口收了船，屋里的灯还亮着。这是旧格式接受的一章，尚未整理故事网络。', baseCanonRevision: 0, policyHash: empty.policyHash });
  for (const kind of ['continuity', 'state']) store.recordCheck(oldLease, { projectId: empty.id, candidateId: oldCandidate.id, kind, status: 'pass', issues: [], summary: '旧格式手写机制夹具。', textHash: oldCandidate.textHash, baseCanonRevision: 0, policyHash: empty.policyHash, ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  store.commitCandidate(oldLease, { candidateId: oldCandidate.id, operationId: oldCandidate.id });
  const reader = new DatabaseSync(path, { readOnly: true }), temporal = new TemporalPersistence(reader);
  const frame = { worldId: '石桥镇', axisId: '验桥四日', coordinateSystem: '作者约定的四日时段顺序，非实际小时数。' };
  const bell = { worldId: '石桥镇', axisId: '渡口钟响', coordinateSystem: '渡口钟响次数，与验桥时段坐标不可直接相比。' };
  const targets = new Map(), candidates = [], reportIds = [];
  let job = store.createJob(project.id, 8, { inceptionMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  const firstJob = job;
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '两张回执', intent: '借还、查款和夜学交汇' }, { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '验桥四日', intent: '查清欠款并恢复夜学' }];
  for (let chapter = 1; chapter <= 8; chapter++) nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: materials.chapters[chapter - 1].title, intent: '核对当章发生的变化', targetCharacters: 400 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '验桥记录', intent: '核对人物与物品', actors: [{ id: '林桥', desire: '完成验桥' }], viewpoint: '林桥', intendedChange: '按原文推进', requiredMemoryIds: [], storyTime: chapter, timeFrame: frame });
  saveFixturePlan(store, lease, { nodes, links: [], expectedRevision: null, baseCanonRevision: 0 });
  const span = (candidate, quote = candidate.text) => {
    const offset = candidate.text.indexOf(quote); assert(offset >= 0);
    const start = [...candidate.text.slice(0, offset)].length;
    return { revisionId: candidate.id, start, end: start + [...quote].length, quote };
  };
  const target = record => ({ id: record.id, version: record.version, hash: record.hash });
  const ref = key => ({ kind: 'existing', target: target(targets.get(key)) });
  const newRef = key => ({ kind: 'new', key });
  const tTarget = key => {
    const record = temporal.load(project.id, store.getRunSnapshot(project.id, job.id).canon.revision).assertions.find(item => item.content.entry.id === key);
    assert(record, key); return { assertionId: record.assertionId, interpretationVersion: record.interpretationVersion, interpretationHash: record.interpretationHash };
  };
  function draft(text) {
    const run = store.getRunSnapshot(project.id, job.id);
    if (job.kind === 'revision') {
      const plan = store.getRunPlan(project.id, job.id), changed = structuredClone(plan.nodes);
      changed.find(node => node.id === `scene-${run.job.startChapter + run.job.completedChapters}`).intent = '核对修订里的档案员称呼';
      prepareFixtureActors(store, lease, { nodes: changed, links: plan.links, expectedRevision: plan.revision, baseCanonRevision: run.canon.revision });
    }
    prepareFixtureActors(store, lease);
    const context = store.compileChapterContext(lease, { budget: { maxUnits: 25000, reservedUnits: 1000 } }); assert.equal(context.ready, true);
    return store.saveCandidate(lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
  }
  function accept(candidate, state, operations) {
    const delta = { version: 3, state: { version: 2, operations: state }, network: { operations } };
    for (const kind of ['continuity', 'state']) {
      const report = store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind, status: 'pass', textHash: candidate.textHash,
        baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash, issues: [], summary: '手写界面验证报告，不代表模型或文学通过。', ...(kind === 'state' ? { proposedDelta: delta } : {}) });
      if (kind === 'state') reportIds.push(report.id);
    }
    store.commitCandidate(lease, { candidateId: candidate.id, operationId: `network-ui:${candidate.id}` });
    const stateNow = store.getStoryNetwork(project.id, store.getRunSnapshot(project.id, job.id).canon.revision);
    for (const operation of operations) if (operation.op === 'create') targets.set(operation.key, stateNow.records.find(record => record.id === `network-${hashText(JSON.stringify([candidate.id, operation.key]))}`));
    for (const [key, value] of targets) targets.set(key, stateNow.records.find(record => record.id === value.id));
    candidates.push(candidate);
  }
  const create = (c, key, content, quote) => ({ op: 'create', key, content, evidence: [span(c, quote)] });
  const object = (c, key, name, entityType = 'person', description = name, quote) => create(c, key, { kind: 'entity', entityType: key === 'wage-register' ? 'custom' : entityType, ...(key === 'wage-register' ? { customType: '账册' } : {}), name, description, aliases: [], identity: 'established' }, quote);
  const relation = (c, key, from, to, predicate, index) => create(c, key, { kind: 'relation', from, to, predicate, support: { kind: 'operation-result', index } });
  const progress = (c, key, line, activity, index, summary, events = []) => create(c, key, { kind: 'progress', storyline: targets.has(line) ? ref(line) : newRef(line), events, activity, summary,
    support: { kind: 'operation-result', index }, ...(['advance', 'payoff'].includes(activity) ? { change: summary } : {}), ...(['defer', 'withdraw', 'open-ended'].includes(activity) ? { reason: summary } : {}) });
  const declaration = (c, key, value, at, options = {}) => {
    const evidence = [span(c, options.quote)];
    return { op: 'assert', key, activate: false, evidence, content: { entry: { id: key, layer: options.layer ?? 'fact', subject: options.subject ?? '验桥记录', value, evidence, ...(options.holder ? { holder: options.holder } : {}) },
      nature: options.nature ?? 'event', time: options.time ?? { kind: 'point', frame, at, expression: materials.chapters[c.chapter - 1].time, evidence }, ...(options.about ? { about: options.about } : {}) } };
  };
  const end = (c, key, until) => ({ op: 'end', target: tTarget(key), until, reason: '原文明确结束旧状态。', evidence: [span(c)] });
  const ongoing = (c, from, timeFrame = frame) => ({ kind: 'ongoing', frame: timeFrame, from, through: from, expression: c.text, evidence: [span(c)] });

  const one = draft('桥匾上保留着一个𠮷字。\n' + materials.chapters[0].text);
  const initialKeys = ['river-lin', 'archive-lin', 'xu-liu', 'tao-he', 'a-lu', 'copper-key', 'wage-register', 'receiving-receipt', 'river-office', 'night-school', 'pump-room', 'stone-bridge', 'archive-room'];
  const initial = initialKeys.map(key => { const entity = materials.entities.find(item => item.id === key); return object(one, key, entity.name, entity.type, entity.qualifier); });
  for (const line of materials.storylines) initial.push(create(one, line.id, { kind: 'storyline', storylineType: line.id === 'line-bridge' ? 'main' : 'subplot', name: line.name, summary: line.goal, participants: line.participants.filter(key => initialKeys.includes(key)).map(newRef) }));
  initial.push(relation(one, 'owner-edge', newRef('river-office'), newRef('copper-key'), '所有', 0), relation(one, 'river-holds', newRef('river-lin'), newRef('copper-key'), '保管', 1));
  for (const line of materials.storylines) initial.push(progress(one, `seed-${line.id}`, line.id, 'seed', 2, '三条线在桥头出现各自的问题。'));
  accept(one, [declaration(one, 'key-owner', '铜钥匙属于河务所。', 20, { subject: '铜钥匙', nature: 'state', quote: '泵房的铜钥匙属于河务所，平日由河工林桥保管。', time: ongoing(one, 20) }), declaration(one, 'river-holding', '河工林桥保管铜钥匙。', 20, { nature: 'state', time: ongoing(one, 20) }), declaration(one, 'starting', '修桥、查款与复课各有待办事项。', 20)], initial);
  const two = draft(materials.chapters[1].text);
  accept(two, [end(two, 'river-holding', 30), declaration(two, 'loan', '河工林桥将铜钥匙借给许柳。', 30), declaration(two, 'xu-holding', '许柳持有铜钥匙。', 30, { nature: 'state', time: ongoing(two, 30) })], [object(two, 'event-loan', '泵房钥匙交接', 'event'), relation(two, 'loan-edge', ref('river-lin'), ref('xu-liu'), '借出铜钥匙', 1), relation(two, 'xu-holds', ref('xu-liu'), ref('copper-key'), '暂时持有', 2), progress(two, 'bridge-advance', 'line-bridge', 'advance', 1, '许柳拿到钥匙，清理泵房。', [newRef('event-loan')])]);
  const three = draft(materials.chapters[2].text + '\n这一认定出现在渡口第七次钟响时，他说的是验桥第二日夜里。');
  accept(three, [declaration(three, 'lost-belief', '铜钥匙已经丢进河里。', 40, { subject: '铜钥匙', layer: 'belief', holder: '@network:shen-yi', nature: 'state', time: ongoing(three, 7, bell), about: { kind: 'point', frame, at: 40, expression: '验桥第二日夜里', evidence: [span(three)] } }), declaration(three, 'repeated', '没有新凭据，工钱未发。', 40), declaration(three, 'deferred', '欠款查核明日下午再做。', 40, { layer: 'plan', nature: 'intention' })], [object(three, 'shen-yi', '沈意', 'person', '渡工；曾误以为钥匙丢失。'), relation(three, 'belief-edge', newRef('shen-yi'), ref('copper-key'), '误以为已丢失', 0), progress(three, 'wage-mention', 'line-wages', 'mention', 1, '再问了一次工钱，没有新凭据。'), progress(three, 'wage-defer', 'line-wages', 'defer', 2, '等管理员开柜后再核对。')]);
  const four = draft(materials.chapters[3].text);
  accept(four, [declaration(four, 'old-receipt', '档案员林桥在第1日上午签收材料，没有领钱。', 10)], [object(four, 'event-receipt', '先前的材料签收', 'event'), relation(four, 'receipt-edge', ref('archive-lin'), ref('receiving-receipt'), '签收材料', 0), progress(four, 'old-reveal', 'line-wages', 'mention', 0, '倒叙披露签收对象；不是今天又发生一次签收。', [newRef('event-receipt')])]);
  const five = draft(materials.chapters[4].text + '\n他更正那句话时，渡口响起第八次钟声。');
  accept(five, [end(five, 'lost-belief', 8), end(five, 'xu-holding', 50), declaration(five, 'returned', '铜钥匙交回河工林桥手中。', 50, { nature: 'state', time: ongoing(five, 50) })], [object(five, 'event-return', '铜钥匙归还', 'event'), relation(five, 'returned-edge', ref('river-lin'), ref('copper-key'), '重新保管', 2), progress(five, 'bridge-return', 'line-bridge', 'advance', 2, '钥匙归还，借用结束。', [newRef('event-return')])]);
  const six = draft(materials.chapters[5].text);
  accept(six, [declaration(six, 'authorization', '查明原册并取得放款许可。', 60)], [object(six, 'event-authorization', '核对工资原册', 'event'), relation(six, 'register-edge', ref('archive-lin'), ref('wage-register'), '核对原册', 0), progress(six, 'wage-advance', 'line-wages', 'advance', 0, '取得原件和有效放款许可。', [newRef('event-authorization')])]);
  const seven = draft(materials.chapters[6].text);
  accept(seven, [declaration(seven, 'convergence', '验桥合格、工钱发清、四张课桌送到夜学。', 70)], [object(seven, 'event-convergence', '验桥当天三线交汇', 'event'), object(seven, 'payment-receipt', '付款回执', 'item'), relation(seven, 'payment-edge', ref('river-office'), ref('river-lin'), '发清欠款', 0), ...materials.storylines.map(line => progress(seven, `finish-${line.id}`, line.id, line.id === 'line-school' ? 'advance' : 'payoff', 0, line.id === 'line-school' ? '课桌越桥送达。' : line.id === 'line-wages' ? '欠款实际发清。' : '泵房和桥通过验收。', [newRef('event-convergence')]))]);
  const eight = draft(materials.chapters[7].text + '\n档案员林桥说，桥东的学生也叫他“桥东先生”。\n档案员说明，核对原册只是那次办事的动作，不应登记为一直保持的关系。');
  accept(eight, [declaration(eight, 'reopened', '桥东夜学重新开课。', 80), declaration(eight, 'open-absence', '陶禾仍不知道阿芦母子的去处。', 80, { layer: 'knowledge', holder: targets.get('tao-he').id, nature: 'state' })], [{ op: 'retract', target: target(targets.get('register-edge')), reason: '纠正把一次动作画作持续关系的整理误记；时间声明仍保留。', evidence: [span(eight)] }, { op: 'amend', target: target(targets.get('archive-lin')), content: { ...targets.get('archive-lin').content, aliases: ['桥东先生'] }, reason: '末章明确补充称呼。', evidence: [span(eight)] }, object(eight, 'event-class', '夜学复课', 'event'), progress(eight, 'school-class', 'line-school', 'payoff', 0, '夜学复课这一阶段兑现。', [newRef('event-class')]), progress(eight, 'school-open', 'line-school', 'open-ended', 1, '阿芦去向有意保留开放，不填归期。')]);
  const officialCandidates = [...candidates], officialTargets = new Map(targets);
  job = store.createRevisionJob(project.id, { chapter: 4, expectedCandidateId: four.id, instruction: '只为浏览验证增加私有称呼，正式稿件保持不动。' }); lease = store.claimJob(project.id, job.id);
  // Target identities must come from the genuine pre-revision prefix.
  const privateBase = store.getStoryNetwork(project.id, store.getRunSnapshot(project.id, job.id).canon.revision);
  for (const [key, value] of targets) { const old = privateBase.records.find(item => item.id === value.id); if (old) targets.set(key, old); else targets.delete(key); }
  const revised = draft(materials.chapters[3].text + '\n这份私有修订称档案员为“林桥（私有修订）”。');
  accept(revised, [], [{ op: 'amend', target: target(targets.get('archive-lin')), content: { ...targets.get('archive-lin').content, name: '林桥（私有修订）' }, reason: '仅本条修订分支出现的新称呼。', evidence: [span(revised)] }]);
  store.pauseJob(project.id, job.id); reader.close();
  return { project, empty, oldCandidate, firstJob, revisionJob: job, candidates: officialCandidates, revised, targets: officialTargets, reportIds, modelRequests: () => [firstJob, job].reduce((n, item) => n + store.listModelRequests(project.id, item.id).length, store.listModelRequests(empty.id, oldJob.id).length) };
}
