import { BOOK_REPAIR_PLANNING_INSTRUCTIONS, bookRepairPlanningSubmissionSchema,
  validateBookRepairPlanningInput, validateBookRepairPlanningSubmission } from '../book-closure/repair-planning-domain.js';
import type { BookRepairPlanningInput, BookRepairPlanningSubmission } from '../book-closure/repair-planning-types.js';
import { defineBookReviewOperation } from './book-review-operation.js';
import { BOOK_STRUCTURE_REPAIR_PLANNING_INSTRUCTIONS, bookStructureRepairPlanningSubmissionSchema } from './book-structure-repair-planning-schema.js';
import { DomainError } from '../core/domain.js';

function assertVersion(input: BookRepairPlanningInput, version: BookRepairPlanningInput['scope']['version']): void {
  validateBookRepairPlanningInput(input);
  if (input.scope.version !== version) throw new DomainError('BOOK_REPAIR_PLANNING_SCOPE_CHANGED',
    'The trusted repair planning operation does not accept this scope version.');
}

export const bookRepairPlanningOperation = defineBookReviewOperation<BookRepairPlanningInput, BookRepairPlanningSubmission>({
  stage: 'synthesis', instructions: BOOK_REPAIR_PLANNING_INSTRUCTIONS, schema: bookRepairPlanningSubmissionSchema,
  buildPacket(input) {
    assertVersion(input, 'book-repair-planning-scope-v1');
    return { version: 'book-review-wire-v2', taskId: input.scope.taskId, basisHash: input.scope.basisHash,
      stage: 'synthesis', scopeId: input.scopeId, scopeHash: input.scopeHash, text: JSON.stringify(input) };
  },
  validateSubmission(value, input) {
    assertVersion(input, 'book-repair-planning-scope-v1');
    return validateBookRepairPlanningSubmission(value, input);
  },
});
const structureOperation=defineBookReviewOperation<BookRepairPlanningInput,BookRepairPlanningSubmission>({
  stage:'synthesis',instructions:BOOK_STRUCTURE_REPAIR_PLANNING_INSTRUCTIONS,schema:bookStructureRepairPlanningSubmissionSchema,
  buildPacket(input){assertVersion(input,'book-repair-planning-scope-v2');return {version:'book-review-wire-v2',taskId:input.scope.taskId,basisHash:input.scope.basisHash,stage:'synthesis',scopeId:input.scopeId,scopeHash:input.scopeHash,text:JSON.stringify(input)};},
  validateSubmission(value,input){assertVersion(input,'book-repair-planning-scope-v2');return validateBookRepairPlanningSubmission(value,input);},
});
export function bookRepairPlanningOperationFor(input:BookRepairPlanningInput){return input.scope.version==='book-repair-planning-scope-v2'?structureOperation:bookRepairPlanningOperation;}
