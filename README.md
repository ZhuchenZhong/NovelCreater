<div align="center">
  <img src="web/public/book.svg" width="58" height="58" alt="">
  <h1>NovelCreater</h1>
  <p>写长篇小说的本地工作台。书稿存在自己的电脑上，写作和审稿用自己选的模型。</p>
  <p>
    <a href="https://github.com/ZhuchenZhong/NovelCreater/releases/download/v0.2.0/NovelCreater-0.2.0-win-x64.zip"><strong>下载 Windows x64 版 v0.2.0</strong></a> ·
    <a href="https://zhuchenzhong.github.io/NovelCreater/">跟着示例写第一章</a> ·
    <a href="https://github.com/ZhuchenZhong/NovelCreater/issues/new/choose">反馈问题</a>
  </p>
  <p>
    <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-37584e"></a>
    <a href="https://github.com/ZhuchenZhong/NovelCreater/actions/workflows/checks.yml"><img alt="Windows 检查" src="https://github.com/ZhuchenZhong/NovelCreater/actions/workflows/checks.yml/badge.svg?branch=main"></a>
  </p>
</div>

![《山海邮局》第 2 章。正文标出了钥匙藏在哪里，右侧可以对照原句和修改建议](docs/guide/images/suggestion.png)

<details>
  <summary>目录</summary>

- [关于项目](#关于项目)
  - [技术栈](#技术栈)
- [开始使用](#开始使用)
  - [环境要求](#环境要求)
  - [安装](#安装)
- [使用](#使用)
- [路线图](#路线图)
- [参与贡献](#参与贡献)
- [许可](#许可)
- [联系与反馈](#联系与反馈)
- [致谢](#致谢)

</details>

## 关于项目

第二章里，陆青把钥匙放进上衣口袋。如果改成放进挎包，第三章里她又该从哪儿掏出钥匙？

可以先在[草稿](docs/guide/writing.md#draft)里改那句话，或者选中它让模型试改。点「写入草稿」后，读者看到的正式稿还没变。

等你决定用挎包，再[送审并复核后文](docs/guide/writing.md#revise)。整批通过后，第二章和第三章一起更新。「版本记录」里还能找到原稿。

上图是虚构的《山海邮局》。写自己的书，可以从一段构思开始，也可以接着写已有的 TXT 或 Markdown 稿件。

### 技术栈

工作台使用 React、Base UI 和 Vite。本地服务使用 TypeScript、Node.js 和 SQLite，模型接入使用 Pi、GitHub Copilot SDK 等组件。详见[开发与构建](docs/guide/development.md)。

## 开始使用

### 环境要求

Windows 10 或 11 x64 和浏览器。首次启动需要联网。程序包自带 Node.js，解压运行组件会用到系统的 `tar.exe`。

### 安装

[下载 Windows 版](https://github.com/ZhuchenZhong/NovelCreater/releases/download/v0.2.0/NovelCreater-0.2.0-win-x64.zip)，完整解压后双击 `Start.cmd`。浏览器会自动打开书架。写作时请保留启动窗口，可以最小化。

已在用 v0.1.0 的 Windows 版，可以从侧栏打开「软件更新」，点「检查更新」和「下载更新」。等到「已准备好」，再[从原来的入口重启](https://zhuchenzhong.github.io/NovelCreater/updates/#upgrade)。

[书架没打开](docs/guide/updates.md#startup) · [找不到以前的书](docs/guide/backup.md#library) · [校验下载文件](docs/guide/updates.md#install)

<details>
  <summary>从源码运行</summary>

准备 Git、Node.js 26.10.0 和 npm 11.19.1。在 PowerShell 中执行以下命令。

```powershell
git clone https://github.com/ZhuchenZhong/NovelCreater.git
Set-Location NovelCreater
npm ci --ignore-scripts --no-audit --no-fund
npm --prefix web ci --ignore-scripts --no-audit --no-fund
npm run build:web
npm run app
```

在浏览器中打开终端显示的地址。结束时按 Ctrl+C。想用固定样稿试跑中断、恢复和导出，可按[命令行参考](docs/guide/cli.md)运行离线演示。

</details>

## 使用

第一次写，可以照着[《山海邮局》的例子](https://zhuchenzhong.github.io/NovelCreater/)试一章。

1. 在「我的小说」点「新建小说」，选「写下构思」。填好小说名称、题材和创作简述，点「创建小说」。
2. 在作品右侧的「任务控制」选写作模型。列表为空时，点「配置模型连接」。可以[沿用本机 Codex 或 Copilot 账号，也可以自己填 API 密钥](docs/guide/models.md)。
3. 「本次章节数」填 1。展开「预算设置」，[设好请求上限](docs/guide/models.md#budget)，再点「开始写作」。
4. 等到「本批完成」，在「稿件」里打开第 1 章。接下来可以[改稿或导出正文](docs/guide/writing.md)。

建书、阅读、手改草稿和备份都在本机完成。请求模型写作、改稿或审稿时，所需的内容会发给对应服务商，可能消耗订阅额度或产生 API 费用。一章往往要请求多次。

想[先看开书设计再写正文](docs/guide/models.md#stages)，开始前勾选「开书设计完成后暂停」。换电脑时，除了作品备份，记得带上[草稿、书签和批注](docs/guide/backup.md#personal)。

退出前请先暂停正在运行的任务，再回启动窗口按 Enter。只关网页，任务还会继续。

[备份和换电脑](docs/guide/backup.md) · [检查更新](docs/guide/updates.md) · [命令行参考](docs/guide/cli.md)

## 路线图

v0.2.0 加入了正文编辑、跨章连读、选段改稿和分阶段用量。接下来会继续测试长篇作品的阅读和修订，再评估如何在同一本书里试写不同的剧情。各版本进展见 [CHANGELOG](CHANGELOG)。

## 参与贡献

改代码或文档前，请先 Fork 仓库。从 `develop` 新建分支，改好后向 `develop` 提交 Pull Request。具体步骤见[贡献指南](CONTRIBUTING.md)。

## 许可

代码和文档采用 [MIT 许可证](LICENSE)。字体、运行时、SDK 和随附资源的许可见[第三方声明](THIRD_PARTY_NOTICES.md)。

## 联系与反馈

项目由 [k1d](https://github.com/ZhuchenZhong) 维护。使用中遇到问题可以提 [Issue](https://github.com/ZhuchenZhong/NovelCreater/issues)。涉及安全或隐私时，请按[安全报告指引](SECURITY.md)私下联系。

## 致谢

[OpenFic](https://github.com/syrizelink/OpenFic) 的书架与创作体验、[Code - OSS](https://github.com/microsoft/vscode) 的面板和键盘交互为界面设计提供了参考。感谢 [Pi](https://github.com/earendil-works/pi)、[Base UI](https://base-ui.com/)、[Lucide](https://lucide.dev/) 和 [Noto](https://github.com/notofonts/noto-cjk) 等项目的开发者。
