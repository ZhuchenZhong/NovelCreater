# 开发与构建

主要开发和分发环境是 Windows x64、Node.js 26.10.0、npm 11.19.1。程序依赖 `node:sqlite`、固定的 SQLite 容量配置和原生模块，请使用 `package.json` 中指定的 Node 版本。

## 从源码启动

```powershell
git clone https://github.com/ZhuchenZhong/NovelCreater.git
Set-Location NovelCreater
npm ci --ignore-scripts --no-audit --no-fund
npm --prefix web ci --ignore-scripts --no-audit --no-fund
npm run build:web
npm run app
```

访问终端显示的地址。默认书库是 `.local/app`，用 Ctrl+C 停止。需要替换端口、指定书库或使用本机双击入口时，查看[启动参数](cli.md)。前端单独调试时，在后端使用默认端口的前提下另开窗口执行 `npm --prefix web run dev`。Vite 只绑定回环地址，并把 `/api` 转到 `127.0.0.1:3210`。

## 代码结构

| 目录 | 主要职责 |
| --- | --- |
| `src/core`、`src/creation`、`src/narrative` | 小说库、创作规划、世界状态、版本和任务 |
| `src/agent`、`src/app`、`src/cli` | 提供方适配、写作执行、本地 HTTP 服务和启动入口 |
| `src/updates` | 正式版本发现、校验、安装和重启选择 |
| `web/src`、`web/test` | React 工作台和浏览器回归脚本 |
| `test` | Node 测试，含历史格式的合成兼容样本 |
| `scripts`、`distribution` | Windows 构建、启动器、校验公钥与许可来源 |
| `docs/guide` | 本站页面和示例截图 |

## 本地验证

```powershell
npm run typecheck
npm run build
node --test test/github-updates.test.mjs
npm run build:web
npm --prefix web run test:studio-ui
```

界面脚本使用已安装的 Microsoft Edge、独立端口和样例数据。完整后端回归可用 `npm test`。资源受限时可在构建后手动设置并发数，例如 `node --test --test-concurrency=4 --test-timeout=60000 "test/*.test.mjs"`。`npm run demo` 用固定样稿验证保存、审稿和恢复流程，见[离线示例](cli.md)。

## Windows 构建

在原生 Windows x64 上准备 Git、GnuPG、Windows PowerShell 和上述开发环境。构建会下载固定版本的 Node 官方 ZIP 和校验清单，在独立密钥目录中核验签名，再按前后端锁文件安装依赖、编译和检查运行组件。如 `gpg.exe` 不在 PATH 中，请以 `NOVEL_GPG` 指定其绝对路径。

| 命令 | 产物 |
| --- | --- |
| `npm run build:portable -- --prepare-only` | 只准备依赖、校验运行时和许可清单，不生成 ZIP |
| `npm run build:portable` | 本地调试包，包含开发环境下载的运行组件，请勿直接上传 |
| `npm run build:portable -- --release` | 需干净的已提交源码和稳定版本号。生成 GitHub 发布用的启动包、`windows-x64.json` 和 `SHA256SUMS` |

构建产物在 `.local/dist`。`latest-build.json` 中的 `resultPath` 指向本次构建记录，包含本机路径，仅用于在本地定位产物。完整公开版首先排除需从 npm 获取的组件，随后生成 ZIP 的文件清单，首次启动根据 `components.json` 校验这些组件。见[更新文件格式](formats.md)。

## 维护发布

1. 日常开发从 `develop` 建立 `feature/*`，用 Pull Request 合并。准备发布时从 `develop` 建 `release/版本号`。同步两个包版本、对应锁文件、使用文档和 `CHANGELOG`。
2. 通过检查后以 `--no-ff` 合入 `main`，在正式提交创建 `v主版本.次版本.补丁号` 附注标签，并合回 `develop`。从该提交的干净检出构建。验证 ZIP 解压、首次启动、离线重开、升级和书库恢复。
3. 在官方仓库创建草稿 Release，上传同一次构建的 `NovelCreater-版本号-win-x64.zip`、`windows-x64.json` 和 `SHA256SUMS`。核对标签、提交、大小、摘要和发布说明，再公开为最新正式版。修复请发新版本，不覆盖已发布文件。
4. 在干净目录验证实际下载和应用内检查。更新器使用官方仓库和 Windows x64 的固定命名。独立发行 Fork 时请同步调整仓库地址、版本来源、文档链接和自己的发布渠道。

## 构建文档

文档使用 Zensical 与 Python 3.11，依赖及其哈希固定在 `docs/requirements.txt`。以下命令从仓库根目录运行。

```powershell
py -3.11 -m venv .docs-env
.\.docs-env\Scripts\python.exe -m pip install --require-hashes -r docs\requirements.txt
.\.docs-env\Scripts\zensical.exe build --strict
.\.docs-env\Scripts\zensical.exe serve
```

本地站点生成到 `site`，不提交构建结果。`zensical.toml` 指定 `docs/guide` 为唯一文档源。GitHub Actions 在拉取请求上检查构建，只有官方仓库 `main` 的推送或手动运行可以部署到 GitHub Pages。程序 Release 单独发布。
