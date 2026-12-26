import type { AcceptedExportSnapshot } from './types.js';
import type { ImageBinding } from '../images/types.js';
import type { CoverComposition } from '../images/cover-types.js';
/** One read transaction captures prose and exact adopted asset identities.
 * Pixels are loaded one at a time later, checked against these immutable hashes. */
export interface IllustratedExportSnapshot {
  manuscript: AcceptedExportSnapshot;
  illustrations: { binding: ImageBinding; view: { hash: string; bytes: number } }[];
  cover: CoverComposition | null;
}
