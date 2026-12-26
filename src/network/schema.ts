import { Type } from 'typebox';
import { temporalDeltaSchema, temporalTargetSchema } from '../temporal/schema.js';

const strict = { additionalProperties: false };
const text = (maximum: number) => Type.String({ minLength: 1, maxLength: maximum, pattern: '\\S' });
const id = () => Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' });
const enumeration = (values: string[]) => Type.Union(values.map(value => Type.Literal(value)));
const evidence = Type.Array(Type.Object({ revisionId: Type.String({ minLength: 1, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' }),
  start: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }), end: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  quote: Type.String({ minLength: 1, pattern: '\\S' }) }, strict), { minItems: 1 });
export const networkTargetSchema = Type.Object({ id: id(), version: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), hash: Type.String({ pattern: '^[a-f0-9]{64}$' }) }, strict);
export const networkReferenceSchema = Type.Union([
  Type.Object({ kind: Type.Literal('new'), key: id() }, strict),
  Type.Object({ kind: Type.Literal('existing'), target: networkTargetSchema }, strict),
]);
export const networkSupportSchema = Type.Union([
  Type.Object({ kind: Type.Literal('existing'), target: temporalTargetSchema }, strict),
  Type.Object({ kind: Type.Literal('operation-result'), index: Type.Integer({ minimum: 0, maximum: 255 }) }, strict),
]);
const entityFields = { kind: Type.Literal('entity'), name: text(256), aliases: Type.Array(text(256), { maxItems: 16, uniqueItems: true }),
  description: text(8000), identity: enumeration(['established', 'unresolved']) };
const progressFields = { kind: Type.Literal('progress'), storyline: networkReferenceSchema,
  events: Type.Array(networkReferenceSchema, { maxItems: 128, uniqueItems: true }), summary: text(4000), support: networkSupportSchema };
export const networkContentSchema = Type.Union([
  Type.Object({ ...entityFields, entityType: enumeration(['person', 'item', 'event', 'place', 'organization', 'concept']) }, strict),
  Type.Object({ ...entityFields, entityType: Type.Literal('custom'), customType: text(256) }, strict),
  Type.Object({ kind: Type.Literal('storyline'), storylineType: enumeration(['main', 'subplot', 'character-arc', 'mystery', 'custom']),
    name: text(256), summary: text(4000), participants: Type.Array(networkReferenceSchema, { maxItems: 128, uniqueItems: true }) }, strict),
  Type.Object({ kind: Type.Literal('relation'), from: networkReferenceSchema, to: networkReferenceSchema, predicate: text(256), support: networkSupportSchema }, strict),
  Type.Object({ ...progressFields, activity: Type.Literal('mention'), reason: Type.Optional(text(4000)) }, strict),
  Type.Object({ ...progressFields, activity: Type.Literal('seed'), change: Type.Optional(text(4000)), reason: Type.Optional(text(4000)) }, strict),
  Type.Object({ ...progressFields, activity: enumeration(['advance', 'payoff']), change: text(4000), reason: Type.Optional(text(4000)) }, strict),
  Type.Object({ ...progressFields, activity: Type.Literal('defer'), change: Type.Optional(text(4000)), reason: text(4000),
    revisitChapter: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })) }, strict),
  Type.Object({ ...progressFields, activity: enumeration(['withdraw', 'open-ended']), change: Type.Optional(text(4000)), reason: text(4000) }, strict),
]);
export const networkDeltaSchema = Type.Object({ operations: Type.Array(Type.Union([
  Type.Object({ op: Type.Literal('create'), key: id(), content: networkContentSchema, evidence }, strict),
  Type.Object({ op: Type.Literal('amend'), target: networkTargetSchema, content: networkContentSchema, reason: text(4000), evidence }, strict),
  Type.Object({ op: Type.Literal('retract'), target: networkTargetSchema, reason: text(4000), evidence }, strict),
]), { maxItems: 128 }) }, strict);

// Legacy state remains byte-compatible and unbounded by the new network text limits.
const legacyText = () => Type.String({ minLength: 1, pattern: '\\S' });
const legacyId = () => Type.String({ minLength: 1, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' });
const legacyDelta = Type.Object({
  upsert: Type.Array(Type.Object({ id: legacyId(), layer: enumeration(['fact', 'knowledge', 'belief', 'reader', 'plan', 'rule', 'promise']),
    subject: legacyText(), value: legacyText(), holder: Type.Optional(legacyText()), evidence }, strict)),
  remove: Type.Array(Type.Object({ id: legacyId(), reason: legacyText(), evidence }, strict)),
}, strict);
export const storyStateDeltaSchema = Type.Object({ version: Type.Literal(3), state: Type.Union([legacyDelta, temporalDeltaSchema]), network: networkDeltaSchema }, strict);

export const NETWORK_INSTRUCTIONS = `故事网络报告使用 proposedDelta={version:3,state:旧版状态提案或version:2时间提案,network:{operations:[...]}}。当retrieval.recipeVersion为canon-read-v4或canon-read-v5时，state通过必须明确提交这个联合格式；无变化也显式给空operations。仅旧scope或无scope的兼容运行可单独使用旧格式。
state审稿须对照本章正文核对人物、物品、事件、地点与故事事项，按需先用search_network检索旧身份和相关记录，再提议新建、更正或撤回。不要机械提交空网络；也不要为了凑记录把共同出现、计划或猜测写成真实关系。首次空网络、搜索未命中与搜索省略是不同情况，应分别对待。
网络 create 的 key 只在本次提案内命名，永久 ID 由宿主产生；通过 {kind:'new',key} 引用本次新对象，通过 {kind:'existing',target:{id,version,hash}} 引用真正读取过的旧对象。不凭名称合并同名人物，不推断别名代表同一人；identity=unresolved 表示仍未确定。实体声明只是叙事引用，不自动证明客观存在。
content.kind 为 entity/storyline/relation/progress。关系与故事推进必须引用精确时间声明 support={kind:'existing',target:TemporalTarget} 或 {kind:'operation-result',index:本次state.operations的从零序号}。事实/认知/意图及时间由该依据派生，不能在网络内改写；依据换版本或撤回后，旧链接不会自动更新。
每次操作须有本候选原文的精确 evidence。旧对象 amend 仅纠正同一记录，真实新一次进展必须 create。progress.activity=mention 仅提及，不能算推进；advance/payoff 必填 change，defer/withdraw/open-ended 必填 reason。payoff 不能使用计划、承诺或人物猜测作兑现事实。补录旧证据不算本章新进展；重复同一故事线、activity、精确依据不得重复录入。
只有认知声明被本次新建或纠正的网络关系/进展用作 support 时，其 holder 才必须指向全部操作完成后仍活跃的实体 ID。若实体在本次新建，holder 使用 @network:<entity create key>，宿主替换为永久 ID；已撤回实体可在同次明确 amend 恢复后被引用。未用作网络依据的 state 仍兼容旧的自由文本 holder。最多128项网络操作；不以关系共现、非空change或通过结构校验声称文学质量通过。`;
