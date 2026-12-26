<div align="center">
  <img src="web/public/book.svg" width="58" height="58" alt="">
  <h1>NovelCreater</h1>
  <p>在自己的电脑上写中文长篇小说，整理设定、推进章节、对照修订，最后导出成书。</p>
  <p>
    <a href="https://github.com/ZhuchenZhong/NovelCreater/releases/latest"><strong>下载 Windows x64 版</strong></a> ·
    <a href="https://zhuchenzhong.github.io/NovelCreater/">使用文档</a> ·
    <a href="https://github.com/ZhuchenZhong/NovelCreater/issues/new/choose">反馈问题</a>
  </p>
  <p>
    <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-37584e"></a>
    <a href="https://github.com/ZhuchenZhong/NovelCreater/actions/workflows/checks.yml"><img alt="Windows 检查" src="https://github.com/ZhuchenZhong/NovelCreater/actions/workflows/checks.yml/badge.svg?branch=main"></a>
  </p>
</div>

![《山海邮局》示例工作台，左侧选章节，中间阅读，右侧审查和修订](docs/guide/images/writing.png)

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

一条线索在第三章埋下，到了第二十章再回头改，哪些人物的行动也要跟着变？NovelCreater 把原始材料、规划、正式稿和修改记录放在同一部作品里，方便你查证、试写和回看。

- **从材料开书**。粘贴一段构思，导入 TXT、Markdown、DOCX、PDF 或参考图，也能从已有正文接着写。
- **按章推进**。指定模型、章数和用量上限。每写完一章可以暂停，检查进展再继续。
- **对照修订**。选中一句原文提出修改，复核受影响的后文，在版本记录里查看差异。
- **保存与交付**。导出 TXT、Markdown、EPUB，或保存包含设定和历史版本的单书备份。

作品保存在本机。生成和审稿需要连接模型，会将任务所需内容交给所选服务处理，并可能消耗订阅额度或产生 API 费用。截图采用虚构样稿和离线演示连接。

### 技术栈

TypeScript、Node.js、SQLite、React、Vite 和 Base UI。模型适配使用 Pi、GitHub Copilot SDK 等组件。详见[项目结构与构建](docs/guide/development.md)。

## 开始使用

### 环境要求

Windows 10 或 11 x64、系统自带的 `tar.exe` 和现代浏览器。发布包含 Node.js 运行时，首次打开需要联网从 npm 官方源获取三个组件。此后可以离线管理作品。

### 安装

1. 打开 [GitHub Releases](https://github.com/ZhuchenZhong/NovelCreater/releases/latest)，在 **Assets** 下选择以 `-win-x64.zip` 结尾的程序包。
2. 完整解压到可写的本地文件夹，双击 `Start.cmd`。等启动窗口显示本机地址后，浏览器会打开书架。
3. 在启动窗口按 Enter 退出。关闭浏览器标签页后后台仍会运行。

默认书库位于 `%LOCALAPPDATA%\NovelCreater\data`。升级时请继续使用原数据目录。源码入口和独立程序默认使用不同书库，详见[备份与恢复](docs/guide/backup.md)。

<details>
  <summary>从源码运行</summary>

准备 Node.js 26.10.0、npm 11.19.1 和 Git。在 PowerShell 执行以下命令。

```powershell
git clone https://github.com/ZhuchenZhong/NovelCreater.git
Set-Location NovelCreater
npm ci --ignore-scripts --no-audit --no-fund
npm --prefix web ci --ignore-scripts --no-audit --no-fund
npm run build:web
npm run app
```

按终端提示访问本机地址，Ctrl+C 退出。只想用固定样稿验证流程，可运行 `npm run demo`。更多选项见[命令行参考](docs/guide/cli.md)和[配置格式](docs/guide/formats.md)。

</details>

## 使用

![示例书架](docs/guide/images/shelf.png)

| 想做什么 | 从这里开始 |
| --- | --- |
| 用一句构思或一份设定开书 | [我的小说 → 新建小说](docs/guide/index.md) |
| 选择本机 Codex、Copilot、独立登录或 API | [模型连接与用量](docs/guide/models.md) |
| 续写、审稿、比较历史版本、导出 | [写作与审稿](docs/guide/writing.md) |
| 换电脑或恢复已有作品 | [备份与恢复](docs/guide/backup.md) |
| 获取新版本 | [软件更新 → 检查更新](docs/guide/updates.md) |

更新由你手动发起，从本仓库的 GitHub Releases 获取正式版。下载校验完成后退出工作台，再从原入口启动。

## 路线图

当前已支持从构思到导出、整书审读、版本对照和单书恢复。后续重点是验证更长作品中的人物与时间连续性，改进长任务的恢复体验，并收集真实读者对修订前后的反馈。已发布变更见 [CHANGELOG](CHANGELOG)。

## 参与贡献

欢迎提交可复现的问题或改进建议。修改代码时，先 Fork，从 `develop` 新建分支，再向 `develop` 提交 Pull Request。详见[贡献指南](CONTRIBUTING.md)。

## 许可

项目代码和使用文档采用 [MIT](LICENSE)。字体、运行时、SDK 和随附资源单独列在[第三方许可说明](THIRD_PARTY_NOTICES.md)中。

## 联系与反馈

维护者为 [k1d](https://github.com/ZhuchenZhong)。一般问题请用 [GitHub Issues](https://github.com/ZhuchenZhong/NovelCreater/issues)，涉及安全或隐私的问题请按[安全报告指引](SECURITY.md)联系。

## 致谢

[OpenFic](https://github.com/syrizelink/OpenFic) 的书架与创作体验、[Code - OSS](https://github.com/microsoft/vscode) 的面板和键盘交互为界面设计提供了参考。感谢 [Pi](https://github.com/earendil-works/pi)、[Base UI](https://base-ui.com/)、[Lucide](https://lucide.dev/) 和 [Noto](https://github.com/notofonts/noto-cjk) 等项目的开发者。
