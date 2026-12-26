import './document-material.css';
import type { DocumentIssueCode, DocumentSegment } from '../../src/materials/document-types';
import type { MaterialDocumentSummary, MaterialVersion } from '../../src/materials/types';

const issues: Record<DocumentIssueCode, string> = {
  'layout-not-preserved': '原排版未保留', 'reading-order-unverified': '文字阅读顺序未经核实',
  'images-not-read': '图片未读取', 'vector-graphics-not-read': '图形未读取', 'annotations-not-read': '批注未读取',
  'forms-not-read': '表单未读取', 'notes-not-read': '脚注或尾注未读取', 'headers-footers-not-read': '页眉页脚未读取',
  'line-breaks-omitted': '部分换行被省略', 'checkboxes-not-read': '复选框未读取', 'tables-linearized': '表格已转换为连续文字',
  'fields-not-read': '域内容未完整读取', 'revisions-current-view': '仅按当前修订视图提取', 'unrecognized-content': '存在未识别内容',
  'external-resources-not-read': '外部资源未读取', 'embedded-files-not-read': '嵌入文件未读取',
  'parser-warning': '解析过程有警告', 'text-mapping-uncertain': '部分文字映射未经核实', 'empty-segments': '存在未提取出文字的页或段落',
};

export function DocumentNotice({ document, segments }: { document: MaterialDocumentSummary; segments?: DocumentSegment[] }) {
  return <aside className="document-notice" aria-label="文档提取范围"><strong>仅使用提取文字</strong><p>图片等非文字内容没有作为创作依据；提取完成不代表已完整理解文档。</p>
    {document.issues.length ? <ul>{document.issues.map(issue => <li key={issue.code}>{issues[issue.code]}{issue.count > 1 ? `（${issue.count} 处）` : ''}</li>)}</ul> : null}
    {segments?.length ? <p className="document-locations">本段位置：{segments.slice(0, 12).map(segment => `${segment.kind === 'pdf-page' ? 'PDF 第' : '提取段落 '}${segment.index}${segment.kind === 'pdf-page' ? ' 页' : ''}`).join('、')}{segments.length > 12 ? `，共 ${segments.length} 处` : ''}。提取段落编号不是 Word 页码。</p> : null}
  </aside>;
}

export function materialExtractionProblem(material: MaterialVersion) {
  if (material.extraction.status === 'ready' || material.extraction.status === 'prepared') return '';
  if (material.extraction.status === 'unprocessed') return '解析未完成，原件已保存。可以稍后重新上传重试；这不代表文档没有文字。';
  if (material.format === 'txt' || material.format === 'md') return '原件已保留，但没有可供 Agent 读取的文本。请确认编码后重新上传，或改用有效的 TXT / Markdown。此版本未被自动选入开书。';
  const reason = material.extraction.error;
  if (['png', 'jpeg', 'webp'].includes(material.format)) {
    if (reason === 'animated-image') return '原件已保存；目前只支持静态图片，请另存为一张 PNG、JPEG 或 WebP 后上传。';
    if (reason === 'format-mismatch') return '原件已保存，但文件内容与扩展名不匹配。请使用正确格式重新导出。';
    if (reason === 'pixel-limit' || reason === 'image-output-limit') return '原件已保存，图片尺寸或处理结果超过上限。请缩小图片后重新上传。';
    return '原件已保存，但无法准备图片预览。请检查文件完整性，或重新导出为静态 PNG、JPEG、WebP。';
  }
  if (reason === 'empty-text') return '原件已保存，未提取出可用文字。扫描件和图片目前不做文字识别，可另行提供文字版本。';
  if (reason === 'encrypted-document') return '原件已保存，加密文档无法提取。请提供未加密副本。';
  if (reason.endsWith('-limit')) return '原件已保存，文档内容超过本次解析上限。请拆分为较小文档后重新上传。';
  return '原件已保存，但当前无法提取此文档。请检查文件是否完整，或另存为 DOCX、PDF、TXT 后重试。';
}
