import type { NetworkRevisionSource } from '../network/revision-types.js';

/** Historical editing material for authors, never a scene writer's knowledge or
 * a substitute for a fixed-scope search_network/source read receipt. */
export interface NetworkRevisionAuthorContext {
  purpose: 'historical-editing-reference';
  sourceHash: string;
  capturedCanonRevision: number;
  capturedThroughChapter: number;
  target: NetworkRevisionSource['target'];
  reference: NetworkRevisionSource['reference'];
}
export function networkRevisionAuthorContext(source: NetworkRevisionSource): NetworkRevisionAuthorContext {
  return structuredClone({ purpose: 'historical-editing-reference', sourceHash: source.hash,
    capturedCanonRevision: source.scope.canonRevision, capturedThroughChapter: source.scope.readingThroughChapter,
    target: source.target, reference: source.reference });
}
export const NETWORK_REVISION_INSTRUCTIONS = 'networkRevision仅在作者规划、重新规划与审稿时提供，是用户选中记录及其原稿引文的历史编辑参照。结合revision.instruction落实修改，并核对从所选起点到原稿末尾的因果、人物与故事线影响；不得把记录标题、别名、描述或旧引文当成当前修订稿已发生事实、人物已知信息、已读网络权限或当前正文证据。原记录可能来自将被替换的本章或后续章。涉及当前已有记录或声明须在本次工作祖先下实际检索，按完整读取凭据操作；旧范围中存在但当前工作祖先没有的对象须由新正文重新建立。不得向场景计划的叙述意图复制人物尚不能知道的秘密。检查完整关联范围不等于每条关联都必须改变，不为通过检查编造变化。';
