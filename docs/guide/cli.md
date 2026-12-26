# 命令行参考

示例在 Windows PowerShell 中执行。源码命令从仓库根目录运行，先按[开发与构建](development.md)安装依赖。命令行输出为 UTF-8。需要解析程序输出时，先 `npm run build`，再直接用 `node dist/cli/命令.js`，避免 npm 的额外构建日志。

## 启动工作台

```powershell
.\Start.cmd --no-open --port 3211 --data-dir "E:\Books\NovelCreater"
```

| 入口 | 支持的参数和默认值 |
| --- | --- |
| `Start.cmd` | 使用包内运行时，默认打开浏览器，数据在 `%LOCALAPPDATA%\NovelCreater\data` |
| `NovelCreater.cmd` | 源码根目录双击入口，优先使用 `.local\desktop\program\Start.cmd`，否则需 PATH 中的 Node 和已构建的前后端。固定使用 `.local\desktop\data`，不能再传 `--data-dir` |
| `npm run app -- …` | 先编译后端，再执行 `node dist/cli/serve.js`。默认数据在 `.local/app`，手动打开浏览器，不接受 `--no-open` |

参数均可省略。每个参数最多出现一次，值与参数名用空格隔开。

| 参数 | 类型和约束 |
| --- | --- |
| `--help`、`-h` | 单独使用，打印用法后退出 |
| `--port` | 整数 1024–65535，默认 3210，仅监听 `127.0.0.1` |
| `--data-dir` | 绝对本地目录，允许中文和空格，不接受共享目录、链接或盘符根。不存在时创建 |
| `--copilot-client-id` | 1–128 个英文字母、数字、下划线或连字符，覆盖 `NOVEL_COPILOT_CLIENT_ID`，仅用于独立 Copilot 登录 |
| `--no-open` | 无值开关，阻止双击入口打开浏览器 |

`NOVEL_CODEX_EXE` 可指定原生 Codex 程序绝对路径。`NOVEL_UPDATE_PROXY` 为启动组件和更新请求指定代理 URL。两项默认未设置。构建时可选 `NOVEL_GPG`，见[开发与构建](development.md)。

正常退出返回 0。端口占用、数据冲突、参数错误或组件校验失败时返回 1，在终端打印错误，双击入口可能等待按键。启动信息含实际地址和数据目录。便携入口按 Enter 或 Ctrl+C 停止，直接运行服务用 Ctrl+C。

## 离线演示

```powershell
npm run build
node dist/cli/demo.js --db .local/example.sqlite --interrupt-once
$result = node dist/cli/demo.js --db .local/example.sqlite --resume | ConvertFrom-Json
$result | Select-Object projectId, jobId, status, completedChapters, exportPath
```

等价入口为 `npm run demo -- …`。`--db` 可省略，默认生成唯一文件名。路径按仓库根解析，必须是 `.local` 的直接子文件且以 `.sqlite` 结尾。首次执行拒绝同名数据库、元数据或导出文件。`--interrupt-once` 在一次审读中模拟中断。`--resume` 必须配合原 `--db` 和相邻的 `.demo.json`，不能与中断选项同时使用。首次运行前确保示例名可用，重复练习换个文件名。

程序输出一个 JSON 对象，包含模式、数据库、项目与任务 ID、状态、原因、已完成章数、正史版本、候选、导出位置、事件和恢复命令。有正式章节时写入同名 `.sqlite.txt`。执行成功返回 0，即使模拟任务处于阻塞状态也要看 `status`。失败返回 1。`--help` 或 `-h` 查看用法。

## API 写作

```powershell
New-Item -ItemType Directory -Force .local | Out-Null
if (!(Test-Path .local\writing.json)) { Copy-Item examples\api-writing.example.json .local\writing.json }
node dist/cli/write.js --help
```

先修改[本地写作配置](formats.md)，在当前进程中配置相应的密钥环境变量。以下命令中，新建和继续都会向服务商发送内容，可能产生费用。请把第二、三行中的 ID 换成第一行实际返回的值。

```powershell
node dist/cli/write.js --config .local/writing.json
node dist/cli/write.js --config .local/writing.json --project PROJECT_ID --job JOB_ID --status
node dist/cli/write.js --config .local/writing.json --project PROJECT_ID --job JOB_ID --resume
```

- `npm run write -- …` 与上述入口等价。`--config` 是必填的 JSON 文件路径，按仓库根解析。单独用 `-h` 或 `--help` 除外。
- 省略所有其他参数会创建新作品和任务。操作已有任务时，`--project`、`--job` 是必填字符串，必须且只能选 `--status` 和 `--resume` 中的一项。
- `--status` 无需密钥、不调用模型，仍会打开数据库。`--resume` 使用现有任务、候选和累计用量，按当前配置更新可恢复任务的预算。Ctrl+C 请求暂停。写作工作器的提供方超时设为 600 秒。阻塞后先看状态再恢复。
- stdout 先输出单行 JSON，含 `projectId`、`jobId`、`mode` 和 `database`，再输出含换行的状态对象。不要把两段拼成一个 JSON 解析。退出码 0 表示命令结束，2 表示任务阻塞，1 表示参数、配置或执行失败。诊断信息走 stderr。

## 独立阅读评审

沿用上面的离线示例和 `$result`，关闭其他打开此库的进程。导出会按当前数据格式打开数据库，旧库可能需要迁移。

```powershell
node dist/cli/reading.js export --database .local/example.sqlite --project $result.projectId --from 1 --to 1 --context 0 --out .local/reading
New-Item -ItemType Directory .local/returned
Start-Process .local\reading\reader\chapter-0001\reading.html
```

将阅读页面下载的意见 JSON 存进 `.local/returned`，只放同一个阅读包的意见，再执行汇总。

```powershell
node dist/cli/reading.js summarize --bundle .local/reading/moderator/chapter-0001.json --reviews .local/returned --out .local/summary.json
```

也可使用 `npm run reading -- export …`、`npm run reading -- summarize …`。无参数或 `--help` 打印用法。各子命令所示参数均必填且不能重复，文件路径相对当前工作目录解析。

| 子命令 | 输入和输出 |
| --- | --- |
| `export` | `--database` 指向已有的 SQLite 文件，`--project` 是作品 ID。`--from`、`--to` 是从 1 起算的正式章节号，含首尾，最多 20 章。`--context` 为 0–3 章真实前文。`--out` 指向不存在的新目录，父目录需已存在 |
| `summarize` | `--bundle` 是单章主持人包，最多 64 MiB。`--reviews` 是包含 1–100 份 JSON 的目录，单份最多 1 MiB，总计最多 8 MiB。`--out` 是尚不存在的结果文件 |

只分发 `reader` 中的单章目录。`moderator` 保存私有映射和快照。成功向 stdout 打印中文摘要，退出码 0。失败向 stderr 输出错误码和提示，返回 1，已有输出不会被覆盖。格式详见[数据契约](formats.md)。
