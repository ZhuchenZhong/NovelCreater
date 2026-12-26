import { DomainError } from '../core/domain.js';
import { isStoryStateDelta } from '../network/domain.js';
import type { NetworkRecord, NetworkReference, NetworkTarget } from '../network/types.js';
import { isTemporalDelta } from '../temporal/domain.js';
import type { StateDelta, TemporalInterpretation, TemporalTarget } from '../temporal/types.js';

/** A guessed ID, endpoint, cursor or omission hint never proves an object was provided. */
export function validateNetworkReadAuthority(delta: StateDelta, records: NetworkRecord[], assertions: TemporalInterpretation[]): void {
  if (!isStoryStateDelta(delta)) return;
  const denied = (): never => { throw new DomainError('CANON_NETWORK_NOT_PROVIDED', 'The proposed story network refers to a version that was not provided in this read scope.'); };
  const target = (value: NetworkTarget): NetworkRecord => records.find(item => item.id === value.id && item.version === value.version && item.hash === value.hash) ?? denied();
  const reference = (value: NetworkReference) => { if (value.kind === 'existing') target(value.target); };
  const support = (value: TemporalTarget): TemporalInterpretation => assertions.find(item => item.assertionId === value.assertionId &&
    item.interpretationVersion === value.interpretationVersion && item.interpretationHash === value.interpretationHash) ?? denied();
  const temporal = isTemporalDelta(delta.state) ? delta.state : undefined;
  for (const operation of temporal?.operations ?? []) if (operation.op !== 'assert') support(operation.target);
  for (const operation of delta.network.operations) {
    if (operation.op !== 'create') target(operation.target);
    if (operation.op === 'retract') continue;
    const content = operation.content;
    if (content.kind === 'entity') continue;
    if (content.kind === 'storyline') { content.participants.forEach(reference); continue; }
    if (content.kind === 'relation') { reference(content.from); reference(content.to); }
    else { reference(content.storyline); content.events.forEach(reference); }
    let entry;
    if (content.support.kind === 'existing') entry = support(content.support.target).content.entry;
    else {
      const supported = temporal?.operations[content.support.index];
      if (supported) entry = 'content' in supported ? supported.content.entry : support(supported.target).content.entry;
    }
    // Same-delta entity keys are resolved by the domain gate; permanent holders need a read.
    if (entry && ['knowledge', 'belief'].includes(entry.layer) && !entry.holder?.startsWith('@network:')) {
      if (!records.some(item => item.id === entry.holder && item.content.kind === 'entity')) denied();
    }
  }
}
