/** Shared transport names; schema construction stays in the host tool definitions. */
export const EXTENSION_TOOL_NAMES = ['read_skill', 'read_skill_resource', 'call_research', 'read_research_result'] as const;
export type ExtensionToolName = typeof EXTENSION_TOOL_NAMES[number];
