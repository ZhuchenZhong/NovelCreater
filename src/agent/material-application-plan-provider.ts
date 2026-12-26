import { Value } from 'typebox/value';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { buildMaterialApplicationPlanPacket, validateMaterialApplicationPlanScope } from '../creation/material-application-plan-domain.js';
import type { MaterialApplicationPlanScope, MaterialApplicationPlanTransport, MaterialApplicationPlanWirePacket } from '../creation/material-application-plan-types.js';
import type { MaterialApplicationPlanSubmission } from '../creation/material-application-plan-workflow-types.js';
import type { MaterialVersionRef } from '../materials/types.js';
import type { ApiRequestHooks } from './api-types.js';
import type { BookReviewerConnection } from './book-review-provider.js';
import type { LiteraryImageTransport } from './material-image-transport.js';
import type { ScopedOperation, ScopedOperationHooks, ScopedOperationImageInput } from './scoped-operation-provider.js';
import { PiScopedOperationProvider } from './pi-scoped-operation-provider.js';
import { CopilotScopedOperationProvider, type CopilotScopedOperationOptions } from './copilot-scoped-operation-provider.js';
import { createFrozenSourceImageInput } from './book-source-image-transport.js';
import { materialApplicationPlanPacketImage, validateMaterialApplicationPlanWire } from './material-application-plan-wire.js';
import { materialApplicationPlanSubmissionSchema, MATERIAL_APPLICATION_PLAN_INSTRUCTIONS, MATERIAL_APPLICATION_PLAN_V2_INSTRUCTIONS,
  MATERIAL_APPLICATION_PLAN_V3_INSTRUCTIONS } from './material-application-plan-schema.js';

export type MaterialApplicationPlanProviderHooks = ScopedOperationHooks<MaterialApplicationPlanWirePacket>;
/** The task host closes over the exact prior adopted history. This validation
 * checks content, while later durable admission still checks payment and rights. */
export type MaterialApplicationPlanSubmissionValidator = (scope: MaterialApplicationPlanScope, value: unknown) => unknown;
export interface MaterialApplicationPlanProviderImage {
  supportsVision: boolean;
  read(source: MaterialVersionRef): Uint8Array;
}
interface OperationOptions {
  scope: MaterialApplicationPlanScope;
  validateSubmission: MaterialApplicationPlanSubmissionValidator;
  image?: MaterialApplicationPlanProviderImage;
}
export interface PiMaterialApplicationPlanOptions extends OperationOptions {
  hooks: MaterialApplicationPlanProviderHooks; maxModelTurns?: number;
  connect(input: { hooks: ApiRequestHooks; materialApplicationPlan: MaterialApplicationPlanTransport;
    imageTransport?: LiteraryImageTransport }): BookReviewerConnection | Promise<BookReviewerConnection>;
}
export type CopilotMaterialApplicationPlanOptions = Omit<CopilotScopedOperationOptions<MaterialApplicationPlanScope, MaterialApplicationPlanSubmission, MaterialApplicationPlanWirePacket>,
  'operation' | 'transport' | 'initialImage'> & OperationOptions;

const changed = (): never => { throw new DomainError('MATERIAL_APPLICATION_PLAN_WORK_CHANGED', 'This session is bound to one exact application planning scope.'); };

