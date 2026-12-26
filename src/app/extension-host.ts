import { randomUUID } from 'node:crypto';
import type { NovelStoreApi } from '../core/store-api.js';
import { DomainError } from '../core/domain.js';
import type { LiteraryExtensionFactory } from '../agent/extension-tools.js';
import type { McpServerInstallation, McpToolDefinition, McpTransport, SkillInstallation } from '../extensions/types.js';
import { validateMcpTransport, validateMcpToolDefinition, validateMcpDisplayName, validateMcpServerConfiguration } from '../extensions/persistence.js';
import { ExtensionBroker, stableJson, normalizedMcpTool, credentialValues } from '../extensions/broker.js';
import { connectMcp, McpClientError, type McpSession } from '../extensions/mcp-client.js';
import { getBuiltinSkillPackages } from '../extensions/builtin-skills.js';
import { ExtensionSecretStore, validateExtensionSecrets, type ExtensionSecrets } from './extension-secrets.js';

export function publicSkill(item: SkillInstallation) {
  const { files: _files, ...version } = item.version; return { ...item, version };
}
export function publicMcp(item: McpServerInstallation) {
  const { credentialRef, ...version } = item.version; return { ...item, version, hasCredential: !!credentialRef };
}
export interface DiscoverMcpInput { id?: string; displayName: string; transport: McpTransport; secrets?: ExtensionSecrets; keepCredential?: boolean }
interface Discovery {
  id?: string; expectedVersionId?: string; discoveryId: string; displayName: string; transport: McpTransport;
  tools: McpToolDefinition[]; secrets: ExtensionSecrets; credentialRef?: string; createdAt: number;
}

