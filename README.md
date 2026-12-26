<div align="center">
  <img src="web/public/book.svg" width="58" height="58" alt="">
  <h1>NovelCreater</h1>
  <p>在本机管理中文长篇小说，接入自己的模型写作、审稿和修订。</p>
  <p>
    <a href="https://github.com/ZhuchenZhong/NovelCreater/releases/download/v0.1.0/NovelCreater-0.1.0-win-x64.zip"><strong>下载 Windows x64 版 v0.1.0</strong></a> ·
    <a href="https://zhuchenzhong.github.io/NovelCreater/">跟着示例写第一章</a> ·
    <a href="https://github.com/ZhuchenZhong/NovelCreater/issues/new/choose">反馈问题</a>
  </p>
  <p>
    <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-37584e"></a>
    <a href="https://github.com/ZhuchenZhong/NovelCreater/actions/workflows/checks.yml"><img alt="Windows 检查" src="https://github.com/ZhuchenZhong/NovelCreater/actions/workflows/checks.yml/badge.svg?branch=main"></a>
  </p>
</div>

![《山海邮局》示例稿。选中第 2 章后，右栏显示修订会复核第 2 至 3 章](docs/guide/images/writing.png)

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

把第二章里陆青放钥匙的地方从「上衣口袋」改成「挎包内袋」，后文里她掏钥匙的动作也得跟着改。在 NovelCreater 里，选中原句提出修改，工作台会连同后文一起复核。修订通过后，可以在「版本记录」里对照旧稿。

可以从一句构思开始，也可以导入已有的 TXT 或 Markdown 稿件。设定、参考图、章节和修改记录都保存在本机。建书、阅读和备份无需模型。生成和审稿会把任务所需的内容发送给所选服务，可能消耗订阅额度或产生 API 费用。截图使用虚构样稿。

### 技术栈

工作台使用 React、Base UI 和 Vite。本地服务使用 TypeScript、Node.js 和 SQLite，模型接入使用 Pi、GitHub Copilot SDK 等组件。详见[开发与构建](docs/guide/development.md)。

## 开始使用

### 环境要求

Windows 10 或 11 x64、现代浏览器和 Windows 自带的 `tar.exe`。程序包已带 Node.js。首次启动需要联网从 npm 官方源下载并校验三个组件，之后可以离线打开书库。

### 安装

1. 在[正式版下载页](https://github.com/ZhuchenZhong/NovelCreater/releases/latest)的 **Assets** 中选择 `NovelCreater-版本号-win-x64.zip`。`Source code` 是源码。
2. 把整个 ZIP 解压到可写的本地文件夹，双击 `Start.cmd`。
3. 看到「工作台已就绪」后，保持启动窗口打开。如果书架没有自动出现，在浏览器里打开窗口显示的本机地址。

已有作品却看到空书架？先核对启动窗口显示的数据目录。正式版默认使用 `%LOCALAPPDATA%\NovelCreater\data`，源码入口另有书库。请按[备份与恢复](docs/guide/backup.md)找到原来的目录。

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

1. 在「我的小说」点「新建小说」，选择「写下构思」。填好小说名称、题材和创作简述后，点「创建小说」。[《山海邮局》示例](docs/guide/index.md)给出了可直接试填的内容。
2. 还没有写作连接时，在作品的「任务控制」里点「配置模型连接」。已登录 Codex CLI 或 GitHub Copilot CLI 的读者，可在「本机账号」里选模型。也可以[独立登录或添加 API 连接](docs/guide/models.md)。
3. 回到作品，选好写作模型，把「本次章节数」设为 1。展开「预算设置」，确认请求次数上限和用量未知时的处理方式，再点「开始写作」。一章可能需要多次请求。
4. 看到「本批完成」后，在「稿件」里打开第 1 章。[对照修订或导出正文](docs/guide/writing.md)，需要在另一台电脑上接着写时，另存一份[完整备份](docs/guide/backup.md)。

关闭网页后，后台任务仍会继续。用完请在启动窗口按 Enter 退出。以后可从「软件更新」手动[检查 GitHub 正式版](docs/guide/updates.md)。

## 路线图

已发布的功能见 [CHANGELOG](CHANGELOG)。后续计划验证更长作品中人物与时间的连续性，改善长任务中断后的恢复体验，并收集读者对修订前后稿件的意见。

## 参与贡献

欢迎提交能复现的问题或改进建议。修改代码或文档时，请先 Fork 仓库，从 `develop` 新建分支，再向 `develop` 提交 Pull Request。详见[贡献指南](CONTRIBUTING.md)。

## 许可

代码和文档采用 [MIT 许可证](LICENSE)。字体、运行时、SDK 和随附资源的许可见[第三方声明](THIRD_PARTY_NOTICES.md)。

## 联系与反馈

维护者为 [k1d](https://github.com/ZhuchenZhong)。一般问题请提交到 [GitHub Issues](https://github.com/ZhuchenZhong/NovelCreater/issues)，涉及安全或隐私的问题请按[安全报告指引](SECURITY.md)联系。

## 致谢

[OpenFic](https://github.com/syrizelink/OpenFic) 的书架与创作体验、[Code - OSS](https://github.com/microsoft/vscode) 的面板和键盘交互为界面设计提供了参考。感谢 [Pi](https://github.com/earendil-works/pi)、[Base UI](https://base-ui.com/)、[Lucide](https://lucide.dev/) 和 [Noto](https://github.com/notofonts/noto-cjk) 等项目的开发者。
