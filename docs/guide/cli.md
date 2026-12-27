# 命令行参考

以下示例使用 Windows PowerShell，适用于 v0.1.0 和 v0.2.0。只启动正式版，请在解压后的 `Start.cmd` 所在目录执行命令。开发、离线演示、API 写作和阅读评审的示例从[源码仓库根目录](development.md)运行。

| 任务 | 入口 | 会调用写作模型吗 |
| --- | --- | --- |
| [启动工作台](#start) | `Start.cmd`、`NovelCreater.cmd`、`npm run app` | 仅启动不会 |
| [用固定样稿演示恢复](#demo) | `npm run demo` | 不会 |
| [导出阅读包、汇总意见](#reading) | `npm run reading` | 不会 |
| [新建、查询或继续任务](#write) | `npm run write` | 新建和继续会，查询不会 |
| [提供本地资料检索](#notes) | `node examples/mcp-notes-server.mjs` | 检索工具本身不会 |

源码下的 npm 命令会先编译后端。脚本需要解析输出时，请先 `npm run build`，再直接调用 `node dist/cli/命令.js`，避免混入 npm 和构建日志。输出使用 UTF-8。参数名与值用空格分开，带空格的路径加引号。每个选项写一次。

<a id="start"></a>

## 启动工作台

```powershell
.\Start.cmd --no-open --port 3211
```

看到「工作台已就绪」后，打开 `http://127.0.0.1:3211/`。在启动窗口按 Enter 或 Ctrl+C 停止。源码服务使用 Ctrl+C。关闭浏览器不会停止后台任务。

| 入口 | 默认书库和行为 |
| --- | --- |
| `.\Start.cmd` | 使用包内运行时，自动打开浏览器。默认书库为 `%LOCALAPPDATA%\NovelCreater\data` |
| `.\NovelCreater.cmd` | 固定使用仓库的 `.local\desktop\data`。优先运行 `.local\desktop\program\Start.cmd`，否则需要 PATH 中的 Node.js 和已构建的前后端 |
| `npm run app` 或 `node dist/cli/serve.js` | 默认书库为仓库的 `.local/app`，手动打开地址。用 npm 传参时写成 `npm run app -- --port 3211` |

以下参数均可省略。

| 参数 | 类型、默认值和限制 |
| --- | --- |
| `--help`、`-h` | 单独使用，打印用法后退出 |
| `--port` | 十进制整数，1024 至 65535，默认 3210。只监听 `127.0.0.1` |
| `--no-open` | 无值开关，禁止自动打开浏览器。仅两个 `.cmd` 入口支持 |
| `--data-dir` | 本机绝对路径，目录不存在时创建。避免盘符根目录、网络共享、目录链接或数据库链接。`NovelCreater.cmd` 已固定目录，不能再传此项 |
| `--copilot-client-id` | 1 至 128 个英文字母、数字、下划线或连字符。仅用于独立 Copilot 登录，优先于同名用途的环境变量 |

`--data-dir` 不会搬移旧数据。每个书库同时只能打开一个工作台。入口切换和恢复步骤见[查找书库](backup.md#library)。

| 可选环境变量 | 未设置时的行为 |
| --- | --- |
| `NOVEL_COPILOT_CLIENT_ID` | 未传命令行参数时，独立 Copilot 登录需要先[配置自己的 OAuth App](models.md#other)。本机 Copilot 不需要 |
| `NOVEL_CODEX_EXE` | 从 PATH 查找原生 `codex.exe`。覆盖时填程序绝对路径 |
| `NOVEL_UPDATE_PROXY` | 不指定专用代理。需要时填[代理 URL](updates.md)，用于更新和首次组件下载 |
| `NOVEL_GPG` | 仅[构建 Windows 包](development.md#package)时用，默认查找 `gpg.exe`，可指定其绝对路径 |

正常结束返回 0。参数无效、端口冲突、书库占用或组件校验失败时返回 1。诊断信息显示在启动终端，批处理入口出错后可能等待按键。请保留错误提示，按[启动排错](updates.md#startup)检查。

<a id="demo"></a>

## 离线演示与恢复

在已安装依赖的仓库根目录执行。这个例子用程序内置的《离线演示：码头与账本》，不会在书架里新增小说。

```powershell
npm run build
if ($LASTEXITCODE) { throw '构建失败' }
$first = node dist/cli/demo.js --db .local/example.sqlite --interrupt-once | ConvertFrom-Json
if ($LASTEXITCODE) { throw '离线演示未启动，请检查文件名' }
$first | Select-Object status, reason, realModelCalls
```

第一次会在审读时模拟中断。预期 `status` 为 `blocked`，`reason` 为 `required-check-unavailable`，`realModelCalls` 为 0。此时命令本身已执行成功，退出码为 0。

```powershell
$result = node dist/cli/demo.js --db .local/example.sqlite --resume | ConvertFrom-Json
if ($LASTEXITCODE -or $result.status -ne 'completed') { throw '演示任务未完成' }
$result | Select-Object projectId, jobId, status, completedChapters, exportPath
```

恢复后应看到 `completed` 和 2 章。打开 `.local/example.sqlite.txt` 可读正文。保留当前 PowerShell 窗口，下一节会用到 `$result.projectId`。

语法为 `node dist/cli/demo.js [--db FILE] [--interrupt-once | --resume]`。也可用 `npm run demo --` 后接相同选项。

| 参数 | 约束 |
| --- | --- |
| `--db FILE` | 可选路径，默认生成唯一文件名。相对仓库根解析，须为 `.local` 的直接子文件，以 `.sqlite` 结尾，不接受符号链接 |
| `--interrupt-once` | 可选开关，默认关闭。新任务中模拟一次审读中断 |
| `--resume` | 可选开关，默认关闭。须指定原 `--db`，保留相邻的 `.sqlite.demo.json`，不能同时用 `--interrupt-once` |
| `--help`、`-h` | 打印用法 |

新建时如果数据库、元数据或同名导出文件已经存在，命令会拒绝覆盖。恢复时有正式章节才更新这份演示的文本导出。重复练习请换文件名，并同步修改下节路径。成功向标准输出写[一个 JSON 对象](formats.md#output)，失败向标准错误输出提示并返回 1。

<a id="reading"></a>

## 导出阅读包并汇总意见

先关闭其他使用这份数据库的工作台或写入程序。导出会按当前版本打开数据库，旧库可能发生兼容迁移。下面的示例沿用上一节的结果，使用尚不存在的输出路径。

```powershell
node dist/cli/reading.js export --database .local/example.sqlite --project $result.projectId --from 1 --to 1 --context 0 --out .local/reading
if ($LASTEXITCODE) { throw '阅读包导出失败' }
New-Item -ItemType Directory .local/returned | Out-Null
Start-Process .local/reading/reader/chapter-0001/reading.html
```

`reader/chapter-0001` 内含 `reading.html` 和 `input.json`。只把这个单章目录交给读者。`moderator` 保留版本对应关系和快照，留给主持人。同一本书，每位读者只读一个章节包。

在阅读页填评审代号、身份、是否参与写作、偏好和理由。除「材料不足，无法判断」外，还要从选定的版本或前文复制原句作为依据。点「下载本次评审」。将下载的 JSON 放进 `.local/returned`，里面只放同一个阅读包的反馈。

```powershell
node dist/cli/reading.js summarize --bundle .local/reading/moderator/chapter-0001.json --reviews .local/returned --out .local/summary.json
if ($LASTEXITCODE) { throw '检查主持记录、评审文件和输出路径' }
$summary = Get-Content -LiteralPath .local/summary.json -Raw -Encoding UTF8 | ConvertFrom-Json
$summary.reviewers | Select-Object reviewerId, counts
```

所有子命令参数都必填，路径相对当前工作目录解析。`npm run reading -- export` 和 `npm run reading -- summarize` 接受相同参数。无参数或 `--help` 显示用法。

| 子命令 | 参数 | 类型和限制 |
| --- | --- | --- |
| `export` | `--database`、`--project` | 已有 SQLite 文件路径、作品 ID 字符串 |
| `export` | `--from`、`--to` | 从 1 开始的正式章节号，整数，含首尾，最多 20 章，每章单独生成阅读包 |
| `export` | `--context` | 每包附带前文章数，整数 0 至 3 |
| `export` | `--out` | 不存在的新目录，父目录须已存在 |
| `summarize` | `--bundle` | 一章的主持记录 JSON 路径，上限 64 MiB |
| `summarize` | `--reviews` | 含 1 至 100 份 JSON 的目录，只读该层文件，单份不超过 1 MiB，合计不超过 8 MiB |
| `summarize` | `--out` | 不存在的新文件，父目录须已存在 |

成功向标准输出写中文摘要并返回 0。失败向标准错误写错误码和提示，返回 1。已有输出不会被覆盖，重试时先检查上次是否已生成部分文件。字段和错误码见[阅读包与评审](formats.md#reading)。

<a id="write"></a>

## 用 API 写作

`write` 使用独立的 [JSON 配置](formats.md#config)，不沿用工作台的订阅登录。下面的准备步骤不会调用模型。

```powershell
New-Item -ItemType Directory -Force .local | Out-Null
if (-not (Test-Path .local\writing.json)) {
    Copy-Item examples\api-writing.example.json .local\writing.json
}
node dist/cli/write.js --help
```

编辑 `.local/writing.json`，填写服务地址、协议、模型 ID、作品和预算。把密钥放进 `apiKeyEnv` 指定的当前进程环境变量，示例名为 `NOVELCREATER_API_KEY`。不要把密钥写入 JSON、命令行或仓库。

### 新建任务

以下命令会新建作品，向服务商发送写作内容，可能产生费用。重复执行会再建一部作品。需要继续上次任务时，请使用原来的两个 ID。

```powershell
node dist/cli/write.js --config .local/writing.json
```

首行 JSON 会在发起请求前给出 `projectId` 和 `jobId`，请保留这两个值。Ctrl+C 请求暂停。写作工作器的单次提供方超时设为 600 秒。

### 查询已有任务

`--status` 会打开配置指定的数据库，无需密钥，不调用模型。标准输出分两段，第一行是任务标识，其余行才是状态对象。以下示例按退出码和任务状态分别处理。

```powershell
$project = Read-Host 'projectId'
$job = Read-Host 'jobId'
$lines = @(node dist/cli/write.js --config .local/writing.json --project $project --job $job --status)
$code = $LASTEXITCODE
if ($code -notin @(0, 2) -or $lines.Count -lt 2) { throw "状态查询失败，退出码 $code" }
$ids = $lines[0] | ConvertFrom-Json
$state = ($lines[1..($lines.Count - 1)] -join [Environment]::NewLine) | ConvertFrom-Json
$state | Select-Object status, completedChapters, reason, usage
if ($code -eq 2) { Write-Warning '任务阻塞，请先检查原因、候选稿和用量' }
```

### 继续任务

在 v0.2.0 的工作台里，如果为同一批写作选了多个模型，或勾选了「开书设计完成后暂停」，请回[任务控制](writing.md#resume)继续。`write --resume` 不会用配置文件里的单个连接接手这类任务，命令会以退出码 1 结束。

检查[任务状态和最后一次请求](formats.md#output)。确认仍需继续消耗额度后，沿用上面的变量执行以下命令。

```powershell
node dist/cli/write.js --config .local/writing.json --project $project --job $job --resume
```

| 参数 | 类型和用法 |
| --- | --- |
| `--config` | 必填 JSON 路径，相对仓库根目录解析。单独使用 `-h` 或 `--help` 除外 |
| `--project`、`--job` | 已有任务的两个非空 ID 字符串。必须成对提供，也必须同时选下面一个开关 |
| `--status` | 查询现有任务。无需提供密钥，仍须使用完整配置 |
| `--resume` | 继续现有任务。对 `paused`、`blocked` 或 `queued` 任务按当前配置设置预算，保留候选稿和累计用量 |

等价入口为 `npm run write --` 后接上述参数。退出码 0 表示命令正常结束，仍需读取 `status`。退出码 2 表示任务阻塞。退出码 1 表示参数、配置或执行错误，诊断写入标准错误，标准输出可能不完整。中断时若已收到首行 ID，请先查状态，避免重复创建或自动重试付费请求。

<a id="notes"></a>

## 本地资料检索示例

仓库中的 `examples/mcp-notes-server.mjs` 是一个只读 MCP 标准输入输出服务。只指定允许被检索的资料目录。下面的例子创建一个空目录并启动服务。

```powershell
$notes = New-Item -ItemType Directory -Force .local/notes
node examples/mcp-notes-server.mjs $notes.FullName
```

脚本需要一个已存在的绝对目录路径。它等待 MCP 客户端交互，直接启动时不会出现搜索提示，按 Ctrl+C 结束。把它接到工作台时，命令填 `node.exe` 的绝对路径，可用 `(Get-Command node.exe).Source` 查看。两个参数分别填脚本绝对路径和资料目录绝对路径，允许的工具选 `search_notes`。标准输出用于协议消息。缺少目录或路径无效时，进程在标准错误中报告异常并以 1 退出。

客户端可调用 `search_notes`，传入 `{"query":"邮局","limit":5}`。`query` 为必填字符串，长度 1 至 200，忽略大小写做子串查找。`limit` 是 1 至 20 的可选整数，默认 10。结果见 `structuredContent.matches`，每项含相对路径 `source`、从 1 开始的行号 `line` 和最多 1000 个 UTF-16 码元的 `text`。无匹配时数组为空。

工具递归读取 UTF-8 的 `.txt` 和 `.md` 文件，跳过符号链接和超过 256 KiB 的文件。遍历超过 2000 个目录项、符合条件的文件超过 256 个或单次读取超过 8 MiB 时会报错。检索结果可能随写作任务发给模型，请单独准备资料目录。
