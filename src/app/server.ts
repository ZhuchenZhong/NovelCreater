import { isLocalConnection, type LocalModelConnections } from './local-models.js';
import { AuthorDesk, publishedSource, findPassages } from './author-desk.js';
import { personalFileLimit } from './desk-transfer.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { readFile, realpath } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import type { NovelStoreApi } from '../core/store-api.js';
import type { NovelJob } from '../core/types.js';
import { DomainError } from '../core/domain.js';
import { selectionPrefix } from '../core/selection.js';
import { totalStageUsage, validateModelBudget, type ModelBudget } from '../core/model-usage.js';
import { JobRunner, type WritingSession } from './job-runner.js';
import type { ConnectionStore } from './connection-store.js';
import type { ChatGptHost } from './chatgpt-host.js';
import { isChatGptConnection, type PublicChatGptConnection } from './chatgpt-connections.js';
import type { CopilotHost } from './copilot-host.js';
import { isCopilotConnection, type PublicCopilotConnection } from './copilot-connections.js';
import { ExtensionHost, publicSkill, publicMcp } from './extension-host.js';
import type { JobExtensions } from '../extensions/types.js';
import { normalizedMcpTool, stableJson } from '../extensions/broker.js';
import { BackupManager } from './backup-manager.js';
import type { ConfigureRestoredJob } from '../backup/types.js';
import { ManuscriptManager } from './manuscript-manager.js';
import { MaterialManager, type ConfirmMaterialInput } from './material-manager.js';
import type { MaterialEncoding, MaterialFormat, MaterialListQuery, MaterialVersionRef, SaveMaterialInput } from '../materials/types.js';
import { textPage, type ManuscriptSplit } from '../manuscript/parser.js';
import type { ConfigureImportJob, ManuscriptEncoding, ManuscriptFormat, ManuscriptSection } from '../manuscript/types.js';
import type { ExportFormat } from '../manuscript/export.js';
import { ReadingManager } from './reading-manager.js';
import { NETWORK_QUERY_LIMITS } from '../network/query-types.js';
import { NETWORK_REVISION_LIMITS } from '../network/revision-types.js';
import type { NetworkFilterOptionsRequest, NetworkQueryRequest, NetworkSourceRequest } from '../network/query-types.js';
import type { CreationState, JobCreation, CreationRestartInput } from '../creation/types.js';
import { isUpdatedCreationDesignRef } from '../creation/design-ref.js';
import type { BillingRequest, BillingFilters } from '../billing/types.js';
import { receivedResultSummary, receivedResultText } from './received-results.js';
import { ImageRunner, type ImageSubscriptionDirector } from './image-runner.js';
import type { ImageConnectionStore } from './image-connection-store.js';
import { imageApi, imageMessages } from './image-api.js';
import { CoverManager } from './cover-manager.js';
import { coverApi, coverMessages } from './cover-api.js';
import { BookReviewRunner } from './book-review-runner.js';
import { BookCompletionRunner } from './book-completion-runner.js';
import { bookCompletionApi, bookCompletionMessages } from './book-completion-api.js';
import { bookReviewApi, bookReviewMessages } from './book-review-api.js';
import { repairTargetApi, repairTargetMessages } from './repair-target-api.js';
import type { BookReviewSession } from '../agent/book-review-session.js';
import { MaterialUpdateRunner, type MaterialUpdateSubscriptionRunner } from './material-update-runner.js';
import { MaterialApplicationRunner, type MaterialPlanningSubscriptionRunner } from './material-application-runner.js';
import { materialUpdateApi, materialUpdateMessages } from './material-update-api.js';
import { structurePlanApi, structurePlanMessages } from './structure-plan-api.js';
import { StructurePlanRunner, type StructurePlanningSubscriptionRunner } from './structure-plan-runner.js';
import { materialConnectionRecovery } from './material-connection-recovery.js';
import { bookCompletionConnectionRecovery } from './book-completion-connection-recovery.js';
import { Updates } from '../updates/service.js';

