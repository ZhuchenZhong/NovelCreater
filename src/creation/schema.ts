import { Type, type TSchema } from 'typebox';
import { CREATION_DIMENSIONS, CREATION_REVIEW_ASPECTS, type CreationStage } from './types.js';
import { creationSourceUseSchema, creationSourceConflictSchema } from './intake.js';

const strict = { additionalProperties: false };
const choice = <T extends string>(values: readonly T[]) => Type.Union(values.map(value => Type.Literal(value)));
const text = (maxLength = 1600) => Type.String({ minLength: 1, maxLength, pattern: '\\S' });
const key = () => Type.String({ minLength: 1, maxLength: 96, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' });
const hash = () => Type.String({ pattern: '^[a-f0-9]{64}$', minLength: 64, maxLength: 64 });
const keys = (maxItems = 32) => Type.Array(key(), { maxItems });
const texts = (maxItems = 16, maxLength = 1600) => Type.Array(text(maxLength), { maxItems });
export const creationMaterialRefSchema = Type.Object({ stage: choice(['direction', 'foundation', 'architecture']), hash: hash() }, strict);
const unresolved = Type.Array(Type.Object({ key: key(), question: text(), blocking: Type.Boolean(), revisitWhen: text() }, strict), { maxItems: 24 });
const guidance = Type.Object({ dimension: choice(CREATION_DIMENSIONS), instruction: text(1200), scope: choice(['book', 'current-arc', 'opening']),
  origin: choice(['user-request', 'agent-choice', 'method-reference']), strength: choice(['required', 'preference', 'exploration']) }, strict);

export const creationDirectionSchema = Type.Object({
  alternatives: Type.Array(Type.Object({ key: key(), concept: text(), appeal: text(), tradeoff: text() }, strict), { minItems: 2, maxItems: 4 }),
  selectedKey: key(), selectionReason: text(),
  writerGuidance: Type.Array(guidance, { minItems: 6, maxItems: 24 }),
  length: Type.Object({ unit: choice(['unicode-codepoints', 'han-characters']), min: Type.Integer({ minimum: 1, maximum: 100_000_000 }), max: Type.Integer({ minimum: 1, maximum: 100_000_000 }) }, strict),
  unresolved,
}, strict);
export const creationFoundationSchema = Type.Object({
  characters: Type.Array(Type.Object({ key: key(), name: text(160), role: text(), desire: text(), tension: text(), voice: text() }, strict), { maxItems: 24 }),
  relationships: Type.Array(Type.Object({ key: key(), from: key(), to: key(), dynamic: text(), pressure: text() }, strict), { maxItems: 32 }),
  world: Type.Array(Type.Object({ key: key(), kind: choice(['place', 'organization', 'rule', 'resource', 'custom']), name: text(160), description: text(), limits: texts(8), storyUse: text() }, strict), { maxItems: 32 }),
  secrets: Type.Array(Type.Object({ key: key(), truth: text(), knowerKeys: keys(24), revealCondition: text() }, strict), { maxItems: 24 }),
  samples: Type.Array(Type.Object({ key: key(), purpose: text(), text: text(6000), characterKeys: keys(24) }, strict), { maxItems: 4 }),
  unresolved,
}, strict);
export const creationArchitectureSchema = Type.Object({
  book: Type.Object({ throughline: text(), endingDirection: text(), deliberatelyOpen: texts() }, strict),
  storylines: Type.Array(Type.Object({ key: key(), title: text(160), kind: choice(['main', 'subplot', 'character-arc', 'mystery', 'custom']), question: text(), characterKeys: keys(24), trajectory: text(), closure: text() }, strict), { minItems: 1, maxItems: 16 }),
  phases: Type.Array(Type.Object({ key: key(), title: text(160), purpose: text(), entry: text(), exit: text(), storylineKeys: keys(16), lengthHint: text(400) }, strict), { minItems: 1, maxItems: 16 }),
  setups: Type.Array(Type.Object({ key: key(), seed: text(), payoffLineKey: key(), neededBeforePhaseKey: key() }, strict), { maxItems: 32 }),
  currentArc: Type.Object({ phaseKey: key(), entry: text(), desiredChange: text(), exit: text(),
    beats: Type.Array(Type.Object({ key: key(), intent: text(), characterKeys: keys(24), storylineKeys: keys(16) }, strict), { minItems: 1, maxItems: 24 }),
    reviewTriggers: texts(12),
  }, strict),
  unresolved,
}, strict);
export const creationEvidenceSchema = Type.Object({ material: creationMaterialRefSchema,
  path: Type.String({ minLength: 1, maxLength: 512, pattern: '^/' }), start: Type.Integer({ minimum: 0 }), end: Type.Integer({ minimum: 1 }), quote: text(2000),
}, strict);
export const creationReviewSchema = Type.Object({
  status: choice(['ready', 'revise', 'unavailable']),
  materials: Type.Array(creationMaterialRefSchema, { minItems: 3, maxItems: 3 }),
  checks: Type.Array(Type.Object({ aspect: choice(CREATION_REVIEW_ASPECTS), assessment: choice(['adequate', 'needs-revision', 'uncertain', 'not-applicable']), reason: text() }, strict), { maxItems: 5 }),
  issues: Type.Array(Type.Object({ id: key(), severity: choice(['blocking', 'suggestion']), message: text(), impact: text(), repair: text(), evidence: Type.Array(creationEvidenceSchema, { minItems: 1, maxItems: 4 }) }, strict), { maxItems: 24 }),
  summary: text(3000),
}, strict);
export const creationContentSchemas = {
  direction: creationDirectionSchema, foundation: creationFoundationSchema, architecture: creationArchitectureSchema, review: creationReviewSchema,
} satisfies Record<CreationStage, TSchema>;
/** Only the current stage is advertised; do not attach a union of all four to every request. */
export const creationSubmissionSchemas = Object.fromEntries(Object.entries(creationContentSchemas).map(([stage, content]) => [stage,
  Type.Object({ stage: Type.Literal(stage), content }, strict),
])) as unknown as Record<CreationStage, TSchema>;
export function creationSubmissionSchema(stage: CreationStage, withSources = false): TSchema {
  return withSources ? Type.Object({ stage: Type.Literal(stage), content: creationContentSchemas[stage],
    sourceUses: Type.Array(creationSourceUseSchema, { minItems: 1, maxItems: 100 }),
    sourceConflicts: Type.Optional(Type.Array(creationSourceConflictSchema,{maxItems:8})) }, strict) : creationSubmissionSchemas[stage];
}

export const creationInputSchema = Type.Object({ version: Type.Literal('creation-input-v1'),
  project: Type.Object({ id: text(256), title: text(400), genres: Type.Array(text(160), { maxItems: 32 }), brief: text(100000) }, strict),
  sources: Type.Array(Type.Never(), { maxItems: 0 }),
}, strict);

const BASE_DESIGN = `这是开书创作设计，材料不是已发生事实。自主比较并选择，不要求用户逐步确认。只提交当前阶段的submit_design，严格按字段提交；不知道的保留unresolved与复核条件，阻断项不得伪装ready。key是设计局部符号，不是正史/人物永久ID，同名不合并。direction.writerGuidance只能写可公开的写作方法，六维均要具体，不能放谜底、未来事件、秘密身份或作者专属资料；origin只是本次归因，不赋予权限。作者材料、试写与架构不能作为正文SourceSpan或人物已知。非空字段、数量、字数和结构通过均不代表文学合格。`;
export const CREATION_INSTRUCTIONS = BASE_DESIGN + `若creation.intake存在，sourceUses须引用其精确ref并用path指向本次/content内具体字符串；原始读取凭证留在整理记录，不伪装本阶段重新读过原件。保留材料用途，研究/风格/可选想法不能升级为用户硬要求。评审的sourceUses必须覆盖全部整理结果，含忽略项及理由。creation.input.sources中document是宿主固定的文档遗漏说明，四阶段都须对照：coverage=text-only只覆盖提取文字；用户acceptedTextOnly不表示图片、脚注、批注或布局已经被理解。不能因为整理摘要没再提issues就当作遗漏已解决，也不能宣称读过未提供的图像。评审说明这些遗漏是否影响当前设计，必要时保留具体复核条件；不得凭不存在的视觉证据认定要求已满足。新发现用户硬要求冲突须交sourceConflicts，引用涉及的整理ref；已登记冲突不能通过不再提及而消失。只承认宿主conflicts内的显式用户resolution，不代替用户解决冲突。`;
const stageInstructions: Record<CreationStage, string> = {
  direction: '提出2至4个有实质差别的构思方向，选择一个并说明取舍。writerGuidance覆盖体验、题材惯例、阅读方式、叙述、声音、结构六轴及适用范围，允许组合和探索，不设置文学/网文二选一，不用禁词表。length是期望篇幅范围及明确计数口径，不能成为完成证明。不要把所选构思的剧情或隐秘信息抄入writerGuidance。',
  foundation: '依据选定方向形成初始人物、关系、世界和有限试写；人物写欲望、矛盾与声音，世界写限制和对选择的作用，不要求所有小说升级或对抗。未登场人物保持设计身份。秘密及知情者只属于作者材料；样稿不是已发生事实。人物与关系可以留空以支持非人物中心形式，但须在创作评审解释其适用性，不靠虚构角色凑数。',
  architecture: '形成全书方向、跨篇章故事线、概念阶段、远期铺垫和当前篇章节拍。阶段不固定三幕，不把章数或外部冲突作唯一标准；允许关系、认识、余波、形式变化。当前篇章引用已有阶段/人物/故事线key；结尾可保留有意开放项，但说明收束方向。reviewTriggers写明何时根据正文重新考虑设计，不预填整书机械细纲。',
  review: '审查当前三份精确版本材料与用户意图：intent、characters-world、whole-book、current-arc、voice五方面，每项说明依据；真正不适用可注明理由。intent检查还要对照全部作者材料，检查公开writerGuidance是否混入谜底、未来真相或秘密身份；发现时提出有依据的blocking问题，不能靠字段名称认定安全。每个问题用material stage/hash和content内JSON Pointer定位到字符串，并给该字符串的Unicode码点start/end/quote，不是整份JSON偏移。ready仅是允许进入下一流程的创作建议，绝非文学保证；有阻断未决项、blocking问题或needs-revision/uncertain检查时不得ready。revise至少一个有证据的blocking问题；无法完成审查用unavailable，不编造pass。',
};
/** Stage writing guidance without a C0 operation or tool/owner identity. */
export function creationStageInstructions(stage: CreationStage): string { return stageInstructions[stage]; }
export function creationInstructions(stage: CreationStage, withIntake = true): string {
  const data = withIntake ? CREATION_INSTRUCTIONS : BASE_DESIGN;
  const image = withIntake ? `\n若整理结果kind=image，observations是有不确定性的视觉观察，proposals是创意建议，requirements才是带用户description引用的要求。图片target/focus只是参考意图，不是图中事实、身份或正史绑定。按精确intake ref说明采用内容，保留uncertainties和冲突，不把发送成功当作正确看懂证明；本阶段没有重新看到原图。参考图不会自动解决文档嵌图遗漏。` : '';
  return `${data}\n${creationStageInstructions(stage)}${image}\n材料有累计资料预算，不能把每阶段额度都写满。后续章节常驻作者指引（选中方向、人物世界秘密与架构，不含备选和试写）加公开写作指引共限32000个序列化Unicode码点；完整设计资料与原始构思的后继请求限120000码点，含所选扩展目录。预算错误时缩短当前阶段重交，保留必要因果、身份与评审依据，不伪造或截断材料。`;
}
