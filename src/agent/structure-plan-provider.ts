import { Value } from 'typebox/value';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { buildStructurePlanPacket, validateStructurePlanScope } from '../narrative/structure-plan-domain.js';
import type { StructurePlanScope, StructurePlanSubmission, StructurePlanTransport, StructurePlanWirePacket } from '../narrative/structure-plan-types.js';
import type { ApiRequestHooks } from './api-types.js';
import type { BookReviewerConnection } from './book-review-provider.js';
import type { ScopedOperation, ScopedOperationHooks } from './scoped-operation-provider.js';
import { PiScopedOperationProvider } from './pi-scoped-operation-provider.js';
import { CopilotScopedOperationProvider, type CopilotScopedOperationOptions } from './copilot-scoped-operation-provider.js';
import { validateStructurePlanWire } from './structure-plan-wire.js';
import { structurePlanSubmissionSchema, STRUCTURE_PLAN_INSTRUCTIONS, STRUCTURE_PLAN_FRAGMENT_INSTRUCTIONS } from './structure-plan-schema.js';

export type StructurePlanProviderHooks = ScopedOperationHooks<StructurePlanWirePacket>;
export type StructurePlanSubmissionValidator = (scope: StructurePlanScope, value: unknown) => unknown;
interface OperationOptions { scope: StructurePlanScope; validateSubmission: StructurePlanSubmissionValidator }
export interface PiStructurePlanOptions extends OperationOptions {
  hooks: StructurePlanProviderHooks; maxModelTurns?: number;
  connect(input: { hooks: ApiRequestHooks; structurePlan: StructurePlanTransport }): BookReviewerConnection | Promise<BookReviewerConnection>;
}
export type CopilotStructurePlanOptions = Omit<CopilotScopedOperationOptions<StructurePlanScope, StructurePlanSubmission, StructurePlanWirePacket>,
  'operation' | 'transport' | 'initialImage'> & OperationOptions;

const changed = (): never => { throw new DomainError('STRUCTURE_PLAN_WORK_CHANGED', 'This session is bound to one exact structural planning scope.'); };
export function structurePlanOperation(scope: StructurePlanScope,
  validateSubmission: StructurePlanSubmissionValidator): ScopedOperation<StructurePlanScope, StructurePlanSubmission, StructurePlanWirePacket> {
  validateStructurePlanScope(scope);
  const expected = structuredClone(scope), digest = hashNarrativeValue(expected), schema = structurePlanSubmissionSchema(expected);
  const check = (supplied: StructurePlanScope) => {
    validateStructurePlanScope(supplied); if (hashNarrativeValue(supplied) !== digest) changed();
  };
  return Object.freeze({ instructions: expected.input.version === 'structure-plan-work-input-v1'
    ? STRUCTURE_PLAN_INSTRUCTIONS : STRUCTURE_PLAN_FRAGMENT_INSTRUCTIONS, schema, toolName: 'submit_structure_plan',
    toolMessages: { label: '提交结构改稿规划步骤',
      description: 'Submit one bounded structural planning action. This does not publish prose or grant a source read.',
      invalidSubmission: 'The action does not match this scope, action order, frozen sources or actual reads. Correct it without changing the scope.',
      acceptedSubmission: 'Planning action received for host admission. Official manuscript and canon are unchanged.' },
    packet(supplied: StructurePlanScope) { check(supplied); return buildStructurePlanPacket(expected); },
    validateWire: validateStructurePlanWire,
    validateSubmission(value: unknown, supplied: StructurePlanScope): StructurePlanSubmission {
      check(supplied);
      if (!Value.Check(schema, value)) throw new DomainError('STRUCTURE_PLAN_INVALID', 'The output does not match the strict assigned tool schema.');
      const accepted = validateSubmission(structuredClone(expected), structuredClone(value));
      if (hashNarrativeValue(accepted) !== hashNarrativeValue(value)) changed();
      return structuredClone(accepted) as StructurePlanSubmission;
    } });
}

export class PiStructurePlanProvider extends PiScopedOperationProvider<StructurePlanScope, StructurePlanSubmission, StructurePlanWirePacket> {
  constructor(options: PiStructurePlanOptions) {
    super({ hooks: options.hooks, maxModelTurns: options.maxModelTurns,
      operation: structurePlanOperation(options.scope, options.validateSubmission),
      connect: ({ hooks, imageTransport: _image, ...structurePlan }) => options.connect({ hooks, structurePlan }) });
  }
}

export class CopilotStructurePlanProvider extends CopilotScopedOperationProvider<StructurePlanScope, StructurePlanSubmission, StructurePlanWirePacket> {
  constructor(options: CopilotStructurePlanOptions) {
    super({ ...options, operation: structurePlanOperation(options.scope, options.validateSubmission),
      transport: structurePlan => ({ structurePlan }) });
  }
}