const messages: Record<string, string> = {
  DESK_CHANGED: '正式稿已变化，请刷新后核对版本。当前草稿仍可下载。',
  DESK_CONFLICT: '另一个窗口保存了新版本。请先下载当前草稿，再读取新版本。',
  DESK_MARK_LIMIT: '本书已有 2000 条书签和批注，请先整理旧记录。',
  DESK_PREVIEW_CHANGED: '检查后书库有改动，请重新选择文件。',
  DESK_WRONG_BOOK: '这个文件属于另一本书。请先用作品备份恢复原书。',
  DESK_FORMAT: '文件格式或原文引用有误。请使用从“草稿与标记”下载的 JSON。',
  DESK_TOO_LARGE: '一份文件最多 32 MiB、1 万份草稿和 2000 条标记。可在草稿列表逐章下载。',
  LOCAL_CODEX_MISSING: '找不到 Codex。请安装 Codex CLI，或用 NOVEL_CODEX_EXE 指定 codex.exe 后重启。',
  LOCAL_CODEX_SIGNIN: '请先在本机 Codex 登录 ChatGPT，再重新连接。',
  LOCAL_COPILOT_SIGNIN: '请先在本机 Copilot CLI 登录 GitHub，再重新连接。',
  LOCAL_CATALOG_UNAVAILABLE: '无法读取模型列表，请检查客户端版本、登录状态和网络后重试。',
  LOCAL_CATALOG_TIMEOUT: '读取模型列表超时，请稍后重试。',
  LOCAL_CATALOG_EXPIRED: '这份模型列表已过期，请重新读取。',
  LOCAL_CATALOG_BUSY: '正在读取模型列表，请稍候。',
  LOCAL_TEXT_ONLY: '本机连接只支持文字写作。请改用支持当前任务的连接。',
  ...imageMessages,
  ...coverMessages,
  ...bookReviewMessages,
  ...repairTargetMessages,
  ...bookCompletionMessages,
  ...materialUpdateMessages,
  ...structurePlanMessages,
  PROJECT_CAPACITY_EXCEEDED: '小说容量已达上限，未开始本次操作；已保存内容和已发出请求的预留空间仍保留。请减少材料或拆分到新项目后再试。',
  CAPACITY_PROFILE_UNSUPPORTED: '当前运行环境尚未通过容量校验，请使用受支持的运行环境重新打开应用。',
  CAPACITY_PROFILE_CHANGED: '运行环境已经变化，请重新打开应用后再试。',
  MODEL_SUBMISSION_NOT_FOUND: '未找到这条已接收结果，或它不属于当前小说。',
  INVALID_SUBMISSION_QUERY: '结果列表范围无效，请重新选择。',
  MODEL_SUBMISSION_TEXT_UNAVAILABLE: '这条结果没有单独的候选正文，请下载完整 JSON。',
  MATERIAL_TEXT_ONLY_REQUIRED: '请先接受仅使用这个文档版本的提取文字，再选入开书。',
  MATERIAL_IMAGE_UNSUPPORTED: '当前连接尚未确认支持图片输入，请在模型连接中选择支持读图的模型。',
  MATERIAL_IMAGE_COPILOT_SIZE: 'Copilot 会改写长边超过 2000 像素的图片。请缩小原图后重新上传，或选择支持读图的 API 连接。',
  MATERIAL_IMAGE_READ_LIMIT: '图片预览超过当前读图的 1 MiB 上限。请缩小原图后重新上传；已有材料会保留。',
  MATERIAL_IMAGE_TRANSPORT: '无法确认模型收到的是这张参考图。整理已停止，已有材料会保留。',
  MATERIAL_IMAGE_DELIVERY: '图片引用缺少匹配的发送记录，本次整理结果未接受。',
  MATERIAL_NOT_TEXT: '此材料不是文本，请查看图片预览或下载原件。', MATERIAL_NOT_IMAGE: '此材料不是图片，请查看提取文字或下载原件。', MATERIAL_IMAGE_NOT_PREPARED: '此图片没有可用预览，原件已保留。',
  IMAGE_PREPARATION_REQUIRED: '请通过材料上传重新检查这张图片。', IMAGE_PREPARATION_CHANGED: '图片检查依据已变化，请重新上传。', IMAGE_NOT_PREPARED: '此图片无法生成预览。',
  IMAGE_INVALID_INPUT: '图片格式或上传信息无效。', IMAGE_TOO_LARGE: '图片原件不能超过 16 MiB。', IMAGE_BUSY: '正在处理其他图片，请稍后重试。', IMAGE_CANCELLED: '图片处理已取消。',
  IMAGE_TIMEOUT: '图片处理超时，本次未保存，请稍后重试。', IMAGE_OUTPUT_LIMIT: '图片处理输出超过上限，本次未保存，请缩小后重试。', IMAGE_RUNTIME_FAILED: '图片处理暂未完成，本次未保存，请稍后重试。',
  BACKUP_IMAGE_TIMEOUT: '备份中的图片验证超时，小说没有被替换。请稍后重试。', BACKUP_IMAGE_BUSY: '图片处理正在使用中，备份验证尚未完成，请稍后重试。',
  BACKUP_IMAGE_RUNTIME_FAILED: '备份中的图片暂时无法重新验证，小说没有被替换。请稍后重试。', BACKUP_IMAGE_OUTPUT_LIMIT: '备份中的图片验证输出超出上限，小说没有被替换。',
  BACKUP_IMAGE_INVALID_INPUT: '备份中的图片输入无法验证。', BACKUP_IMAGE_TOO_LARGE: '备份中的图片超过处理上限。', BACKUP_IMAGE_CANCELLED: '图片验证已取消，小说没有被替换。',
  MATERIAL_PREPARATION_REQUIRED: '请通过材料上传重新检查这份文档。', MATERIAL_PREPARATION_CHANGED: '文档检查依据已变化，请重新上传。',
  DOCUMENT_INVALID_INPUT: '文档格式或上传信息无效。', DOCUMENT_TOO_LARGE: '文档原件不能超过 16 MiB。',
  DOCUMENT_BUSY: '正在处理其他文档，请稍后重试。', DOCUMENT_CANCELLED: '文档处理已取消。',
  DOCUMENT_TIMEOUT: '文档解析超时，请稍后重试或拆分文档。', DOCUMENT_OUTPUT_LIMIT: '文档提取结果超过上限，请拆分文档。', DOCUMENT_RUNTIME_FAILED: '文档解析未能完成，请稍后重试。',
  BACKUP_DOCUMENT_TIMEOUT: '备份中的文档验证超时，小说没有被替换。请稍后重试。', BACKUP_DOCUMENT_BUSY: '文档解析正在使用中，备份验证尚未完成，请稍后重试。',
  BACKUP_DOCUMENT_RUNTIME_FAILED: '备份中的文档暂时无法重新验证，小说没有被替换。请稍后重试。', BACKUP_DOCUMENT_OUTPUT_LIMIT: '备份中的文档解析输出超出上限，小说没有被替换。',
  BACKUP_DOCUMENT_INVALID_INPUT: '备份中的文档输入无法验证。', BACKUP_DOCUMENT_TOO_LARGE: '备份中的文档超过解析上限。', BACKUP_DOCUMENT_CANCELLED: '文档验证已取消，小说没有被替换。',
  MATERIAL_VERSION_CONFLICT: '材料已被更新，请刷新后重新保存。', MATERIAL_INSPECTION_CHANGED: '小说已从备份恢复或预览依据变化，请重新上传材料。', MATERIAL_UPLOAD_INCOMPLETE: '材料尚未完整上传，请重新选择文件。',
  INVALID_MATERIAL_SCOPE: '材料阅读范围不符合本次任务。', MATERIAL_SCOPE_NOT_FOUND: '未找到材料阅读记录。', MATERIAL_SCOPE_OWNER: '材料阅读所属任务已停止或变化。', MATERIAL_CALL_CONFLICT: '读取记录发生冲突，请重新开始本步骤。', MATERIAL_READ_BUDGET: '本次材料读取达到预算，请缩小范围。', MATERIAL_EVIDENCE: '材料引用未通过核对，已有资料保留。', MATERIAL_SOURCE_NOT_ALLOWED: '这份材料不属于本次固定来源。',
  INVALID_MATERIAL: '材料信息无效，请检查标题、用途和版本。', MATERIAL_NOT_FOUND: '未找到这份材料的确切版本。',
  MATERIAL_CONFLICT: '材料已发生变化，请刷新后再保存。', MATERIAL_CAPACITY: '材料库已达到容量限制，请减少本次输入。',
  MATERIAL_TOO_LARGE: '单份材料不能超过 16 MiB。', MATERIAL_NOT_READY: '选中材料中有无法读取的内容，请调整编码或取消选中后再开始。',
  MATERIAL_INPUT_LIMIT: '所选材料超过一次开书的整理预算。正文、文档定位和材料数量都会占用预算，请减少所选材料后重新开始。',
  MATERIAL_INSPECTION_EXPIRED: '材料预览已过期或取消，请重新选择文件。', MATERIAL_INSPECTION_INVALID: '材料上传编号无效，请重新上传。',
  MATERIAL_INSPECTION_CONFLICT: '上传编号已使用，请刷新材料列表确认是否已保存。', MATERIAL_INSPECTION_LIMIT: '请先完成或取消其他材料上传。',
  MATERIAL_OUTCOME_UNKNOWN: '材料可能已经保存，请先刷新列表确认，避免重复上传。', MATERIAL_SOURCE_CHANGED: '材料在预览后发生变化，请重新上传。', MATERIAL_SCOPE_CHANGED: '材料阅读范围已变化，请刷新后重试。',
  INVALID_MATERIAL_QUERY: '材料查询或原文范围无效，请刷新后重试。', MATERIAL_CURSOR: '材料列表已变化，请重新查看第一页。', MATERIAL_CURSOR_CHANGED: '材料列表已变化，请重新查看第一页。', MATERIAL_RANGE: '原文读取范围无效，请从第一页重新查看。', MATERIAL_EXTRACTION_FAILED: '此版本没有可供读取的文字，请下载原件检查，或重新上传。',
  CREATION_CONFLICT: '开书设计已变化，请刷新后重新处理这项冲突。', MATERIAL_RESOLUTION_BUSY: '请先暂停当前任务，等待模型请求结束后再处理冲突。',
  INVALID_MATERIAL_RESOLUTION: '请填写尚未解决的冲突及你的取舍理由。', MATERIAL_CONFLICTS_UNRESOLVED: '已发现硬性要求冲突，请在开书设计中作出取舍后继续。',
  OPENROUTER_AUTH_REQUIRED: 'OpenRouter 密钥无效或已失效，请检查 API Key。',
  OPENROUTER_PERMISSION_DENIED: '当前 OpenRouter 密钥不能读取此资料；请检查账号权限，不需要提交管理密钥。',
  OPENROUTER_RATE_LIMITED: 'OpenRouter 暂时限制请求，请稍后重试。',
  OPENROUTER_UNAVAILABLE: '暂时无法读取 OpenRouter，现有配置与账目已保留。',
  OPENROUTER_INVALID_RESPONSE: 'OpenRouter 返回的目录或账单资料无法验证，未保存本次结果。',
  OPENROUTER_TIMEOUT: '读取 OpenRouter 超时，请稍后重试。',
  OPENROUTER_CANCELLED: '已停止读取 OpenRouter。',
  OPENROUTER_MODEL_UNAVAILABLE: '这个模型当前不在账号的同步文本工具目录中，请刷新目录后重新选择。',
  OPENROUTER_GENERATION_MISSING: 'OpenRouter 暂未找到这次生成记录，费用仍保持原有状态；未将其视为免费。',
  BILLING_RECONCILIATION_UNAVAILABLE: '当前账目无法核对，请查看连接版本与生成记录状态。',
  BILLING_RECONCILIATION_BUSY: '这条账目已有核对请求尚未结束，请稍后再试。',
  BILLING_REQUEST_NOT_FOUND: '未找到这条本地请求账目。',
  INVALID_BILLING_FILTER: '费用查询条件无效，请重新选择。',
  INVALID_BILLING_DATA: '费用资料未通过检查，原有账目已保留。',
  INVALID_BILLING_CURSOR: '费用列表已变化，请刷新查询后重试。',
  INVALID_BILLING_AMOUNT: '费用金额未通过检查，原有账目已保留。',
  BILLING_REQUEST_CONFLICT: '费用请求记录发生冲突，原有账目已保留。',
  BILLING_OBSERVATION_CONFLICT: '费用观察记录发生冲突，原有账目已保留。',
  BILLING_GENERATION_CONFLICT: '这条生成记录已属于另一条请求，未重复计费。',
  BILLING_GENERATION_MISMATCH: '生成记录与本地请求不匹配，原有账目已保留。',
  BILLING_SOURCE_MISMATCH: '计费来源与本地请求不匹配，原有账目已保留。',
  BILLING_OBSERVATION_LIMIT: '这条请求的核对记录已达上限，现有账目已保留。',
  CREATION_IN_PROGRESS: '这部小说的开书设计尚未完成。请先完成设计，或为这份已有正文另建项目。',
  CREATION_REQUIRED: 'Agent 需要先完成开书设计与评审，才能规划和撰写正文。',
  INVALID_NETWORK_QUERY: '故事网络的查询范围或分页参数无效，请重新选择。',
  NETWORK_SCOPE_CHANGED: '正文、修订范围或恢复记录已变化，请刷新故事网络。',
  INVALID_NETWORK_CURSOR: '这一页已失效，或不属于当前查询，请从首页重新查看。',
  NETWORK_SOURCE_NOT_ALLOWED: '这段引文不属于当前阅读范围的确切正文版本，请刷新后重新选择。',
  NETWORK_OBJECT_NOT_FOUND: '当前阅读范围中没有这个对象或故事线。',
  NETWORK_TARGET_CHANGED: '所选故事记录的版本已变化，请刷新后重新选择。',
  INVALID_NETWORK_REVISION: '请选择确切的故事记录、修订起点和修改要求。',
  NETWORK_REVISION_SCOPE_REQUIRED: '请回到当前完整正式稿的故事网络后发起修订。',
  NETWORK_REVISION_REQUEST_CONFLICT: '这个修订请求已经保存为另一组要求，请重新打开修订表单。',
  NETWORK_REVISION_SOURCE_INVALID: '无法核对这次修订保存的故事记录与原稿，任务未继续。',
  NETWORK_REVISION_SOURCE_TOO_LARGE: '这条记录及其完整引文超过修订来源上限，请缩小修改范围。',
  NETWORK_PAGE_TOO_SMALL: '当前页面预算不足，请缩小查询或增加页面预算。',
  CANON_SCOPE_NOT_FOUND: '这条正史查证记录不存在或不属于本任务。',
  INVALID_MANUSCRIPT: '稿件或拆章信息无效，请重新检查原文。', MANUSCRIPT_NOT_FOUND: '这部小说没有这份来源稿。',
  MANUSCRIPT_EMPTY: '文件没有可导入的正文。', MANUSCRIPT_TOO_LARGE: '稿件文件不能超过 16 MiB。',
  MANUSCRIPT_ENCODING: '所选编码无法正确读取这个文件。请确认 UTF-8 或 GB18030；UTF-16 请先转换。',
  MANUSCRIPT_ENCODING_UNAVAILABLE: '当前运行环境不支持所选编码，请使用 UTF-8 文件。',
  MANUSCRIPT_CONTROL_CHARACTER: '文件包含不支持的控制字符，请检查或转换原始文件后再导入。',
  MANUSCRIPT_FORMAT: '请选择 TXT 或 Markdown 及对应拆章方式。', MANUSCRIPT_FILENAME: '请使用不含路径或控制字符的文件名。',
  MANUSCRIPT_RANGE: '正文读取范围无效，请刷新预览。', MANUSCRIPT_SECTIONS: '拆章必须按顺序完整覆盖原文，不能重叠或遗漏，最多 2000 章。',
  MANUSCRIPT_EMPTY_SECTION: '存在只有空白的章节，请将它合并到相邻章节。', MANUSCRIPT_SOURCE_CHANGED: '原始文件在检查后已改变，请重新上传。',
  MANUSCRIPT_INSPECTION_INVALID: '这次稿件检查的编号无效，请重新上传。', MANUSCRIPT_INSPECTION_EXPIRED: '稿件预览已取消或过期，请重新上传。',
  MANUSCRIPT_INSPECTION_CONFLICT: '这个稿件检查编号已经使用，请重新选择文件。', MANUSCRIPT_INSPECTION_LIMIT: '请先保存或取消其他稿件预览。',
  IMPORT_NOT_FOUND: '这个任务不是来源稿审查任务。', IMPORT_CONFIGURATION_REQUIRED: '请先选择审查模型、预算及是否允许改写。',
  IMPORT_CONFLICT: '任务状态已变化，请刷新后重新保存审查设置。', IMPORT_SOURCE_MISMATCH: '初始候选必须保留来源稿原文。',
  IMPORT_REWRITE_DISABLED: '当前任务要求保留原文，请明确允许改写后继续。', IMPORT_REWRITE_STARTED: '当前候选已经改写，不能再将它标记为保留原文。',
  IMPORT_CONTEXT_INVALID: '来源稿审查不能使用虚构的章节规划，请重新检查任务。',
  EXPORT_TOO_LARGE: '正式正文超过当前 64 MiB 导出上限。', MANUSCRIPT_EXPORT_TOO_LARGE: '正式正文或导出文件超过当前容量上限。',
  MANUSCRIPT_EXPORT_EMPTY: '还没有可导出的正式章节。', MANUSCRIPT_EXPORT_INVALID: '正式正文或元数据不符合所选导出格式，请检查内容。',
  MANUSCRIPT_EXPORT_CANCELLED: '已取消导出。', MANUSCRIPT_EXPORT_IO: '导出文件未能完整保存，请检查本机空间后重试。', MANUSCRIPT_EXPORT_BUSY: '已有两个导出任务，请稍后重试。',
  INVALID_INPUT: '请检查填写内容。', INVALID_JSON: '提交内容格式不正确。', BODY_TOO_LARGE: '提交内容过长。',
  INVALID_READING_RANGE: '请选择一章正式稿件及 0–3 章前文。',
  CORRUPT_READING_SNAPSHOT: '稿件来源记录不完整，暂时无法建立阅读对照。',
  READING_COMPARISON_BASIS_CHANGED: '两稿使用的写作约定或资料不同，不能建立本次同条件对照。',
  READING_SOURCE_CHANGED: '正式稿件已变化，请刷新后重新选择章节。',
  READING_SOURCE_MISMATCH: '主持记录与本机小说的已发布来源版本不符，请选择对应小说和原始记录。',
  READING_BUNDLE_INVALID: '主持记录无效或已被修改；请上传完整主持记录，而不是读者材料或评审意见。',
  READING_REVIEW_INVALID: '评审意见格式不正确，或不属于当前阅读包。',
  READING_EVIDENCE_MISMATCH: '有评审引用与包内原文不符，请核对来源和原句。',
  READING_REVIEW_DUPLICATE_REVIEWER: '存在重复的评审代号，请每位评审只保留一份意见。',
  READING_REVIEW_TOO_LARGE: '阅读资料或意见超过容量限制，请缩小范围。',
  READING_PACKAGE_LIMIT: '临时阅读处理已达上限，请关闭不用的阅读窗口，稍后重试。',
  READING_PACKAGE_EXPIRED: '临时阅读材料已失效，请重新打开已下载的主持记录。',
  INVALID_PROJECT: '请填写书名、创作意图和题材。', INVALID_TARGET: '章节数须为 1 到 10000 的整数。',
  INVALID_MODEL_BUDGET: '请检查请求次数、用量阈值和未知用量策略。',
  INVALID_CONNECTION: '请检查模型连接的地址、协议和模型名称。', AUTH_REQUIRED: '模型授权已失效，请检查密钥或重新登录订阅账号。',
  INVALID_API_KEY: '请填写有效的 API key。', CONNECTION_NOT_FOUND: '模型连接不存在，请重新选择。',
  CONNECTION_REQUIRED: '该任务没有保存模型连接，暂时不能从工作台恢复。', CONNECTION_IN_USE: '该模型连接正在使用，请先暂停写作。',
  INVALID_BACKUP: '备份文件无效或已损坏，请选择完整的小说备份。', BACKUP_TOO_LARGE: '备份超过容量限制：文件最多 256 MiB，展开内容最多 1 GiB，单条记录最多 64 MiB，临时校验库最多 2 GiB。',
  BACKUP_BUSY: '已有备份操作正在进行，请稍后重试。', BACKUP_CANCELLED: '备份操作已取消。', BACKUP_TIMEOUT: '备份检查用时过长，已停止，请稍后重试。',
  BACKUP_FILE_EXISTS: '临时备份文件已存在，请重新操作。', BACKUP_IO_ERROR: '备份文件未能完整处理，请检查本机空间后重试。',
  BACKUP_OUTCOME_UNKNOWN: '恢复进程异常结束，提交结果尚未确认。请刷新小说和可撤回版本后再决定下一步。',
  BACKUP_INSPECTION_LIMIT: '请先完成或取消已有的备份预览。', BACKUP_INSPECTION_EXPIRED: '备份预览已失效，请重新选择文件并检查。',
  BACKUP_INSPECTION_CONFLICT: '这次备份检查已经开始，请重新选择文件后检查。',
  BACKUP_CONFLICT: '小说在预览后已有变化，请重新检查备份。', BACKUP_PROJECT_EXISTS: '本机已有这部小说，请检查后明确选择替换。',
  RESTORE_POINT_NOT_FOUND: '恢复点不存在。', PROJECT_ARCHIVED: '这部小说已归档，请先取消归档。',
  RECOVERY_REQUIRED: '请先为恢复的任务重新选择模型和资料连接。', INVALID_RECOVERY: '请检查恢复连接的选择。',
  RECOVERY_CONFLICT: '任务或资料配置已变化，请刷新后重新连接。', MCP_BINDING_REQUIRED: '请为历史资料工具选择并确认本机连接。',
  MCP_BINDING_INCOMPATIBLE: '本机资料工具与历史任务的工具格式不一致，请重新配置。',
  BACKUP_PROJECT_CONFLICT: '本机小说状态与所选导入方式不符，请重新检查备份。', BACKUP_ID_CONFLICT: '备份记录与其他小说的记录冲突，现有小说未改变。',
  RESTORATION_REQUIRED: '请先为恢复的任务重新选择模型和资料连接。', RESTORATION_NOT_REQUIRED: '此任务无需恢复连接。',
  RESTORATION_MCP_MISMATCH: '本机资料工具与历史任务的工具格式不一致，请重新配置。',
  PROJECT_NOT_FOUND: '小说项目不存在。', JOB_NOT_FOUND: '写作任务不存在。', CHAPTER_NOT_FOUND: '正式章节不存在。',
  JOB_EXISTS: '这部小说已有未结束任务，请继续或取消原任务。', JOB_BUSY: '任务仍在运行或停止中，请稍后再试。',
  JOB_TERMINAL: '该任务已经结束。', JOB_NOT_RESUMABLE: '该任务当前不能继续。', MODEL_BUDGET_LOCKED: '请先暂停任务再修改预算。',
  APP_CLOSING: '应用正在关闭。', FORBIDDEN: '请从本机工作台页面访问。', NOT_FOUND: '请求的内容不存在。',
  VAULT_UNAVAILABLE: '系统凭据保护暂不可用，请稍后重试。', INTERNAL_ERROR: '操作未完成，已保留现有稿件，请重试。',
  VAULT_UNSUPPORTED: '当前系统暂不支持本机凭据加密。', CONNECTION_SECRET_FAILED: '凭据无法加密或解密，请检查本机登录环境。',
  CONNECTION_CONFLICT: '模型连接已经被修改，请刷新后重试。',
  ACCOUNT_NOT_FOUND: '订阅账号不存在，请重新登录。', SIGN_IN_REQUIRED: '请重新登录所选订阅账号。',
  PLAN_USAGE_DISABLED: '此账号尚未授权使用 ChatGPT 套餐，请先开启套餐用量。',
  WELCOME_REQUIRED: '请先阅读并确认 ChatGPT 套餐使用说明。', MODEL_NOT_AVAILABLE: '该模型当前不在账号的可用列表中，请重新选择。',
  ATTEMPT_EXPIRED: '登录已失效，请重新发起。', ATTEMPT_LIMIT: '待处理的登录过多，请完成或取消后重试。',
  INVALID_STATE: '登录状态不匹配，请重新登录。', INVALID_CLIENT: '账号注册不可用，请重新登录。',
  RATE_LIMITED: '账号暂时达到使用限制，请稍后再试。', QUOTA_EXCEEDED: '账号当前额度不足。',
  NETWORK: '无法连接账号服务，请检查网络后重试。', TIMEOUT: '账号服务响应超时，请稍后重试。',
  CANCELLED: '操作已停止。', PROTOCOL_ERROR: '账号服务返回内容无法识别，请稍后重试。',
  PROVIDER_ERROR: '账号服务暂不可用，请稍后重试。', STORAGE_ERROR: '账号凭据暂时无法读取，请检查本机登录环境。',
  CLIENT_NOT_CONFIGURED: '尚未配置本应用的 GitHub OAuth App。', DEVICE_FLOW_DISABLED: '请为本应用的 GitHub OAuth App 开启设备授权。',
  ACCESS_DENIED: 'GitHub 授权已拒绝。', IDENTITY_MISMATCH: '授权账号与原账号不同，请使用原账号重新登录。',
  EXPERIMENTAL_REQUIRED: '请先确认 Copilot 实验接入与订阅用量说明。',
  RUNTIME_INCOMPATIBLE: 'Copilot 运行时版本不匹配，请按项目安装说明恢复依赖后重试。',
  REVISION_CONFLICT: '正式稿件或规划已经变化，请刷新后重新发起修订。',
  INVALID_REVISION: '请选择正式章节并填写修订要求。', REVISION_BASIS_CHANGED: '修订依据已变化，原正式稿件已保留，请重新发起修订。',
  INVALID_EXTENSION: '方法包或工具配置不符合要求。', INVALID_EXTENSION_INPUT: '请检查方法与资料工具的填写内容。',
  INVALID_SKILL_PACKAGE: '方法包格式无效，请检查 SKILL.md、相对路径和文件大小。', DUPLICATE_SKILL_NAME: '同名方法只能选择一个版本来源。',
  EXTENSION_NOT_FOUND: '方法或资料工具不存在。', EXTENSION_VERSION_CONFLICT: '此配置已更新，请刷新后重新操作。',
  EXTENSION_NOT_ALLOWED: '此资料工具尚未获准用于该任务，请选择已启用且兼容的本机连接。',
  EXTENSION_CREDENTIAL_SCOPE: '连接地址或程序改变后，请重新填写凭据。', EXTENSION_CREDENTIAL_ECHO: '服务把凭据放进了工具描述，已停止导入。',
  EXTENSION_DISCOVERY_LIMIT: '待选工具过多，请完成现有选择或稍后再试。', EXTENSION_DISCOVERY_EXPIRED: '发现结果已过期，请重新查找工具。',
  EXTENSION_SECRET_INVALID: '请检查资料工具凭据格式。', EXTENSION_SECRET_MISSING: '资料工具凭据缺失，请重新配置。',
  EXTENSION_SECRET_FAILED: '资料工具凭据无法加密或读取。', EXTENSION_SECRET_CLOSED: '资料工具凭据存储已关闭。',
  EXTENSION_ARTIFACT_NOT_FOUND: '资料结果不存在或不属于本任务。',
  'invalid-config': '资料工具连接配置无效。', 'not-allowed': '此工具未获授权。', 'invalid-arguments': '资料工具参数无效。',
  'invalid-schema': '服务的工具格式不受支持。', 'invalid-result': '服务返回了无效的工具描述或结果。',
  'too-large': '资料服务返回内容过大。', timeout: '资料工具响应超时。', cancelled: '操作已停止。',
  'auth-required': '资料工具鉴权失败，请检查凭据。', unavailable: '资料工具无法连接，请检查配置。', closed: '资料工具已关闭。',
  'cleanup-unconfirmed': '资料程序未能确认停止，请检查本机进程。', EXTENSION_DRAIN_FAILED: '资料调用未能确认完成记录或清理，任务已停止。',
};
const notFound = new Set(['BOOK_REPAIR_TARGET_NOT_FOUND', 'MODEL_SUBMISSION_NOT_FOUND', 'MATERIAL_NOT_FOUND', 'MATERIAL_SCOPE_NOT_FOUND', 'BILLING_REQUEST_NOT_FOUND', 'CANON_SCOPE_NOT_FOUND', 'PROJECT_NOT_FOUND', 'JOB_NOT_FOUND', 'CHAPTER_NOT_FOUND', 'CONNECTION_NOT_FOUND', 'NOT_FOUND', 'EXTENSION_NOT_FOUND', 'EXTENSION_ARTIFACT_NOT_FOUND', 'RESTORE_POINT_NOT_FOUND', 'MANUSCRIPT_NOT_FOUND', 'IMPORT_NOT_FOUND']);
const conflict = new Set(['DESK_CHANGED', 'DESK_CONFLICT', 'CREATION_CONFLICT', 'MATERIAL_RESOLUTION_BUSY', 'MATERIAL_VERSION_CONFLICT', 'MATERIAL_INSPECTION_CHANGED', 'BILLING_RECONCILIATION_BUSY', 'BILLING_RECONCILIATION_UNAVAILABLE', 'BILLING_REQUEST_CONFLICT', 'BILLING_OBSERVATION_CONFLICT', 'BILLING_GENERATION_CONFLICT', 'BILLING_GENERATION_MISMATCH', 'BILLING_SOURCE_MISMATCH', 'JOB_EXISTS', 'JOB_BUSY', 'JOB_TERMINAL', 'JOB_NOT_RESUMABLE', 'CONNECTION_IN_USE', 'MODEL_BUDGET_LOCKED', 'CONNECTION_CONFLICT', 'REVISION_CONFLICT', 'REVISION_BASIS_CHANGED', 'EXTENSION_VERSION_CONFLICT', 'BACKUP_CONFLICT', 'BACKUP_PROJECT_EXISTS', 'BACKUP_PROJECT_CONFLICT', 'BACKUP_ID_CONFLICT', 'PROJECT_ARCHIVED', 'RECOVERY_CONFLICT']);
for (const code of ['CREATION_RESTART_CONFLICT', 'CREATION_RESTART_UNAVAILABLE', 'CREATION_RESTART_REQUIRED', 'CREATION_RESTART_OWNER']) conflict.add(code);
Object.assign(messages, {
  INVALID_CREATION_RESTART: '请填写完整的新要求，并确认本次采用的材料版本。',
  INVALID_CREATION_ROUND: '开书历史页码无效，请重新读取。',
  CREATION_RESTART_CONFLICT: '开书设计、任务或恢复版本已变化。请先核对最新状态，再保存新的要求。',
  CREATION_RESTART_UNAVAILABLE: '当前不能重新设计。请重新读取，查看需要先处理的事项。',
  CREATION_RESTART_REQUIRED: '本次开书设计已耗尽尝试，请在原任务中修改要求并重新设计。',
  CREATION_RESTART_OWNER: '请回到原开书任务继续或重新设计，不能另建批次重置累计预算。',
});
notFound.add('COVER_NOT_FOUND');
notFound.add('PLANNING_AMENDMENT_NOT_FOUND');
notFound.add('BOOK_REVIEW_NOT_FOUND');
notFound.add('MATERIAL_UPDATE_NOT_FOUND');
conflict.add('PLANNING_AMENDMENT_CHANGED');
for (const code of ['BOOK_REVIEW_BUSY', 'BOOK_REVIEW_SOURCE_CHANGED', 'BOOK_REVIEW_BUDGET_FIXED',
  'BOOK_REVIEW_EXECUTION_CONFLICT', 'BOOK_REVIEW_LEASE_LOST', 'BOOK_REVIEW_TERMINAL',
  'BOOK_REVIEW_NOT_CLAIMABLE', 'BOOK_REVIEW_NOT_RESUMABLE', 'BOOK_REVIEW_REQUEST_CONFLICT',
  'BOOK_REVIEW_CURSOR_CHANGED', 'BOOK_REVIEW_RESTORED', 'SESSION_DRAIN_FAILED']) conflict.add(code);
