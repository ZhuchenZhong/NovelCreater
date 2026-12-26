import type { Project } from '../core/types.js';
import type { MaterialVersionRef, MaterialPurpose, MaterialReadScope, MaterialTextEvidence, MaterialImageEvidence, MaterialImageReference } from '../materials/types.js';
import type { DocumentFormat, DocumentIssue } from '../materials/document-types.js';
import type { MaterialReadPlan, MaterialReadPlanWindow } from '../materials/read-plan.js';
import type { ImageFormat, ImageSourceGeometry, PreparedImageView, IMAGE_RECIPE } from '../materials/image-types.js';

export const CREATION_STAGES = ['direction', 'foundation', 'architecture', 'review'] as const;
export type CreationStage = typeof CREATION_STAGES[number];
export type CreationMaterialStage = Exclude<CreationStage, 'review'>;
export const CREATION_DIMENSIONS = ['experience', 'genre', 'reading', 'narration', 'voice', 'structure'] as const;
export type CreationDimension = typeof CREATION_DIMENSIONS[number];
export const CREATION_REVIEW_ASPECTS = ['intent', 'characters-world', 'whole-book', 'current-arc', 'voice'] as const;

/** V1 deliberately contains no attachments. A later source resolver needs a new input version. */
export interface CreationInputV1 {
  version: 'creation-input-v1';
  project: Pick<Project, 'id' | 'title' | 'genres' | 'brief'>;
  sources: [];
}
export interface CreationSourceSnapshot { source: MaterialVersionRef; purpose: MaterialPurpose; textHash: string; codePoints: number }
export interface CreationInputV2 { version: 'creation-input-v2'; project: CreationInputV1['project']; sources: CreationSourceSnapshot[] }
/** Pinned host disclosure. Accepting extracted text never grants image/OCR access. */
export interface CreationDocumentSnapshot {
  format: DocumentFormat; artifactHash: string; coverage: 'text-only'; issues: DocumentIssue[];
  acceptedTextOnly: { artifactHash: string };
}
export interface CreationSourceSnapshotV3 extends CreationSourceSnapshot { document?: CreationDocumentSnapshot; readPlan: MaterialReadPlan }
export interface CreationInputV3 { version: 'creation-input-v3'; project: CreationInputV1['project']; sources: CreationSourceSnapshotV3[] }
export interface CreationTextSourceV4 extends CreationSourceSnapshotV3 { kind: 'text' }
export interface CreationImageSourceV4 {
  kind: 'image'; source: MaterialVersionRef; purpose: MaterialPurpose; rawHash: string;
  image: { format: ImageFormat; artifactHash: string; recipe: typeof IMAGE_RECIPE; sourceGeometry: ImageSourceGeometry; view: PreparedImageView };
  reference: MaterialImageReference;
}
export interface CreationInputV4 { version: 'creation-input-v4'; project: CreationInputV1['project']; sources: (CreationTextSourceV4 | CreationImageSourceV4)[] }
export type CreationMaterialsInput = CreationInputV2 | CreationInputV3 | CreationInputV4;
export type CreationInputSnapshot = CreationInputV1 | CreationMaterialsInput;
export interface MaterialIntakeSpan extends CreationSourceSnapshot { document?: CreationDocumentSnapshot; start: number; end: number; plannedReads?: MaterialReadPlanWindow[] }
export interface MaterialTextIntakeWorkItem { id: string; kind?: never; spans: MaterialIntakeSpan[] }
export interface MaterialImageIntakeWorkItem { id: string; kind: 'image'; image: CreationImageSourceV4 }
export type MaterialIntakeWorkItem = MaterialTextIntakeWorkItem | MaterialImageIntakeWorkItem;
export interface MaterialIntakeRef { workItemId: string; hash: string }
export interface MaterialIntakeFact { key: string; text: string; authority: 'requirement' | 'suggestion' | 'reference' }
export interface MaterialIntakeConflict { key: string; description: string; hard: boolean; against?: MaterialIntakeRef[] }
export interface MaterialTextIntakeSubmission {
  kind?: never;
  workItemId: string; disposition: 'use' | 'ignore'; summary: string; reason: string;
  facts: MaterialIntakeFact[]; conflicts: MaterialIntakeConflict[];
  sourceUses: MaterialTextEvidence[];
}
export interface MaterialImageIntakeSubmission {
  kind: 'image'; workItemId: string; disposition: 'use' | 'ignore'; summary: string; reason: string;
  observations: { key: string; text: string; certainty: 'clear' | 'uncertain' }[];
  proposals: { key: string; text: string; basedOn: string[] }[];
  requirements: { key: string; text: string }[];
  uncertainties: { key: string; text: string }[];
  conflicts: MaterialIntakeConflict[]; sourceUses: MaterialImageEvidence[];
}
export type MaterialIntakeSubmission = MaterialTextIntakeSubmission | MaterialImageIntakeSubmission;
export interface MaterialIntakeResult { ref: MaterialIntakeRef; workItem: MaterialIntakeWorkItem; submission: MaterialIntakeSubmission }
export interface MaterialTextIntakeGuide { kind?: never; ref: MaterialIntakeRef; purposes: MaterialPurpose[]; summary: string; disposition: 'use' | 'ignore'; reason: string; facts: MaterialIntakeFact[] }
export interface MaterialImageIntakeGuide extends Omit<MaterialImageIntakeSubmission, 'workItemId' | 'sourceUses' | 'conflicts'> { ref: MaterialIntakeRef; purposes: MaterialPurpose[] }
export type MaterialIntakeGuide = MaterialTextIntakeGuide | MaterialImageIntakeGuide;
export interface MaterialConstraintConflict { id: string; intake: MaterialIntakeRef; description: string; resolution?: { decision: string; reason: string } }
export interface MaterialIntakeState { workItems: MaterialIntakeWorkItem[]; completed: MaterialIntakeRef[]; attempts: { workItemId: string; count: number }[]; conflicts: MaterialConstraintConflict[] }
export interface MaterialIntakeContext {
  project: Project; chapter: 1; canon: { revision: 0; entries: [] }; previousChapters: []; materialScope: MaterialReadScope;
  creation: { inputHash: string; revision: number; hash: string; input: Pick<CreationMaterialsInput,'version'|'sources'>; remaining: number; workItem: MaterialIntakeWorkItem; completed: MaterialIntakeGuide[]; conflicts: MaterialConstraintConflict[] };
}
export interface CreationSourceUse { intake: MaterialIntakeRef; path: string; rationale: string }
export interface CreationSourceConflict { key: string; description: string; intakes: MaterialIntakeRef[] }
export interface CreationMaterialRef { stage: CreationMaterialStage; hash: string }
export interface CreationOpenQuestion {
  key: string;
  question: string;
  blocking: boolean;
  /** A deferred question still has a condition for returning to it. */
  revisitWhen: string;
}
export interface CreationGuidance {
  dimension: CreationDimension;
  instruction: string;
  scope: 'book' | 'current-arc' | 'opening';
  /** A model attribution, never a grant of authority or verified quotation. */
  origin: 'user-request' | 'agent-choice' | 'method-reference';
  strength: 'required' | 'preference' | 'exploration';
}
export interface CreationDirection {
  alternatives: { key: string; concept: string; appeal: string; tradeoff: string }[];
  selectedKey: string;
  selectionReason: string;
  /** Public writing instructions only: no future truth, synopsis, or character secrets. */
  writerGuidance: CreationGuidance[];
  length: { unit: 'unicode-codepoints' | 'han-characters'; min: number; max: number };
  unresolved: CreationOpenQuestion[];
}
export interface CreationFoundation {
  /** Design keys do not create permanent canon/network identities; equal names are legal. */
  characters: { key: string; name: string; role: string; desire: string; tension: string; voice: string }[];
  relationships: { key: string; from: string; to: string; dynamic: string; pressure: string }[];
  world: { key: string; kind: 'place' | 'organization' | 'rule' | 'resource' | 'custom'; name: string; description: string; limits: string[]; storyUse: string }[];
  secrets: { key: string; truth: string; knowerKeys: string[]; revealCondition: string }[];
  samples: { key: string; purpose: string; text: string; characterKeys: string[] }[];
  unresolved: CreationOpenQuestion[];
}
export interface CreationArchitecture {
  book: { throughline: string; endingDirection: string; deliberatelyOpen: string[] };
  storylines: { key: string; title: string; kind: 'main' | 'subplot' | 'character-arc' | 'mystery' | 'custom'; question: string; characterKeys: string[]; trajectory: string; closure: string }[];
  /** Ordered conceptual phases, not a mandatory act count or chapter allocation. */
  phases: { key: string; title: string; purpose: string; entry: string; exit: string; storylineKeys: string[]; lengthHint: string }[];
  setups: { key: string; seed: string; payoffLineKey: string; neededBeforePhaseKey: string }[];
  currentArc: {
    phaseKey: string;
    entry: string;
    desiredChange: string;
    exit: string;
    beats: { key: string; intent: string; characterKeys: string[]; storylineKeys: string[] }[];
    reviewTriggers: string[];
  };
  unresolved: CreationOpenQuestion[];
}
/** A location within an immutable creative-material STRING, not accepted prose evidence. */
export interface CreationEvidence {
  material: CreationMaterialRef;
  /** RFC 6901 pointer rooted at the material's content. */
  path: string;
  start: number;
  end: number;
  quote: string;
}
export interface CreationReview {
  status: 'ready' | 'revise' | 'unavailable';
  materials: CreationMaterialRef[];
  checks: { aspect: typeof CREATION_REVIEW_ASPECTS[number]; assessment: 'adequate' | 'needs-revision' | 'uncertain' | 'not-applicable'; reason: string }[];
  issues: { id: string; severity: 'blocking' | 'suggestion'; message: string; impact: string; repair: string; evidence: CreationEvidence[] }[];
  summary: string;
}
export interface CreationContents {
  direction: CreationDirection;
  foundation: CreationFoundation;
  architecture: CreationArchitecture;
  review: CreationReview;
}
export type CreationSubmission = { [S in CreationStage]: { stage: S; content: CreationContents[S]; sourceUses?: CreationSourceUse[]; sourceConflicts?: CreationSourceConflict[] } }[CreationStage];
export type CreationMaterial = { [S in CreationMaterialStage]: {
  stage: S;
  inputHash: string;
  hash: string;
  basedOn: CreationMaterialRef[];
  content: CreationContents[S];
  sourceUses?: CreationSourceUse[];
  sourceConflicts?: CreationSourceConflict[];
} }[CreationMaterialStage];
/** Host-bound design content, independent of the initial chapter/canon state.
 * Source guides must come from verified intake records. This binding grants
 * neither source-read authority nor permission to adopt a design. */
