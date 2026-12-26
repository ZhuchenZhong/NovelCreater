# 第三方许可与资源

NovelCreater 的代码和使用文档采用 [MIT](LICENSE)。第三方项目各自的许可、归属及商标仍有效。

| 项目 | 用途 | 许可与来源 |
| --- | --- | --- |
| [Node.js](https://nodejs.org/) | Windows x64 运行时、SQLite | 程序包中的 `runtime/LICENSE`，含 Node.js 随附组件声明 |
| [React](https://github.com/facebook/react)、[Base UI](https://github.com/mui/base-ui) | 前端与可访问组件 | MIT，见程序包 `licenses/web` |
| [Lucide](https://lucide.dev/license) | 界面图标 | ISC，以及源自 Feather 的图标的 MIT 声明 |
| [Noto Sans CJK SC](assets/fonts/noto-sans-cjk-sc/README.md)、[Fontsource](https://fontsource.org/) 的 Noto Sans SC 与 Noto Serif SC | 封面与界面字体 | SIL OFL 1.1，[封面字体原文](assets/fonts/noto-sans-cjk-sc/OFL.txt)，前端字体见 `licenses/web` |
| [Pi](https://github.com/earendil-works/pi) | 模型连接与任务 | [MIT](distribution/licenses/pi-1.1.0-LICENSE) |
| [GitHub Copilot SDK](https://github.com/github/copilot-sdk) | Copilot 连接 | [SDK 的 MIT 许可](distribution/licenses/github-copilot-sdk-1.0.19-LICENSE) |
| [GitHub Copilot CLI](https://github.com/github/copilot-cli) | SDK 随附的原生运行组件 | [GitHub Copilot CLI License](distribution/licenses/github-copilot-cli-1.0.95-LICENSE.md)，仅随应用原样提供，使用服务另需相应权限 |
| [Mammoth](https://github.com/mwilliamson/mammoth.js)、[PDF.js](https://github.com/mozilla/pdf.js)、[sharp](https://sharp.pixelplumbing.com/) | 文档和图像处理 | 随包保留对应包内许可、字体和资源声明 |

## 文件位置

源码依赖的固定版本、来源和完整性信息见 [后端锁文件](package-lock.json) 与 [前端锁文件](web/package-lock.json)。Windows 包的 `licenses/inventory.json` 逐包列出名称、版本、声明及许可文件位置。前端构建后的许可副本在 `licenses/web`，后端包内的声明保留在 `app/node_modules`，另附的上游许可来源见 [license-sources.json](distribution/license-sources.json)。

## 首次运行的组件

GitHub 发布的 ZIP 不包含下列三个 npm 包。首次启动从 npm 官方源下载原始归档，验证锁文件内的 SHA-512、文件列表和各文件 SHA-256。安装后可在 `app/node_modules` 中查看相应声明。

- [@img/sharp-win32-x64](https://www.npmjs.com/package/@img/sharp-win32-x64) 提供 sharp 的原生模块与动态链接的 libvips。包内 LICENSE、README 和 versions.json 列有原生库许可和版本。
- [@napi-rs/canvas-win32-x64-msvc](https://www.npmjs.com/package/@napi-rs/canvas-win32-x64-msvc) 提供图形运行组件，附带 sbom.cdx.json。
- [proxy-agent-negotiate](https://www.npmjs.com/package/proxy-agent-negotiate) 的包元数据声明 MIT，包内未附独立许可文本。附加的同仓库 MIT 文本标有具体来源。

开发者在本地生成的含全部依赖的离线目录与 GitHub 发布的 ZIP 内容不同。重新分发自行组装的版本前，请核对所有随附的原生库和第三方程序条款。
