import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { TaskConnectionRecoveryEvidence } from '../billing/material-connection-recovery.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import type { ConnectionStore, PublicConnection } from './connection-store.js';
import { isChatGptConnection, type ChatGptConnectionStore, type PublicChatGptConnection } from './chatgpt-connections.js';
import { isCopilotConnection, type CopilotConnectionStore, type PublicCopilotConnection } from './copilot-connections.js';

type LocalConnection = ({ kind: 'api' } & PublicConnection) | PublicChatGptConnection | PublicCopilotConnection;
const fail = (code: string): never => { throw new DomainError(code, code); };
const kindOf = (id: string): 'api' | 'chatgpt' | 'copilot' | null => isChatGptConnection(id) ? 'chatgpt' : isCopilotConnection(id) ? 'copilot'
  : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id) ? 'api' : null;

/** Restore preferences under the task's fixed ID, never its budget or history.
 * Historical bills lack endpoint/account identity; the author selects the
 * future credential and explicitly acknowledges that limitation. */
export function taskConnectionRecovery<Expectation>(host: {
  store: Pick<NovelStoreApi, 'getProjectArchiveState'>; connections: ConnectionStore;
  chatgpt?: ChatGptConnectionStore; copilot?: CopilotConnectionStore;
  view(projectId: string, taskId: string): { active: boolean; terminal: boolean; expectation: Expectation; state?: string };
  evidence(projectId: string, taskId: string): TaskConnectionRecoveryEvidence;
  codes: { unsupported: string; ownerChanged: string; notRestorable: string; mismatch: string; versionExhausted: string };
  assertIdle(projectId: string): void;
}) {
  const connection = (id: string): LocalConnection => {
    const kind = kindOf(id);
    if (kind === 'api') return { ...host.connections.get(id), kind };
    if (kind === 'chatgpt' && host.chatgpt) return host.chatgpt.get(id);
    if (kind === 'copilot' && host.copilot) return host.copilot.get(id);
    return fail(host.codes.unsupported);
  };
  const versionOf = (source: LocalConnection) => source.kind === 'api' ? source.revision : source.updatedAt;
  const compatible = (source: LocalConnection, kind: ReturnType<typeof kindOf>, latest: TaskConnectionRecoveryEvidence['latest']) => {
    if (source.kind !== kind) return false;
    if (!latest) return true;
    const sourceName = source.kind === 'api' ? source.profile.preset === 'openrouter' ? 'openrouter' : 'custom-api' : source.kind;
    const protocol = source.kind === 'api' ? source.profile.protocol : source.kind === 'chatgpt' ? 'openai-responses' : 'copilot-sdk';
    return latest.source === sourceName && latest.modelId === source.profile.modelId && latest.protocol === protocol
      && latest.mode === (source.kind === 'api' ? 'api' : 'subscription');
  };
  const readState = (projectId: string, taskId: string) => {
    const view = host.view(projectId, taskId), evidence = host.evidence(projectId, taskId), kind = kindOf(evidence.targetConnectionId);
    let missing = true;
    if (kind) {
      try { connection(evidence.targetConnectionId); missing = false; }
      catch (error) { if (!(error instanceof Error && 'code' in error && ['CONNECTION_NOT_FOUND', host.codes.unsupported].includes(String(error.code)))) throw error; }
    }
    const reason = view.terminal ? 'terminal' : host.store.getProjectArchiveState(projectId).archived ? 'archived' : view.active ? 'running'
      : !kind || kind === 'chatgpt' && !host.chatgpt || kind === 'copilot' && !host.copilot ? 'unsupported' : !missing ? 'present' : null;
    const candidates: LocalConnection[] = [...host.connections.list().map(value => ({ ...value, kind: 'api' as const })),
      ...(host.chatgpt?.list() ?? []), ...(host.copilot?.list() ?? [])];
    return { view, response: { connectionId: evidence.targetConnectionId, kind, missing, reason, latest: evidence.latest,
      choices: candidates.filter(value => value.id !== evidence.targetConnectionId && compatible(value, kind, evidence.latest)).map(value => ({
        id: value.id, displayName: value.displayName, modelId: value.profile.modelId, version: versionOf(value),
        endpoint: value.kind === 'api' ? value.profile.baseUrl : null,
      })), identity: evidence.latest ? 'partial' as const : 'unknown' as const, expectation: view.expectation } };
  };
  const read = (projectId: string, taskId: string) => readState(projectId, taskId).response;
  const restore = async (projectId: string, taskId: string, input: {
    expected: Expectation; sourceConnectionId: string; sourceVersion: number; acknowledgeUnverifiedIdentity: true;
  }) => {
    if (input.acknowledgeUnverifiedIdentity !== true || typeof input.sourceConnectionId !== 'string'
      || !Number.isSafeInteger(input.sourceVersion) || input.sourceVersion <= 0) fail('INVALID_INPUT');
    const beforeState = readState(projectId, taskId), before = beforeState.response;
    const assertCurrent = () => {
      host.assertIdle(projectId);
      const current = readState(projectId, taskId);
      if (hash(current.response.expectation) !== hash(input.expected) || hash(current) !== hash(beforeState)) fail(host.codes.ownerChanged);
      if (current.response.reason) fail(host.codes.notRestorable);
    };
    assertCurrent();
    const source = connection(input.sourceConnectionId), version = versionOf(source);
    if (version !== input.sourceVersion) fail('CONNECTION_CONFLICT');
    if (!compatible(source, before.kind, before.latest)) fail(host.codes.mismatch);
    const largest = host.evidence(projectId, taskId).maxKnownRevision;
    const targetVersion = Math.max(Date.now(), version + 1, (largest ?? 0) + 1);
    if (!Number.isSafeInteger(targetVersion)) fail(host.codes.versionExhausted);
    const check = () => {
      assertCurrent();
      const latestVersion = host.evidence(projectId, taskId).maxKnownRevision;
      if (latestVersion !== null && targetVersion <= latestVersion) fail('CONNECTION_CONFLICT');
    };
    if (source.kind === 'api') await host.connections.restoreMissingFrom(source.id, before.connectionId, version, targetVersion, check);
    else if (source.kind === 'chatgpt') host.chatgpt!.restoreMissingFrom(source.id, before.connectionId, version, targetVersion, check);
    else host.copilot!.restoreMissingFrom(source.id, before.connectionId, version, targetVersion, check);
    return read(projectId, taskId);
  };
  return { read, restore };
}