/** Personal host composition. Discovery grants no tool execution permission. */
export class ExtensionHost {
  readonly #discoveries = new Map<string, Discovery>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #brokers = new Set<ExtensionBroker>();
  readonly #stop = new AbortController();
  #closed = false;
  #cleanupFailed = false;
  readonly factory: LiteraryExtensionFactory;
  constructor(readonly store: NovelStoreApi, readonly secrets: ExtensionSecretStore) {
    this.factory = lease => {
      this.#assertOpen();
      const snapshot = store.getJobExtensions(lease.projectId, lease.jobId);
      if (!snapshot.skills.length && !snapshot.servers.length) return undefined;
      const broker = new ExtensionBroker(store, lease, reference => secrets.get(reference), connectMcp, this.#stop.signal);
      this.#brokers.add(broker);
      return { catalog: scope => broker.catalog(scope), execute: (...args) => broker.execute(...args),
        drain: async () => { await broker.drain(); this.#brokers.delete(broker); } };
    };
  }
  initializeBuiltins(): void {
    const installed = new Set(this.store.listSkills().map(item => item.id));
    for (const item of getBuiltinSkillPackages()) if (!installed.has(item.id)) this.store.installSkill({ ...item, enabled: true });
  }
  catalog() { return { skills: this.store.listSkills().map(publicSkill), servers: this.store.listMcpServers().map(publicMcp) }; }
  #assertOpen(): void { if (this.#closed) throw new DomainError('APP_CLOSING', 'Extensions are closing.'); }
  #track<T>(promise: Promise<T>): Promise<T> {
    this.#pending.add(promise);
    void promise.then(() => this.#pending.delete(promise), failure => {
      if (failure instanceof McpClientError && failure.code === 'cleanup-unconfirmed') this.#cleanupFailed = true;
      this.#pending.delete(promise);
    });
    return promise;
  }
  discover(input: DiscoverMcpInput, caller: AbortSignal) { this.#assertOpen(); return this.#track(this.#discover(input, caller)); }
  async #discover(raw: DiscoverMcpInput, caller: AbortSignal) {
    const input = structuredClone(raw);
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['id', 'displayName', 'transport', 'secrets', 'keepCredential'].includes(key)) ||
        input.keepCredential !== undefined && typeof input.keepCredential !== 'boolean') throw new DomainError('INVALID_EXTENSION_INPUT', 'Invalid discovery input.');
    validateMcpDisplayName(input.displayName);
    validateMcpTransport(input.transport);
    const previous = input.id ? this.store.getMcpServer(input.id) : undefined;
    if (input.keepCredential && (!previous || input.secrets !== undefined || stableJson(previous.version.transport) !== stableJson(input.transport))) throw new DomainError('EXTENSION_CREDENTIAL_SCOPE', 'Re-enter credentials after changing a transport.');
    const signal = AbortSignal.any([caller, this.#stop.signal]);
    const secret = input.keepCredential && previous?.version.credentialRef ? await this.secrets.get(previous.version.credentialRef) : validateExtensionSecrets(input.secrets ?? {});
    if (input.transport.type === 'stdio' && Object.keys(secret.headers ?? {}).length || input.transport.type === 'http' && Object.keys(secret.env ?? {}).length) throw new DomainError('INVALID_EXTENSION_INPUT', 'Credential type does not match transport.');
    this.#assertOpen(); signal.throwIfAborted();
    for (const [id, record] of this.#discoveries) if (Date.now() - record.createdAt > 600_000) this.#discoveries.delete(id);
    if (this.#discoveries.size + this.#pending.size >= 12) throw new DomainError('EXTENSION_DISCOVERY_LIMIT', 'Too many pending discoveries.');
    let session: McpSession | undefined;
    const deadlineMs = Date.now() + 20_000;
    try {
      session = await connectMcp({ id: input.id ?? 'new-server', transport: input.transport, ...secret, allowedTools: [], limits: { timeoutMs: 20_000 } }, { signal, deadlineMs });
      const tools = (await session.discoverTools({ signal, deadlineMs })).map(normalizedMcpTool);
      tools.forEach(tool => validateMcpToolDefinition(tool));
      const serialized = JSON.stringify(tools);
      if (credentialValues(secret).some(value => serialized.includes(value) || serialized.includes(JSON.stringify(value).slice(1, -1)))) throw new DomainError('EXTENSION_CREDENTIAL_ECHO', 'Server returned credentials in metadata.');
      signal.throwIfAborted(); this.#assertOpen();
      const discovery: Discovery = { discoveryId: randomUUID(), displayName: input.displayName.trim(), transport: input.transport, tools,
        secrets: secret, createdAt: Date.now(), ...(previous ? { id: previous.id, expectedVersionId: previous.currentVersionId } : {}),
        ...(input.keepCredential && previous?.version.credentialRef ? { credentialRef: previous.version.credentialRef } : {}) };
      await session.close(); session = undefined;
      signal.throwIfAborted(); this.#assertOpen();
      this.#discoveries.set(discovery.discoveryId, discovery);
      return { discoveryId: discovery.discoveryId, displayName: discovery.displayName, transport: discovery.transport, hasCredential: !!discovery.credentialRef || Object.keys(secret.env ?? {}).length + Object.keys(secret.headers ?? {}).length > 0, tools };
    } finally { await session?.close(); }
  }
  install(discoveryId: string, toolNames: string[], enabled: boolean) { this.#assertOpen(); return this.#track(this.#install(discoveryId, toolNames, enabled)); }
  async #install(discoveryId: string, names: string[], enabled: boolean) {
    const discovery = this.#discoveries.get(discoveryId);
    if (!discovery || Date.now() - discovery.createdAt > 600_000) throw new DomainError('EXTENSION_DISCOVERY_EXPIRED', 'Repeat discovery before installing.');
    if (!Array.isArray(names) || names.length === 0 || new Set(names).size !== names.length || names.some(name => typeof name !== 'string' || !discovery.tools.some(tool => tool.name === name)) || typeof enabled !== 'boolean') throw new DomainError('INVALID_EXTENSION_INPUT', 'Select tools from this discovery.');
    const selected = new Set(names);
    const selectedTools = discovery.tools.filter(tool => selected.has(tool.name));
    const hasNewSecrets = Object.keys(discovery.secrets.env ?? {}).length + Object.keys(discovery.secrets.headers ?? {}).length > 0;
    // Secret IDs generated by this vault are UUIDs. Include the exact reference size in validation before encrypting.
    const validationReference = discovery.credentialRef ?? (hasNewSecrets ? '00000000-0000-0000-0000-000000000000' : undefined);
    validateMcpServerConfiguration({ displayName: discovery.displayName, transport: discovery.transport, tools: selectedTools,
      ...(validationReference ? { credentialRef: validationReference } : {}) });
    if (discovery.id && this.store.getMcpServer(discovery.id).currentVersionId !== discovery.expectedVersionId) throw new DomainError('EXTENSION_VERSION_CONFLICT', 'Reload the installation before saving.');
    this.#discoveries.delete(discoveryId);
    let reference = discovery.credentialRef;
    if (!reference && hasNewSecrets) reference = await this.secrets.put(discovery.secrets);
    this.#assertOpen();
    const installed = this.store.upsertMcpServer({ ...(discovery.id ? { id: discovery.id, expectedVersionId: discovery.expectedVersionId } : {}),
      displayName: discovery.displayName, transport: discovery.transport, tools: selectedTools, enabled,
      ...(reference ? { credentialRef: reference } : {}) });
    return publicMcp(installed);
  }
  async close(): Promise<void> {
    this.#closed = true; this.#stop.abort(); this.#discoveries.clear();
    while (this.#pending.size) await Promise.allSettled([...this.#pending]);
    const results = await Promise.allSettled([...this.#brokers].map(broker => broker.drain()));
    if (this.#cleanupFailed || results.some(result => result.status === 'rejected')) throw new DomainError('EXTENSION_DRAIN_FAILED', 'Tool cleanup or durable settlement could not be confirmed.');
    this.#brokers.clear();
  }
}
