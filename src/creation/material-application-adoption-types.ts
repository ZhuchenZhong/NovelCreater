import type { NovelJob } from '../core/types.js';
import type { MaterialApplicationExpectation, MaterialApplicationSourceBinding } from './material-application-types.js';
import type { CreationDesignRef, UpdatedCreationDesignRef } from './types.js';

export interface MaterialApplicationPlanRef { id: string; revision: number; hash: string }
/** An immutable adoption of an actually completed private planning checkpoint.
 * A writer binding grants that job access, not publication of its design. */
export interface MaterialApplicationAdoptionV1 {
  version: 'material-application-adoption-v1';
  projectId: string; applicationId: string; parentTaskId: string;
  applicationHash: string; evidenceHash: string; checkpointHash: string; workHash: string; draftHash: string;
  candidateRef: UpdatedCreationDesignRef; parentRef: CreationDesignRef;
  source: MaterialApplicationSourceBinding; initialPlan: MaterialApplicationPlanRef;
  writerJobId: string | null; createdAt: number; hash: string;
}
export interface MaterialApplicationStructureAdoption {
  preparationId: string; manifestHash: string; outputCount: number; finalChapterCount: number;
  execution: 'writer' | 'direct-publication';
}
/** Also retained across replacement restore: a missing application is history
 * loss, never permission to purchase a second handoff. */
export interface MaterialApplicationAdoptionV2 extends Omit<MaterialApplicationAdoptionV1, 'version'> {
  version: 'material-application-adoption-v2'; structure: MaterialApplicationStructureAdoption;
}
export type MaterialApplicationAdoption = MaterialApplicationAdoptionV1 | MaterialApplicationAdoptionV2;
/** Published in the same transaction as the official plan and, for a rewrite,
 * every accepted suffix chapter. Later chapters/updates do not rewrite it. */
export interface MaterialApplicationPublicationV1 {
  version: 'material-application-publication-v1';
  projectId: string; applicationId: string; adoptionHash: string;
  planRef: MaterialApplicationPlanRef; canonRevision: number; chapterCount: number;
  writerJobId: string | null; createdAt: number; hash: string;
}
export interface MaterialApplicationPublicationV2 extends Omit<MaterialApplicationPublicationV1, 'version'> {
  version: 'material-application-publication-v2'; structurePublication: { id: string; hash: string };
}
export type MaterialApplicationPublication = MaterialApplicationPublicationV1 | MaterialApplicationPublicationV2;
export interface MaterialApplicationAdoptionRecord {
  adoption: MaterialApplicationAdoption; publication: MaterialApplicationPublication | null;
}
export interface MaterialApplicationAdoptionStoreApi {
  applyMaterialApplication(projectId: string, applicationId: string, expected: MaterialApplicationExpectation): {
    adoption: MaterialApplicationAdoption; job: NovelJob | null;
  };
  getMaterialApplicationAdoption(projectId: string, applicationId: string): MaterialApplicationAdoptionRecord | null;
}
