import { Type } from 'typebox';

const strict = { additionalProperties: false };
const nonempty = () => Type.String({ minLength: 1, pattern: '\\S' });
const id = () => Type.String({ minLength: 1, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' });
const coordinate = () => Type.Number({ minimum: -Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER });
const evidence = Type.Array(Type.Object({ revisionId: id(), start: Type.Integer({ minimum: 0 }), end: Type.Integer({ minimum: 1 }), quote: nonempty() }, strict), { minItems: 1 });
export const timeFrameSchema = Type.Object({ worldId: id(), axisId: id(), coordinateSystem: nonempty() }, strict);
export const temporalPointSchema = Type.Object({ frame: timeFrameSchema, at: coordinate() }, strict);
const located = { frame: timeFrameSchema, expression: nonempty(), evidence };
export const temporalExtentSchema = Type.Union([
  Type.Object({ kind: Type.Literal('unannotated') }, strict),
  Type.Object({ kind: Type.Literal('unknown'), expression: nonempty(), evidence }, strict),
  Type.Object({ kind: Type.Literal('uncertain'), frame: Type.Optional(timeFrameSchema), expression: nonempty(), evidence }, strict),
  Type.Object({ kind: Type.Literal('point'), ...located, at: coordinate() }, strict),
  Type.Object({ kind: Type.Literal('interval'), ...located, from: coordinate(), until: coordinate() }, strict),
  Type.Object({ kind: Type.Literal('ongoing'), ...located, from: coordinate(), through: coordinate() }, strict),
  Type.Object({ kind: Type.Literal('timeless'), ...located }, strict),
]);
const content = Type.Object({
  entry: Type.Object({ id: id(), layer: Type.Union(['fact', 'knowledge', 'belief', 'reader', 'plan', 'rule', 'promise'].map(value => Type.Literal(value))),
    subject: nonempty(), value: nonempty(), holder: Type.Optional(nonempty()), evidence }, strict),
  nature: Type.Union(['state', 'event', 'intention', 'rule'].map(value => Type.Literal(value))),
  time: temporalExtentSchema, about: Type.Optional(temporalExtentSchema),
}, strict);
export const temporalTargetSchema = Type.Object({ assertionId: id(), interpretationVersion: Type.Integer({ minimum: 1 }), interpretationHash: Type.String({ pattern: '^[a-f0-9]{64}$' }) }, strict);
export const temporalDeltaSchema = Type.Object({ version: Type.Literal(2), operations: Type.Array(Type.Union([
  Type.Object({ op: Type.Literal('assert'), key: id(), content, activate: Type.Boolean(), evidence }, strict),
  Type.Object({ op: Type.Literal('amend'), target: temporalTargetSchema, content, reason: nonempty(), evidence }, strict),
  Type.Object({ op: Type.Literal('end'), target: temporalTargetSchema, until: coordinate(), reason: nonempty(), evidence }, strict),
  Type.Object({ op: Type.Literal('retract'), target: temporalTargetSchema, reason: nonempty(), evidence }, strict),
]), { maxItems: 256 }) }, strict);

export const TEMPORAL_INSTRUCTIONS = `状态报告可使用 proposedDelta={version:2,operations:[...]}。这是唯一权威提案，不另附upsert/remove。
新场景规划提供timeFrame，storyTime是该frame下的故事坐标。requiredMemoryIds保持空；必要历史依据放requiredAssertions，引用真正查到的assertionId/interpretationVersion/interpretationHash。沿用已确定的frame定义，不凭空增加时间精度。未来场景的时间只是计划意图。
assert表示独立状态/事件，key为本次唯一标识，activate说明是否进入活动正史；晚录入的过去事实通常不替换当前活动条目。
amend是对同一声明的纠错；end是持续状态的正常结束；retract撤回错误认定，不自动恢复旧版本。后三者必须先查到assertionId、interpretationVersion和interpretationHash并精确引用。
每项操作必须有当前候选原文证据；entry、time、about各自的证据都须来自本次已提供的来源窗口或当前候选。不要补造连续性、时间精度或历法。
frame的worldId/axisId/coordinateSystem定义同一故事参照系，只比较完全一致的frame。坐标允许小数，不默认自然日零点。
point只支持该观察点；interval是[from,until)；ongoing只证明[from,through]持续成立，之后未知；未抽取用unannotated，查过未知用unknown，关系/边界不确定用uncertain；timeless仅适用于有依据的rule。
knowledge/belief的time表示人物认知存在的时期，内容所述事情的时间放about。承诺到期不自动成为履约事实。没有变化时用{version:2,operations:[]}。`;
