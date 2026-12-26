import { hashNarrativeValue } from '../../dist/narrative/planning.js';
import { CREATION_DIMENSIONS, CREATION_REVIEW_ASPECTS } from '../../dist/creation/types.js';
import { creationInput, hashCreationInput, createCreationMaterial, creationMaterialRef } from '../../dist/creation/domain.js';

const project = { id: 'creation-project', title: '两位沈澄', genres: ['关系', '悬疑'], brief: '两位同名者在渡口修复一次误信，允许安静结尾。',
  canonRevision: 0, acceptedChapterCount: 0, policy: { version: 'quality-v1', requiredChecks: ['continuity', 'state'], blockingSeverities: ['critical', 'major'], maxRevisions: 2 }, policyHash: '0'.repeat(64) };
const inputHash = hashCreationInput(creationInput(project));
const copy = value => structuredClone(value);
function context(stage, materials = [], overrides = {}) {
  return { project: copy(project), chapter: 1, canon: { revision: 0, entries: [] }, previousChapters: [],
    creation: { stage, cycle: 1, inputHash, materials: copy(materials), ...overrides } };
}
function direction() {
  return { stage: 'direction', content: {
    alternatives: [{ key: 'quiet', concept: '两个沈澄各自误认一次来信。', appeal: '在日常动作中辨认彼此。', tradeoff: '解谜速度较慢。' },
      { key: 'investigation', concept: '两位同名者调查渡口失物。', appeal: '证据链清楚。', tradeoff: '需要防止人物只是解谜工具。' }],
    selectedKey: 'quiet', selectionReason: '以关系变化为主，谜案提供具体压力。',
    writerGuidance: CREATION_DIMENSIONS.map(dimension => ({ dimension, instruction: '允许观察、停顿与有作用的重复，不以吵架数量衡量变化。', scope: 'book', origin: 'agent-choice', strength: 'preference' })),
    length: { unit: 'han-characters', min: 20000, max: 40000 }, unresolved: [],
  } };
}
function foundation() {
  return { stage: 'foundation', content: {
    characters: [{ key: 'doctor', name: '沈澄', role: '渡口医生', desire: '把借来的钥匙还回去。', tension: '怕解释被当成推卸。', voice: '先问身体能否承受。' },
      { key: 'courier', name: '沈澄', role: '邮差', desire: '确认信确实交对了人。', tension: '不愿承认自己的误认。', voice: '先确认门牌和时刻。' }],
    relationships: [{ key: 'shared-name', from: 'doctor', to: 'courier', dynamic: '互不熟识但被相同姓名牵连。', pressure: '各自有一封不能交错的信。' }],
    world: [{ key: 'ferry', kind: 'place', name: '旧渡口', description: '末班船后仍有人看门。', limits: ['夜里只有一班渡船。'], storyUse: '让等待成为一次选择。' }],
    secrets: [{ key: 'letter-secret', truth: 'AUTHOR_SECRET_实际寄信人是守门人。', knowerKeys: ['doctor'], revealCondition: '两封信被放在一起时。' }],
    samples: [{ key: 'sample', purpose: '试验对白的保留与停顿。', text: '𠮷把钥匙放下。她没有催。', characterKeys: ['doctor'] }], unresolved: [],
  } };
}
function architecture() {
  return { stage: 'architecture', content: {
    book: { throughline: '从替别人判断到允许对方说明。', endingDirection: 'FUTURE_ENDING_医生把信送回，邮差不再替她拆开。', deliberatelyOpen: ['守门人是否离开渡口。'] },
    storylines: [{ key: 'trust', title: '信任边界', kind: 'main', question: '谁有权替别人解释来信？', characterKeys: ['doctor', 'courier'], trajectory: '从代替解释到主动询问。', closure: '归还钥匙时明确使用边界。' }],
    phases: [{ key: 'waiting', title: '等待末班船', purpose: '让误认产生可承担的后果。', entry: '两人尚未相认。', exit: '愿意互相核对门牌。', storylineKeys: ['trust'], lengthHint: '允许根据关系展开调整章数。' }],
    setups: [{ key: 'setup-letter', seed: '两封相同封皮的信。', payoffLineKey: 'trust', neededBeforePhaseKey: 'waiting' }],
    currentArc: { phaseKey: 'waiting', entry: '医生在等钥匙。', desiredChange: '愿意听对方说完。', exit: '两人决定一起走到门口。',
      beats: [{ key: 'quiet-beat', intent: '把剩下的粥热好，不催促对方解释。', characterKeys: ['doctor', 'courier'], storylineKeys: ['trust'] }], reviewTriggers: ['如果正文已解除误认，重审后续依赖。'] }, unresolved: [],
  } };
}
function materials(edit = () => {}) {
  const submissions = [direction(), foundation(), architecture()];
  edit(submissions);
  const result = [];
  for (const submission of submissions) result.push(createCreationMaterial(submission, context(submission.stage, result)));
  return result;
}
function review(materials, status = 'ready') {
  return { stage: 'review', content: { status, materials: materials.map(creationMaterialRef),
    checks: CREATION_REVIEW_ASPECTS.map(aspect => ({ aspect, assessment: 'adequate', reason: '机制测试中的手工评审，不是文学质量结果。' })), issues: [], summary: '此记录只测试绑定和流程。' } };
}
function evidence(materials) {
  return { material: creationMaterialRef(materials[1]), path: '/samples/0/text', start: 0, end: 1, quote: '𠮷' };
}
function issue(materials) {
  return { id: 'voice-issue', severity: 'blocking', message: '样稿声线需要进一步试写。', impact: '当前选择依据不足。', repair: '在现有材料上补一段对照，不自动转正文。', evidence: [evidence(materials)] };
}
function rehash(material) { const { hash: _, ...body } = material; return { ...material, hash: hashNarrativeValue(body) }; }

export { project, inputHash, copy, context, direction, foundation, architecture, materials, review, evidence, issue, rehash };

/** Original hand-authored mechanism fixture; no model extraction or literary conclusion. */
export function creationSubmission(context, status = 'ready') {
  const stage = context.creation.stage;
  if (stage === 'direction') return direction();
  if (stage === 'foundation') return foundation();
  if (stage === 'architecture') return architecture();
  const result = review(context.creation.materials, status);
  if (status === 'revise') result.content.issues.push(issue(context.creation.materials));
  if (status === 'unavailable') result.content.checks = [];
  return result;
}
