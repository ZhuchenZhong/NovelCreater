import type { CanonDelta, CanonEntry, SourceSpan } from '../core/types.js';
import type { StoryStateDelta } from '../network/types.js';

/** Coordinates are author-declared ordinals, never implicitly dates or wall-clock time. */
export interface TimeFrame { worldId: string; axisId: string; coordinateSystem: string }
interface LocatedTime { frame: TimeFrame; expression: string; evidence: SourceSpan[] }
export type TemporalExtent =
  | { kind: 'unannotated' }
  | { kind: 'unknown'; expression: string; evidence: SourceSpan[] }
  | { kind: 'uncertain'; frame?: TimeFrame; expression: string; evidence: SourceSpan[] }
  | (LocatedTime & { kind: 'point'; at: number })
  | (LocatedTime & { kind: 'interval'; from: number; until: number })
  /** Continuous support through an observed coordinate; no unsupported infinite future. */
  | (LocatedTime & { kind: 'ongoing'; from: number; through: number })
  | (LocatedTime & { kind: 'timeless' });
export interface TemporalContent {
  entry: CanonEntry;
  nature: 'state' | 'event' | 'intention' | 'rule';
  time: TemporalExtent;
  /** Subject matter time, distinct from when knowledge/belief/intent itself exists. */
  about?: TemporalExtent;
}
export interface TemporalTarget { assertionId: string; interpretationVersion: number; interpretationHash: string }
export type TemporalOperation =
  | { op: 'assert'; key: string; content: TemporalContent; activate: boolean; evidence: SourceSpan[] }
  | { op: 'amend'; target: TemporalTarget; content: TemporalContent; reason: string; evidence: SourceSpan[] }
  | { op: 'end'; target: TemporalTarget; until: number; reason: string; evidence: SourceSpan[] }
  | { op: 'retract'; target: TemporalTarget; reason: string; evidence: SourceSpan[] };
/** Sole proposal authority. Active CanonEntry edits are derived by the host. */
export interface TemporalDelta { version: 2; operations: TemporalOperation[] }
export type StateDelta = CanonDelta | TemporalDelta | StoryStateDelta;
export interface TemporalInterpretation extends TemporalTarget {
  candidateId: string;
  operation: TemporalOperation['op'];
  status: 'asserted' | 'retracted';
  content: TemporalContent;
  evidence: SourceSpan[];
  reason: string | null;
  previous: TemporalTarget | null;
}
export interface TemporalBinding { entryId: string; assertionId: string }
/** Latest interpretations and bindings along exactly one accepted ancestry. */
export interface TemporalState {
  assertions: TemporalInterpretation[];
  bindings: TemporalBinding[];
  /** Includes definitions used by past interpretations, even after correction/retraction. */
  axes: TimeFrame[];
}
export interface TemporalEffect {
  interpretations: TemporalInterpretation[];
  bindingChanges: { entryId: string; assertionId: string | null }[];
  axes: TimeFrame[];
  projection: CanonDelta;
}
export interface TemporalPoint { frame: TimeFrame; at: number }
export type TemporalRelation = 'match' | 'outside' | 'uncertain' | 'incomparable';
