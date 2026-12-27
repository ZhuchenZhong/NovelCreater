# 开发与构建

只想写小说，可以直接[下载 Windows 程序包](index.md)。需要修改工作台、运行命令行示例或维护文档时，再按本页准备环境。只改文档可以从克隆仓库直接跳到[本地预览](#docs)。

## 从源码运行

下列命令使用 Windows x64 和 PowerShell。准备 Git、Node.js 26.10.0 和 npm 11.19.1。后端依赖 `node:sqlite` 的容量配置和原生模块，请使用根目录 `package.json` 指定的 Node.js 版本。

```powershell
git clone https://github.com/ZhuchenZhong/NovelCreater.git
Set-Location NovelCreater
```

默认检出 `main`。复现本指南的正式版时，在安装依赖之前执行 `git switch --detach v0.2.0`。准备贡献时，请按[贡献指南](https://github.com/ZhuchenZhong/NovelCreater/blob/main/CONTRIBUTING.md)在自己的 Fork 中从 `develop` 建分支。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm --prefix web ci --ignore-scripts --no-audit --no-fund
npm run build:web
npm run app
```

`npm run app` 会先编译后端。用浏览器打开终端显示的本机地址，默认端口为 3210，书库在 `.local/app`。按 Ctrl+C 停止服务。首次运行只看到空书架时，可用[建书示例](index.md)试填，或单独运行[离线演示](cli.md#demo)。

调试前端时，保持后端运行在默认端口，在仓库根目录另开终端执行 `npm --prefix web run dev`，打开 Vite 打印的地址。Vite 监听 `127.0.0.1`，把 `/api` 转发到 `127.0.0.1:3210`。切换前端端口后，浏览器可能使用新的阅读和布局偏好。

## 按改动选择检查

| 要改什么 | 主要位置 | 在仓库根目录运行 |
| --- | --- | --- |
| 作品、章节和任务状态 | `src/core`、`src/creation`、`src/narrative` | `npm run typecheck`，再用 `npm run build` 更新 `dist` |
| 模型接入、本地服务或 CLI | `src/agent`、`src/app`、`src/cli` | 构建后运行 `test` 下对应的 Node 测试，核对命令的 `--help` |
| 书架、编辑器或导航 | `web/src`、`web/test` | 构建前后端，再执行 `npm --prefix web run test:studio-ui`。需要本机已安装 Microsoft Edge |
| 升级或启动器 | `src/updates`、`scripts`、`distribution` | 构建后运行下面的启动器和更新检查 |
| 指南、导航或截图 | `docs/guide`、`zensical.toml` | 按[文档构建步骤](#docs)检查站点和示例 |

```powershell
npm run build
node --test --test-concurrency=2 --test-timeout=60000 test/portable-launcher.test.mjs test/github-updates.test.mjs
```

`npm test` 会重新构建后端，最多同时跑 3 个测试文件。单项默认限时 20 秒，长流程另有限时。想单独复查备份导入、同书替换和撤回，构建后运行下面的命令。

```powershell
node --test --test-timeout=20000 test/project-backups-http.test.mjs
```

### 验证编辑、连读和分阶段写作

在 v0.2.0 源码根目录构建前后端。以下测试使用临时书库、离线样稿和本机 Microsoft Edge，不需要登录写作账号。

```powershell
npm run build
npm run build:web
node --test test/author-desk.test.mjs test/writing-route.test.mjs web/test/chapter-diff.test.mjs
npm --prefix web run test:author-ui
npm --prefix web run test:stages-ui
```

`test:author-ui` 默认建 15 章，还会把作品和草稿迁到另一个空书库。要单独检查长篇滚动、回读和重新打开的位置，可以改用 200 章的样稿。

```powershell
$previous = $env:NOVEL_UI_LONG
try {
    $env:NOVEL_UI_LONG = '1'
    npm --prefix web run test:author-ui
} finally {
    $env:NOVEL_UI_LONG = $previous
}
```

### 单独运行材料更新测试

刚克隆的仓库会跳过 7 项。两项 HTTP 测试耗时较长，另外 5 项需要旧版留下的记录。两组都用模拟回复，不需要模型账号。先构建后端，在仓库根目录新开 PowerShell。测完关闭窗口，这些设置就不会影响下次运行。

**改写和合章**可以直接跑。测试会启动本机 HTTP 服务，改写限时 30 分钟，合章限时 40 分钟。

```powershell
$env:NOVEL_MATERIAL_REWRITE_HTTP = '1'
$env:NOVEL_MATERIAL_STRUCTURE_HTTP = '1'
$files = @('test/material-update-http.test.mjs', 'test/material-application-structure.test.mjs')
$cases = 'HTTP existing manuscript material update|material v2 merges chapters'
node --test --test-concurrency=1 --test-timeout=20000 --test-name-pattern=$cases @files
```

**回放旧版记录**需要下面 4 个文件，两项改写测试共用一份。原始样本不随仓库分发。把文件放在同一个文件夹里，将示例中的 `.local\material-recordings` 换成这个文件夹的路径。

- `material-application-plan-empty-complete45.json`
- `material-application-plan-rewrite-complete44.json`
- `sealed-schema43.json`
- `pending-verification45.json`

```powershell
$env:NOVEL_MATERIAL_ARCHIVE_DIR = (Resolve-Path -LiteralPath '.local\material-recordings' -ErrorAction Stop).Path
$files = @(
    'test/material-application-adoption-empty.test.mjs'
    'test/material-application-adoption.test.mjs'
    'test/material-application-verify-retry.test.mjs'
)
node --test --test-concurrency=1 --test-timeout=20000 --test-name-pattern='recorded|material verification retries' @files
```

指定目录后，缺文件或 SHA-256 校验不符都会报错，自己的书稿或备份不能代替样本。`v0.1.0` 标签还没有统一的样本目录选项，复查该版本时以用例里的路径和开关为准。

<a id="docs"></a>

## 本地预览文档

文档使用 Python 3.11 和 Zensical。依赖版本和哈希在 `docs/requirements.txt` 中。第一次在仓库根目录创建专用环境。

```powershell
py -3.11 -m venv .docs-env
.\.docs-env\Scripts\python.exe -m pip install --only-binary=:all: --require-hashes -r docs\requirements.txt
```

修改 `docs/guide` 下的源文件，导航顺序在 `zensical.toml` 中。先严格构建，再启动预览。

```powershell
.\.docs-env\Scripts\zensical.exe build --strict
.\.docs-env\Scripts\zensical.exe serve --dev-addr 127.0.0.1:8000
```

打开 `http://127.0.0.1:8000/`，检查改过的页面、搜索、链接和图片。按 Ctrl+C 结束预览。`site` 是生成目录，请勿直接编辑或提交。

[文档工作流](https://github.com/ZhuchenZhong/NovelCreater/blob/main/.github/workflows/docs.yml)会检查目标为 `main` 或 `develop` 的 Pull Request。官方仓库推送到 `main`，或在 `main` 手动运行工作流时，构建成功后会部署到 [GitHub Pages](https://zhuchenzhong.github.io/NovelCreater/)。核对工作流对应的提交及线上页面。网站更新不会发布程序版本。

<a id="package"></a>

## 构建 Windows x64 程序包

在原生 Windows x64 上准备 Git、GnuPG 和 Windows PowerShell。`gpg.exe` 不在 PATH 时，在构建终端将 `NOVEL_GPG` 设为其绝对路径。构建需要联网访问 Node.js 和 npm 官方源。

`scripts/portable-build.mjs` 使用 `distribution/portable-config.json` 固定的运行时和输入清单。构建会在独立密钥目录验证 Node.js 发布签名和 ZIP 摘要，按前后端锁文件安装依赖并核对许可。程序版本取自根目录的 `package.json`。

| 命令 | 用途和结果 |
| --- | --- |
| `npm run build:portable -- --prepare-only` | 准备运行时与依赖，检查许可，写出 `preparation-result.json`，不生成 ZIP |
| `npm run build:portable` | 生成含本机下载组件的 `NovelCreater-版本号-development-win-x64.zip`，供本地调试 |
| `npm run build:portable -- --release` | 使用干净的 Git 检出和已跟踪的构建输入。版本号须为非 `0.0.0` 的三段稳定版本。生成正式 ZIP、`windows-x64.json` 和 `SHA256SUMS` |

两个开关互斥。每次构建在 `.local/dist` 下使用单独的工作目录。完整构建完成后，可从 `.local/dist/latest-build.json` 的 `resultPath` 找到本机构建记录。记录含本地路径，不随程序发布。失败时查看终端打印的工作目录和其中的 `logs`。

正式 ZIP 首次启动时按[组件清单](formats.md#release)从 npm 获取三个组件。调试包的依赖分发方式不同，请勿直接上传调试包。

## 维护正式版

1. 从 `develop` 建立 `release/版本号`。核对前后端包版本、锁文件、使用文档和无扩展名的 [CHANGELOG](https://github.com/ZhuchenZhong/NovelCreater/blob/main/CHANGELOG)。
2. 通过检查后用 `--no-ff` 合入 `main`，在发布提交上创建 `v主版本.次版本.补丁号` 附注标签，合回 `develop`。从该提交的干净检出构建正式包。
3. 在新目录完整解压，验证首次启动、离线重开、书库恢复和更新。用同一次构建的 `NovelCreater-版本号-win-x64.zip`、`windows-x64.json` 和 `SHA256SUMS` 创建 GitHub Release 草稿。
4. 核对标签、提交、大小、摘要和发布说明，再将它发布为最新正式版。从公开下载地址取回程序包，复查[软件更新](updates.md)中的版本和重启结果。

已发布文件需要修正时，发布新版本并保留旧标签。Fork 若要独立发行，还需调整更新仓库地址、版本来源和文档下载链接。
