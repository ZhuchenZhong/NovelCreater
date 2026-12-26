import { creationMaterialRef, validateCreationContext, validateCreationSubmission } from '../creation/domain.js';
import { CREATION_REVIEW_ASPECTS, type CreationContext, type CreationSubmission } from '../creation/types.js';

/** Fixed, original demonstration material. It does NOT adapt to the user's request or judge literature. */
export function fixtureCreationSubmission(context: CreationContext): CreationSubmission {
  validateCreationContext(context);
  let submission: CreationSubmission;
  switch (context.creation.stage) {
    case 'direction':
      submission = { stage: 'direction', content: {
        alternatives: [
          { key: 'ledger', concept: '离线固定演示：林青把账本留在书房，到了码头才想起需要查阅。', appeal: '可以验证物品位置、候选审稿与返修。', tradeoff: '短小脚本不代表完整小说或用户构思。' },
          { key: 'letter', concept: '离线未采用备选：林青在码头核对信件。', appeal: '可用于演示原文依据。', tradeoff: '当前演示脚本并未实现这条备选。' },
        ],
        selectedKey: 'ledger', selectionReason: '仅选择已编写的账本位置演示，以验证系统流程；不是模型构思比较，也不声称遵循用户实际brief。',
        writerGuidance: [
          { dimension: 'experience', instruction: '离线固定脚本只演示物品位置和修订机制，不作真实文学质量承诺。', scope: 'book', origin: 'agent-choice', strength: 'preference' },
          { dimension: 'genre', instruction: '使用日常行动背景演示，不将当前用户所选题材视为已经得到真实创作。', scope: 'book', origin: 'agent-choice', strength: 'preference' },
          { dimension: 'reading', instruction: '以短段落展示一次可追踪的选择，章数只是机制演示任务数量。', scope: 'book', origin: 'agent-choice', strength: 'preference' },
          { dimension: 'narration', instruction: '跟随当前行动人物，不把作者计划解释成人物已经知道的事实。', scope: 'book', origin: 'agent-choice', strength: 'preference' },
          { dimension: 'voice', instruction: '保留直白的行动与停顿，不使用禁词表或AI检测分数。', scope: 'book', origin: 'agent-choice', strength: 'preference' },
          { dimension: 'structure', instruction: '修复候选中的位置矛盾，安静收尾即可；不要为演示每章强造新悬念。', scope: 'book', origin: 'agent-choice', strength: 'preference' },
        ],
        length: { unit: 'unicode-codepoints', min: 1, max: 10000 }, unresolved: [],
      } };
      break;
    case 'foundation':
      submission = { stage: 'foundation', content: {
        characters: [{ key: 'fixture-linqing', name: '林青', role: '需要查阅账本的行动人物', desire: '查清账本记录。', tension: '到了码头才发现手里没有账本。', voice: '短句和实际行动，仅用于静态脚本。' }],
        relationships: [],
        world: [
          { key: 'fixture-study', kind: 'place', name: '书房', description: '演示设计中的账本存放处；尚不是正文事实。', limits: ['不能在码头直接触及书房里的物品。'], storyUse: '提供返修需要遵守的空间条件。' },
          { key: 'fixture-dock', kind: 'place', name: '码头', description: '林青意识到缺少账本的位置。', limits: ['需要回到书房才能取物。'], storyUse: '使人物通过行动处理缺少物品的问题。' },
        ],
        secrets: [],
        samples: [{ key: 'fixture-voice-sample', purpose: '手写动作试段，仅作设计素材，不进入正史。', text: '她摸了摸空着的袖口，转身往书房走。', characterKeys: ['fixture-linqing'] }], unresolved: [],
      } };
      break;
    case 'architecture':
      submission = { stage: 'architecture', content: {
        book: { throughline: '用林青取账本的静态脚本演示开书、规划、起稿、查错与修订。', endingDirection: '回到书房取账本，形成机制演示的落点；不是完整成书。', deliberatelyOpen: [] },
        storylines: [{ key: 'fixture-ledger-line', title: '账本位置', kind: 'main', question: '人物到了码头后如何取得仍在书房的账本？', characterKeys: ['fixture-linqing'], trajectory: '发现缺少物品，再采取能成立的行动。', closure: '返修后的行动与正文位置依据一致。' }],
        phases: [{ key: 'fixture-opening', title: '取回账本演示', purpose: '展示有位置依据的行动修复。', entry: '人物准备查账。', exit: '人物决定回书房取物。', storylineKeys: ['fixture-ledger-line'], lengthHint: '只按离线任务所需生成短章，不代表长篇规划效果。' }],
        setups: [{ key: 'fixture-ledger-setup', seed: '正文将明确账本留在书房。', payoffLineKey: 'fixture-ledger-line', neededBeforePhaseKey: 'fixture-opening' }],
        currentArc: { phaseKey: 'fixture-opening', entry: '林青到达码头。', desiredChange: '从直接查账改为回去取物。', exit: '作出与位置条件一致的选择。',
          beats: [{ key: 'fixture-action', intent: '检查手中是否确有账本，然后采取行动。', characterKeys: ['fixture-linqing'], storylineKeys: ['fixture-ledger-line'] }],
          reviewTriggers: ['若正文改变账本位置，需要重新核对依赖；固定夹具没有真实自主改纲能力。'] }, unresolved: [],
      } };
      break;
    case 'review':
      submission = { stage: 'review', content: {
        status: 'ready', materials: context.creation.materials.map(creationMaterialRef),
        checks: CREATION_REVIEW_ASPECTS.map(aspect => ({ aspect, assessment: 'not-applicable', reason: '离线固定夹具不执行该项真实创作评审；此状态仅允许继续验证已编写的机制流程。' })),
        issues: [], summary: '静态演示就绪。材料由程序预写，没有调用模型，也没有核验是否符合用户构思、文学质量或长篇质量。',
      } };
      break;
  }
  return validateCreationSubmission(submission, context);
}
