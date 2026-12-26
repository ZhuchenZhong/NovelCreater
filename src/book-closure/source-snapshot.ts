import type { DatabaseSync } from 'node:sqlite';
import type { Project } from '../core/types.js';
import type { ApprovedCreationDesign } from '../creation/types.js';
import type { NarrativePlan } from '../narrative/types.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { buildStoredClosureInventory } from './inventory-source.js';
import type { ClosureInventory } from './inventory-types.js';
import { captureBookReadingManifest } from './reading-source.js';
import type { BookReadingLimits, BookReadingManifest } from './reading-types.js';

export interface BookClosureSourceSnapshot {
  version: 'book-closure-sources-v1';
  projectId: string; canonRevision: number; policyHash: string;
  /** Execution authority is separate from content identity. Future scopes MUST bind both. */
  restorationGeneration: number;
  planRef: { id: string; revision: number; hash: string } | null;
  reading: BookReadingManifest;
  inventory: ClosureInventory;
  basisHash: string;
}

/** Host-only compiler in one caller-owned read transaction. No model call or completion flag is created. */
export function captureBookClosureSources(db: DatabaseSync, project: Project, design: ApprovedCreationDesign | null,
  plan: NarrativePlan | null, restorationGeneration: number, limits?: BookReadingLimits): BookClosureSourceSnapshot {
  const reading = captureBookReadingManifest(db, project, limits);
  const inventory = buildStoredClosureInventory(db, { projectId: project.id, title: project.title, genres: project.genres, brief: project.brief }, design);
  const planRef = plan ? { id: plan.id, revision: plan.revision, hash: hashNarrativeValue(plan) } : null;
  const basis = { version: 'book-closure-basis-v1', projectId: project.id, canonRevision: project.canonRevision, policyHash: project.policyHash,
    planRef, readingHash: reading.hash, inventoryHash: inventory.hash };
  return { version: 'book-closure-sources-v1', projectId: project.id, canonRevision: project.canonRevision, policyHash: project.policyHash,
    restorationGeneration, planRef, reading, inventory, basisHash: hashNarrativeValue(basis) };
}