Object.assign(messages, {
  PLANNING_AMENDMENT_NOT_FOUND: '未找到这次未来剧情调整，或它不属于当前小说。',
  PLANNING_AMENDMENT_UNAVAILABLE: '当前没有可执行的未来改纲依据，请先查看最新规划评估。',
  PLANNING_AMENDMENT_CHANGED: '改纲所依据的正文或规划已变化，请重新评估。',
  PLANNING_AMENDMENT_ATTEMPT_LIMIT: '这次改纲已达到自动尝试上限，已保存的原因和规划可以继续查看。',
  INVALID_FUTURE_PLAN_PATCH: '未来剧情调整未通过结构检查，原规划继续保留。',
  FUTURE_PLAN_PROTECTED: '这次调整涉及已写正文依赖的规划，原规划继续保留。请查看调整原因与受保护的写作依据。',
  FUTURE_PLAN_NOT_READ: '这次调整没有完整核对所需规划来源，原规划继续保留。',
});
for (const code of ['COVER_BUSY', 'COVER_SOURCE_CHANGED', 'COVER_BINDING_CONFLICT']) conflict.add(code);
for (const code of ['MATERIAL_WORKFLOW_BUSY', 'MATERIAL_WORKFLOW_OWNER_CHANGED', 'MATERIAL_UPDATE_BUSY', 'MATERIAL_UPDATE_EXISTS',
  'MATERIAL_UPDATE_REQUEST_CONFLICT', 'MATERIAL_UPDATE_SOURCE_CHANGED', 'MATERIAL_UPDATE_LEASE_LOST', 'MATERIAL_UPDATE_RESTORED',
  'MATERIAL_APPLICATION_EXISTS', 'MATERIAL_APPLICATION_OWNER_CHANGED', 'MATERIAL_APPLICATION_RESTORED', 'MATERIAL_APPLICATION_CHILD_BUSY']) conflict.add(code);
