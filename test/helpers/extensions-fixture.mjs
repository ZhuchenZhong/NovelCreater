// Deterministic host material only; real Pi/Copilot loops still select and run tools.
export const extensionCalls = [
  { name: 'read_skill', args: { skillId: 'atmosphere' } },
  { name: 'read_skill_resource', args: { skillId: 'atmosphere', path: 'references/scene.md' } },
  { name: 'call_research', args: { serverId: 'references', toolName: 'search_notes', arguments: { query: '宋代驿站' } } },
  { name: 'read_research_result', args: { artifactId: 'research-one', offset: 0, length: 100 } },
];
export const material = name => `MATERIAL_${name}_CANARY`;
export function extensionFixture(reply) {
  const executed = [];
  return {
    executed,
    catalog: () => ({ skills: [{ id: 'atmosphere', name: '氛围方法', description: 'EXTENSION_CATALOG_CANARY' }], researchTools: [
      { serverId: 'references', name: 'search_notes', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    ] }),
    async execute(operation, callId, name, args, signal) {
      executed.push({ operation, callId, name, args, signal });
      return reply ? await reply(name, signal) : { text: JSON.stringify({ material: material(name), complete: true, untrusted: true }) };
    },
  };
}