export function materialApplicationPlanOperation(scope: MaterialApplicationPlanScope,
  validateSubmission: MaterialApplicationPlanSubmissionValidator): ScopedOperation<MaterialApplicationPlanScope, MaterialApplicationPlanSubmission, MaterialApplicationPlanWirePacket> {
  validateMaterialApplicationPlanScope(scope);
  const expected = structuredClone(scope), digest = hashNarrativeValue(expected);
  // Validates the explicit input version and any trusted image descriptor even
  // when no image is attached to this particular planning operation.
  materialApplicationPlanPacketImage(buildMaterialApplicationPlanPacket(expected));
  const schema = materialApplicationPlanSubmissionSchema(expected);
  const check = (supplied: MaterialApplicationPlanScope) => {
    validateMaterialApplicationPlanScope(supplied); if (hashNarrativeValue(supplied) !== digest) changed();
  };
  const version = (scope.input as { version?: string }).version;
  const instructions = version === 'material-application-plan-input-v3' ? MATERIAL_APPLICATION_PLAN_V3_INSTRUCTIONS
    : version === 'material-application-plan-input-v2' ? MATERIAL_APPLICATION_PLAN_V2_INSTRUCTIONS : MATERIAL_APPLICATION_PLAN_INSTRUCTIONS;
  return Object.freeze({ instructions, schema, toolName: 'submit_material_application_plan',
    toolMessages: { label: '提交材料应用规划步骤',
      description: 'Submit only the fixed application planning step. This tool does not activate a design or publish manuscript changes.',
      invalidSubmission: 'The planning action does not match this scope, action order or actual source reads. Correct the current submission without changing its scope.',
      acceptedSubmission: 'Planning proposal received for host admission. No official design, manuscript or review disposition has changed.' },
    packet(supplied: MaterialApplicationPlanScope) { check(supplied); return buildMaterialApplicationPlanPacket(expected); },
    validateWire: validateMaterialApplicationPlanWire,
    validateSubmission(value: unknown, supplied: MaterialApplicationPlanScope): MaterialApplicationPlanSubmission {
      check(supplied);
      if (!Value.Check(schema, value)) throw new DomainError('MATERIAL_APPLICATION_PLAN_INVALID', 'Planning output does not match the strict assigned tool schema.');
      const accepted = validateSubmission(structuredClone(expected), structuredClone(value));
      if (hashNarrativeValue(accepted) !== hashNarrativeValue(value)) changed();
      return structuredClone(accepted) as MaterialApplicationPlanSubmission;
    } });
}

function initialImage(scope: MaterialApplicationPlanScope, image: MaterialApplicationPlanProviderImage | undefined,
  native: boolean): ScopedOperationImageInput | undefined {
  const visual = materialApplicationPlanPacketImage(buildMaterialApplicationPlanPacket(scope));
  if (!visual) return undefined;
  if (!image?.supportsVision) throw new DomainError('MATERIAL_IMAGE_UNSUPPORTED', 'This model has no verified image-input capability.');
  if (native && (visual.view.width > 2000 || visual.view.height > 2000))
    throw new DomainError('MATERIAL_IMAGE_COPILOT_SIZE', 'The native runtime would resize this image; both edges must be at most 2000 pixels.');
  return createFrozenSourceImageInput(scope.id, scope.hash, visual, image.read(structuredClone(visual.source)));
}

export class PiMaterialApplicationPlanProvider extends PiScopedOperationProvider<MaterialApplicationPlanScope, MaterialApplicationPlanSubmission, MaterialApplicationPlanWirePacket> {
  constructor(options: PiMaterialApplicationPlanOptions) {
    const operation = materialApplicationPlanOperation(options.scope, options.validateSubmission);
    const image = initialImage(options.scope, options.image, false);
    super({ hooks: options.hooks, maxModelTurns: options.maxModelTurns, operation, initialImage: image,
      connect: ({ hooks, imageTransport, ...materialApplicationPlan }) => options.connect({ hooks, materialApplicationPlan,
        ...(imageTransport ? { imageTransport } : {}) }) });
  }
}

export class CopilotMaterialApplicationPlanProvider extends CopilotScopedOperationProvider<MaterialApplicationPlanScope, MaterialApplicationPlanSubmission, MaterialApplicationPlanWirePacket> {
  constructor(options: CopilotMaterialApplicationPlanOptions) {
    const operation = materialApplicationPlanOperation(options.scope, options.validateSubmission);
    const image = initialImage(options.scope, options.image, true);
    super({ ...options, operation, initialImage: image, transport: materialApplicationPlan => ({ materialApplicationPlan }) });
  }
}
