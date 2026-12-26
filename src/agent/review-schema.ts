import { Type, type TSchema } from 'typebox';
import { temporalDeltaSchema } from '../temporal/schema.js';
import { storyStateDeltaSchema } from '../network/schema.js';

const strict = { additionalProperties: false };
const nonempty = () => Type.String({ minLength: 1, pattern: '\\S' });
const id = () => Type.String({ minLength: 1, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' });
const evidence = Type.Array(Type.Object({ revisionId: id(), start: Type.Integer({ minimum: 0 }), end: Type.Integer({ minimum: 1 }), quote: nonempty() }, strict), { minItems: 1 });
const delta = Type.Object({ upsert: Type.Array(Type.Object({ id: id(), layer: Type.Union(['fact', 'knowledge', 'belief', 'reader', 'plan', 'rule', 'promise'].map(value => Type.Literal(value))),
  subject: nonempty(), value: nonempty(), holder: Type.Optional(nonempty()), evidence }, strict)),
  remove: Type.Array(Type.Object({ id: id(), reason: nonempty(), evidence }, strict)) }, strict);

/** The acceptance schema, retained independently of what a model sees. */
export const strictReviewSchema = Type.Object({ status: Type.Union(['pass', 'fail', 'unavailable'].map(value => Type.Literal(value))),
  issues: Type.Array(Type.Object({ code: id(), severity: Type.Union(['critical', 'major', 'minor'].map(value => Type.Literal(value))), message: nonempty(), evidence }, strict)),
  summary: Type.String(), proposedDelta: Type.Optional(Type.Union([delta, temporalDeltaSchema, storyStateDeltaSchema])) }, strict);

interface SchemaNode {
  [key: string]: unknown;
  type?: string;
  anyOf?: SchemaNode[];
  properties?: Record<string, SchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
}
const unique = (schemas: SchemaNode[]) => [...new Map(schemas.map(schema => [JSON.stringify(schema), schema])).values()];
const choices = (schema: SchemaNode): unknown[] | undefined => Object.hasOwn(schema, 'const') ? [schema.const] : Array.isArray(schema.enum) ? schema.enum : undefined;

/**
 * Advertise an inline structural superset, not a replacement validator. Only pure
 * discriminated object unions are factored; bounds and unknown future keywords
 * remain intact. No references depend on a provider resolving JSON Schema refs.
 */
function compact(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(compact);
  const schema = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, compact(child)])) as SchemaNode;
  if (!schema.anyOf || Object.keys(schema).some(key => key !== 'anyOf')) return schema;
  const variants = unique(schema.anyOf);
  if (variants.every(item => Object.hasOwn(item, 'const') && item.type === variants[0]!.type && Object.keys(item).every(key => key === 'type' || key === 'const'))) {
    return { type: variants[0]!.type, enum: variants.map(item => item.const) };
  }
  // Keep the v1/v2/v3 envelope alternatives explicit. Their structure is not one
  // operation, and they do not share a kind/op discriminator.
  const discriminator = ['kind', 'op'].find(key => variants.every(item => item.required?.includes(key) && item.properties?.[key] && choices(item.properties[key])));
  if (!discriminator || !variants.every(item => item.type === 'object' && item.properties && item.additionalProperties === false &&
    Object.keys(item).every(key => ['type', 'properties', 'required', 'additionalProperties'].includes(key)))) return { anyOf: variants };
  const properties: Record<string, SchemaNode> = {};
  for (const key of new Set(variants.flatMap(item => Object.keys(item.properties!)))) {
    const fields = unique(variants.flatMap(item => item.properties![key] ? [item.properties![key]!] : []));
    properties[key] = fields.length === 1 ? fields[0]! : compact({ anyOf: fields }) as SchemaNode;
  }
  const description = variants.map(item => {
    const tags = Object.entries(item.properties!).filter(([, field]) => choices(field)).map(([key, field]) => `${key}=${choices(field)!.join('|')}`).join(',');
    const optional = Object.keys(item.properties!).filter(key => !item.required?.includes(key));
    return `${tags}: required ${item.required!.join(',')}${optional.length ? `; optional ${optional.join(',')}` : ''}`;
  }).join('. ');
  return { type: 'object', properties, required: variants[0]!.required!.filter(key => variants.every(item => item.required!.includes(key))),
    additionalProperties: false, description: `Use only fields of the selected variant. ${description}. The host validates each full variant.` };
}

/** Model-facing only. Raw tool batches and handlers MUST use strictReviewSchema. */
export const modelReviewSchema = compact(strictReviewSchema) as TSchema;
/** Non-state checks can never amend canon. Omit the large delta grammar from their prompt. */
export const modelReportOnlySchema = compact(Type.Omit(strictReviewSchema, ['proposedDelta'])) as TSchema;
