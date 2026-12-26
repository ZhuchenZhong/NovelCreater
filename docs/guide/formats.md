# 配置与数据格式

本页对应 0.1 系列命令行。文件使用 UTF-8，示例用双引号和标准 JSON。写作配置没有单独的版本字段，运行前按当前程序严格验证键名。生成的阅读文件带独立的 `format` 标记。

## 写作配置

复制 [api-writing.example.json](https://github.com/ZhuchenZhong/NovelCreater/blob/main/examples/api-writing.example.json) 到 `.local/writing.json`，替换服务地址和模型 ID。下面的示例使用保留域名，不会指向真实的模型服务。

```json
{
  "database": ".local/novels.sqlite",
  "connection": {
    "id": "writing",
    "protocol": "openai-completions",
    "baseUrl": "https://models.example/v1",
    "modelId": "example-text"
  },
  "apiKeyEnv": "NOVELCREATER_API_KEY",
  "project": {
    "title": "山海邮局",
    "genres": ["悬疑"],
    "brief": "陆青收到一把黄铜钥匙，收件人一栏只画了一扇窗。"
  },
  "targetChapters": 1,
  "budget": {"maxRequests": 24, "maxTotalTokens": 100000, "unknownUsagePolicy": "stop"}
}
```

除非标注为可选，下列字段都必填，不接受 `null`、重复参数或额外字段。

| 字段 | 类型和约束 |
| --- | --- |
| `database` | 字符串，直接放在仓库 `.local` 下面的 `.sqlite` 文件，不能是链接 |
| `apiKeyEnv` | 环境变量名，首位大写英文字母，后续只用大写字母、数字和下划线，最长 100。密钥存于该变量，不写进文件 |
| `project.title`、`project.brief` | 非空字符串，分别最多 200 和 100000 个 UTF-16 码元 |
| `project.genres` | 非空字符串数组，元素非空且唯一，每项最多 100 个 UTF-16 码元 |
| `targetChapters` | 整数，1–10000 章 |
| `budget.maxRequests` | 整数，1–1000000 次 |
| `budget.maxTotalTokens` | 可选正安全整数，输入和输出合计的软阈值，省略时只限制请求数 |
| `budget.unknownUsagePolicy` | `stop` 为用量未知即停止，`allow-with-request-cap` 允许继续受请求次数限制的调用 |

### connection 对象

| 字段 | 类型和约束 |
| --- | --- |
| `id`、`modelId` | 连接 ID 和模型 ID，非空字符串，分别最多 100 和 200 个 UTF-16 码元，连接 ID 不能含空格 |
| `protocol` | `openai-completions` 或 `openai-responses` |
| `baseUrl` | 最多 2000 个 UTF-16 码元的 HTTPS 基地址。仅本机回环可用 HTTP，不接受用户凭据、查询参数或片段 |
| `contextWindow`、`maxOutputTokens` | 可选，分别默认 128000、8192 token。正整数，最多 16777216，输出不能超过上下文。Responses 输出至少 16 |
| `imageInput` | 可选布尔值，不填时不启用图片输入 |
| `preset` 与 `pricing` | 可选，必须成对出现。仅用于 `openrouter`、`openai-completions` 和 `https://openrouter.ai/api/v1`。一般自定义 API 省略这两项 |

`pricing` 对象须含 `source`（固定为 `openrouter-models`）、`modelId`（与连接一致）、`fetchedAt`（非负整数，Unix 毫秒）和 `pricing`（模型目录原始价格对象）。价格快照以 24000 字节、2048 个节点和 8 层深度为限。建议在工作台中使用模型目录生成报价。

## 写作与演示输出

写作命令的第一行含字符串 `projectId`、`jobId`、`database` 及 `mode`（`real-api` 或 `status-only`）。第二个 JSON 对象重复两个 ID，并给出下列字段。

- `status` 是 `queued`、`running`、`paused`、`blocked`、`completed`、`cancelled` 之一。`reason`、`candidateId` 为字符串或 `null`，`completedChapters` 是已完成章数。
- `budget` 是本任务预算，没有预算时可为空。`usage` 含五个整数，`totalRequests`、`pendingRequests`、`unknownRequests` 分别记录总请求、未结和未知用量的请求数，`knownInputTokens`、`knownOutputTokens` 是已知 token 数。
- `lastRequestOutcome` 未产生结果时为 `null`，有结果时含 `status`（`succeeded`、`failed`、`cancelled`）、`errorCode`（分类字符串或 `null`）和 `usage`。未知用量只有 `status: "unknown"`。已知用量的 `status` 为 `known`，`inputTokens`、`outputTokens` 为整数，`cachedInputTokens` 和 `reasoningTokens` 为整数或 `null`，属于子项，不重复相加。

离线演示只输出一个对象。`mode` 固定为 `deterministic-fixture-only`，`realModelCalls` 为 0，`piAgentUsed` 为 false。除数据库、ID、任务状态、原因、候选和完成章数外，还包含 `canonRevision`（整数）、`exportPath`（路径或 `null`）、`events`（按序号 `sequence` 记录事件类型 `type` 和负载 `data`）及 `resume`（恢复命令）。失败时请使用退出码和 stderr 判断，标准输出可能尚未完整。

## 阅读包与评审

建议直接使用[阅读页](cli.md)生成意见。包 ID 和哈希必须匹配。版本 1 的文件如下。

| format | 关键字段 |
| --- | --- |
| `novelcreater-reading-packet-v1` | `packageId` 字符串、`contract.genres` 字符串数组、`samples` 数组。样本含 `id`、整数字段 `chapter`、`context` 前文数组（id、chapter、text）和 `A`、`B` 两段正文 |
| `novelcreater-reading-facilitator-v1` | 私有 `packet`、`packetHash`、`mappings`、`snapshot`。映射中 `sampleId` 和 `chapter` 指定样本，`firstLabel` 是 A 或 B，`identical` 表示正文是否相同。保留完整快照供内部核对 |
| `novelcreater-reading-review-v1` | `packageId`、`packetHash`、`reviewerId`、`reviewerKind`、`involvedInWriting`、`items` |
| `novelcreater-reading-summary-v1` | `packageId`、`packetHash`、`scope`、`identity`、`packageSamples`、`identicalSamples`、`reviewers`。`literaryPass` 固定为 `null`，不自动判定作品好坏 |

`reviewerId` 是 1–200 个码元的非空字符串，前后无空白，同次汇总不得重名。`reviewerKind` 取 `human` 或 `model`。`involvedInWriting` 为布尔值。`items` 可以缺评，同一样本最多一次，每项含以下字段。

| 字段 | 取值 |
| --- | --- |
| `sampleId` | 当前包内样本 ID |
| `preference` | `A`、`B`、`tie`、`neither`、`unassessable` |
| `dimension` | 人物与动机、因果与连续性、声线与对白、具体性与重复解释、节奏与阅读意愿、其他 |
| `explanation` | 非空理由，最多 10000 个码元 |
| `evidence` | 最多 12 条引用，除无法判断外至少一条。每条的 `source` 指定 A、B 或前文 ID（最多 50 个码元），`quote` 须为原文中的非空连续片段，最多 10000 个码元 |

汇总按评审人保留身份自述、逐项反馈和计数。`counts` 按 `first`、`final`、`tie`、`neither`、`unassessable`、`identical`、`missing` 记录，`items` 增加章节、同文标识和解释后的选择 `interpreted`。引用不匹配时返回 `READING_EVIDENCE_MISMATCH`，同一评审人重复时返回 `READING_REVIEW_DUPLICATE_REVIEWER`。

## Windows 更新清单

GitHub 正式版附件 `windows-x64.json` 为 UTF-8 JSON，最大 8192 字节。`format` 是数字 1，`version` 为不带 v 的三段稳定版本，`file` 固定为 `NovelCreater-版本号-win-x64.zip`，`bytes` 为 ZIP 正整数字节数，最大 512 MiB。`sha256` 和 `manifestSha256` 分别是 ZIP 和内部 `release-manifest.json` 的 64 位小写十六进制摘要。`commit` 是构建时 Git 提交的 40 位小写十六进制标识。

清单由[发布构建](development.md)生成。下载、解包和校验都在新目录中完成。程序按清单核对平台、版本、提交和每个文件，未通过时不启用。内部数据库和备份格式请通过应用导入和导出，不要自行编辑。

### 包内许可与组件

解压后可直接阅读 `THIRD_PARTY_NOTICES.md`。`licenses/inventory.json` 中的 `packages` 列出各个依赖的名称、版本、许可和声明文件路径。带 `installOnFirstRun: true` 的组件由启动器从 npm 获取，指向这些组件内部的声明文件会在首次启动后出现。`components.json` 列出了这三个组件及各文件的相对路径、字节数与 SHA-256。
