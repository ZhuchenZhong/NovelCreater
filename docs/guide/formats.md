# 配置与数据格式

手工编写的文件主要是[写作配置](#config)。要解析结果，请按用途查[写作和演示输出](#output)、[阅读评审](#reading)、[草稿与标记](#personal)或 [Windows 更新清单](#release)。完整命令见[命令行参考](cli.md)。

JSON 文件使用 UTF-8，无 BOM。正文和配置里的字符串长度按 UTF-16 码元计算，文件大小按字节计算。带版本标记的对象先检查 `format` 或 `version`。遇到不认识的格式请保留原文件，改用生成它的程序版本。

<a id="config"></a>

## 写作配置

把 [api-writing.example.json](https://github.com/ZhuchenZhong/NovelCreater/blob/v0.2.0/examples/api-writing.example.json) 复制成 `.local/writing.json`。示例地址和模型 ID 是占位值。调用前换成服务商实际提供的地址和 ID，在启动进程的环境变量中设置密钥。请勿把密钥写入配置。

```json
{
  "database": ".local/novels.sqlite",
  "connection": {
    "id": "my-api",
    "protocol": "openai-completions",
    "baseUrl": "https://YOUR-PROVIDER.example/v1",
    "modelId": "YOUR-MODEL-ID",
    "contextWindow": 32768,
    "maxOutputTokens": 8192
  },
  "apiKeyEnv": "NOVELCREATER_API_KEY",
  "project": {
    "title": "山海邮局",
    "genres": ["悬疑", "现实"],
    "brief": "岛上最后一家邮局每周三都会收到一封寄往旧址的信。新来的邮差陆青在邮袋里发现一把黄铜钥匙，收件人栏只画了一扇缺了角的窗。请从邮船靠岸写起，让她通过行动找到送信的方向。"
  },
  "targetChapters": 1,
  "budget": {
    "maxRequests": 24,
    "maxTotalTokens": 100000,
    "unknownUsagePolicy": "stop"
  }
}
```

写作配置没有独立版本字段。下表未标可选的字段都必填。`project`、`connection` 和 `budget` 都是对象。每个键只写一次，不添加额外字段。可选值不用时直接省略。

| 字段 | 类型与限制 |
| --- | --- |
| `database` | 路径字符串，相对仓库根解析。数据库必须是 `.local` 的直接子文件，以 `.sqlite` 结尾。目录和数据库均不能是符号链接 |
| `apiKeyEnv` | 密钥环境变量的名称，1 至 100 个字符，首位为大写英文字母，其余只用大写英文字母、数字和下划线 |
| `project.title` | 非空字符串，最多 200 个码元 |
| `project.genres` | 非空字符串数组，每个题材非空、互不重复，单项最多 100 个码元 |
| `project.brief` | 非空字符串，最多 100000 个码元。工作台「写下构思」表单的上限为 20000 个码元 |
| `targetChapters` | 本次任务章数，整数 1 至 10000 |
| `budget.maxRequests` | 请求次数总上限，整数 1 至 1000000。失败和未结算的请求也占次数 |
| `budget.maxTotalTokens` | 可选正整数，最大 9007199254740991。累计已知输入和输出达到阈值后停止下一次请求，最后一次返回可能超过阈值。省略时不加 token 阈值 |
| `budget.unknownUsagePolicy` | `stop` 表示用量未知时停止，`allow-with-request-cap` 表示仍可在请求上限内继续 |

### connection 对象

| 字段 | 类型与限制 |
| --- | --- |
| `id` | 非空连接 ID 字符串，最多 100 个码元，不能含空白或控制字符 |
| `modelId` | 服务商的非空模型 ID 字符串，最多 200 个码元，不能含控制字符 |
| `protocol` | `openai-completions` 或 `openai-responses` |
| `baseUrl` | HTTPS 基地址字符串，最多 2000 个码元。仅 `localhost`、IPv4 回环或 `[::1]` 可用 HTTP。不能含用户凭据、空白、反斜杠、查询参数或片段 |
| `contextWindow` | 可选正整数，单位为 token。省略或为 `null` 时取 128000，最大 16777216 |
| `maxOutputTokens` | 可选正整数，单位为 token。省略或为 `null` 时取 8192。不得超过上下文长度，Responses 还要求至少 16 |
| `imageInput` | 可选布尔值，省略时不启用图片输入 |
| `preset`、`pricing` | 可选且须成对提供。仅适用于 `preset` 为 `openrouter`、协议为 `openai-completions`、基地址为 `https://openrouter.ai/api/v1` 的连接 |

`connection.pricing` 是报价快照。`source` 固定为 `openrouter-models`，`modelId` 必须与连接一致，`fetchedAt` 为非负整数，单位为 Unix 毫秒。内部同名的 `pricing` 是模型目录返回的原始价格对象。

快照序列化后最多 24000 字节。价格对象最多 2048 个节点，深度从 0 算起，最大为 8。单个数组最多 128 项，键名最多 100 个码元，字符串值最多 2000 个码元。数字须有限。禁止使用 `__proto__`、`constructor` 或 `prototype` 作为键。普通自定义 API 可省略整个报价快照和 `preset`。

<a id="output"></a>

## 写作和演示输出

### write 的两段 JSON

[API 写作](cli.md#write)先向标准输出写一行标识对象，再写一个分多行显示的状态对象。执行失败或被中断时，第二段可能尚未输出。保留第一段的 ID，用 `--status` 查询，避免重新提交。

第一段包含四个字符串。`projectId` 和 `jobId` 分别标识作品和任务，`database` 是数据库绝对路径。`mode` 在新建或继续时为 `real-api`，查询时为 `status-only`。

第二段重复 `projectId` 和 `jobId`，并包含下列字段。

| 字段 | 类型与含义 |
| --- | --- |
| `status` | `queued` 等待、`running` 运行中、`paused` 已暂停、`blocked` 阻塞、`completed` 已完成、`cancelled` 已取消 |
| `reason` | 原因字符串或 `null` |
| `completedChapters` | 已完成章数，非负整数 |
| `candidateId` | 当前候选稿 ID 字符串或 `null` |
| `budget` | 任务保存的预算对象，字段与[写作配置](#config)中的 `budget` 相同 |
| `usage` | 累计用量对象，含下表五个非负整数 |
| `lastRequestOutcome` | 最后一次请求的结果对象。尚无请求或结果未结算时为 `null` |

| usage 字段 | 计数单位 |
| --- | --- |
| `totalRequests` | 全部请求次数 |
| `pendingRequests` | 尚未结算的请求次数 |
| `unknownRequests` | 用量未知的请求次数 |
| `knownInputTokens` | 已知输入 token 数 |
| `knownOutputTokens` | 已知输出 token 数 |

`lastRequestOutcome.status` 为 `succeeded`、`failed` 或 `cancelled`，描述单次请求。`errorCode` 可为 `null`，也可为 `AUTH_REQUIRED`、`RATE_LIMITED`、`QUOTA_EXCEEDED`、`CONTEXT_LIMIT`、`INVALID_REQUEST`、`NETWORK`、`TIMEOUT`、`CANCELLED`、`PROVIDER_ERROR`、`PROTOCOL_ERROR` 或 `BUDGET_EXCEEDED`。

`lastRequestOutcome.usage` 有两种形式。未知时只有 `{"status":"unknown"}`。已知时 `status` 为 `known`，`inputTokens` 和 `outputTokens` 为非负整数。`cachedInputTokens` 和 `reasoningTokens` 是其中的子项，为非负整数或 `null`，不要重复累加。

命令退出码 2 表示任务阻塞。参数、配置或执行失败时退出码为 1，诊断写入标准错误，没有固定的 JSON 错误对象。

### demo 的单个 JSON

[离线演示](cli.md#demo)只返回一个对象。`mode` 固定为 `deterministic-fixture-only`，`realModelCalls` 为 0，`piAgentUsed` 为 `false`。`database`、`projectId`、`jobId`、`status`、`reason`、`completedChapters` 和 `candidateId` 的类型同上。其余字段如下。

| 字段 | 类型与含义 |
| --- | --- |
| `canonRevision` | 当前正史版本，非负整数 |
| `exportPath` | 正文导出路径字符串，尚无正式稿时为 `null` |
| `events` | 事件数组。每项含整数序号 `sequence`、类型字符串 `type` 和与事件类型对应的 `data` 负载 |
| `resume` | 使用同一个数据库恢复任务的命令字符串 |

演示数据库旁的 `.demo.json` 保存 `marker`、`projectId` 和 `jobId` 三个字符串。`marker` 为 `novelcreater-fixture-demo-v1`。请保留这份文件，恢复时会核对它。

<a id="reading"></a>

## 阅读包与评审

[导出与汇总示例](cli.md#reading)会生成四种 v1 文件。每个文件的 `format` 字符串标明用途。一次可导出多个章节，但每个包只比较一章，`A` 和 `B` 随机分配。

| 文件 | format | 用途 |
| --- | --- | --- |
| `reader/chapter-0001/input.json` | `novelcreater-reading-packet-v1` | 读者看到的两版正文和前文 |
| `moderator/chapter-0001.json` | `novelcreater-reading-facilitator-v1` | 主持人保留的版本映射和写作快照 |
| 阅读页下载的意见 JSON | `novelcreater-reading-review-v1` | 一位评审的自述、判断和原文依据 |
| 汇总命令指定的文件 | `novelcreater-reading-summary-v1` | 按评审者分别列出计数和意见 |

### 读者包与主持记录

读者包包含字符串 `packageId`、对象 `contract` 和数组 `samples`。`contract.genres` 是题材字符串数组。`samples` 只有一项，包含字符串 `id`、从 1 开始的整数字段 `chapter`、两段正文字符串 `A` 和 `B`、前文数组 `context`。

前文为写作时版本中连续的 0 至 3 章，每项含 `id`（如 `context-1`）、章节号 `chapter` 和正文 `text`。每段正文最多 2000000 个码元，生成阅读包时两稿和前文合计最多 16 MiB。

主持记录最多 64 MiB，包含 `packet`（读者包）、`packetHash`（包的 SHA-256 摘要字符串）、`mappings`（映射数组）和 `snapshot`（私有快照）。每条映射以 `sampleId` 和 `chapter` 对应样本。`firstLabel` 为 `A` 或 `B`，表示本次任务的首次候选。布尔值 `identical` 表示两版正文是否相同。

`snapshot.version` 为 `reading-snapshot-v1`，`capturedAt` 是 Unix 毫秒时间戳。`project` 和 `projectContract` 含作品资料和简述，`range` 保存起止章和前文范围，`inventory` 保存已收录章数和任务概况。`pairs` 保留前文、首稿、接受稿及审查依据，`jobs` 保留任务预算、用量、请求和扩展信息。快照字段见[正式版类型定义](https://github.com/ZhuchenZhong/NovelCreater/blob/v0.2.0/src/evaluation/reading-snapshot.ts)。任务用量覆盖整项任务，不能把它分摊到某个 A/B 版本。请勿把主持记录或 `moderator/snapshot.json` 发给读者。

### 评审意见

`packageId` 和 `packetHash` 须与主持记录一致。`reviewerId` 为 1 至 200 个码元的非空字符串，首尾无空白，同次汇总不得重名。`reviewerKind` 为 `human` 或 `model`，`involvedInWriting` 为布尔值。`items` 是意见数组，允许缺评，同一样本最多提交一项。

| items 字段 | 类型与限制 |
| --- | --- |
| `sampleId` | 包内的样本 ID 字符串 |
| `preference` | `A`、`B`、`tie`（无明显偏好）、`neither`（两版均不理想）或 `unassessable`（无法判断） |
| `dimension` | 人物与动机、因果与连续性、声线与对白、具体性与重复解释、节奏与阅读意愿、其他，选一项 |
| `explanation` | 非空理由字符串，最多 10000 个码元 |
| `evidence` | 最多 12 项的数组。除 `unassessable` 外，至少提供一条引用 |

每条引用包含 `source` 和 `quote` 两个非空字符串。`source` 最多 50 个码元，填 `A`、`B` 或前文 ID。`quote` 最多 10000 个码元，须与指定来源中的一段连续原文完全匹配。

### 汇总与错误

汇总保留 `packageId` 和 `packetHash`。`scope` 与 `identity` 是范围和身份说明字符串。`packageSamples` 和 `identicalSamples` 分别为样本数和同文样本数。`literaryPass` 固定为 `null`，程序不替读者判断文学质量。

`reviewers` 数组逐人保留 `reviewerId`、`reviewerKind`、`involvedInWriting`、`counts` 和 `items`。每项意见在原字段上增加章节号 `chapter`、同文标记 `identical` 和解释后的选择 `interpreted`。`counts` 的整数键为 `first`、`final`、`tie`、`neither`、`unassessable`、`identical` 和 `missing`。同文时选择 A 或 B 会记为 `identical`。同文项仍可有平局等判断，不能把所有计数相加当作样本总数。

| 错误码 | 处理方式 |
| --- | --- |
| `READING_BUNDLE_INVALID` | 核对是否使用了同一章节的主持记录，保留原始 JSON |
| `READING_EVIDENCE_MISMATCH` | 核对来源标签，重新复制原句，包括标点和空格 |
| `READING_REVIEW_DUPLICATE_REVIEWER` | 检查同一次汇总中是否混入重复的评审代号 |
| `READING_REVIEW_COUNT_INVALID`、`READING_FILE_TOO_LARGE` | 确认文件数量及大小符合[汇总限制](cli.md#reading) |
| `READING_IO_OR_FORMAT_ERROR` | 检查路径、JSON 编码和目标文件是否已存在 |

<a id="personal"></a>

## 草稿与标记

v0.2.0 的[迁移文件](backup.md#personal)以 `.noveldesk.json` 结尾，最多 32 MiB，只能导入原作品。它不含模型连接或写作偏好。

| 字段 | 类型与含义 |
| --- | --- |
| `format` | 固定字符串 `novelcreater-personal-v1` |
| `projectId` | 作品 ID 字符串。同名书也可能有不同的 ID |
| `drafts` | 最多 10000 项。每项有章号 `chapter`、原稿 ID `source`、草稿全文 `body` 和修改时间 `modified` |
| `marks` | 最多 2000 项。每项有 `chapter`、`source`、`start`、`end`、原句 `quote`、备注 `note`、创建时间 `created` 和 `draftHash` |

章号从 1 开始，时间为 Unix 毫秒时间戳。标记的位置从 0 开始，按 Unicode 码点计数，含起点、不含终点。要从原文 `text` 取回引文，用 `Array.from(text).slice(start, end).join('')`。直接按 JavaScript 字符串下标切片，遇到部分生僻字或表情时位置会偏移。

正式稿上的标记用 `draftHash: null`。草稿上的标记保存当时全文的 SHA-256 摘要。草稿变动后，工作台会保留原句，避免把批注指到另一个段落。

<a id="release"></a>

## Windows 更新清单

[发布构建](development.md#package)为每个正式版生成 `windows-x64.json`。它是最大 8192 字节的 UTF-8 JSON 对象。可在 [v0.2.0 的实际清单](https://github.com/ZhuchenZhong/NovelCreater/releases/download/v0.2.0/windows-x64.json)中核对字段。

| 必填字段 | 类型与含义 |
| --- | --- |
| `format` | 整数 1 |
| `version` | 不带 v 的三段稳定版本字符串，每段为 1 至 8 位数字，没有多余的前导零 |
| `file` | 字符串 `NovelCreater-版本号-win-x64.zip`，版本号与 `version` 一致 |
| `bytes` | ZIP 的字节数，正整数，最大 512 MiB |
| `sha256` | ZIP 的 SHA-256 摘要，64 位小写十六进制字符串 |
| `manifestSha256` | 包内 `release-manifest.json` 的 SHA-256 摘要，同样为 64 位小写十六进制字符串 |
| `commit` | 构建提交的 40 位小写十六进制字符串 |

包内 `release-manifest.json` 的 `version` 为 1，记录应用、稳定渠道、Windows x64 目标、源码提交和文件清单。`components.json` 逐项列出首次启动所需的 `@img/sharp-win32-x64`、`@napi-rs/canvas-win32-x64-msvc` 和 `proxy-agent-negotiate`。每项含名称 `name` 和 `files` 数组，文件以相对路径 `path`、字节数 `bytes` 和 `sha256` 标识。校验未通过时不会启用新版，处理步骤见[更新与排错](updates.md)。

程序包的第三方许可见 `THIRD_PARTY_NOTICES.md` 和 `licenses/inventory.json`。后者的 `packages` 列出依赖名称、版本、许可和声明路径。标有 `installOnFirstRun: true` 的组件会在首次启动时下载，组件内的声明文件也会在那时出现。
