# 参与 NovelCreater

欢迎提交问题、修正文档，或改进写作、阅读和资料整理体验。大范围调整前，可以先在 [Issues](https://github.com/ZhuchenZhong/NovelCreater/issues) 说明一个具体使用场景。

## 提交修改

1. Fork 仓库，从 `develop` 创建主题分支，例如 `feature/chapter-search`。
2. 按[开发指南](docs/guide/development.md)安装固定版本的依赖。使用虚构样稿、空白数据目录和模拟连接。
3. 保持一次提交只处理一个意图，例如 `fix(reader): 修正章节切换后的阅读位置`。用户可见的变化请同步使用说明和 `CHANGELOG` 的 Unreleased 部分。
4. 推送到自己的 Fork，向原仓库 `develop` 提交 Pull Request。说明解决的问题、验证步骤和剩余限制。界面改动请附桌面和窄屏截图。

维护者审核合并，`main` 保存发布版本。提交 PR 不会发布程序或更新正式文档站。

## 验证

- 逻辑改动运行 `npm test`，涉及界面时运行 `npm run build:web` 和相应的 `web/test` 浏览器脚本。
- 修改数据格式时检查旧库迁移、单书备份和恢复路径，保留升级前数据可追溯性。
- 变更更新器时覆盖版本比较、中断、损坏包、路径边界和重开。禁止通过请求传入任意下载地址、命令或磁盘路径。
- 修改文档运行 `zensical build --strict`，检查中文导航和链接。

## 隐私与许可

不要提交本机书库、真实书稿、API 密钥、登录缓存、未脱敏日志或无法确认来源的素材。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。提交的自有代码和文档按[项目许可](LICENSE)发布，引用外部内容请保留许可和来源。