export interface CreationDesignStageBinding {
  stage: CreationStage;
  cycle: number;
  inputHash: string;
  materials: CreationMaterial[];
  /** null retains the original material-free contract. An empty guides array
   * still uses the source-backed contract and is not equivalent to null. */
  sources: { guides: MaterialIntakeGuide[]; conflicts: MaterialConstraintConflict[] } | null;
}
export interface CreationContext {
  project: Project;
  chapter: 1;
  canon: { revision: 0; entries: [] };
  previousChapters: [];
  creation: {
    stage: CreationStage;
    /** Initial creation is cycle 1; host permits at most two revision cycles. */
    cycle: number;
    inputHash: string;
    materials: CreationMaterial[];
    previousReview?: CreationReview;
    /** Present for material-backed contracts; never reconstructed from latest heads. */
    input?: Pick<CreationMaterialsInput, 'version' | 'sources'>;
    intake?: MaterialIntakeGuide[];
    conflicts?: MaterialConstraintConflict[];
  };
}
/** Original creation-state identity. Its serialized shape remains unchanged. */
export interface LegacyCreationDesignRef { revision: number; hash: string; inputHash: string }
/** Identifies an independently reviewed update candidate. This reference alone
 * does not authorize activation or inheritance by an ordinary writing job. */
export interface UpdatedCreationDesignRef {
  version: 'creation-updated-design-ref-v1';
  taskId: string;
  hash: string;
  /** The complete material-update input root, not the effective source input. */
  inputHash: string;
}
export type CreationDesignRef = LegacyCreationDesignRef | UpdatedCreationDesignRef;
export type CreationRef = CreationDesignRef;
/** Host-owned lifecycle. Models submit content, never these fields. */
export interface CreationState {
  version: 'creation-state-v1' | 'creation-state-v2' | 'creation-state-v3';
  /** Explicit author restart, distinct from automatic review cycles. Initial round is 1. */
  round?: { id: string; number: number; startRevision: number };
  projectId: string;
  revision: number;
  hash: string;
  input: CreationInputSnapshot;
  inputHash: string;
  cycle: number;
  stage: CreationStage;
  status: 'pending' | 'ready' | 'blocked';
  attempts: { cycle: number; stage: CreationStage; count: number }[];
  blockReason?: 'revision-limit' | 'attempt-limit' | 'intake-attempt-limit';
  materials: CreationMaterial[];
  review?: CreationReview;
  intake?: MaterialIntakeState;
}
export interface JobCreation { mode: 'required' | 'legacy'; state?: CreationState; design?: CreationDesignRef }
export interface CreationRestartExpected { revision: number; hash: string; fence: number; generation: number }
export interface CreationRestartInput {
  requestId: string; expected: CreationRestartExpected;
  project: Omit<CreationInputV1['project'], 'id'>; sources: MaterialVersionRef[];
}
export interface CreationRestartView {
  allowed: boolean; reason: string | null; expected: CreationRestartExpected;
  input: CreationInputSnapshot; selectedSources: MaterialVersionRef[]; round: number;
}
export interface CreationRoundSummary {
  number: number; id: string | null; startRevision: number; endRevision: number;
  status: CreationState['status']; inputHash: string;
}
export interface ApprovedCreationDesign {
  ref: CreationDesignRef;
  input: CreationInputSnapshot;
  materials: CreationMaterial[];
  review: CreationReview;
}
export interface CreationWriterProjection {
  version: 'creation-writer-v1';
  inputHash: string;
  materials: CreationMaterialRef[];
  writerGuidance: CreationGuidance[];
}
export interface CreationAuthorProjection {
  version: 'creation-author-v1';
  inputHash: string;
  refs: CreationMaterialRef[];
  /** Derived guide; refs identify the full immutable sources, not hashes of this projection. */
  guide: {
    direction?: Pick<CreationDirection, 'selectionReason' | 'length' | 'unresolved'> & {
      selected: CreationDirection['alternatives'][number];
    };
    foundation?: Omit<CreationFoundation, 'samples'>;
    architecture?: CreationArchitecture;
  };
}
