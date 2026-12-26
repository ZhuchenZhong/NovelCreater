import type { StructurePlanWirePacket } from '../narrative/structure-plan-types.js';
import { validateStructurePlanPacket } from './structure-plan-wire.js';
import type { ModelErrorCode } from '../core/model-usage.js';
import { EXTENSION_TOOL_NAMES } from './extension-tool-names.js';
import type { BookReviewOperationStage, BookReviewWirePacket } from '../book-closure/transport-types.js';
import { BOOK_REVIEW_OPERATION_TOOLS } from './book-review-tool-names.js';
import { validateBookReviewPacket } from './book-review-wire.js';
import { validateBookRepairWorkPacket } from './book-repair-work-wire.js';
import type { BookRepairWorkWirePacket } from '../book-closure/repair-work-transport-types.js';
import type { MaterialUpdateWirePacket } from '../creation/material-update-task-types.js';
import { validateMaterialUpdatePacket } from './material-update-wire.js';
import type { MaterialApplicationPlanWirePacket } from '../creation/material-application-plan-types.js';
import { validateMaterialApplicationPlanPacket } from './material-application-plan-wire.js';

export const CHATGPT_TOOL_NAMESPACE = 'novel';
const TOOL_NAMES = new Set(['read_context', 'search_network', 'search_plan', 'inspect_plan', 'search_canon', 'read_canon_source', 'read_structure_source', 'submit_design', 'submit_material_intake', 'list_materials', 'search_materials', 'read_material', 'read_material_image', 'submit_plan', 'submit_replan', 'submit_text', 'submit_review', 'submit_book_intent', ...EXTENSION_TOOL_NAMES]);
const BOOK_TOOLS = new Set(['submit_book_assessment']);
const readerTools = new Set([BOOK_REVIEW_OPERATION_TOOLS.reader]);
const writingTools = TOOL_NAMES;
const stagedTools: Record<BookReviewOperationStage, ReadonlySet<string>> = {
  synthesis: new Set([BOOK_REVIEW_OPERATION_TOOLS.synthesis]),
  'issue-review': new Set([BOOK_REVIEW_OPERATION_TOOLS['issue-review']]),
  'final-review': new Set([BOOK_REVIEW_OPERATION_TOOLS['final-review']]),
};
const repairWorkTools = new Set(['submit_book_repair_work']);
const imageBriefTools = new Set(['select_scene', 'read_reference', 'submit_image_brief']);
const imageReviewTools = new Set(['submit_image_review']);
type ChatGptOperation = 'writing' | 'book-review' | 'image-brief' | 'image-review' | BookReviewWirePacket | BookRepairWorkWirePacket | MaterialUpdateWirePacket | MaterialApplicationPlanWirePacket | StructurePlanWirePacket;
function allowedTools(operation: ChatGptOperation): ReadonlySet<string> {
  if (operation === 'writing') return writingTools;
  if (operation === 'book-review') return BOOK_TOOLS;
  if (operation === 'image-brief') return imageBriefTools;
  if (operation === 'image-review') return imageReviewTools;
  if (operation?.version === 'structure-plan-wire-v1') return new Set(['submit_structure_plan']);
  if (operation?.version === 'material-update-wire-v1') return new Set([operation.toolName]);
  if (operation?.version === 'material-application-plan-wire-v1') return new Set(['submit_material_application_plan']);
  if (operation?.version === 'book-repair-work-wire-v1' && ['apply', 'verify'].includes(operation.stage)) return repairWorkTools;
  if (operation?.version === 'book-review-wire-v1') return BOOK_TOOLS;
  if (operation?.version === 'book-review-wire-v3' && operation.stage === 'reader') return readerTools;
  if (operation?.version === 'book-review-wire-v2' && Object.hasOwn(stagedTools, operation.stage)) return stagedTools[operation.stage];
  throw new Error('INVALID_REQUEST');
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !/[\u0000\ud800-\udfff]/u.test(value);
const contentPart = (part: unknown): boolean => object(part) && (
  ['input_text', 'output_text'].includes(String(part.type)) && typeof part.text === 'string' ||
  part.type === 'input_image' && typeof part.image_url === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/u.test(part.image_url) &&
  Object.keys(part).every(key => ['type', 'image_url', 'detail'].includes(key)) && (part.detail === undefined || ['auto', 'low', 'high'].includes(String(part.detail))));

/**
 * Last-mile allowlist after Pi's Responses serialization. The direct plan route
 * deliberately receives no sampling, token-limit, billing-tier, or conversation
 * retention fields. See the official SIWC preview-limitations documentation.
 */
export function buildChatGptRequest(value: unknown, modelId: string, operation: ChatGptOperation = 'writing'): Record<string, unknown> {
  // Validate the complete packet at the request boundary, not again for every
  // streamed token event. The event gate only needs the selected fixed stage.
  if (typeof operation === 'object') {
    if (operation.version === 'structure-plan-wire-v1') validateStructurePlanPacket(operation);
    else if (operation.version === 'book-repair-work-wire-v1') validateBookRepairWorkPacket(operation);
    else if (operation.version === 'material-update-wire-v1') validateMaterialUpdatePacket(operation);
    else if (operation.version === 'material-application-plan-wire-v1') validateMaterialApplicationPlanPacket(operation);
    else validateBookReviewPacket(operation);
  }
  const TOOL_NAMES = allowedTools(operation);
  const invalid = (): never => { throw new Error('INVALID_REQUEST'); };
  if (!object(value) || value.model !== modelId || !Array.isArray(value.input)) return invalid();
  const input = value.input.map(item => {
    if (!object(item)) return invalid();
    if (item.type === undefined || item.type === 'message') {
      if (!['system', 'developer', 'user', 'assistant'].includes(String(item.role))) return invalid();
      if (typeof item.content !== 'string' && (!Array.isArray(item.content) || !item.content.every(contentPart))) return invalid();
      // Explicit system messages are rejected on this route; developer preserves
      // the host instruction level while leaving user/tool data in its own role.
      return { ...structuredClone(item), role: item.role === 'system' ? 'developer' : item.role };
    }
    if (item.type === 'function_call') {
      if (!TOOL_NAMES.has(String(item.name)) || !text(item.call_id) || typeof item.arguments !== 'string' ||
          (item.namespace !== undefined && item.namespace !== CHATGPT_TOOL_NAMESPACE)) return invalid();
      return { ...structuredClone(item), namespace: CHATGPT_TOOL_NAMESPACE };
    }
    if (item.type === 'function_call_output') {
      if (!text(item.call_id) || (typeof item.output !== 'string' && (!Array.isArray(item.output) || !item.output.every(contentPart)))) return invalid();
      return structuredClone(item);
    }
    if (item.type === 'reasoning') return structuredClone(item);
    return invalid();
  });
  const request: Record<string, unknown> = { model: modelId, input, store: false, stream: true };
  if (value.tools !== undefined) {
    if (!Array.isArray(value.tools)) return invalid();
    const tools = value.tools.map(tool => {
      if (!object(tool) || tool.type !== 'function' || !TOOL_NAMES.has(String(tool.name)) || !object(tool.parameters)) return invalid();
      // Additional caller/programmatic/defer-loading fields are never forwarded.
      return { type: 'function', name: tool.name, description: typeof tool.description === 'string' ? tool.description : '',
        parameters: structuredClone(tool.parameters), strict: tool.strict === true };
    });
    if (new Set(tools.map(tool => tool.name)).size !== tools.length) return invalid();
    if (tools.length) request.tools = [{ type: 'namespace', name: CHATGPT_TOOL_NAMESPACE,
      description: 'Read local novel context and submit story designs, plans, chapters or reviews.', tools }];
  }
  // Preserve encrypted reasoning for stateless replay without enabling any hosted tool.
  if (Array.isArray(value.include) && value.include.includes('reasoning.encrypted_content')) request.include = ['reasoning.encrypted_content'];
  return request;
}

export function chatGptMachineError(value: unknown): ModelErrorCode | undefined {
  if (!object(value)) return undefined;
  const response = object(value.response) ? value.response : value;
  const error = object(response.error) ? response.error : response;
  switch (error.code) {
    case 'subscription_sharing_usage_limit_exceeded': return 'RATE_LIMITED';
    case 'subscription_sharing_unsupported_capability':
    case 'subscription_sharing_route_not_supported': return 'INVALID_REQUEST';
    case 'subscription_sharing_user_not_eligible':
    case 'subscription_sharing_invalid_user':
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context': return 'AUTH_REQUIRED';
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable': return 'PROVIDER_ERROR';
    default: return undefined;
  }
}

/** Do not execute a same-named local tool returned under an unrelated namespace. */
export function validChatGptToolEvent(value: unknown, operation: ChatGptOperation = 'writing'): boolean {
  const TOOL_NAMES = allowedTools(operation);
  if (!object(value)) return true;
  const valid = (item: unknown): boolean => !object(item) || item.type !== 'function_call' ||
    (item.namespace === CHATGPT_TOOL_NAMESPACE && TOOL_NAMES.has(String(item.name)));
  if ((value.type === 'response.output_item.added' || value.type === 'response.output_item.done') && !valid(value.item)) return false;
  if (value.type === 'response.completed' && object(value.response) && Array.isArray(value.response.output)) return value.response.output.every(valid);
  return true;
}
