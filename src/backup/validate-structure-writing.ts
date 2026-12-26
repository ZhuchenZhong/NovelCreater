import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { validateStructureWritingScopeBasis, resolveStructureWritingSource } from '../narrative/structure-writing-basis.js';
import type { StructureWritingHost } from '../narrative/structure-writing-types.js';

/** Portable replay has historical evidence, never local execution authority. */
export function createStructureWritingArchiveHost(db: DatabaseSync, projectId: string): StructureWritingHost {
  const unavailable = (): never => { throw new DomainError('INVALID_BACKUP', 'An archive cannot obtain live structure-writing authority.'); };
  return { now: unavailable, generation: unavailable, assertLease: unavailable,
    validate(scope, live) {
      if (live || scope.projectId !== projectId) unavailable();
      validateStructureWritingScopeBasis(db, scope);
    },
    source(scope, revisionId) {
      if (scope.projectId !== projectId) unavailable();
      return resolveStructureWritingSource(db, scope, revisionId);
    },
  };
}
