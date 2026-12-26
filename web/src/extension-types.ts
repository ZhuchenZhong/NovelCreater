import type { ExtensionArtifactPage, ExtensionCallSummary, JobExtensions, McpServerInstallation, McpToolDefinition, McpTransport, ProjectExtensions, SkillInstallation } from '../../src/extensions/types';

export type SkillSummary = Omit<SkillInstallation, 'version'> & { version: Omit<SkillInstallation['version'], 'files'> };
export type ServerSummary = Omit<McpServerInstallation, 'version'> & { hasCredential?: boolean; version: Omit<McpServerInstallation['version'], 'credentialRef'> & { hasCredential?: boolean } };
export interface ExtensionCatalog { skills: SkillSummary[]; servers: ServerSummary[] }
export interface Discovery { discoveryId: string; displayName: string; transport: McpTransport; hasCredential: boolean; tools: McpToolDefinition[] }
export interface ProjectExtensionResponse { selection: ProjectExtensions | null; catalog: ExtensionCatalog }
export interface JobExtensionResponse {
  snapshot: (Omit<JobExtensions, 'skills' | 'servers'> & { skills: Array<Omit<SkillInstallation['version'], 'files'>>; servers: Array<Omit<McpServerInstallation['version'], 'transport' | 'credentialRef'>> }) | null;
  calls: ExtensionCallSummary[]; nextBefore: number | null;
}
export type { SkillInstallation, ProjectExtensions, McpTransport, ExtensionArtifactPage, ExtensionCallSummary };
export const versionLabel = (hash: string) => hash.slice(0, 10);
export const extensionError = (error: unknown): string => error instanceof Error ? error.message : '操作未完成，请重试。';
