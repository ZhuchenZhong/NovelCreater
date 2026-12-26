import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { DomainError, hashText } from '../core/domain.js';
import type { Lease, RevisionRunInput } from '../core/types.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import type { StructureRevisionRunInput, StructureSourceDescriptor, StructureWritingInput, StructureWritingScope } from '../narrative/structure-writing-types.js';

export function isStructureRevision(value: RevisionRunInput | undefined): value is StructureRevisionRunInput {
  return !!value && 'version' in value && value.version === 'structure-revision-run-v1';
}
export function validRevisionInput(value: RevisionRunInput, projectId: string, chapter: number): boolean {
  if (!isStructureRevision(value)) return value.original.projectId === projectId && value.original.chapter === chapter
    && value.targetChapter <= chapter && value.original.textHash === hashText(value.original.text);
  return value.targetChapter <= chapter && value.output.chapter === chapter && ['draft', 'reuse'].includes(value.output.seed)
    && typeof value.manifestRef?.preparationId === 'string' && typeof value.manifestRef.hash === 'string'
    && !('original' in value) && Array.isArray(value.output.sources);
}
export const STRUCTURE_REVISION_INSTRUCTIONS = 'revision.version为structure-revision-run-v1时没有original。output是本章结构映射，seed=draft必须重新起稿，不能按旧章号或拼接旧章冒充候选；seed=reuse仅由宿主验证唯一完整旧稿后起种。sources仅为作者编辑素材，可能包含旧后文，不是新前缀正史、人物知识或可引用状态证据。用read_structure_source逐页读取本章映射的每个范围；start/limit按Unicode码点，按nextStart续读，实际在下一模型轮收到后再提交。只有映射ID不代表已读，宿主准备期阅读不代表模型已读。范围外旧稿不可查询。新的事实与状态证据仍只来自当前候选和已审新前缀。';
export const structureSourceTool = {
  name: 'read_structure_source', label: '读取结构改稿素材',
  description: '按当前章固定来源映射读取旧稿编辑素材，每页最多4000 Unicode码点。不能作为新前缀正史或人物认知证据；start从映射start开始，按nextStart续读。',
  parameters: Type.Object({ revisionId: Type.String({ minLength: 1, maxLength: 256 }), start: Type.Integer({ minimum: 0 }), limit: Type.Integer({ minimum: 1, maximum: 4000 }) }, { additionalProperties: false }),
};
export interface LiteraryStructureAccess {
  provided(scopeId: string): StructureWritingScope;
  execute(scopeId: string, callId: string, args: unknown, signal: AbortSignal): Promise<{ text: string; isError?: boolean }>;
}
export function createLiteraryStructureAccess(store: NovelStoreApi, rawLease: Lease): LiteraryStructureAccess {
  const lease = structuredClone(rawLease);
  return {
    provided(scopeId) {
      const scope = store.getStructureWritingScope(lease.projectId, scopeId);
      if (scope.jobId !== lease.jobId) throw new DomainError('STRUCTURE_WRITING_OWNER', 'This source scope belongs to another writing job.');
      return scope;
    },
    async execute(scopeId, callId, args, signal) {
      signal.throwIfAborted();
      if (!Value.Check(structureSourceTool.parameters, args)) throw new DomainError('STRUCTURE_SOURCE_QUERY', 'Invalid old-source window.');
      try {
        const page = store.readStructureWritingSource(lease, scopeId, { ...args, callId });
        signal.throwIfAborted(); return { text: JSON.stringify(page) };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DomainError && ['STRUCTURE_SOURCE_QUERY', 'STRUCTURE_SOURCE_FORBIDDEN', 'STRUCTURE_WRITING_LIMIT'].includes(error.code))
          return { text: JSON.stringify({ error: error.code, coverage: 'incomplete' }), isError: true };
        throw error;
      }
    },
  };
}
export function bindStructureTools(access: LiteraryStructureAccess | undefined, descriptor: StructureSourceDescriptor | undefined, input: unknown) {
  if (!descriptor) return undefined;
  if (!access) throw new DomainError('STRUCTURE_WRITING_SCOPE_MISSING', 'Structural editing requires its host source capability.');
  const scope = access.provided(descriptor.id);
  if (scope.hash !== descriptor.hash || descriptor.version !== 'structure-source-scope-v1'
    || hashNarrativeValue(scope.input) !== hashNarrativeValue(input as StructureWritingInput))
    throw new DomainError('STRUCTURE_WRITING_CHANGED', 'The source scope does not match this operation.');
  return { execute: (callId: string, args: unknown, signal: AbortSignal) => access.execute(scope.id, callId, args, signal) };
}
