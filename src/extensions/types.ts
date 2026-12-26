import type { CheckReport } from '../core/types.js';

/** These are host-managed literary extensions, never runtime shell/agent plugins. */
export type ExtensionOperation = 'design' | 'plan' | 'replan' | 'draft' | 'review' | 'revise';
export type ExtensionKind = 'skill' | 'mcp';
export type McpTransport =
  | { type: 'stdio'; command: string; args: string[]; cwd?: string }
  | { type: 'http'; url: string };
export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema: boolean | Record<string, unknown>;
  outputSchema?: boolean | Record<string, unknown>;
  /** Remote annotations are descriptive hints, never authorization. */
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}
export interface SkillVersion {
  id: string; skillId: string; name: string; description: string;
  files: Record<string, string>; hash: string; createdAt: number;
}
export interface SkillInstallation {
  id: string; enabled: boolean; currentVersionId: string; version: SkillVersion;
  createdAt: number; updatedAt: number;
}
export interface InstallSkillInput { id?: string; files: Record<string, string>; enabled?: boolean; expectedVersionId?: string }
export interface McpServerVersion {
  id: string; serverId: string; displayName: string; transport: McpTransport;
  /** Opaque host-vault reference only. No tokens, environment values or HTTP headers. */
  credentialRef?: string;
  tools: McpToolDefinition[]; hash: string; createdAt: number;
}
export interface McpServerInstallation {
  id: string; enabled: boolean; currentVersionId: string; version: McpServerVersion;
  createdAt: number; updatedAt: number;
}
export interface UpsertMcpServerInput {
  id?: string; displayName: string; transport: McpTransport; credentialRef?: string;
  /** Discovered tools explicitly allowed by the user, including pinned schemas. */
  tools: McpToolDefinition[]; enabled?: boolean;
  expectedVersionId?: string;
}
export interface ExtensionLimits {
  maxCalls: number; maxResultBytes: number; maxTotalResultBytes: number;
}
export const DEFAULT_EXTENSION_LIMITS: Readonly<ExtensionLimits> = Object.freeze({
  maxCalls: 10000, maxResultBytes: 65_536, maxTotalResultBytes: 67_108_864,
});
export interface ProjectExtensions {
  skillIds: string[]; serverIds: string[]; limits?: ExtensionLimits;
}
export interface JobExtensions {
  id: string; projectId: string; jobId: string; hash: string; createdAt: number;
  skills: SkillVersion[]; servers: McpServerVersion[]; limits: ExtensionLimits;
}
export interface ExtensionCallInput {
  /** Unique host invocation identity. Reuse never authorizes another external execution. */
  operationId: string;
  operation: ExtensionOperation; checkKind?: CheckReport['kind'];
  kind: ExtensionKind; extensionId: string;
  /** MCP remote tool name, or pinned relative skill file path. */
  toolName: string;
  args: Record<string, unknown>;
  /** Hash of the bounded operation context, including selected candidate/plan basis. */
  contextHash: string;
  expectedChapter: number; expectedCandidateId: string | null;
  /** Host-approved runtime binding for an imported task; absent for ordinary jobs. */
  runtimeBindingId?: string;
}
export type ExtensionErrorCode = 'TOOL_ERROR' | 'TIMEOUT' | 'CANCELLED' | 'PROTOCOL_ERROR' |
  'UNAVAILABLE' | 'OUTPUT_LIMIT' | 'SCHEMA_CHANGED' | 'BUDGET_EXCEEDED' | 'AUTH_REQUIRED';
export interface ExtensionCallOutcome {
  status: 'succeeded' | 'failed' | 'cancelled';
  /** Sanitized, bounded model-visible material; never raw transport errors or credentials. */
  text: string;
  errorCode: ExtensionErrorCode | null;
}
export interface ExtensionCall extends ExtensionCallInput {
  id: string; projectId: string; jobId: string; snapshotId: string; snapshotHash: string;
  versionId: string; phase: 'draft' | 'check' | 'revise'; chapter: number;
  candidateId: string | null; baseCanonRevision: number;
  status: 'pending' | 'settled'; outcome: ExtensionCallOutcome | null;
  artifactId: string | null; createdAt: number; finishedAt: number | null;
}
export interface ExtensionCallAdmission {
  call: ExtensionCall;
  /** false for an existing invocation: inspect/reuse its settled result, never execute again. */
  execute: boolean;
}
export interface ExtensionCallSummary {
  /** Exclusive cursor for the next, older page. */
  sequence: number;
  id: string; operation: ExtensionOperation; kind: ExtensionKind; extensionId: string; toolName: string;
  chapter: number; status: 'pending' | 'settled'; outcomeStatus: ExtensionCallOutcome['status'] | null;
  errorCode: ExtensionErrorCode | null; artifactId: string | null; createdAt: number;
}
export interface ExtensionArtifactPage {
  id: string; callId: string; untrusted: true; hash: string;
  text: string; offset: number; nextOffset: number | null; totalChars: number;
}
