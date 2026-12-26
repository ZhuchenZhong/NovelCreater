import type { NovelStoreApi } from '../core/store-api.js';
import type { Lease } from '../core/types.js';
import { DomainError, hashText } from '../core/domain.js';
import type { ExtensionOperation, ExtensionToolName, ExtensionToolResult, LiteraryExtensionAccess } from '../agent/extension-tools.js';
import type { ExtensionSecrets } from '../app/extension-secrets.js';
import type { ExtensionCall, ExtensionErrorCode, JobExtensions, McpToolDefinition } from './types.js';
import { parseSkillPackage, normalizeSkillResourcePath } from './skills.js';
import { connectMcp, McpClientError, type McpDiscoveredTool, type McpSession } from './mcp-client.js';

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined).map(key => JSON.stringify(key) + ':' + stableJson((value as Record<string, unknown>)[key])).join(',') + '}';
  return JSON.stringify(value);
}
export function normalizedMcpTool(tool: McpDiscoveredTool | McpToolDefinition): McpToolDefinition {
  return { name: tool.name, description: tool.description ?? '', inputSchema: structuredClone(tool.inputSchema),
    ...(tool.outputSchema !== undefined ? { outputSchema: structuredClone(tool.outputSchema) } : {}),
    ...(tool.annotations ? { annotations: structuredClone(tool.annotations) } : {}) };
}
const error = (code: string): ExtensionToolResult => ({ text: JSON.stringify({ error: code, complete: false }), isError: true });
function pageText(text: string, offset: unknown, length: unknown) {
  const characters = [...text], start = offset === undefined ? 0 : Number(offset), size = length === undefined ? 12_000 : Number(length);
  if (!Number.isSafeInteger(start) || start < 0 || start > characters.length || !Number.isSafeInteger(size) || size < 1 || size > 12_000) throw new DomainError('INVALID_EXTENSION_INPUT', 'Invalid resource page.');
  const end = Math.min(characters.length, start + size);
  return { text: characters.slice(start, end).join(''), offset: start, nextOffset: end < characters.length ? end : null, totalChars: characters.length, complete: start === 0 && end === characters.length };
}
function safeMcpError(value: unknown): ExtensionErrorCode {
  if (!(value instanceof McpClientError)) return 'UNAVAILABLE';
  if (value.code === 'timeout') return 'TIMEOUT';
  if (value.code === 'cancelled') return 'CANCELLED';
  if (value.code === 'too-large') return 'OUTPUT_LIMIT';
  if (value.code === 'auth-required') return 'AUTH_REQUIRED';
  if (['invalid-arguments', 'invalid-result', 'invalid-schema', 'not-allowed', 'invalid-config'].includes(value.code)) return 'PROTOCOL_ERROR';
  return 'UNAVAILABLE';
}
export function credentialValues(secrets: ExtensionSecrets): string[] {
  const values = [...Object.values(secrets.env ?? {}), ...Object.values(secrets.headers ?? {})];
  for (const value of Object.values(secrets.headers ?? {})) {
    const match = /^(?:Bearer|Basic)\s+(.+)$/iu.exec(value); if (match) values.push(match[1]!);
  }
  return [...new Set(values.filter(Boolean))].sort((a, b) => b.length - a.length);
}
function redact(value: unknown, secrets: ExtensionSecrets): unknown {
  const values = credentialValues(secrets);
  const visit = (item: unknown): unknown => typeof item === 'string' ? values.reduce((text, secret) => text.split(secret).join('[credential redacted]'), item)
    : Array.isArray(item) ? item.map(visit) : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([key, nested]) => [String(visit(key)), visit(nested)])) : item;
  return visit(value);
}