function creationSummary(state: CreationState | null | undefined) {
  return state ? { revision: state.revision, hash: state.hash, cycle: state.cycle, stage: state.stage, status: state.status,
    ...(state.round ? { round: state.round } : {}),
    completedStages: state.materials.map(material => material.stage), reviewStatus: state.review?.status ?? null,
    blockReason: state.blockReason ?? null, ...(state.intake ? { intake: { total: state.intake.workItems.length, completed: state.intake.completed.length, unresolved: state.intake.conflicts.filter(c => !c.resolution).length } } : {}) } : null;
}
function publicActivity(job: NovelJob, creation: JobCreation) {
  return creation.mode === 'required' && !creation.design && creation.state ? creation.state.intake && creation.state.intake.completed.length < creation.state.intake.workItems.length ? 'creation-intake' : `creation-${creation.state.stage}` : job.phase;
}
function publicExtensions(snapshot: JobExtensions) {
  return { ...snapshot, skills: snapshot.skills.map(({ files: _files, ...skill }) => skill),
    servers: snapshot.servers.map(({ transport: _transport, credentialRef: _reference, ...server }) => server) };
}
function shape(value: unknown, keys: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !keys.every(key => Object.hasOwn(value, key)) ||
    Object.keys(value).some(key => ![...keys, ...optional].includes(key))) throw new DomainError('INVALID_INPUT', 'Invalid request shape.');
}
async function body(request: IncomingMessage, maxBytes = 512_000): Promise<unknown> {
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) throw new DomainError('INVALID_JSON', 'JSON required.');
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk);
    if (size > maxBytes) throw new DomainError('BODY_TOO_LARGE', 'Request too large.');
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new DomainError('INVALID_JSON', 'Malformed JSON.'); }
}
function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}
function attachment(filename: string): string { return `attachment; filename="manuscript"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/gu, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`; }
function materialQuery(request: IncomingMessage, allowed: string[]) {
  const query = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams;
  const seen = new Set<string>();
  for (const [key] of query) { if (!allowed.includes(key) || seen.has(key)) throw new DomainError('INVALID_MATERIAL_QUERY', 'Invalid material query.'); seen.add(key); }
  return query;
}
function materialPage(query: URLSearchParams) {
  const offset = Number(query.get('offset') ?? 0), limit = Number(query.get('limit') ?? 12000);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 12000) throw new DomainError('INVALID_MATERIAL_QUERY', 'Invalid material range.');
  return { offset, limit };
}
function pageQuery(request: IncomingMessage) {
  const query = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams;
  const integer = (key: string, fallback: number) => { const value = query.get(key); if (value === null) return fallback;
    if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new DomainError('MANUSCRIPT_RANGE', 'Invalid page.'); return Number(value); };
  return { offset: integer('offset', 0), limit: integer('limit', 40_000) };
}
export interface WorkbenchOptions {
  desk?: AuthorDesk;
  updates?: Updates;
  store: NovelStoreApi; connections: ConnectionStore; webRoot?: string; port?: number; allowFixture?: boolean;
  imageConnections?: ImageConnectionStore;
  localModels?: LocalModelConnections;
  extensions?: ExtensionHost;
  chatgpt?: { host: ChatGptHost; createSession(id: string, signal: AbortSignal): Promise<WritingSession>; createBookReviewSession?(id: string, signal: AbortSignal): Promise<BookReviewSession>;
    createMaterialUpdateSession?: MaterialUpdateSubscriptionRunner<PublicChatGptConnection>['createSession'];
    createMaterialApplicationPlanSession?: MaterialPlanningSubscriptionRunner<PublicChatGptConnection>['createSession'];
    createStructurePlanSession?: StructurePlanningSubscriptionRunner<PublicChatGptConnection>['createSession'];
    createImageDirector?: ImageSubscriptionDirector<PublicChatGptConnection>['createDirector'] };
  copilot?: { host: CopilotHost; createSession(id: string, signal: AbortSignal): Promise<WritingSession>; createBookReviewSession?(id: string, signal: AbortSignal): Promise<BookReviewSession>;
    createMaterialUpdateSession?: MaterialUpdateSubscriptionRunner<PublicCopilotConnection>['createSession'];
    createMaterialApplicationPlanSession?: MaterialPlanningSubscriptionRunner<PublicCopilotConnection>['createSession'];
    createStructurePlanSession?: StructurePlanningSubscriptionRunner<PublicCopilotConnection>['createSession'];
    createImageDirector?: ImageSubscriptionDirector<PublicCopilotConnection>['createDirector'] };
}
/** Local process access guard, not a user/account system. Credentials never enter GET responses. */
export async function startWorkbench(options: WorkbenchOptions) {
  const { store, connections } = options;
  const desk = options.desk ?? new AuthorDesk();
  const updates = options.updates ?? new Updates();
  const cancellableRead = async <T>(response: ServerResponse, operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const stop = new AbortController(), disconnected = () => stop.abort(); response.once('close', disconnected);
    if (response.destroyed) stop.abort();
    try { return await operation(stop.signal); } finally { response.off('close', disconnected); }
  };
  const backups = new BackupManager(store);
  const manuscripts = new ManuscriptManager(store);
  const materials = new MaterialManager(store);
  const readings = new ReadingManager(store);
  const reconciliation = (request: BillingRequest) => {
    let reason: 'not-openrouter' | 'generation-missing' | 'connection-missing' | 'connection-changed' | 'image-task' | null = null;
    if (request.subject.kind === 'image-task') reason = 'image-task';
    else if (request.source !== 'openrouter') reason = 'not-openrouter';
    else if (!request.generationId) reason = 'generation-missing';
    else {
      try { const connection = connections.get(request.connectionId);
        if (connection.profile.preset !== 'openrouter' || connection.revision !== request.revision
          || request.createdAt < connection.createdAt) reason = 'connection-changed';
      } catch { reason = 'connection-missing'; }
    }
    return { eligible: reason === null, reason };
  };
  const projectSummary = (project: ReturnType<NovelStoreApi['getProject']>) => ({ ...project,
    archive: store.getProjectArchiveState(project.id), restoration: store.getRestorationState(project.id) });
  const publicJob = (job: NovelJob) => {
    const { leaseToken: _token, leaseUntil: _until, fence: _fence, ...visible } = job;
    return { ...visible, materialUpdateTaskId: store.getMaterialUpdateTaskIdForChild(job.projectId, 'write', job.id),
      structurePlanTaskId: store.getStructurePlanTaskIdForWriter(job.projectId, job.id) };
  };
  const recoverySummary = (projectId: string, jobId: string) => {
    const recovery = store.getJobRecovery(projectId, jobId);
    if (!recovery) return null;
    const snapshot = store.getJobExtensions(projectId, jobId), local = store.listMcpServers().filter(server => server.enabled);
    return { ...recovery, mcp: recovery.mcp.map(item => {
      const tools = snapshot.servers.find(server => server.serverId === item.sourceServerId)?.tools ?? [];
      return { ...item, tools, matches: local.filter(server => tools.every(tool => server.version.tools.some(candidate =>
        stableJson(normalizedMcpTool(candidate)) === stableJson(normalizedMcpTool(tool))))).map(server => ({
        serverId: server.id, versionId: server.currentVersionId, displayName: server.version.displayName,
        transport: server.version.transport, hasCredential: !!server.version.credentialRef,
      })) };
    }) };
  };
  const chatgpt = options.chatgpt;
  const copilot = options.copilot;
  const runner = new JobRunner(store, connections, options.allowFixture ?? false, chatgpt ? {
    get: id => chatgpt.host.connections.get(id), createSession: (id, signal) => chatgpt.createSession(id, signal),
  } : undefined, copilot ? {
    get: id => copilot.host.connections.get(id), createSession: (id, signal) => copilot.createSession(id, signal),
  } : undefined, options.extensions?.factory, options.localModels, desk);
  const imageRunner = options.imageConnections ? new ImageRunner(store, connections, options.imageConnections,
    chatgpt?.createImageDirector ? { get: id => chatgpt.host.connections.get(id), createDirector: (connection, hooks, signal) => chatgpt.createImageDirector!(connection, hooks, signal) } : undefined,
    copilot?.createImageDirector ? { get: id => copilot.host.connections.get(id), createDirector: (connection, hooks, signal) => copilot.createImageDirector!(connection, hooks, signal) } : undefined) : undefined;
  const bookReviewRunner = new BookReviewRunner(store, connections, chatgpt?.createBookReviewSession ? {
    get: id => chatgpt.host.connections.get(id), createSession: (id, signal) => chatgpt.createBookReviewSession!(id, signal),
  } : undefined, copilot?.createBookReviewSession ? {
    get: id => copilot.host.connections.get(id), createSession: (id, signal) => copilot.createBookReviewSession!(id, signal),
  } : undefined);
  const booksApi = bookReviewApi({ store, runner: bookReviewRunner, body, shape, json });
  const repairTargetsApi = repairTargetApi({ store, json });
  const bookCompletionRunner = new BookCompletionRunner(store, runner, bookReviewRunner);
  const materialUpdateRunner = new MaterialUpdateRunner(store, connections,
    chatgpt?.createMaterialUpdateSession ? { get: id => chatgpt.host.connections.get(id), createSession: (value, signal) => chatgpt.createMaterialUpdateSession!(value, signal) } : undefined,
    copilot?.createMaterialUpdateSession ? { get: id => copilot.host.connections.get(id), createSession: (value, signal) => copilot.createMaterialUpdateSession!(value, signal) } : undefined);
  const materialApplicationRunner = new MaterialApplicationRunner(store, connections, materialUpdateRunner, runner, bookReviewRunner,
    chatgpt?.createMaterialApplicationPlanSession ? { get: id => chatgpt.host.connections.get(id), createSession: (value, signal) => chatgpt.createMaterialApplicationPlanSession!(value, signal) } : undefined,
    copilot?.createMaterialApplicationPlanSession ? { get: id => copilot.host.connections.get(id), createSession: (value, signal) => copilot.createMaterialApplicationPlanSession!(value, signal) } : undefined);
  const structurePlanRunner = new StructurePlanRunner(store, connections, runner,
    chatgpt?.createStructurePlanSession ? { get: id => chatgpt.host.connections.get(id), createSession: (value, signal) => chatgpt.createStructurePlanSession!(value, signal) } : undefined,
    copilot?.createStructurePlanSession ? { get: id => copilot.host.connections.get(id), createSession: (value, signal) => copilot.createStructurePlanSession!(value, signal) } : undefined);
  const imagesApi = options.imageConnections && imageRunner ? imageApi({ store, connections: options.imageConnections, runner: imageRunner,
    body, shape, json, read: cancellableRead }) : undefined;
  const coverManager = new CoverManager(store);
  const coversApi = coverApi({ store, manager: coverManager, body, shape, json, read: cancellableRead });
  const assertProjectIdle = (projectId: string) => { structurePlanRunner.assertProjectIdle(projectId); materialApplicationRunner.assertProjectIdle(projectId); materialUpdateRunner.assertProjectIdle(projectId); bookCompletionRunner.assertProjectIdle(projectId); runner.assertProjectIdle(projectId); imageRunner?.assertProjectIdle(projectId); bookReviewRunner.assertProjectIdle(projectId); coverManager.assertProjectIdle(projectId); };
  const connectionInUse = (id: string) => structurePlanRunner.connectionInUse(id) || materialApplicationRunner.connectionInUse(id) || materialUpdateRunner.connectionInUse(id) || bookCompletionRunner.connectionInUse(id) || runner.connectionInUse(id) || imageRunner?.connectionInUse(id) || bookReviewRunner.connectionInUse(id);
  const token = randomBytes(32).toString('hex');
  let origin = '', closing = false;
  const connectionRecovery = materialConnectionRecovery({ store, runner: materialApplicationRunner, connections,
    chatgpt: chatgpt?.host.connections, copilot: copilot?.host.connections,
    assertIdle(projectId) { if (closing) throw new DomainError('APP_CLOSING', 'Application closing.'); assertProjectIdle(projectId); } });
  const completionConnectionRecovery = bookCompletionConnectionRecovery({ store, runner: bookCompletionRunner, connections,
    chatgpt: chatgpt?.host.connections, copilot: copilot?.host.connections,
    assertIdle(projectId) { if (closing) throw new DomainError('APP_CLOSING', 'Application closing.'); assertProjectIdle(projectId); } });
  const completionsApi = bookCompletionApi({ store, runner: bookCompletionRunner, body, shape, json, connectionRecovery: completionConnectionRecovery });
  const materialUpdatesApi = materialUpdateApi({ store, runner: materialApplicationRunner, body, shape, json, connectionRecovery,
    assertOtherWorkIdle(projectId) { structurePlanRunner.assertProjectIdle(projectId); bookCompletionRunner.assertProjectIdle(projectId); imageRunner?.assertProjectIdle(projectId); } });
  const structurePlansApi = structurePlanApi({ store, runner: structurePlanRunner, body, shape, json,
    assertOtherWorkIdle(projectId) { materialApplicationRunner.assertProjectIdle(projectId); materialUpdateRunner.assertProjectIdle(projectId);
      bookCompletionRunner.assertProjectIdle(projectId); imageRunner?.assertProjectIdle(projectId); bookReviewRunner.assertProjectIdle(projectId); } });
  let mutation: Promise<unknown> = Promise.resolve();
  const controls = new Set<Promise<void>>();
  const requests = new Set<Promise<void>>();
  const serial = <T>(operation: () => Promise<T>) => {
    const next = mutation.then(operation, operation); mutation = next.catch(() => {}); return next;
  };
  const secured = (request: IncomingMessage) => {
    const actual = request.headers['x-novel-session'];
    return typeof actual === 'string' && /^[a-f0-9]{64}$/u.test(actual) && timingSafeEqual(Buffer.from(actual), Buffer.from(token));
  };
  async function api(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    const method = request.method ?? 'GET';
    if (path === '/api/session' && method === 'GET') {
      json(response, 200, { token, version: updates.snapshot().current, capabilities: { api: true, ...(options.localModels ? { localModels: true } : {}), chatgpt: !!chatgpt, copilot: !!copilot, fixture: options.allowFixture ?? false, extensions: !!options.extensions, images: !!imageRunner } }); return;
    }
    if (!secured(request)) throw new DomainError('FORBIDDEN', 'Invalid local session.');
    if (path === '/api/updates' && method === 'GET') { json(response, 200, updates.snapshot()); return; }
    if (method === 'POST' && ['/api/updates/check', '/api/updates/install', '/api/updates/cancel'].includes(path)) {
      const input = await body(request, 1024);
      shape(input, path.endsWith('/install') ? ['version', 'sha256'] : []);
      const state = path.endsWith('/check') ? updates.check() : path.endsWith('/cancel') ? await updates.cancel() :
        updates.install(input.version, input.sha256);
      if (!state) json(response, 409, { error: { code: 'UPDATE_CHANGED', message: '版本状态已变化，请重新检查更新。' } });
      else json(response, 200, state);
      return;
    }
    if (await coversApi(request, response, path)) return;
    if (imagesApi && await imagesApi(request, response, path)) return;
    if (options.extensions && path.startsWith('/api/extensions')) {
      const host = options.extensions;
      if (path === '/api/extensions' && method === 'GET') { json(response, 200, host.catalog()); return; }
      const skill = /^\/api\/extensions\/skills\/([^/]+)$/u.exec(path);
      if (skill && method === 'GET') { json(response, 200, { skill: store.getSkill(skill[1]!) }); return; }
      if (path === '/api/extensions/skills' && method === 'POST') {
        const input = await body(request, 4_194_304); shape(input, ['files'], ['id', 'expectedVersionId', 'enabled']);
        json(response, 200, { skill: publicSkill(store.installSkill(input as unknown as Parameters<NovelStoreApi['installSkill']>[0])) }); return;
      }
      const enabled = /^\/api\/extensions\/(skills|servers)\/([^/]+)\/enabled$/u.exec(path);
      if (enabled && method === 'POST') {
        const input = await body(request); shape(input, ['enabled']);
        if (typeof input.enabled !== 'boolean') throw new DomainError('INVALID_EXTENSION_INPUT', 'Boolean required.');
        const kind = enabled[1] === 'skills' ? 'skill' : 'mcp';
        store.setExtensionEnabled(kind, enabled[2]!, input.enabled);
        json(response, 200, kind === 'skill' ? { skill: publicSkill(store.getSkill(enabled[2]!)) } : { server: publicMcp(store.getMcpServer(enabled[2]!)) }); return;
      }
      if (path === '/api/extensions/mcp/discover' && method === 'POST') {
        const stop = new AbortController(), disconnected = () => stop.abort(); response.once('close', disconnected);
        try {
          const input = await body(request); shape(input, ['displayName', 'transport'], ['id', 'secrets', 'keepCredential']);
          json(response, 200, await host.discover(input as unknown as Parameters<ExtensionHost['discover']>[0], stop.signal));
        } catch (failure) { if (stop.signal.aborted) throw new DomainError('CANCELLED', 'Discovery cancelled.'); throw failure; }
        finally { response.off('close', disconnected); } return;
      }
      if (path === '/api/extensions/mcp/install' && method === 'POST') {
        const input = await body(request); shape(input, ['discoveryId', 'toolNames', 'enabled']);
        if (typeof input.discoveryId !== 'string') throw new DomainError('INVALID_EXTENSION_INPUT', 'Discovery required.');
        json(response, 200, { server: await host.install(input.discoveryId, input.toolNames as string[], input.enabled as boolean) }); return;
      }
      throw new DomainError('NOT_FOUND', 'Unknown extension route.');
    }
    if (path.startsWith('/api/chatgpt/') && chatgpt) {
      const host = chatgpt.host;
      if (path === '/api/chatgpt/accounts' && method === 'GET') { json(response, 200, { accounts: await host.accounts() }); return; }
      if (path === '/api/chatgpt/sign-in' && method === 'POST') {
        const input = await body(request); shape(input, [], ['registrationId', 'enablePlanUsage']);
        const result = await host.begin(origin, input);
        response.setHeader('Set-Cookie', result.cookie); json(response, 200, result.payload); return;
      }
      const attempt = /^\/api\/chatgpt\/attempts\/([^/]+)(\/cancel)?$/u.exec(path);
      if (attempt && method === (attempt[2] ? 'POST' : 'GET')) {
        if (attempt[2]) { shape(await body(request), []); json(response, 200, await host.cancelAndWait(attempt[1]!)); return; }
        json(response, 200, host.status(attempt[1]!)); return;
      }
      const account = /^\/api\/chatgpt\/accounts\/([^/]+)\/(models|welcome|logout)$/u.exec(path);
      if (account) {
        const id = account[1]!, action = account[2];
        if (action === 'models' && method === 'GET') {
          const stop = new AbortController(); const disconnected = () => stop.abort(); response.once('close', disconnected);
          try { json(response, 200, { models: await host.models(id, stop.signal) }); }
          finally { response.off('close', disconnected); } return;
        }
        if (method === 'POST' && ['welcome', 'logout'].includes(action!)) {
          shape(await body(request), []);
          if (action === 'welcome') {
            const selected = await host.account(id);
            if (!selected.planEnabled) throw new DomainError('PLAN_USAGE_DISABLED', 'Plan use not enabled.');
            host.connections.acknowledgeWelcome(id); json(response, 200, { acknowledged: true });
          } else {
            const unblock = host.blockAccount(id);
            try {
              const ids = host.connections.list().filter(item => item.profile.registrationId === id).map(item => item.id);
              await structurePlanRunner.pauseConnections(ids); await materialApplicationRunner.pauseConnections(ids); await materialUpdateRunner.pauseConnections(ids);
              await bookCompletionRunner.pauseConnections(ids);
              await Promise.all([runner.pauseConnections(ids), bookReviewRunner.pauseConnections(ids), imageRunner?.pauseConnections(ids)]);
              json(response, 200, await host.logout(id));
            } finally { unblock(); }
          }
          return;
        }
      }
      if (path === '/api/chatgpt/connections' && method === 'POST') {
        const input = await body(request); shape(input, ['displayName', 'registrationId', 'modelId'], ['id', 'imageInput']);
        if (typeof input.registrationId !== 'string' || typeof input.modelId !== 'string') throw new DomainError('INVALID_CONNECTION', 'Invalid account/model.');
        if (typeof input.id === 'string' && connectionInUse(input.id)) throw new DomainError('CONNECTION_IN_USE', 'Pause first.');
        if (host.connections.needsWelcome(input.registrationId)) throw new DomainError('WELCOME_REQUIRED', 'Acknowledge plan usage.');
        const models = await host.models(input.registrationId);
        if (!models.some(model => model.slug === input.modelId)) throw new DomainError('MODEL_NOT_AVAILABLE', 'Select an available model.');
        json(response, 200, { connection: host.connections.upsert(input as unknown as Parameters<typeof host.connections.upsert>[0]) }); return;
      }
      throw new DomainError('NOT_FOUND', 'Unknown account route.');
    }
    if (path.startsWith('/api/copilot/') && copilot) {
      const host = copilot.host;
      if (path === '/api/copilot/accounts' && method === 'GET') { json(response, 200, { accounts: await host.accounts() }); return; }
      if (path === '/api/copilot/login' && method === 'POST') {
        const input = await body(request); shape(input, [], ['accountId']);
        if (input.accountId !== undefined && typeof input.accountId !== 'string') throw new DomainError('INVALID_INPUT', 'Invalid account.');
        json(response, 200, await host.begin(input as { accountId?: string })); return;
      }
      const attempt = /^\/api\/copilot\/login\/([^/]+)(?:\/(poll|cancel))?$/u.exec(path);
      if (attempt && method === (attempt[2] ? 'POST' : 'GET')) {
        if (!attempt[2]) { json(response, 200, host.status(attempt[1]!)); return; }
        shape(await body(request), []);
        json(response, 200, await (attempt[2] === 'poll' ? host.poll(attempt[1]!) : host.cancelAndWait(attempt[1]!))); return;
      }
      const account = /^\/api\/copilot\/accounts\/([^/]+)\/(models|acknowledge|logout)$/u.exec(path);
      if (account) {
        const id = account[1]!, action = account[2];
        if (action === 'models' && method === 'GET') {
          const stop = new AbortController(), disconnected = () => stop.abort(); response.once('close', disconnected);
          try { json(response, 200, { models: await host.models(id, stop.signal) }); }
          finally { response.off('close', disconnected); } return;
        }
        if (action === 'acknowledge' && method === 'POST') {
          const input = await body(request); shape(input, ['experimental', 'subscriptionUsage']);
          if (input.experimental !== true || input.subscriptionUsage !== true) throw new DomainError('EXPERIMENTAL_REQUIRED', 'Explicit consent required.');
          await host.acknowledge(id, { experimental: true, subscriptionUsage: true }); json(response, 200, { acknowledged: true }); return;
        }
        if (action === 'logout' && method === 'POST') {
          shape(await body(request), []);
          const unblock = host.blockAccount(id);
          try {
            const ids = host.connections.list().filter(item => item.profile.accountId === id).map(item => item.id);
            await structurePlanRunner.pauseConnections(ids); await materialApplicationRunner.pauseConnections(ids); await materialUpdateRunner.pauseConnections(ids);
            await bookCompletionRunner.pauseConnections(ids);
            await Promise.all([runner.pauseConnections(ids), bookReviewRunner.pauseConnections(ids), imageRunner?.pauseConnections(ids)]);
            json(response, 200, await host.logout(id));
          } finally { unblock(); }
          return;
        }
      }
      if (path === '/api/copilot/connections' && method === 'POST') {
        const input = await body(request); shape(input, ['displayName', 'accountId', 'modelId'], ['id']);
        if (typeof input.accountId !== 'string' || typeof input.modelId !== 'string') throw new DomainError('INVALID_CONNECTION', 'Invalid account/model.');
        if (typeof input.id === 'string' && connectionInUse(input.id)) throw new DomainError('CONNECTION_IN_USE', 'Pause first.');
        const models = await host.models(input.accountId);
        if (!models.some(model => model.id === input.modelId)) throw new DomainError('MODEL_NOT_AVAILABLE', 'Select an available model.');
        json(response, 200, { connection: host.connections.upsert(input as unknown as Parameters<typeof host.connections.upsert>[0]) }); return;
      }
      throw new DomainError('NOT_FOUND', 'Unknown account route.');
    }
    if (path === '/api/backups/inspect' && method === 'POST') {
      const stop = new AbortController(), disconnected = () => stop.abort(); response.once('close', disconnected);
      try { json(response, 200, await backups.inspect(request, stop.signal)); }
      catch (failure) { if (stop.signal.aborted) throw new DomainError('CANCELLED', 'Inspection cancelled.'); throw failure; }
      finally { response.off('close', disconnected); } return;
    }
    const inspection = /^\/api\/backups\/inspections\/([^/]+)$/u.exec(path);
    if (inspection && method === 'DELETE') { await backups.cancel(inspection[1]!); json(response, 200, { cancelled: true }); return; }
    if (path === '/api/backups/import' && method === 'POST') {
      const input = await body(request); shape(input, ['inspectionId', 'mode']);
      if (typeof input.inspectionId !== 'string' || !['import', 'replace'].includes(String(input.mode))) throw new DomainError('INVALID_INPUT', 'Choose an inspected backup.');
      const result = await backups.consume(input.inspectionId, (path, preview) => {
        if (input.mode === 'replace') assertProjectIdle(preview.project.id);
        return backups.restore(path, { mode: input.mode as 'import' | 'replace',
          ...(preview.target ? { expectedProjectFingerprint: preview.target.fingerprint } : {}) });
      });
      json(response, 200, result); return;
    }
    if (path === '/api/projects' && method === 'GET') { json(response, 200, { projects: store.listProjects().map(projectSummary) }); return; }
    if (path === '/api/projects' && method === 'POST') {
      const input = await body(request); shape(input, ['title', 'brief', 'genres']);
      json(response, 201, { project: store.createProject(input as unknown as Parameters<NovelStoreApi['createProject']>[0]) }); return;
    }
    if (options.localModels && path === '/api/local/models' && method === 'POST') {
      const input = await body(request); shape(input, ['provider']);
      json(response, 200, await cancellableRead(response, signal => options.localModels!.models(input.provider, signal))); return;
    }
    if (options.localModels && path === '/api/local/connections' && method === 'POST') {
      const input = await body(request); shape(input, ['catalogId', 'modelId', 'subscriptionUsage']);
      const { catalogId, modelId, subscriptionUsage } = input;
      json(response, 200, { connection: options.localModels.add({ catalogId, modelId, subscriptionUsage }) }); return;
    }
    if (path === '/api/connections' && method === 'GET') { json(response, 200, { connections: [
      ...connections.list().map(item => ({ ...item, kind: 'api' })), ...(chatgpt?.host.connections.list() ?? []),
      ...(copilot?.host.connections.list() ?? []), ...(options.localModels?.list() ?? []),
    ] }); return; }
    if (path === '/api/openrouter/models' && method === 'POST') {
      const input = await body(request); shape(input, [], ['apiKey', 'connectionId']);
      json(response, 200, await cancellableRead(response, signal => connections.listOpenRouterModels(input, signal))); return;
    }
    if (path === '/api/openrouter/connections' && method === 'POST') {
      const input = await body(request); shape(input, ['modelId'], ['id', 'displayName', 'apiKey']);
      if (typeof input.id === 'string' && connectionInUse(input.id)) throw new DomainError('CONNECTION_IN_USE', 'Pause active work first.');
      json(response, 200, { connection: await cancellableRead(response, signal => connections.upsertOpenRouter(input as unknown as Parameters<ConnectionStore['upsertOpenRouter']>[0], signal)) }); return;
    }
    if (path === '/api/billing' && method === 'GET') {
      const params = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams, input: Record<string, string | number> = {};
      for (const [name, value] of params) {
        if (!['projectId', 'jobId', 'imageTaskId', 'imageStage', 'bookReviewTaskId', 'creationUpdateTaskId', 'bookCompletionTaskId', 'structurePlanTaskId', 'source', 'modelId', 'operation', 'from', 'to', 'cursor', 'limit'].includes(name) || Object.hasOwn(input, name))
          throw new DomainError('INVALID_BILLING_FILTER', 'Invalid filter.');
        if (['from', 'to', 'limit'].includes(name)) {
          if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new DomainError('INVALID_BILLING_FILTER', 'Invalid range.');
          input[name] = Number(value);
        } else input[name] = value;
      }
      json(response, 200, store.listBillingRequests(input as BillingFilters)); return;
    }
    const billingMatch = /^\/api\/billing\/requests\/([^/]+)(\/reconcile)?$/u.exec(path);
    if (billingMatch && ((!billingMatch[2] && method === 'GET') || (billingMatch[2] && method === 'POST'))) {
      let billing = store.getBillingRequest(billingMatch[1]!);
      if (billingMatch[2]) {
        shape(await body(request), []);
        if (!reconciliation(billing).eligible) throw new DomainError('BILLING_RECONCILIATION_UNAVAILABLE', 'No safe reconciliation binding.');
        // Reserve before credential decryption or any network I/O. The ticket
        // is host-only; request bodies cannot choose a generation or a price.
        const ticket = store.beginBillingReconciliation(billing.id, billing.revision!);
        let observation;
        try {
          observation = await cancellableRead(response, signal => connections.reconcileOpenRouter(ticket.connectionId, ticket.connectionRevision, ticket.generationId, signal));
        } catch (error) {
          // Awaiting the read proves its response reader/cancellation has joined.
          store.closeBillingReconciliation(ticket); throw error;
        }
        // A persistence error retains its obligation; never release a received
        // result's capacity in a generic finally block.
        billing = store.finishBillingReconciliation(ticket, observation);
      }
      json(response, 200, { request: billing, reconciliation: reconciliation(billing) }); return;
    }
    if (path === '/api/connections' && method === 'POST') {
      const input = await body(request); shape(input, ['displayName', 'profile'], ['id', 'apiKey']);
      if (typeof input.id === 'string' && connectionInUse(input.id)) throw new DomainError('CONNECTION_IN_USE', 'Pause active work first.');
      json(response, 200, { connection: await connections.upsert(input as unknown as Parameters<ConnectionStore['upsert']>[0]) }); return;
    }
    const connectionMatch = /^\/api\/connections\/([^/]+)$/u.exec(path);
    if (connectionMatch && method === 'DELETE') {
      if (connectionInUse(connectionMatch[1]!)) throw new DomainError('CONNECTION_IN_USE', 'Pause active work first.');
      const id = connectionMatch[1]!;
      const deleted = isLocalConnection(id) && options.localModels ? options.localModels.delete(id) :
        isChatGptConnection(id) && chatgpt ? chatgpt.host.connections.delete(id) :
        isCopilotConnection(id) && copilot ? copilot.host.connections.delete(id) : connections.delete(id);
      if (!deleted) throw new DomainError('CONNECTION_NOT_FOUND', 'Connection missing.');
      json(response, 200, { deleted: true }); return;
    }
    const match = /^\/api\/projects\/([^/]+)(?:\/(.*))?$/u.exec(path);
    if (!match) throw new DomainError('NOT_FOUND', 'Unknown route.');
    const projectId = match[1]!, rest = match[2] ?? '';
    if (rest === 'desk' && method === 'GET') { json(response, 200, desk.index(store, projectId)); return; }
    if (rest === 'desk/collections' && method === 'GET') { json(response, 200, desk.collections(store, projectId)); return; }
    if (rest === 'desk/import' && method === 'POST') {
      json(response, 200, desk.import(store, projectId, await body(request, personalFileLimit + 1024))); return;
    }
    const history = /^desk\/history\/([^/]+)\/([1-9]\d*)$/u.exec(rest);
    if (history && method === 'GET') {
      json(response, 200, store.getWritingEntry(projectId, history[1]!, Number(history[2]))); return;
    }
    const documentMatch = /^desk\/(draft|source)\/([^/]+)$/u.exec(rest);
    if (documentMatch && method === 'GET') {
      const source = documentMatch[2]!;
      json(response, 200, documentMatch[1] === 'draft' ? desk.draft(store, projectId, source) : publishedSource(store, projectId, source)); return;
    }
    if (method === 'POST' && rest.startsWith('desk/')) {
      const input = await body(request, 650_000);
      if (rest === 'desk/download') { json(response, 200, desk.download(store, projectId, input)); return; }
      if (rest === 'desk/draft') { json(response, 200, desk.save(store, projectId, input)); return; }
      if (rest === 'desk/mark') { json(response, 201, desk.mark(store, projectId, input)); return; }
      if (rest === 'desk/unmark') { json(response, 200, desk.removeMark(store, projectId, input)); return; }
      if (rest === 'desk/search') { json(response, 200, findPassages(store, projectId, input)); return; }
      throw new DomainError('NOT_FOUND', 'Unknown workspace operation.');
    }
    if (method === 'POST' && (/^(jobs|revisions|selections|network\/revisions|book-reviews|book-completions|manuscripts\/import)$/u.test(rest)
      || /^(jobs|book-reviews|book-completions)\/[^/]+\/(resume|retry-repair-verification)$/u.test(rest))) {
      structurePlanRunner.assertProjectIdle(projectId); materialApplicationRunner.assertProjectIdle(projectId); materialUpdateRunner.assertProjectIdle(projectId);
    }
    const issueVisual = /^book-reviews\/([^/]+)\/issues\/([^/]+)\/visual$/u.exec(rest);
    if (issueVisual && method === 'GET') {
      const query = new URL(request.url ?? '/', origin).searchParams, keys = [...query.keys()];
      if (keys.length !== 2 || !keys.includes('version') || !keys.includes('hash') || !/^[1-9][0-9]*$/u.test(query.get('version') ?? ''))
        throw new DomainError('INVALID_BOOK_REVIEW_QUERY', 'An exact issue version and hash are required.');
      json(response, 200, store.getBookIssueVisualEvidence(projectId, issueVisual[1]!, {
        issueId: issueVisual[2]!, version: Number(query.get('version')), hash: query.get('hash')!,
      })); return;
    }
    if (repairTargetsApi(request, response, projectId, rest)) return;
    if (await booksApi(request, response, projectId, rest)) return;
    if (await completionsApi(request, response, projectId, rest)) return;
    if (await materialUpdatesApi(request, response, projectId, rest)) return;
    if (await structurePlansApi(request, response, projectId, rest)) return;
    const receivedResult = /^received-results(?:\/([^/]+)(\/export)?)?$/u.exec(rest);
    if (receivedResult && method === 'GET') {
      store.getProject(projectId);
      const query = new URL(request.url ?? '/', origin).searchParams, resultId = receivedResult[1];
      const allowed = resultId ? receivedResult[2] ? ['format'] : [] : ['offset', 'limit', 'jobId'];
      const seen = new Set<string>();
      for (const [key] of query) {
        if (!allowed.includes(key) || seen.has(key)) throw new DomainError('INVALID_SUBMISSION_QUERY', 'Invalid received result query.');
        seen.add(key);
      }
      if (resultId) {
        const receipt = store.getReceivedModelSubmission(projectId, resultId);
        if (!receivedResult[2]) { json(response, 200, { receipt }); return; }
        const format = query.get('format') ?? 'json';
        if (!['json', 'txt'].includes(format)) throw new DomainError('INVALID_SUBMISSION_QUERY', 'Invalid received result format.');
        const content = format === 'json' ? JSON.stringify(receipt, null, 2) : receivedResultText(receipt);
        if (content === null) throw new DomainError('MODEL_SUBMISSION_TEXT_UNAVAILABLE', 'No single text submission.');
        response.writeHead(200, { 'Content-Type': format === 'json' ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
          'Content-Disposition': attachment(`已接收结果-${receipt.id}.${format}`), 'Content-Length': Buffer.byteLength(content), 'Cache-Control': 'no-store' });
        response.end(content); return;
      }
      const pageNumber = (key: string, fallback: number, maximum: number) => {
        const text = query.get(key); if (text === null) return fallback;
        const value = Number(text);
        if (!/^(0|[1-9][0-9]*)$/u.test(text) || !Number.isSafeInteger(value) || value > maximum || key === 'limit' && value < 1) throw new DomainError('INVALID_SUBMISSION_QUERY', 'Invalid received result page.');
        return value;
      };
      const offset = pageNumber('offset', 0, Number.MAX_SAFE_INTEGER), limit = pageNumber('limit', 20, 50), jobId = query.get('jobId');
      if (jobId !== null) store.getJob(projectId, jobId);
      const result = store.listReceivedModelSubmissions(projectId, { offset, limit, ...(jobId === null ? {} : { jobId }) });
      json(response, 200, { ...result, items: result.items.map(receivedResultSummary) }); return;
    }
    if (rest === 'creation' && method === 'GET') {
      const state = store.getProjectCreation(projectId), design = store.getCurrentApprovedCreationDesign(projectId);
      const updateEvidence = design && isUpdatedCreationDesignRef(design.ref) ? store.getMaterialUpdateDesignEvidence(projectId, design.ref) : null;
      json(response, 200, { state, design, updateEvidence, ...(state?.intake ? { intake: store.getProjectMaterialIntake(projectId) } : {}) }); return;
    }
    if (rest === 'creation/rounds' && method === 'GET') {
      const query = materialQuery(request, ['before', 'limit']);
      const parsed: {before?:number;limit?:number} = {};
      for (const [name, value] of query) {
        if (!/^\d+$/u.test(value)) throw new DomainError('INVALID_CREATION_ROUND', 'Invalid creation history page.');
        if (name === 'before') parsed.before = Number(value); else parsed.limit = Number(value);
      }
      json(response, 200, store.listCreationRounds(projectId, parsed)); return;
    }
    const creationRound = /^creation\/rounds\/(\d+)$/u.exec(rest);
    if (creationRound && method === 'GET') {
      materialQuery(request, []);
      json(response, 200, store.getCreationRound(projectId, Number(creationRound[1]))); return;
    }
    const creationRestart = /^jobs\/([^/]+)\/creation\/restart$/u.exec(rest);
    if (creationRestart && method === 'GET') {
      materialQuery(request, []);
      const restart = store.getCreationRestart(projectId, creationRestart[1]!);
      const describe = (value: ReturnType<NovelStoreApi['getMaterialVersion']>) => ({
        source: { materialId: value.materialId, version: value.version, hash: value.hash }, title: value.title, purpose: value.purpose,
      });
      json(response, 200, { restart, currentMaterials: restart?.selectedSources.map(ref => describe(store.getMaterialVersion(projectId, ref))) ?? [],
        selectedMaterials: restart ? store.getSelectedMaterials(projectId).map(describe) : [] }); return;
    }
    if (creationRestart && method === 'POST') {
      const input = await body(request); shape(input, ['requestId', 'expected', 'project', 'sources']);
      if (closing) throw new DomainError('APP_CLOSING', 'Application closing.');
      assertProjectIdle(projectId);
      const result = store.restartCreation(projectId, creationRestart[1]!, input as unknown as CreationRestartInput);
      json(response, 200, { job: publicJob(result.job), creation: { mode: result.creation.mode,
        state: creationSummary(result.creation.state), design: result.creation.design ?? null }, replayed: result.replayed }); return;
    }
    const creationJob = /^jobs\/([^/]+)\/creation$/u.exec(rest);
    if (creationJob && method === 'GET') {
      const binding = store.getJobCreation(projectId, creationJob[1]!);
      const design = store.getRunCreativeDesign(projectId, creationJob[1]!);
      const updateEvidence = design && isUpdatedCreationDesignRef(design.ref) ? store.getMaterialUpdateDesignEvidence(projectId, design.ref) : null;
      json(response, 200, { mode: binding.mode, state: binding.state ?? null, design, updateEvidence, ...(binding.state?.intake ? { intake: store.getMaterialIntake(projectId, creationJob[1]!).results } : {}) }); return;
    }
    if (rest === 'network/query' && method === 'POST') {
      const input = await body(request, NETWORK_QUERY_LIMITS.requestBytes);
      if (response.destroyed) throw new DomainError('CANCELLED', 'Network query cancelled.');
      json(response, 200, store.queryStoryNetwork(projectId, input as NetworkQueryRequest)); return;
    }
    if (rest === 'network/filter-options' && method === 'POST') {
      const input = await body(request, NETWORK_QUERY_LIMITS.requestBytes);
      if (response.destroyed) throw new DomainError('CANCELLED', 'Network filter options cancelled.');
      json(response, 200, store.queryStoryNetworkFilterOptions(projectId, input as NetworkFilterOptionsRequest)); return;
    }
    if (rest === 'network/source' && method === 'POST') {
      const input = await body(request, NETWORK_QUERY_LIMITS.requestBytes);
      if (response.destroyed) throw new DomainError('CANCELLED', 'Network source cancelled.');
      json(response, 200, store.readStoryNetworkSource(projectId, input as NetworkSourceRequest)); return;
    }
    if (rest === 'network/revisions' && method === 'POST') {
      const input = await body(request, NETWORK_REVISION_LIMITS.requestBytes);
      shape(input, ['requestId', 'scope', 'scopeKey', 'target', 'chapter', 'expectedCandidateId', 'instruction', 'connectionId', 'budget']);
      if (response.destroyed) throw new DomainError('CANCELLED', 'Network revision cancelled.');
      const result = runner.reviseNetwork(projectId, input as unknown as Parameters<JobRunner['reviseNetwork']>[1]);
      json(response, result.replayed ? 200 : 201, { job: publicJob(result.job), replayed: result.replayed }); return;
    }
    const networkRevisionSource = /^jobs\/([^/]+)\/network-source$/u.exec(rest);
    if (networkRevisionSource && method === 'GET') {
      json(response, 200, { source: store.getNetworkRevisionSource(projectId, networkRevisionSource[1]!) }); return;
    }
    if (rest === 'reading/packages' && method === 'POST') {
      const input = await body(request); shape(input, ['chapter', 'contextChapters', 'expectedCandidateId']);
      if (response.destroyed) throw new DomainError('CANCELLED', 'Reading preparation cancelled.');
      const summary = readings.create(projectId, input.chapter as number, input.contextChapters as number, input.expectedCandidateId as string, request.headers['x-novel-reading'] as string | undefined);
      json(response, 201, { package: summary }); return;
    }
    if (rest === 'reading/packages/import' && method === 'POST') {
      const input = await body(request, 64 * 1024 * 1024);
      if (response.destroyed) throw new DomainError('CANCELLED', 'Reading import cancelled.');
      json(response, 201, { package: readings.import(projectId, input, request.headers['x-novel-reading'] as string | undefined) }); return;
    }
    const reading = /^reading\/packages\/([^/]+)(?:\/(reader|moderator|reviews|sample))?$/u.exec(rest);
    if (reading && method === 'DELETE' && !reading[2]) { readings.release(projectId, reading[1]!); json(response, 200, { released: true }); return; }
    if (reading && method === 'GET' && (reading[2] === 'reader' || reading[2] === 'moderator')) {
      const result = readings.download(projectId, reading[1]!, reading[2]);
      response.writeHead(200, { 'Content-Type': result.type, 'Content-Disposition': attachment(result.filename),
        'Content-Length': Buffer.byteLength(result.text), 'Cache-Control': 'no-store' });
      response.end(result.text); return;
    }
    if (reading && method === 'POST' && reading[2] === 'sample') {
      const input = await body(request, 4096); shape(input, ['sampleId', 'source']);
      json(response, 200, readings.sample(projectId, reading[1]!, input.sampleId, input.source)); return;
    }
    if (reading && method === 'POST' && reading[2] === 'reviews') {
      const input = await body(request, 8 * 1024 * 1024 + 1024); shape(input, ['reviews']);
      if (response.destroyed) throw new DomainError('CANCELLED', 'Reading review collection cancelled.');
      json(response, 200, { summary: readings.summarize(projectId, reading[1]!, input.reviews as unknown[]) }); return;
    }
    if (rest === 'materials/inspect' && method === 'POST') {
      const query = materialQuery(request, ['filename','format','encoding']);
      const stop = new AbortController(), disconnected = () => stop.abort(); response.once('close', disconnected);
      try { json(response, 200, await materials.inspect(projectId, request, { filename: query.get('filename') ?? '',
        format: (query.get('format') ?? 'txt') as MaterialFormat, encoding: (query.get('encoding') ?? 'utf-8') as MaterialEncoding }, stop.signal)); }
      catch (error) { if (stop.signal.aborted) throw new DomainError('CANCELLED', 'Material upload cancelled.'); throw error; }
      finally { response.off('close', disconnected); } return;
    }
    const materialInspection = /^materials\/inspections\/([^/]+)(\/(?:text|image))?$/u.exec(rest);
    if (materialInspection && !materialInspection[2] && method === 'DELETE') { await materials.cancel(projectId, materialInspection[1]!); json(response, 200, { cancelled: true }); return; }
    if (materialInspection?.[2] === '/image' && method === 'GET') {
      materialQuery(request, []); const bytes = await materials.image(projectId, materialInspection[1]!);
      response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': bytes.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); response.end(bytes); return;
    }
    if (materialInspection?.[2] === '/text' && method === 'GET') { const { offset, limit } = materialPage(materialQuery(request, ['offset','limit'])); json(response, 200, await materials.page(projectId, materialInspection[1]!, offset, limit)); return; }
    if (rest === 'materials/save' && method === 'POST') {
      const input = await body(request); shape(input, ['inspectionId','metadata']);
      if (typeof input.inspectionId !== 'string') throw new DomainError('INVALID_MATERIAL', 'Choose an inspected material.');
      json(response, 201, { material: await materials.confirm(projectId, input.inspectionId, input.metadata as ConfirmMaterialInput) }); return;
    }
    if (rest === 'materials/update' && method === 'POST') {
      const input = await body(request); shape(input, ['materialId','expected','filename','title','sourceNote','format','encoding','purpose','selected','hidden'], ['acceptedTextOnly','imageReference']);
      json(response, 200, { material: store.saveMaterial(projectId, input as unknown as SaveMaterialInput) }); return;
    }
    if (rest === 'materials' && method === 'GET') {
      const query = materialQuery(request, ['query','cursor','purpose','selected','includeHidden','limit']);
      const filter: MaterialListQuery = {};
      for (const [key,value] of query) {
        if (key === 'query' || key === 'cursor') filter[key] = value;
        else if (key === 'purpose') filter.purpose = value as MaterialListQuery['purpose'];
        else if (key === 'selected' || key === 'includeHidden') { if (!['true','false'].includes(value)) throw new DomainError('INVALID_MATERIAL_QUERY', 'Invalid material filter.'); filter[key] = value === 'true'; }
        else if (key === 'limit') filter.limit = Number(value);
        else throw new DomainError('INVALID_MATERIAL_QUERY', 'Unknown material filter.');
      }
      json(response, 200, store.listMaterials(projectId, filter)); return;
    }
    if (['materials/version','materials/text','materials/original','materials/image'].includes(rest) && method === 'GET') {
      const query = materialQuery(request, ['materialId','version','hash', ...(rest === 'materials/text' ? ['offset','limit'] : [])]);
      const source: MaterialVersionRef = { materialId: query.get('materialId') ?? '', version: Number(query.get('version')), hash: query.get('hash') ?? '' };
      const material = store.getMaterialVersion(projectId, source);
      if (rest === 'materials/text') { const { offset, limit } = materialPage(query); json(response, 200, store.readMaterialText(projectId, source, offset, limit)); }
      else if (rest === 'materials/original') { const raw = store.getMaterialBytes(projectId, source); response.writeHead(200, { 'Content-Type':'application/octet-stream', 'Content-Disposition':attachment(material.filename), 'Content-Length': raw.length, 'Cache-Control':'no-store' }); response.end(raw); }
      else if (rest === 'materials/image') { const bytes = store.getMaterialImageBytes(projectId, source); response.writeHead(200, { 'Content-Type':'image/png', 'Content-Length':bytes.length, 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff' }); response.end(bytes); }
      else json(response, 200, { material });
      return;
    }
    if (rest === 'creation/conflicts/resolve' && method === 'POST') {
      const input = await body(request); shape(input, ['expected','resolution']); assertProjectIdle(projectId);
      json(response, 200, { state: store.resolveMaterialConflict(projectId, input.expected as {revision:number;hash:string}, input.resolution as {conflictId:string;decision:string;reason:string}) }); return;
    }
    const intakeJob = /^jobs\/([^/]+)\/materials$/u.exec(rest);
    if (intakeJob && method === 'GET') { json(response, 200, store.getMaterialIntake(projectId, intakeJob[1]!)); return; }
    if (rest === 'manuscripts/inspect' && method === 'POST') {
      const query = new URL(request.url ?? '/', origin).searchParams;
      const stop = new AbortController(), disconnected = () => stop.abort(); response.once('close', disconnected);
      try { json(response, 200, await manuscripts.inspect(projectId, request, { filename: query.get('filename') ?? '',
        format: (query.get('format') ?? 'txt') as ManuscriptFormat, encoding: (query.get('encoding') ?? 'utf-8') as ManuscriptEncoding,
        split: (query.get('split') ?? 'auto') as ManuscriptSplit }, stop.signal)); }
      catch (failure) { if (stop.signal.aborted) throw new DomainError('CANCELLED', 'Source upload cancelled.'); throw failure; }
      finally { response.off('close', disconnected); } return;
    }
    const sourceInspection = /^manuscripts\/inspections\/([^/]+)(\/text)?$/u.exec(rest);
    if (sourceInspection && !sourceInspection[2] && method === 'DELETE') { await manuscripts.cancel(projectId, sourceInspection[1]!); json(response, 200, { cancelled: true }); return; }
    if (sourceInspection && sourceInspection[2] && method === 'GET') {
      const { offset, limit } = pageQuery(request); json(response, 200, await manuscripts.page(projectId, sourceInspection[1]!, offset, limit)); return;
    }
    if (rest === 'manuscripts/import' && method === 'POST') {
      const input = await body(request); shape(input, ['inspectionId', 'sections']);
      if (typeof input.inspectionId !== 'string') throw new DomainError('INVALID_MANUSCRIPT', 'Choose an inspected source.');
      assertProjectIdle(projectId);
      json(response, 201, { job: publicJob(await manuscripts.confirm(projectId, input.inspectionId, input.sections as ManuscriptSection[])) }); return;
    }
    if (rest === 'manuscripts' && method === 'GET') { json(response, 200, { sources: store.listManuscriptSources(projectId) }); return; }
    const sourceMatch = /^manuscripts\/([^/]+)(?:\/(text|original))?$/u.exec(rest);
    if (sourceMatch && method === 'GET') {
      const sourceId = sourceMatch[1]!, source = store.getManuscriptSource(projectId, sourceId);
      if (sourceMatch[2] === 'original') {
        const raw = store.getManuscriptSourceBytes(projectId, sourceId);
        response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': attachment(source.filename), 'Content-Length': raw.length, 'Cache-Control': 'no-store' }); response.end(raw);
      } else if (sourceMatch[2] === 'text') { const { offset, limit } = pageQuery(request); json(response, 200, textPage(source.text, offset, limit)); }
      else { const { text: _text, ...metadata } = source; json(response, 200, { source: metadata }); }
      return;
    }
    if (rest === 'backup' && method === 'GET') {
      const stop = new AbortController(), disconnected = () => stop.abort(); response.once('close', disconnected);
      try {
        await backups.download(projectId, stop.signal, async (path, metadata, signal) => {
          response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="${encodeURIComponent(projectId)}.novelbackup"`, 'Content-Length': metadata.bytes });
          await pipeline(createReadStream(path), response, { signal });
        });
      } finally { response.off('close', disconnected); } return;
    }
    if (rest === 'restore-points' && method === 'GET') {
      const stop = new AbortController(), disconnected = () => stop.abort(); response.once('close', disconnected);
      try { json(response, 200, await backups.points(projectId, stop.signal)); } finally { response.off('close', disconnected); } return;
    }
    const restorePoint = /^restore-points\/([^/]+)\/restore$/u.exec(rest);
    if (restorePoint && method === 'POST') {
      const input = await body(request); shape(input, ['expectedProjectFingerprint']);
      if (typeof input.expectedProjectFingerprint !== 'string') throw new DomainError('INVALID_INPUT', 'Refresh the restore point.');
      assertProjectIdle(projectId);
      json(response, 200, await backups.restorePoint(projectId, restorePoint[1]!, input.expectedProjectFingerprint)); return;
    }
    if (rest === 'archive' && method === 'POST') {
      const input = await body(request); shape(input, ['archived']);
      if (typeof input.archived !== 'boolean') throw new DomainError('INVALID_INPUT', 'Choose archive state.');
      const archive = store.setProjectArchived(projectId, input.archived);
      if (input.archived) {
        await structurePlanRunner.stopProjectRuns(projectId); await materialApplicationRunner.stopProjectRuns(projectId); await materialUpdateRunner.stopProjectRuns(projectId);
        await bookCompletionRunner.stopProjectRuns(projectId);
        await Promise.all([runner.stopProjectRuns(projectId), imageRunner?.stopProjectRuns(projectId), bookReviewRunner.stopProjectRuns(projectId), coverManager.stopProjectRuns(projectId)]);
      }
      json(response, 200, { archive, project: projectSummary(store.getProject(projectId)) }); return;
    }
    if (options.extensions && rest === 'extensions') {
      store.getProject(projectId);
      if (method === 'GET') { json(response, 200, { selection: store.getProjectExtensions(projectId), catalog: options.extensions.catalog() }); return; }
      if (method === 'POST') {
        const input = await body(request); shape(input, ['selection']);
        store.setProjectExtensions(projectId, input.selection as Parameters<NovelStoreApi['setProjectExtensions']>[1]);
        json(response, 200, { selection: store.getProjectExtensions(projectId) }); return;
      }
    }
    const canonJob = /^jobs\/([^/]+)\/canon-reads(?:\/([^/]+))?$/u.exec(rest);
    if (canonJob && method === 'GET') {
      const jobId = canonJob[1]!, scopeId = canonJob[2];
      store.getJob(projectId, jobId);
      if (scopeId) {
        const manifest = store.getCanonReadManifest(projectId, scopeId);
        if (manifest.scope.jobId !== jobId) throw new DomainError('CANON_SCOPE_NOT_FOUND', 'This reading record does not belong to the task.');
        json(response, 200, { manifest }); return;
      }
      const beforeText = new URL(request.url ?? '/', origin).searchParams.get('before');
      if (beforeText !== null && (!/^[1-9][0-9]*$/u.test(beforeText) || !Number.isSafeInteger(Number(beforeText)))) throw new DomainError('INVALID_INPUT', 'Invalid reading history page.');
      const scopes = store.listCanonReadScopes(projectId, jobId, { before: beforeText === null ? undefined : Number(beforeText), limit: 50 });
      json(response, 200, { scopes, nextBefore: scopes.length === 50 ? scopes[scopes.length - 1]!.sequence : null }); return;
    }
    const extensionJob = /^jobs\/([^/]+)\/extensions(?:\/results\/([^/]+))?$/u.exec(rest);
    if (options.extensions && extensionJob && method === 'GET') {
      const jobId = extensionJob[1]!, artifactId = extensionJob[2];
      store.getJob(projectId, jobId);
      const query = new URL(request.url ?? '/', origin).searchParams;
      const number = (key: string, fallback?: number): number | undefined => {
        const value = query.get(key); if (value === null) return fallback;
        if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new DomainError('INVALID_EXTENSION_INPUT', 'Invalid page.');
        return Number(value);
      };
      if (artifactId) {
        json(response, 200, { artifact: store.readExtensionArtifact(projectId, jobId, artifactId, { offset: number('offset', 0), limit: number('length', 12_000) }) }); return;
      }
      const calls = store.listExtensionCallSummaries(projectId, jobId, { before: number('before'), limit: 50 });
      json(response, 200, { snapshot: publicExtensions(store.getJobExtensions(projectId, jobId)), calls,
        nextBefore: calls.length === 50 ? calls[calls.length - 1]!.sequence : null }); return;
    }
    if (!rest && method === 'GET') {
      const plan = store.getActivePlan(projectId);
      json(response, 200, { project: projectSummary(store.getProject(projectId)), archive: store.getProjectArchiveState(projectId), restoration: store.getRestorationState(projectId), canon: store.getCanon(projectId),
        writingPreferences: desk.writing(store, projectId),
        creationSummary: creationSummary(store.getProjectCreation(projectId)),
        activeDesignRef: store.getCurrentCreationDesignRef(projectId),
        planningCoverage: store.getPlanningCoverageView(projectId),
        planSummary: plan ? { id: plan.id, revision: plan.revision, plannedChapters: plan.nodes.filter(node => node.kind === 'chapter').length, sceneCount: plan.nodes.filter(node => node.kind === 'scene').length } : null,
        chapters: store.listChapterSummaries(projectId), jobs: store.listJobs(projectId).map(publicJob) }); return;
    }
    if (rest === 'plan' && method === 'GET') { json(response, 200, { plan: store.getActivePlan(projectId) }); return; }
    const amendmentMatch = /^plan-amendments(?:\/([^/]+))?$/u.exec(rest);
    if (amendmentMatch && method === 'GET') {
      const query = new URL(request.url ?? '/', origin).searchParams, seen = new Set<string>();
      for (const [name] of query) {
        if (amendmentMatch[1] || !['before', 'limit'].includes(name) || seen.has(name)) throw new DomainError('INVALID_INPUT', 'Invalid amendment history query.');
        seen.add(name);
      }
      if (amendmentMatch[1]) { json(response, 200, store.getPlanningAmendment(projectId, amendmentMatch[1])); return; }
      const positive = (key: string, fallback?: number) => {
        const value = query.get(key);
        if (value === null) return fallback;
        if (!/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new DomainError('INVALID_INPUT', 'Invalid amendment history page.');
        return Number(value);
      };
      const limit = positive('limit', 20)!;
      if (limit > 50) throw new DomainError('INVALID_INPUT', 'Amendment history page is too large.');
      json(response, 200, store.listPlanningAmendments(projectId, { before: positive('before'), limit })); return;
    }
    const versionMatch = /^chapters\/([1-9][0-9]*)\/versions(?:\/([^/]+))?$/u.exec(rest);
    if (versionMatch && method === 'GET') {
      const versions = store.listChapterVersions(projectId, Number(versionMatch[1]));
      if (versionMatch[2]) {
        const chapter = versions.find(item => item.candidateId === versionMatch[2]);
        if (!chapter) throw new DomainError('CHAPTER_NOT_FOUND', 'This chapter version does not exist.');
        json(response, 200, { chapter, checks: store.getChecks(projectId, chapter.candidateId) });
      } else {
        let currentCandidateId: string | null = null;
        try { currentCandidateId = store.getAcceptedChapter(projectId, Number(versionMatch[1])).candidateId; }
        catch (error) {
          // A published chapter can retain its versions after its official slot is removed.
          if (!(error instanceof DomainError) || error.code !== 'CHAPTER_NOT_FOUND' || versions.length === 0) throw error;
        }
        json(response, 200, { currentCandidateId, versions: versions.map(({ text, ...item }) => ({ ...item, characters: [...text].length, current: item.candidateId === currentCandidateId })) });
      }
      return;
    }
    const chapterMatch = /^chapters\/([1-9][0-9]*)$/u.exec(rest);
    if (chapterMatch && method === 'GET') {
      const chapter = store.getAcceptedChapter(projectId, Number(chapterMatch[1]));
      json(response, 200, { chapter, checks: store.getChecks(projectId, chapter.candidateId) }); return;
    }
    if (rest === 'export' && method === 'GET') {
      const params = new URL(request.url ?? '/', origin).searchParams, seen = new Set<string>();
      for (const [name] of params) {
        if (!['format', 'images'].includes(name) || seen.has(name)) throw new DomainError('MANUSCRIPT_EXPORT_INVALID', 'Invalid export options.');
        seen.add(name);
      }
      const format = params.get('format'), includeImages = params.get('images') === '1';
      if (params.has('images') && (!includeImages || !['md', 'epub'].includes(format ?? '')))
        throw new DomainError('MANUSCRIPT_EXPORT_INVALID', 'Images require Markdown or EPUB.');
      if (format !== null) {
        if (!['txt', 'md', 'epub'].includes(format)) throw new DomainError('MANUSCRIPT_EXPORT_INVALID', 'Unknown export format.');
        const stop = new AbortController(), disconnected = () => stop.abort(); response.once('close', disconnected);
        try { await manuscripts.withExport(projectId, format as ExportFormat, async (path, metadata, signal) => {
          response.writeHead(200, { 'Content-Type': metadata.contentType, 'Content-Disposition': attachment(metadata.filename), 'Content-Length': metadata.bytes, 'Cache-Control': 'no-store' });
          await pipeline(createReadStream(path), response, { signal });
        }, stop.signal, includeImages); } finally { response.off('close', disconnected); } return;
      }
      const { project, chapters } = store.getAcceptedExportSnapshot(projectId);
      const safeTitle = project.title.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').slice(0, 100);
      json(response, 200, { filename: `${safeTitle}.txt`, text: `${project.title}\n\n${chapters.map(c => `第 ${c.chapter} 章\n\n${c.text}`).join('\n\n')}\n` }); return;
    }
    if (rest === 'jobs' && method === 'POST') {
      const input = await body(request); shape(input, ['connectionId', 'targetChapters', 'budget'], ['pauseAfterChapter', 'planningId', 'reviewId', 'pauseAfterDesign']);
      if (input.pauseAfterDesign !== undefined && typeof input.pauseAfterDesign !== 'boolean') throw new DomainError('INVALID_INPUT', 'Invalid design checkpoint.');
      for (const id of [input.planningId, input.reviewId]) if (id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 200))
        throw new DomainError('INVALID_CONNECTION', 'Invalid stage model.');
      if (input.pauseAfterChapter !== undefined && typeof input.pauseAfterChapter !== 'boolean') throw new DomainError('INVALID_INPUT', 'Invalid chapter checkpoint.');
      if (typeof input.connectionId !== 'string') throw new DomainError('INVALID_CONNECTION', 'Missing connection.');
      validateModelBudget(input.budget);
      json(response, 201, { job: publicJob(runner.start(projectId, input.connectionId, input.targetChapters as number, input.budget, input.pauseAfterChapter, {
        planningId: input.planningId as string | undefined, reviewId: input.reviewId as string | undefined, pauseAfterDesign: input.pauseAfterDesign,
      })) }); return;
    }
    if (rest === 'selections' && method === 'POST') {
      const input = await body(request, 48_000);
      shape(input, ['connectionId', 'budget', 'selection']);
      if (typeof input.connectionId !== 'string') throw new DomainError('INVALID_CONNECTION', 'Missing connection.');
      validateModelBudget(input.budget);
      const selection = desk.selection(store, projectId, input.selection);
      const job = runner.revise(projectId, { chapter: selection.chapter, expectedCandidateId: selection.source,
        instruction: selectionPrefix + JSON.stringify(selection), connectionId: input.connectionId, budget: input.budget });
      json(response, 201, { job: publicJob(job) }); return;
    }
    if (rest === 'revisions' && method === 'POST') {
      const input = await body(request);
      shape(input, ['chapter', 'expectedCandidateId', 'instruction', 'connectionId', 'budget'], ['replacementText']);
      if (typeof input.connectionId !== 'string') throw new DomainError('INVALID_CONNECTION', 'Missing connection.');
      if (typeof input.expectedCandidateId !== 'string' || typeof input.instruction !== 'string' || input.instruction.startsWith(selectionPrefix) ||
        (input.replacementText !== undefined && typeof input.replacementText !== 'string')) throw new DomainError('INVALID_REVISION', 'Invalid revision request.');
      validateModelBudget(input.budget);
      json(response, 201, { job: publicJob(runner.revise(projectId, input as unknown as Parameters<JobRunner['revise']>[1])) }); return;
    }
    const jobMatch = /^jobs\/([^/]+)(?:\/(pause|cancel|resume|reconnect|import-config))?$/u.exec(rest);
    if (!jobMatch) throw new DomainError('NOT_FOUND', 'Unknown route.');
    const jobId = jobMatch[1]!, action = jobMatch[2];
    const job = store.getJob(projectId, jobId);
    if (!action && method === 'GET') {
      // A commit clears the active candidate; retain access to that batch's last
      // accepted revision and its exact reports without treating it as pending.
      const hasCompleted = job.candidateId === null && job.completedChapters > 0;
      const candidateId = job.candidateId ?? (hasCompleted
        ? store.getJobAcceptedChapter(projectId, jobId, job.startChapter + job.completedChapters - 1).candidateId : null);
      const candidateStatus = job.kind === 'revision' && job.revision?.status === 'discarded' ? 'discarded' : !hasCompleted ? 'pending' : job.kind === 'revision' && job.revision?.status !== 'published' ? 'staged'
        : candidateId && store.getAcceptedRevision(projectId, candidateId) ? 'accepted' : 'historical';
      const candidateAccepted = ['accepted', 'historical'].includes(candidateStatus);
      const creation = store.getJobCreation(projectId, jobId), events = store.getEvents(projectId, jobId).map(event =>
        event.type === 'network.revision-requested' ? { ...event, data: { sourceHash: event.data.hash,
          requestId: event.data.requestId, target: event.data.target, chapter: event.data.chapter } } : event);
      const amendmentEvent = [...events].reverse().find(event => ['plan.amendment-started', 'plan.amendment-applied', 'plan.amendment-unavailable'].includes(event.type));
      const planningAmendment = amendmentEvent && typeof amendmentEvent.data.originReceiptId === 'string'
        && typeof amendmentEvent.data.attempt === 'number' && Number.isSafeInteger(amendmentEvent.data.attempt)
        && amendmentEvent.data.attempt >= 1 && amendmentEvent.data.attempt <= 2 ? {
        status: amendmentEvent.type === 'plan.amendment-started' ? 'started' : amendmentEvent.type === 'plan.amendment-applied' ? 'applied' : 'unavailable',
        sequence: amendmentEvent.sequence, originReceiptId: amendmentEvent.data.originReceiptId, attempt: amendmentEvent.data.attempt,
        ...(typeof amendmentEvent.data.receiptId === 'string' ? { receiptId: amendmentEvent.data.receiptId } : {}),
      } : null;
      const usageByStage = store.getStageUsage(projectId, jobId), usage = totalStageUsage(usageByStage);
      json(response, 200, { job: { ...publicJob(job), activity: publicActivity(job, creation) },
        creation: { mode: creation.mode, state: creationSummary(creation.state), design: creation.design ?? null },
        writingRoute: desk.writing(store, projectId, jobId), usageByStage, usage,
        ...(usage.pendingRequests && runner.isActive(jobId) ? { activeModel: store.activeModel(projectId, jobId) } : {}),
        connectionId: store.getJobConnectionId(projectId, jobId), recovery: recoverySummary(projectId, jobId), import: store.getJobImport(projectId, jobId), importExpectedFence: job.fence, budget: store.getModelBudget(projectId, jobId),
        events, planningAmendment, networkRevisionSourceHash: store.getNetworkRevisionSourceHash(projectId, jobId), candidate: candidateId ? store.getCandidate(projectId, candidateId) : null, candidateAccepted, candidateStatus,
        ...(job.revision?.selection ? { selection: store.selectionProposal(projectId, jobId) } : {}),
        checks: candidateId ? store.getChecks(projectId, candidateId) : [], active: runner.isActive(jobId),
        recoverable: creation.state?.status !== 'blocked' && job.reason !== 'planning-amendment-attempt-limit' && !store.getProjectArchiveState(projectId).archived && !runner.isActive(jobId) && (['queued', 'paused', 'blocked'].includes(job.status) || (job.status === 'running' && job.leaseUntil !== null && job.leaseUntil <= Date.now())) }); return;
    }
    if (action === 'reconnect' && method === 'POST') {
      const input = await body(request); shape(input, ['connectionId', 'mcpBindings', 'expectedFence']);
      if (typeof input.connectionId !== 'string') throw new DomainError('INVALID_INPUT', 'Choose a local connection.');
      const result = runner.reconnect(projectId, jobId, input as unknown as ConfigureRestoredJob);
      json(response, 200, { job: publicJob(result), recovery: recoverySummary(projectId, jobId) }); return;
    }
    if (action === 'import-config' && method === 'POST') {
      const input = await body(request); shape(input, ['expectedFence', 'connectionId', 'budget', 'allowRewrite']);
      if (typeof input.connectionId !== 'string') throw new DomainError('INVALID_CONNECTION', 'Choose a model connection.'); validateModelBudget(input.budget);
      const result = runner.configureImport(projectId, jobId, input as unknown as ConfigureImportJob);
      json(response, 200, { job: publicJob(result), import: store.getJobImport(projectId, jobId), importExpectedFence: result.fence }); return;
    }
    if (action && method === 'POST') {
      const input = await body(request); shape(input, [], action === 'resume' ? ['budget', 'pauseAfterChapter'] : []);
      if (input.pauseAfterChapter !== undefined && typeof input.pauseAfterChapter !== 'boolean') throw new DomainError('INVALID_INPUT', 'Invalid chapter checkpoint.');
      if (input.budget !== undefined) validateModelBudget(input.budget);
      const result = action === 'pause' ? runner.pause(projectId, jobId) : action === 'cancel' ? runner.cancel(projectId, jobId) : runner.resume(projectId, jobId, input.budget as ModelBudget | undefined, input.pauseAfterChapter);
      json(response, 200, { job: publicJob(result) }); return;
    }
    throw new DomainError('NOT_FOUND', 'Unknown route.');
  }
  const server = createServer((request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const operation = (async () => {
      if (closing) throw new DomainError('APP_CLOSING', 'Application is closing.');
      if (request.headers.host !== new URL(origin).host || (request.url?.length ?? 0) > 16_384) throw new DomainError('FORBIDDEN', 'Local host required.');
      const url = new URL(request.url ?? '/', origin), path = decodeURIComponent(url.pathname);
      if (url.origin !== origin) throw new DomainError('FORBIDDEN', 'Local origin required.');
      // The sole cross-site route is a browser-bound, state-checked OAuth GET callback.
      if (chatgpt && url.pathname === '/auth/callback' && request.method === 'GET') {
        const cookie = await chatgpt.host.callback(url, request.headers.cookie);
        if (cookie) response.setHeader('Set-Cookie', cookie);
        response.writeHead(303, { Location: '/auth/chatgpt/complete', 'Cache-Control': 'no-store' }); response.end(); return;
      }
      // Redirect chains retain Sec-Fetch-Site: cross-site. This static landing page
      // has no account state and must remain reachable after the checked callback.
      if (chatgpt && url.pathname === '/auth/chatgpt/complete' && request.method === 'GET') {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>返回小说工作台</title><link rel="icon" href="data:,"><body><h1>请返回小说工作台查看登录结果</h1><p>此窗口可以关闭。若登录未完成，可在工作台重新发起。</p><a href="/">打开工作台</a></body></html>'); return;
      }
      if ((request.headers.origin && request.headers.origin !== origin) || request.headers['sec-fetch-site'] === 'cross-site') throw new DomainError('FORBIDDEN', 'Local origin required.');
      const launch = /^\/auth\/chatgpt\/launch\/([a-f0-9]{64})$/u.exec(path);
      if (chatgpt && launch && request.method === 'GET') {
        response.writeHead(302, { Location: chatgpt.host.launch(launch[1]!), 'Cache-Control': 'no-store' }); response.end(); return;
      }
      if (path.startsWith('/api/')) {
        const stopAction = path.startsWith('/api/updates/') || path === '/api/local/models' || /^\/api\/projects\/[^/]+\/(jobs|image-tasks|book-reviews|book-completions|material-updates)\/[^/]+\/(pause|cancel)$/u.test(path) ||
          /^\/api\/chatgpt\/accounts\/[^/]+\/logout$/u.test(path) || /^\/api\/chatgpt\/attempts\/[^/]+\/cancel$/u.test(path) ||
          /^\/api\/copilot\/accounts\/[^/]+\/logout$/u.test(path) || /^\/api\/copilot\/login\/[^/]+\/(cancel|poll)$/u.test(path) || path === '/api/extensions/mcp/discover';
        const backupControl = path === '/api/backups/inspect' && request.method === 'POST' || /^\/api\/backups\/inspections\/[^/]+$/u.test(path) && request.method === 'DELETE';
        const materialControl = /^\/api\/projects\/[^/]+\/materials\/inspect$/u.test(path) && request.method === 'POST' || /^\/api\/projects\/[^/]+\/materials\/inspections\/[^/]+$/u.test(path) && request.method === 'DELETE';
        const reconciliationControl = /^\/api\/billing\/requests\/[^/]+\/reconcile$/u.test(path) && request.method === 'POST';
        const coverControl = /^\/api\/projects\/[^/]+\/covers\/compositions$/u.test(path) && request.method === 'POST';
        if (['POST', 'DELETE'].includes(request.method ?? '') && !stopAction && !backupControl && !materialControl && !reconciliationControl && !coverControl) await serial(() => api(request, response, path));
        else if (backupControl || materialControl || reconciliationControl || coverControl || stopAction && request.method === 'POST') {
          const operation = api(request, response, path); controls.add(operation);
          try { await operation; } finally { controls.delete(operation); }
        } else await api(request, response, path);
        return;
      }
      if (!['GET', 'HEAD'].includes(request.method ?? '') || !options.webRoot) throw new DomainError('NOT_FOUND', 'Unknown route.');
      const webRoot = await realpath(options.webRoot);
      const candidate = resolve(webRoot, `.${path === '/' ? '/index.html' : path}`);
      const inside = relative(webRoot, candidate);
      if (isAbsolute(inside) || inside.startsWith('..')) throw new DomainError('NOT_FOUND', 'Unknown route.');
      const file = await realpath(candidate).catch(() => { throw new DomainError('NOT_FOUND', 'Missing asset.'); });
      const actual = relative(webRoot, file);
      if (isAbsolute(actual) || actual.startsWith('..')) throw new DomainError('NOT_FOUND', 'Unknown route.');
      const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
      const type = types[extname(file)]; if (!type) throw new DomainError('NOT_FOUND', 'Unknown asset.');
      const content = await readFile(file);
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' }); response.end(request.method === 'HEAD' ? undefined : content);
    })().catch(error => {
      if (response.headersSent || response.destroyed) { response.end(); return; }
      const candidate = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
      const code = Object.hasOwn(messages, candidate) ? candidate : 'INTERNAL_ERROR';
      json(response, code === 'FORBIDDEN' ? 403 : notFound.has(code) ? 404 : conflict.has(code) ? 409 : code === 'INTERNAL_ERROR' ? 500 : 400,
        { error: { code, message: messages[code] } });
    });
    // GETs and OAuth callbacks can initialize or update account storage too.
    requests.add(operation);
    void operation.then(() => requests.delete(operation), () => requests.delete(operation));
  });
  server.requestTimeout = 15_000; server.headersTimeout = 10_000;
  const drainRuntime = async () => {
    const failures: unknown[] = [];
    const run = async (operation: () => unknown) => { try { await operation(); } catch (error) { failures.push(error); } };
    // Start cancellation first, then await every owner even if an earlier drain failed.
    const extensionsStopped = run(() => options.extensions?.close());
    const updatesStopped = run(() => updates.close());
    await run(() => chatgpt?.host.close()); await run(() => copilot?.host.close());
    const backupsStopped = run(() => backups.close());
    const materialsStopped = run(() => materials.close());
    const coversStopped = run(() => coverManager.close());
    await run(() => mutation); await run(() => readings.close());
    await run(() => structurePlanRunner.close()); await run(() => materialApplicationRunner.close()); await run(() => materialUpdateRunner.close());
    await run(() => bookCompletionRunner.close());
    await Promise.all([run(() => runner.close()), run(() => imageRunner?.close()), run(() => bookReviewRunner.close())]);
    await Promise.allSettled([...controls]);
    while (requests.size) await Promise.allSettled([...requests]);
    if (!options.desk) desk.close();
    await run(() => copilot?.host.drain()); await run(() => manuscripts.close());
    await backupsStopped; await materialsStopped; await coversStopped; await extensionsStopped; await updatesStopped;
    if (failures.length) throw failures[0];
  };
  try {
    await new Promise<void>((fulfill, reject) => { server.once('error', reject); server.listen(options.port ?? 3210, '127.0.0.1', () => fulfill()); });
  } catch (error) {
    closing = true;
    try { await drainRuntime(); } catch { throw new DomainError('LOCAL_CLOSE_FAILED', 'Startup cleanup could not be confirmed.'); }
    throw error;
  }
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Local listener failed');
  origin = `http://127.0.0.1:${address.port}`;
  let closePromise: Promise<void> | undefined;
  return { url: origin, runner, imageRunner, bookReviewRunner, bookCompletionRunner, materialUpdateRunner, materialApplicationRunner, structurePlanRunner, close() { return closePromise ??= (async () => {
    closing = true;
    const stopped = new Promise<void>((fulfill, reject) => server.close(error => error ? reject(error) : fulfill()));
    server.closeIdleConnections();
    // Disconnect partial request bodies before waiting for their handlers. A
    // closed socket alone never proves the handler's storage work has finished.
    server.closeAllConnections();
    try {
      await drainRuntime();
    } finally {
      server.closeAllConnections(); await stopped;
    }
  })(); } };
}
