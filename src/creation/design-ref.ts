import { hash, id, integer, invalid, keys, record } from '../core/validation.js';
import type { CreationDesignRef, UpdatedCreationDesignRef } from './types.js';

/** Shape/identity validation only. Approval, exact candidate history and the
 * authority to activate or inherit a design belong to the storage resolver. */
export function validateCreationDesignRef(value: unknown, code = 'INVALID_CREATION_DESIGN_REF'): asserts value is CreationDesignRef {
  record(value, code, 'Creation design reference');
  if (Object.hasOwn(value, 'version')) {
    keys(value, ['version', 'taskId', 'hash', 'inputHash'], [], code, 'Updated creation design reference');
    if (value.version !== 'creation-updated-design-ref-v1') invalid(code, 'Unknown creation design reference version');
    id(value.taskId, code, 'Material update task ID');
  } else {
    keys(value, ['revision', 'hash', 'inputHash'], [], code, 'Creation design reference');
    integer(value.revision, 1, code, 'Creation design revision');
  }
  hash(value.hash, code, 'Creation design hash');
  hash(value.inputHash, code, 'Creation design input hash');
}

/** Use after validation, or on a host-owned typed reference. */
export function isUpdatedCreationDesignRef(value: CreationDesignRef): value is UpdatedCreationDesignRef {
  return 'version' in value && value.version === 'creation-updated-design-ref-v1';
}