/** One lease-bound host broker. Tools see metadata/text, never commands, auth or a store handle. */
export class ExtensionBroker implements LiteraryExtensionAccess {
  readonly #snapshot: JobExtensions;
  readonly #activeSkills = new Map<string, Set<string>>();
  readonly #pending = new Set<Promise<ExtensionToolResult>>();
  #drainFailed = false;
  constructor(readonly store: NovelStoreApi, readonly lease: Lease,
    readonly resolveSecrets: (reference: string) => Promise<ExtensionSecrets>,
    readonly connect: typeof connectMcp = connectMcp, readonly hostSignal?: AbortSignal) {
    this.#snapshot = store.getJobExtensions(lease.projectId, lease.jobId);
  }
  catalog(_operation: ExtensionOperation): unknown {
    return { snapshotId: this.#snapshot.id, hash: this.#snapshot.hash, limits: this.#snapshot.limits,
      skills: this.#snapshot.skills.flatMap(skill => {
        const parsed = parseSkillPackage(skill.files);
        return parsed.disableModelInvocation ? [] : [{ id: skill.skillId, name: skill.name, description: skill.description, versionId: skill.id, hash: skill.hash, scriptsExecutable: false }];
      }),
      researchTools: this.#snapshot.servers.flatMap(server => server.tools.map(tool => ({ serverId: server.serverId, serverName: server.displayName, versionId: server.id, ...normalizedMcpTool(tool) }))),
      recentResearch: this.store.listExtensionCallSummaries(this.lease.projectId, this.lease.jobId, { limit: 32 }).filter(call => call.kind === 'mcp' && call.artifactId && call.outcomeStatus === 'succeeded').slice(0, 8).map(call => ({ artifactId: call.artifactId, toolName: call.toolName, chapter: call.chapter, untrusted: true })),
    };
  }
  #assertScope(scope: ExtensionOperation): void {
    const job = this.store.getJob(this.lease.projectId, this.lease.jobId);
    if (job.status !== 'running' || job.startChapter + job.completedChapters !== scope.chapter || (scope.candidateId ?? null) !== job.candidateId) throw new DomainError('STALE_EXTENSION_CONTEXT', 'Extension context changed.');
  }
  #reply(call: ExtensionCall): ExtensionToolResult {
    if (call.status !== 'settled' || !call.outcome) return error('PREVIOUS_CALL_UNSETTLED');
    if (call.outcome.status !== 'succeeded' || call.outcome.errorCode) return call.outcome.text ? { text: call.outcome.text, isError: true } : error(call.outcome.errorCode ?? 'UNAVAILABLE');
    if (call.kind === 'mcp' && call.artifactId) return { text: JSON.stringify({ artifactId: call.artifactId, serverId: call.extensionId, toolName: call.toolName, untrusted: true, ...pageText(call.outcome.text, 0, 12_000) }) };
    return { text: call.outcome.text };
  }
  execute(scope: ExtensionOperation, callId: string, name: ExtensionToolName, args: Record<string, unknown>, signal: AbortSignal): Promise<ExtensionToolResult> {
    const pending = this.#execute(scope, callId, name, args, this.hostSignal ? AbortSignal.any([signal, this.hostSignal]) : signal);
    this.#pending.add(pending);
    void pending.then(() => this.#pending.delete(pending), () => this.#pending.delete(pending));
    return pending;
  }
  async drain(): Promise<void> {
    while (this.#pending.size) await Promise.allSettled([...this.#pending]);
    if (this.#drainFailed) throw new DomainError('EXTENSION_DRAIN_FAILED', 'Tool cleanup or durable settlement could not be confirmed.');
  }
  async #execute(scope: ExtensionOperation, callId: string, name: ExtensionToolName, args: Record<string, unknown>, signal: AbortSignal): Promise<ExtensionToolResult> {
    if (this.#drainFailed) throw new DomainError('EXTENSION_DRAIN_FAILED', 'A previous tool could not finish safely.');
    signal.throwIfAborted(); this.#assertScope(scope);
    if (name === 'read_research_result') {
      const artifact = this.store.readExtensionArtifact(this.lease.projectId, this.lease.jobId, String(args.artifactId), { offset: args.offset as number | undefined, limit: args.length as number | undefined });
      return { text: JSON.stringify({ ...artifact, complete: artifact.offset === 0 && artifact.nextOffset === null }) };
    }
    const skill = this.#snapshot.skills.find(item => item.skillId === args.skillId);
    const server = this.#snapshot.servers.find(item => item.serverId === args.serverId);
    let path = 'SKILL.md';
    if (name === 'read_skill_resource') {
      try { path = normalizeSkillResourcePath(String(args.path)); } catch { return error('INVALID_SKILL_PATH'); }
      if (!this.#activeSkills.get(scope.operationId)?.has(String(args.skillId))) return error('ACTIVATE_SKILL_FIRST');
    }
    if (name !== 'call_research' && (!skill || !Object.hasOwn(skill.files, path) || parseSkillPackage(skill.files).disableModelInvocation)) return error('SKILL_UNAVAILABLE');
    const tool = server?.tools.find(item => item.name === args.toolName);
    if (name === 'call_research' && (!server || !tool)) return error('TOOL_NOT_ALLOWED');
    // Imported snapshots retain their original identity for literary provenance.
    // Only a separately approved local binding may provide executable transport.
    const runtime = name === 'call_research' ? this.store.resolveJobMcpRuntime(this.lease, server!.serverId) : undefined;
    const admission = this.store.beginExtensionCall(this.lease, {
      operationId: hashText(`${scope.operationId}:${callId}`), operation: scope.operation,
      ...(scope.checkKind ? { checkKind: scope.checkKind } : {}),
      kind: name === 'call_research' ? 'mcp' : 'skill', extensionId: name === 'call_research' ? server!.serverId : skill!.skillId,
      toolName: name === 'call_research' ? tool!.name : path, args: structuredClone(args),
      contextHash: hashText(stableJson({ scope, snapshotHash: this.#snapshot.hash })),
      expectedChapter: scope.chapter, expectedCandidateId: scope.candidateId ?? null,
      ...(runtime?.bindingId ? { runtimeBindingId: runtime.bindingId } : {}),
    });
    if (!admission.execute) return this.#reply(admission.call);
    let session: McpSession | undefined, output = '', code: ExtensionErrorCode | null = null;
    try {
      if (name === 'read_skill') {
        const parsed = parseSkillPackage(skill!.files);
        output = JSON.stringify({ skillId: skill!.skillId, versionId: skill!.id, hash: skill!.hash, markdown: parsed.skillMarkdown, resources: parsed.resources, diagnostics: parsed.diagnostics, scriptsExecutable: false });
      } else if (name === 'read_skill_resource') output = JSON.stringify({ skillId: skill!.skillId, versionId: skill!.id, path, hash: hashText(skill!.files[path]!), ...pageText(skill!.files[path]!, args.offset, args.length), scriptsExecutable: false });
      else {
        const target = runtime!.server;
        const secrets = target.credentialRef ? await this.resolveSecrets(target.credentialRef) : {};
        signal.throwIfAborted();
        const deadlineMs = Date.now() + 20_000;
        session = await this.connect({ id: target.serverId, transport: target.transport, ...secrets, allowedTools: server!.tools.map(item => item.name), limits: { maxResultBytes: Math.max(1024, this.#snapshot.limits.maxResultBytes - 4096), maxArgumentBytes: 8192, timeoutMs: 20_000 } }, { signal, deadlineMs });
        const current = (await session.listTools({ signal, deadlineMs })).find(item => item.name === tool!.name);
        if (!current || stableJson(normalizedMcpTool(current)) !== stableJson(normalizedMcpTool(tool!))) code = 'SCHEMA_CHANGED';
        else {
          const result = await session.call(tool!.name, args.arguments as Record<string, unknown>, { signal, deadlineMs });
          if (result.isError) code = 'TOOL_ERROR';
          output = JSON.stringify({ serverId: server!.serverId, serverName: server!.displayName, serverVersionId: server!.id,
            ...(runtime?.bindingId ? { runtimeBindingId: runtime.bindingId, runtimeServerId: target.serverId, runtimeVersionId: target.id } : {}),
            toolName: tool!.name, retrievedAt: Date.now(), untrusted: true, result: redact(result, secrets) });
        }
      }
      signal.throwIfAborted(); this.#assertScope(scope);
      if (Buffer.byteLength(output, 'utf8') > this.#snapshot.limits.maxResultBytes) { code = 'OUTPUT_LIMIT'; output = ''; }
    } catch (failure) {
      if (failure instanceof McpClientError && String(failure.code) === 'cleanup-unconfirmed') this.#drainFailed = true;
      code = signal.aborted ? 'CANCELLED' : safeMcpError(failure); output = '';
    }
    finally { try { await session?.close(); } catch { this.#drainFailed = true; code = 'UNAVAILABLE'; output = ''; } }
    if (signal.aborted) { code = 'CANCELLED'; output = ''; }
    if (code && !output) output = JSON.stringify({ error: code, complete: false });
    if (Buffer.byteLength(output, 'utf8') > this.#snapshot.limits.maxResultBytes) { code = code ?? 'OUTPUT_LIMIT'; output = ''; }
    let settled: ExtensionCall;
    try {
      try { settled = this.store.finishExtensionCall(this.lease, admission.call.id, { status: code === 'CANCELLED' ? 'cancelled' : code ? 'failed' : 'succeeded', text: output, errorCode: code }); }
      catch (failure) {
        if (!(failure instanceof DomainError) || failure.code !== 'EXTENSION_RESULT_LIMIT') throw failure;
        code = signal.aborted ? 'CANCELLED' : 'OUTPUT_LIMIT';
        settled = this.store.finishExtensionCall(this.lease, admission.call.id, { status: code === 'CANCELLED' ? 'cancelled' : 'failed', text: '', errorCode: code });
      }
    } catch {
      this.#drainFailed = true;
      throw new DomainError('EXTENSION_DRAIN_FAILED', 'Tool outcome could not be recorded.');
    }
    // A model may correct an ordinary tool error, but uncertain cleanup/settlement
    // is a host failure: never let it continue to a terminal literary submission.
    if (this.#drainFailed) throw new DomainError('EXTENSION_DRAIN_FAILED', 'Tool cleanup could not be confirmed.');
    if (!code && name === 'read_skill') {
      const enabled = this.#activeSkills.get(scope.operationId) ?? new Set<string>(); enabled.add(skill!.skillId); this.#activeSkills.set(scope.operationId, enabled);
    }
    if (signal.aborted) signal.throwIfAborted();
    return this.#reply(settled);
  }
}
