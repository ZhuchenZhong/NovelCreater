import type { CanonDelta, SourceSpan } from '../core/types.js';
import type { TemporalDelta, TemporalEffect, TemporalInterpretation, TemporalState, TemporalTarget } from '../temporal/types.js';

export interface NetworkTarget { id: string; version: number; hash: string }
export type NetworkReference = { kind: 'new'; key: string } | { kind: 'existing'; target: NetworkTarget };
export type NetworkSupport = { kind: 'existing'; target: TemporalTarget } | { kind: 'operation-result'; index: number };
export type EntityType = 'person' | 'item' | 'event' | 'place' | 'organization' | 'concept' | 'custom';
export type StorylineType = 'main' | 'subplot' | 'character-arc' | 'mystery' | 'custom';
export type NetworkActivity = 'seed' | 'mention' | 'advance' | 'payoff' | 'defer' | 'withdraw' | 'open-ended';

export interface NetworkEntity {
  kind: 'entity'; entityType: EntityType; name: string; aliases: string[]; description: string;
  identity: 'established' | 'unresolved'; customType?: string;
}
export interface NetworkStoryline<Reference = string> {
  kind: 'storyline'; storylineType: StorylineType; name: string; summary: string; participants: Reference[];
}
export interface NetworkRelation<Reference = string, Support = TemporalTarget> {
  kind: 'relation'; from: Reference; to: Reference; predicate: string; support: Support;
}
export interface NetworkProgress<Reference = string, Support = TemporalTarget> {
  kind: 'progress'; storyline: Reference; events: Reference[]; activity: NetworkActivity; summary: string;
  change?: string; reason?: string; revisitChapter?: number; support: Support;
}
export type NetworkContent = NetworkEntity | NetworkStoryline | NetworkRelation | NetworkProgress;
export type NetworkInputContent = NetworkEntity | NetworkStoryline<NetworkReference> |
  NetworkRelation<NetworkReference, NetworkSupport> | NetworkProgress<NetworkReference, NetworkSupport>;
export type NetworkOperation =
  { op: 'create'; key: string; content: NetworkInputContent; evidence: SourceSpan[] } |
  { op: 'amend'; target: NetworkTarget; content: NetworkInputContent; reason: string; evidence: SourceSpan[] } |
  { op: 'retract'; target: NetworkTarget; reason: string; evidence: SourceSpan[] };
export interface NetworkDelta { operations: NetworkOperation[] }
export interface StoryStateDelta { version: 3; state: CanonDelta | TemporalDelta; network: NetworkDelta }
export interface NetworkRecord extends NetworkTarget {
  candidateId: string; recordedChapter: number; operation: NetworkOperation['op']; status: 'active' | 'retracted';
  content: NetworkContent; evidence: SourceSpan[]; reason: string | null; previous: NetworkTarget | null;
}
/** Latest interpretation of each identity in exactly one accepted ancestry, including retractions. */
export interface NetworkState { records: NetworkRecord[] }
/** Only newly created interpretations, never a complete replacement snapshot. */
export interface NetworkEffect { records: NetworkRecord[] }
export interface NetworkTemporalContext {
  before: TemporalState; after: TemporalState; delta: CanonDelta | TemporalDelta; effect?: TemporalEffect;
}
export type DerivedNetworkSupport = { status: 'not-applicable' } |
  { status: 'missing'; target: TemporalTarget } |
  { status: 'current' | 'stale' | 'retracted'; target: TemporalTarget; interpretation: TemporalInterpretation };
