import type { DatabaseSync } from 'node:sqlite';
import { withBookReviewReplay } from '../book-closure/synthesis-persistence.js';
import { withCreationReplay } from '../creation/persistence.js';
import { withStructureRevisionReplay } from '../narrative/structure-revision-persistence.js';

/** Live operations and backup validation use the same synchronous transaction boundary. */
export function withHistoryReplay<T>(db: DatabaseSync, operation: () => T): T {
  return withStructureRevisionReplay(db, () =>
    withCreationReplay(db, () => withBookReviewReplay(db, operation)));
}
