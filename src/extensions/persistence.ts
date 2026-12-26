import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { DomainError, hashText } from '../core/domain.js';
import type { Lease, NovelJob, Project } from '../core/types.js';
import { parseSkillPackage } from './skills.js';
import { DEFAULT_EXTENSION_LIMITS } from './types.js';
import type { ExtensionArtifactPage, ExtensionCall, ExtensionCallAdmission, ExtensionCallInput, ExtensionCallOutcome, ExtensionCallSummary, ExtensionKind,
  ExtensionLimits, InstallSkillInput, JobExtensions, McpServerInstallation, McpServerVersion, McpToolDefinition, McpTransport, ProjectExtensions,
  SkillInstallation, SkillVersion, UpsertMcpServerInput } from './types.js';

export const EXTENSIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS extension_skills (
 id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), current_version_id TEXT,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS extension_skill_versions (
 id TEXT PRIMARY KEY, skill_id TEXT NOT NULL REFERENCES extension_skills(id), hash TEXT NOT NULL,
 payload TEXT NOT NULL, UNIQUE(skill_id,hash)
) STRICT;
CREATE TABLE IF NOT EXISTS extension_servers (
 id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), current_version_id TEXT,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS extension_server_versions (
 id TEXT PRIMARY KEY, server_id TEXT NOT NULL REFERENCES extension_servers(id), hash TEXT NOT NULL,
 payload TEXT NOT NULL, UNIQUE(server_id,hash)
) STRICT;
CREATE TABLE IF NOT EXISTS project_extensions (
 project_id TEXT PRIMARY KEY REFERENCES projects(id), payload TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS job_extensions (
 id TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, job_id TEXT PRIMARY KEY, hash TEXT NOT NULL,
 payload TEXT NOT NULL, created_at INTEGER NOT NULL,
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS extension_calls (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL,
 operation_id TEXT NOT NULL, owner_token TEXT NOT NULL, owner_fence INTEGER NOT NULL,
 payload TEXT NOT NULL, outcome TEXT, artifact_id TEXT UNIQUE, result_bytes INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL, finished_at INTEGER,
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id), UNIQUE(job_id,operation_id)
) STRICT;
CREATE INDEX IF NOT EXISTS extension_calls_by_job ON extension_calls(project_id,job_id,created_at);
`;

interface Host {
  now(): number;
  assertLease(lease: Lease): NovelJob;
  project(id: string): Project;
  job(projectId: string, jobId: string): NovelJob;
  event(projectId: string, jobId: string, type: string, data: Record<string, unknown>): void;
  resolveMcpRuntime(lease: Lease, serverId: string): import('../backup/types.js').JobMcpRuntime;
}
type Row = Record<string, string | number | bigint | Uint8Array | null>;
interface SnapshotRefs { skillVersionIds: string[]; serverVersionIds: string[]; limits: ExtensionLimits }
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
function fail(code: string, message: string): never { throw new DomainError(code, message); }
function record(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('INVALID_EXTENSION', 'An extension value must be a plain object.');
}
function fields(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  record(value);
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => ![...required, ...optional].includes(key))) fail('INVALID_EXTENSION', 'Missing or unsupported extension fields.');
}
function text(value: unknown, max: number, empty = false): asserts value is string {
  if (typeof value !== 'string' || (!empty && !value.trim()) || /[\u0000\ud800-\udfff]/u.test(value) || Buffer.byteLength(value) > max) fail('INVALID_EXTENSION', 'Extension text is invalid or exceeds its limit.');
}
function identifier(value: unknown): asserts value is string {
  text(value, 200);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)) fail('INVALID_EXTENSION', 'Extension identifiers must be opaque safe identifiers.');
}
function integer(value: unknown, min: number, max: number): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) fail('INVALID_EXTENSION', 'Extension count is outside its allowed range.');
}
/** Deterministic JSON only: rejects functions, undefined, non-finite numbers, cycles and exotic objects. */
function normalized(value: unknown, depth = 0, seen = new Set<object>()): unknown {
  if (depth > 32) fail('INVALID_EXTENSION', 'Extension JSON is too deeply nested.');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') { text(value, 262144, true); return value; }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!value || typeof value !== 'object' || seen.has(value)) fail('INVALID_EXTENSION', 'Extension data must be finite JSON.');
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => normalized(item, depth + 1, seen));
    record(value);
    return Object.fromEntries(Object.keys(value).sort().map(key => { text(key, 1024, true); return [key, normalized(value[key], depth + 1, seen)]; }));
  } finally { seen.delete(value); }
}
function json(value: unknown, max = 262144): string {
  const encoded = JSON.stringify(normalized(value));
  if (Buffer.byteLength(encoded) > max) fail('INVALID_EXTENSION', 'Extension JSON exceeds its size limit.');
  return encoded;
}
function limits(input: unknown): ExtensionLimits {
  fields(input, ['maxCalls', 'maxResultBytes', 'maxTotalResultBytes']);
  integer(input.maxCalls, 1, 100000); integer(input.maxResultBytes, 1, 65536); integer(input.maxTotalResultBytes, input.maxResultBytes, 268435456);
  return { maxCalls: input.maxCalls, maxResultBytes: input.maxResultBytes, maxTotalResultBytes: input.maxTotalResultBytes };
}
function ids(value: unknown, max: number): string[] {
  if (!Array.isArray(value) || value.length > max || new Set(value).size !== value.length) fail('INVALID_EXTENSION', 'Select distinct extensions within the project limit.');
  value.forEach(identifier); return [...value].sort();
}
export function validateMcpTransport(transport: unknown): asserts transport is McpTransport {
  record(transport);
  if (transport.type === 'stdio') {
    fields(transport, ['type', 'command', 'args'], ['cwd']); text(transport.command, 2048);
    if (!Array.isArray(transport.args) || transport.args.length > 64) fail('INVALID_EXTENSION', 'Invalid MCP command arguments.');
    transport.args.forEach(arg => text(arg, 4096, true));
    if (transport.cwd !== undefined) text(transport.cwd, 2048);
  } else if (transport.type === 'http') {
    fields(transport, ['type', 'url']); text(transport.url, 4096);
    let url: URL;
    try { url = new URL(transport.url); } catch { fail('INVALID_EXTENSION', 'MCP requires an absolute HTTP endpoint.'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) fail('INVALID_EXTENSION', 'MCP endpoints cannot contain inline credentials, query values or fragments.');
  } else fail('INVALID_EXTENSION', 'MCP transport must be stdio or HTTP.');
}
export function validateMcpToolDefinition(tool: unknown): asserts tool is McpToolDefinition {
  fields(tool, ['name', 'inputSchema'], ['description', 'outputSchema', 'annotations']);
  text(tool.name, 200);
  if (!/^[A-Za-z0-9_.-]+$/u.test(tool.name)) fail('INVALID_EXTENSION', 'MCP tool names must be safe names.');
  if (tool.description !== undefined) text(tool.description, 8192, true);
  if (typeof tool.inputSchema !== 'boolean') record(tool.inputSchema);
  json(tool.inputSchema, 65536);
  if (tool.outputSchema !== undefined) { if (typeof tool.outputSchema !== 'boolean') record(tool.outputSchema); json(tool.outputSchema, 65536); }
  if (tool.annotations !== undefined) {
    fields(tool.annotations, [], ['title', 'readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']);
    for (const [key, value] of Object.entries(tool.annotations)) {
      if (key === 'title') text(value, 1024, true);
      else if (typeof value !== 'boolean') fail('INVALID_EXTENSION', 'MCP annotations must be boolean hints.');
    }
  }
}
export function validateMcpDisplayName(value: unknown): asserts value is string {
  text(value, 200);
  if (/[\u0000-\u001f\u007f]/u.test(value)) fail('INVALID_EXTENSION', 'MCP display names cannot contain control characters.');
}
function validateServer(input: UpsertMcpServerInput): Omit<McpServerVersion, 'id' | 'serverId' | 'hash' | 'createdAt'> {
  fields(input, ['displayName', 'transport', 'tools'], ['id', 'credentialRef', 'enabled', 'expectedVersionId']);
  validateMcpDisplayName(input.displayName);
  const transport = input.transport;
  validateMcpTransport(transport);
  if (input.credentialRef !== undefined) identifier(input.credentialRef);
  if (!Array.isArray(input.tools) || input.tools.length > 64) fail('INVALID_EXTENSION', 'Approve at most 64 MCP tools.');
  const names = new Set<string>();
  for (const tool of input.tools) {
    validateMcpToolDefinition(tool);
    if (names.has(tool.name)) fail('INVALID_EXTENSION', 'MCP tool names must be distinct safe names.');
    names.add(tool.name);
  }
  const result = { displayName: input.displayName, transport, ...(input.credentialRef === undefined ? {} : { credentialRef: input.credentialRef }), tools: [...input.tools].sort((a, b) => a.name.localeCompare(b.name)) };
  return parse(json(result));
}
/** Validate the entire selected configuration before protecting new credentials. The final write validates again. */
export function validateMcpServerConfiguration(input: UpsertMcpServerInput): void { validateServer(input); }
function normalizeInput(value: ExtensionCallInput): ExtensionCallInput {
  fields(value, ['operationId', 'operation', 'kind', 'extensionId', 'toolName', 'args', 'contextHash', 'expectedChapter', 'expectedCandidateId'], ['checkKind', 'runtimeBindingId']);
  if (value.runtimeBindingId !== undefined) { identifier(value.runtimeBindingId); if (value.kind !== 'mcp') fail('INVALID_EXTENSION', 'Only MCP calls can bind a runtime.'); }
  identifier(value.operationId); identifier(value.extensionId); text(value.toolName, 240);
  if (!['design', 'plan', 'replan', 'draft', 'review', 'revise'].includes(value.operation) || !['skill', 'mcp'].includes(value.kind)) fail('INVALID_EXTENSION', 'Unknown extension operation.');
  if (value.operation === 'review' ? !['continuity', 'state', 'style'].includes(value.checkKind ?? '') : value.checkKind !== undefined) fail('INVALID_EXTENSION', 'Only review calls must identify a review kind.');
  integer(value.expectedChapter, 1, Number.MAX_SAFE_INTEGER);
  if (value.expectedCandidateId !== null) identifier(value.expectedCandidateId);
  if (!/^[a-f0-9]{64}$/u.test(value.contextHash)) fail('INVALID_EXTENSION', 'A bounded operation context hash is required.');
  record(value.args); json(value.args, 32768);
  return parse(json(value, 40000));
}
function normalizeOutcome(value: ExtensionCallOutcome, maxBytes: number): ExtensionCallOutcome {
  fields(value, ['status', 'text', 'errorCode']);
  text(value.text, maxBytes, true);
  const codes = ['TOOL_ERROR', 'TIMEOUT', 'CANCELLED', 'PROTOCOL_ERROR', 'UNAVAILABLE', 'OUTPUT_LIMIT', 'SCHEMA_CHANGED', 'BUDGET_EXCEEDED', 'AUTH_REQUIRED'];
  if (!['succeeded', 'failed', 'cancelled'].includes(value.status) || (value.status === 'succeeded' ? value.errorCode !== null : !codes.includes(value.errorCode ?? '')) || (value.status === 'cancelled' && value.errorCode !== 'CANCELLED')) fail('INVALID_EXTENSION', 'Use a sanitized extension outcome code.');
  return { status: value.status, text: value.text, errorCode: value.errorCode };
}

/** Called only inside NovelStore transactions. No network, processes or credential access. */
export class ExtensionPersistence {
  constructor(private readonly db: DatabaseSync, private readonly host: Host) {}

  migrateLegacy(): void {
    for (const row of this.db.prepare('SELECT id,project_id FROM jobs WHERE id NOT IN (SELECT job_id FROM job_extensions)').all()) this.capture(String(row.project_id), String(row.id), true);
  }
  installSkill(input: InstallSkillInput): SkillInstallation {
    fields(input, ['files'], ['id', 'enabled', 'expectedVersionId']);
    if (input.id !== undefined) identifier(input.id);
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') fail('INVALID_EXTENSION', 'Enabled must be boolean.');
    const parsed = parseSkillPackage(input.files), id = input.id ?? randomUUID(), now = this.host.now();
    const existing = this.db.prepare('SELECT * FROM extension_skills WHERE id=?').get(id);
    this.checkVersion(existing, input.expectedVersionId);
    if (!existing) this.db.prepare('INSERT INTO extension_skills VALUES (?,?,NULL,?,?)').run(id, input.enabled === false ? 0 : 1, now, now);
    const old = this.db.prepare('SELECT id FROM extension_skill_versions WHERE skill_id=? AND hash=?').get(id, parsed.hash);
    const versionId = old ? String(old.id) : randomUUID();
    if (!old) {
      const version: SkillVersion = { id: versionId, skillId: id, name: parsed.name, description: parsed.description, files: parsed.files, hash: parsed.hash, createdAt: now };
      this.db.prepare('INSERT INTO extension_skill_versions VALUES (?,?,?,?)').run(versionId, id, version.hash, JSON.stringify(version));
    }
    this.db.prepare('UPDATE extension_skills SET current_version_id=?,enabled=?,updated_at=? WHERE id=?').run(versionId, input.enabled === undefined ? (existing?.enabled ?? 1) : Number(input.enabled), now, id);
    return this.getSkill(id);
  }
  private skillVersion(id: string): SkillVersion {
    const row = this.db.prepare('SELECT payload FROM extension_skill_versions WHERE id=?').get(id);
    if (!row) fail('EXTENSION_NOT_FOUND', 'The pinned skill version is missing.');
    return parse(row.payload);
  }
  getSkill(id: string): SkillInstallation {
    const row = this.db.prepare('SELECT * FROM extension_skills WHERE id=?').get(id);
    if (!row) fail('EXTENSION_NOT_FOUND', 'The skill is not installed.');
    return { id: String(row.id), enabled: !!row.enabled, currentVersionId: String(row.current_version_id), version: this.skillVersion(String(row.current_version_id)), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
  }
  listSkills(): SkillInstallation[] { return this.db.prepare('SELECT id FROM extension_skills ORDER BY created_at,id').all().map(row => this.getSkill(String(row.id))); }
  upsertMcpServer(input: UpsertMcpServerInput): McpServerInstallation {
    const clean = validateServer(input);
    if (input.id !== undefined) identifier(input.id);
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') fail('INVALID_EXTENSION', 'Enabled must be boolean.');
    const id = input.id ?? randomUUID(), now = this.host.now(), hash = hashText(json(clean));
    const existing = this.db.prepare('SELECT * FROM extension_servers WHERE id=?').get(id);
    this.checkVersion(existing, input.expectedVersionId);
    if (!existing) this.db.prepare('INSERT INTO extension_servers VALUES (?,?,NULL,?,?)').run(id, input.enabled === false ? 0 : 1, now, now);
    const old = this.db.prepare('SELECT id FROM extension_server_versions WHERE server_id=? AND hash=?').get(id, hash);
    const versionId = old ? String(old.id) : randomUUID();
    if (!old) {
      const version: McpServerVersion = { ...clean, id: versionId, serverId: id, hash, createdAt: now };
      this.db.prepare('INSERT INTO extension_server_versions VALUES (?,?,?,?)').run(versionId, id, hash, json(version, 270000));
    }
    this.db.prepare('UPDATE extension_servers SET current_version_id=?,enabled=?,updated_at=? WHERE id=?').run(versionId, input.enabled === undefined ? (existing?.enabled ?? 1) : Number(input.enabled), now, id);
    return this.getMcpServer(id);
  }
  private checkVersion(existing: Row | undefined, expectedVersionId: string | undefined): void {
    if (expectedVersionId !== undefined) identifier(expectedVersionId);
    if (existing ? expectedVersionId !== existing.current_version_id : expectedVersionId !== undefined) fail('EXTENSION_VERSION_CONFLICT', 'Reload the installed extension before replacing its version.');
  }
  private serverVersion(id: string): McpServerVersion {
    const row = this.db.prepare('SELECT payload FROM extension_server_versions WHERE id=?').get(id);
    if (!row) fail('EXTENSION_NOT_FOUND', 'The pinned MCP server version is missing.');
    return parse(row.payload);
  }
  getMcpServer(id: string): McpServerInstallation {
    const row = this.db.prepare('SELECT * FROM extension_servers WHERE id=?').get(id);
    if (!row) fail('EXTENSION_NOT_FOUND', 'The MCP server is not configured.');
    return { id: String(row.id), enabled: !!row.enabled, currentVersionId: String(row.current_version_id), version: this.serverVersion(String(row.current_version_id)), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
  }
  listMcpServers(): McpServerInstallation[] { return this.db.prepare('SELECT id FROM extension_servers ORDER BY created_at,id').all().map(row => this.getMcpServer(String(row.id))); }
  setExtensionEnabled(kind: ExtensionKind, id: string, enabled: boolean): void {
    if (!['skill', 'mcp'].includes(kind) || typeof enabled !== 'boolean') fail('INVALID_EXTENSION', 'Choose an extension and enabled state.');
    if (kind === 'skill') this.getSkill(id); else this.getMcpServer(id);
    const table = kind === 'skill' ? 'extension_skills' : 'extension_servers';
    this.db.prepare(`UPDATE ${table} SET enabled=?,updated_at=? WHERE id=?`).run(Number(enabled), this.host.now(), id);
  }
  setProjectExtensions(projectId: string, input: ProjectExtensions | null): void {
    this.host.project(projectId);
    if (input === null) { this.db.prepare('DELETE FROM project_extensions WHERE project_id=?').run(projectId); return; }
    fields(input, ['skillIds', 'serverIds'], ['limits']);
    const value: ProjectExtensions = { skillIds: ids(input.skillIds, 32), serverIds: ids(input.serverIds, 16), ...(input.limits === undefined ? {} : { limits: limits(input.limits) }) };
    const skills = value.skillIds.map(id => this.getSkill(id)); value.serverIds.forEach(id => this.getMcpServer(id));
    this.distinctNames(skills.map(skill => skill.version));
    this.db.prepare('INSERT INTO project_extensions VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET payload=excluded.payload').run(projectId, json(value));
  }
  getProjectExtensions(projectId: string): ProjectExtensions | null {
    this.host.project(projectId);
    const row = this.db.prepare('SELECT payload FROM project_extensions WHERE project_id=?').get(projectId);
    return row ? parse(row.payload) : null;
  }
  private distinctNames(skills: SkillVersion[]): void {
    if (new Set(skills.map(skill => skill.name)).size !== skills.length) fail('DUPLICATE_SKILL_NAME', 'Choose at most one installed package with each skill name.');
  }
  capture(projectId: string, jobId: string, legacy = false): JobExtensions {
    const selected = legacy ? { skillIds: [], serverIds: [] } : this.getProjectExtensions(projectId);
    const skills = (selected ? selected.skillIds.map(id => this.getSkill(id)) : this.listSkills()).filter(item => item.enabled).map(item => item.version);
    const servers = (selected ? selected.serverIds.map(id => this.getMcpServer(id)) : this.listMcpServers()).filter(item => item.enabled).map(item => item.version);
    if (skills.length > 32 || servers.length > 16) fail('INVALID_EXTENSION', 'Project extension defaults exceed the selection limit.');
    this.distinctNames(skills);
    const refs: SnapshotRefs = { skillVersionIds: skills.map(item => item.id).sort(), serverVersionIds: servers.map(item => item.id).sort(), limits: selected?.limits ?? { ...DEFAULT_EXTENSION_LIMITS } };
    const id = randomUUID(), hash = hashText(json(refs)), createdAt = this.host.now();
    this.db.prepare('INSERT INTO job_extensions VALUES (?,?,?,?,?,?)').run(id, projectId, jobId, hash, json(refs), createdAt);
    return this.getJobExtensions(projectId, jobId);
  }
  getJobExtensions(projectId: string, jobId: string): JobExtensions {
    const archived = this.db.prepare('SELECT payload FROM backup_job_extensions WHERE project_id=? AND job_id=?').get(projectId, jobId);
    if (archived) return parse(archived.payload);
    const row = this.db.prepare('SELECT * FROM job_extensions WHERE project_id=? AND job_id=?').get(projectId, jobId);
    if (!row) fail('JOB_NOT_FOUND', 'The job has no extension snapshot in this project.');
    const refs = parse<SnapshotRefs>(row.payload);
    return { id: String(row.id), projectId, jobId, hash: String(row.hash), createdAt: Number(row.created_at), limits: refs.limits,
      skills: refs.skillVersionIds.map(id => this.skillVersion(id)), servers: refs.serverVersionIds.map(id => this.serverVersion(id)) };
  }
  private call(row: Row): ExtensionCall {
    return { ...parse<Omit<ExtensionCall, 'status' | 'outcome' | 'artifactId' | 'finishedAt'>>(row.payload), status: row.outcome === null ? 'pending' : 'settled',
      outcome: row.outcome === null ? null : parse(row.outcome), artifactId: row.artifact_id === null ? null : String(row.artifact_id), finishedAt: row.finished_at === null ? null : Number(row.finished_at) };
  }
  beginExtensionCall(lease: Lease, input: ExtensionCallInput): ExtensionCallAdmission {
    const clean = normalizeInput(input), job = this.host.assertLease(lease), pin = this.getJobExtensions(job.projectId, job.id);
    const chapter = job.startChapter + job.completedChapters;
    if (clean.expectedChapter !== chapter || clean.expectedCandidateId !== job.candidateId) fail('EXTENSION_SCOPE_CHANGED', 'The chapter or candidate changed before the tool call.');
    const phase = clean.operation === 'review' ? 'check' : clean.operation === 'revise' ? 'revise' : 'draft';
    if (job.phase !== phase) fail('INVALID_PHASE', 'This extension call does not belong to the current literary operation.');
    let versionId: string;
    if (clean.kind === 'skill') {
      const skill = pin.skills.find(item => item.skillId === clean.extensionId);
      if (!skill || !Object.hasOwn(skill.files, clean.toolName)) fail('EXTENSION_NOT_ALLOWED', 'The skill file is not pinned to this job.');
      versionId = skill.id;
    } else {
      const server = pin.servers.find(item => item.serverId === clean.extensionId);
      if (!server || !server.tools.some(tool => tool.name === clean.toolName)) fail('EXTENSION_NOT_ALLOWED', 'The MCP tool is not pinned and approved for this job.');
      const runtime = this.host.resolveMcpRuntime(lease, server.serverId);
      if (runtime.bindingId !== clean.runtimeBindingId) fail('RESTORATION_REQUIRED', 'Use the current explicitly approved runtime binding.');
      versionId = server.id;
    }
    const existing = this.db.prepare('SELECT * FROM extension_calls WHERE job_id=? AND operation_id=?').get(job.id, clean.operationId);
    if (existing) {
      const previous = this.call(existing);
      if (existing.owner_token !== lease.token || Number(existing.owner_fence) !== lease.fence) fail('EXTENSION_CALL_OWNER', 'An earlier worker owns this invocation.');
      const previousInput = Object.fromEntries(Object.keys(clean).map(key => [key, previous[key as keyof ExtensionCallInput]]));
      if (json(previousInput) !== json(clean) || previous.versionId !== versionId) fail('EXTENSION_CALL_CONFLICT', 'The invocation identity is already bound to different input.');
      return { call: previous, execute: false };
    }
    const used = this.db.prepare(`SELECT COUNT(*) AS count,COALESCE(SUM(result_bytes),0) AS bytes,
      COALESCE(SUM(outcome IS NULL),0) AS pending FROM extension_calls WHERE job_id=?`).get(job.id)!;
    if (Number(used.count) >= pin.limits.maxCalls) fail('EXTENSION_CALL_LIMIT', 'The task reached its pinned tool-call limit.');
    // Pending calls reserve their largest permitted result before any external invocation.
    // Their durable rows retain this reservation after reopen, fencing or cancellation;
    // settlement replaces it with actual bytes and releases only the unused portion.
    if (Number(used.bytes) + (Number(used.pending) + 1) * pin.limits.maxResultBytes > pin.limits.maxTotalResultBytes)
      fail('EXTENSION_RESULT_LIMIT', 'The task cannot reserve another tool result within its pinned material limit.');
    const call: ExtensionCall = { ...clean, id: randomUUID(), projectId: job.projectId, jobId: job.id, snapshotId: pin.id, snapshotHash: pin.hash, versionId,
      phase, chapter, candidateId: job.candidateId, baseCanonRevision: job.revision?.workingCanonRevision ?? this.host.project(job.projectId).canonRevision,
      status: 'pending', outcome: null, artifactId: null, createdAt: this.host.now(), finishedAt: null };
    this.db.prepare('INSERT INTO extension_calls(id,project_id,job_id,operation_id,owner_token,owner_fence,payload,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(call.id, job.projectId, job.id, clean.operationId, lease.token, lease.fence, json(call, 45000), call.createdAt);
    this.host.event(job.projectId, job.id, 'extension.started', { callId: call.id, operation: clean.operation, kind: clean.kind, extensionId: clean.extensionId, toolName: clean.toolName });
    return { call, execute: true };
  }
  finishExtensionCall(lease: Lease, callId: string, outcome: ExtensionCallOutcome): ExtensionCall {
    const row = this.db.prepare('SELECT * FROM extension_calls WHERE id=? AND project_id=? AND job_id=?').get(callId, lease.projectId, lease.jobId);
    if (!row || row.owner_token !== lease.token || Number(row.owner_fence) !== lease.fence) fail('EXTENSION_CALL_OWNER', 'Only the original invocation owner may settle it.');
    const pin = this.getJobExtensions(lease.projectId, lease.jobId), clean = normalizeOutcome(outcome, pin.limits.maxResultBytes);
    const encoded = json(clean, 400000);
    if (row.outcome !== null) {
      if (String(row.outcome) !== encoded) fail('EXTENSION_CALL_CONFLICT', 'The settled invocation has a different outcome.');
      return this.call(row);
    }
    const bytes = Buffer.byteLength(clean.text), used = this.db.prepare('SELECT COALESCE(SUM(result_bytes),0) AS bytes FROM extension_calls WHERE job_id=?').get(lease.jobId)!;
    if (Number(used.bytes) + bytes > pin.limits.maxTotalResultBytes) fail('EXTENSION_RESULT_LIMIT', 'The task reached its pinned material limit.');
    const artifactId = clean.status === 'succeeded' ? `research-${randomUUID()}` : null, finishedAt = this.host.now();
    this.db.prepare('UPDATE extension_calls SET outcome=?,artifact_id=?,result_bytes=?,finished_at=? WHERE id=?').run(encoded, artifactId, bytes, finishedAt, callId);
    this.host.event(lease.projectId, lease.jobId, 'extension.finished', { callId, status: clean.status, errorCode: clean.errorCode, artifactId, resultBytes: bytes });
    return this.call(this.db.prepare('SELECT * FROM extension_calls WHERE id=?').get(callId)!);
  }
  listExtensionCalls(projectId: string, jobId: string, options: { offset?: number; limit?: number } = {}): ExtensionCall[] {
    this.host.job(projectId, jobId); fields(options, [], ['offset', 'limit']);
    const offset = options.offset ?? 0, limit = options.limit ?? 100; integer(offset, 0, Number.MAX_SAFE_INTEGER); integer(limit, 1, 500);
    return this.db.prepare('SELECT * FROM extension_calls WHERE project_id=? AND job_id=? ORDER BY rowid LIMIT ? OFFSET ?').all(projectId, jobId, limit, offset).map(row => this.call(row));
  }
  listExtensionCallSummaries(projectId: string, jobId: string, options: { before?: number; limit?: number } = {}): ExtensionCallSummary[] {
    this.host.job(projectId, jobId); fields(options, [], ['before', 'limit']);
    const before = options.before ?? Number.MAX_SAFE_INTEGER, limit = options.limit ?? 50;
    integer(before, 1, Number.MAX_SAFE_INTEGER); integer(limit, 1, 200);
    const rows = this.db.prepare(`SELECT rowid AS sequence,id,created_at,artifact_id,
      json_extract(payload,'$.operation') AS operation,json_extract(payload,'$.kind') AS kind,
      json_extract(payload,'$.extensionId') AS extension_id,json_extract(payload,'$.toolName') AS tool_name,
      json_extract(payload,'$.chapter') AS chapter,json_extract(outcome,'$.status') AS outcome_status,
      json_extract(outcome,'$.errorCode') AS error_code
      FROM extension_calls WHERE project_id=? AND job_id=? AND rowid<? ORDER BY rowid DESC LIMIT ?`).all(projectId, jobId, before, limit);
    return rows.map(row => ({ sequence: Number(row.sequence), id: String(row.id), operation: row.operation as ExtensionCallSummary['operation'],
      kind: row.kind as ExtensionKind, extensionId: String(row.extension_id), toolName: String(row.tool_name), chapter: Number(row.chapter),
      status: row.outcome_status === null ? 'pending' : 'settled', outcomeStatus: row.outcome_status as ExtensionCallSummary['outcomeStatus'],
      errorCode: row.error_code as ExtensionCallSummary['errorCode'], artifactId: row.artifact_id === null ? null : String(row.artifact_id), createdAt: Number(row.created_at) }));
  }
  readExtensionArtifact(projectId: string, jobId: string, artifactId: string, options: { offset?: number; limit?: number } = {}): ExtensionArtifactPage {
    fields(options, [], ['offset', 'limit']); const offset = options.offset ?? 0, limit = options.limit ?? 8000;
    integer(offset, 0, Number.MAX_SAFE_INTEGER); integer(limit, 1, 16000);
    const row = this.db.prepare('SELECT * FROM extension_calls WHERE project_id=? AND job_id=? AND artifact_id=?').get(projectId, jobId, artifactId);
    if (!row) fail('EXTENSION_ARTIFACT_NOT_FOUND', 'This research artifact does not belong to the task.');
    const outcome = parse<ExtensionCallOutcome>(row.outcome), chars = Array.from(outcome.text);
    if (offset > chars.length) fail('INVALID_EXTENSION', 'Artifact offset exceeds the material length.');
    const end = Math.min(chars.length, offset + limit);
    return { id: artifactId, callId: String(row.id), untrusted: true, hash: hashText(outcome.text), text: chars.slice(offset, end).join(''), offset,
      nextOffset: end < chars.length ? end : null, totalChars: chars.length };
  }
}
