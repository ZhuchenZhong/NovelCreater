NovelCreater · 中文长篇小说工作台
https://github.com/ZhuchenZhong/NovelCreater

在 Windows x64 上解压整个 ZIP，双击 Start.cmd。程序目录可以含中文和空格。
无需安装 npm、Git 或系统 Node。请保留启动器窗口。
GitHub 下载版首次启动需要联网，从 registry.npmjs.org 获取 3 个组件并校验。
请使用包含 tar.exe 的 Windows 10/11，解压到可写的本机目录。准备完成后可离线打开。
需要代理时，先在 PowerShell 设置 NOVEL_UPDATE_PROXY，再从同一窗口运行 .\Start.cmd。

首次使用

1. 打开书架，选「新建小说」，填写书名、题材和创作简述。已有完整备份时选「导入备份」。
2. 在「模型连接」选「本机账号」下的 GitHub Copilot 或 Codex。选择模型，确认订阅用量后保存。
   需提前在对应的 Copilot CLI 或 Codex CLI 登录。也可在工作台独立登录或配置自己的 API。
   本机账号只用于文字写作。开书使用参考图、整书审读等任务，请用支持相应功能的其他连接。
3. 在右栏「任务控制」选好写作模型，把「本次章节数」填成 1，展开「预算设置」核对请求上限。
   想先看看故事走向，勾选「开书设计完成后暂停」，再点「开始写作」。看完设计后，点「继续任务」。
   规划、写作和审稿可以分别选模型，共用这批预算。向模型发送内容可能消耗订阅额度或产生 API 费用。
4. 在「稿件」打开第 1 章。点「编辑正文」自己改，或选几句话请模型试改，逐处决定要不要写入草稿。
   看到「草稿已保存」再关页面。点「送审」后还要在右栏确认修订要求和预算，复核通过才换成正式稿。
5. 点「导出」保存正式稿。换电脑时，打开「备份与归档」，先下载完整备份，再下载草稿与标记。
   在新书架上先导入 .novelbackup，再到这本书的「备份与归档」导入 .noveldesk.json。

书架可按书名或题材查找，用「继续写作」回到上次阅读的章节。
桌面上按 Ctrl+B 切换目录，Ctrl+Alt+B 切换右栏。拖动分隔条调整宽度，双击复位。
正文上方点「连读」可以跨章阅读。按 Ctrl+Shift+F 搜索全书正式稿，Ctrl+K 打开命令面板。
章节、资料和人物最多同时打开 8 个标签。焦点位于标签时，按左右键切换、Delete 关闭标签。
点「阅读排版」可以换纸色、调字号和栏宽，只影响屏幕阅读。进入专注模式后按 Esc 返回。
窄屏下用顶部按钮打开目录或右栏。动效跟随系统的「减少动态效果」设置。

启动选项

在程序目录的 PowerShell 中运行以下示例可使用指定的数据目录和端口。

    .\Start.cmd --data-dir "D:\NovelCreater\data" --port 3211 --no-open

默认端口为 3210。--port 接受 1024 到 65535 之间的整数。--no-open 只启动服务，
手动访问启动器显示的本机地址即可。--data-dir 需要本机绝对路径，请勿指定盘符根目录。
本机 Copilot 直接使用已登录的 Copilot CLI，无需 Client ID。
Codex 未被识别时，在 PowerShell 指定原生程序的位置，再启动工作台，例如
    $env:NOVEL_CODEX_EXE = "E:\Programs\Codex\codex.exe"
    .\Start.cmd
如需在工作台独立登录 Copilot，为自己的 GitHub OAuth App 开启 Device Flow，
再用 --copilot-client-id 指定它的公开 Client ID，也可使用环境变量 NOVEL_COPILOT_CLIENT_ID。

数据与升级

启动器默认将数据保存在 %LOCALAPPDATA%\NovelCreater\data，并显示实际位置。
可使用 Start.cmd --data-dir "原数据目录的绝对路径" 继续使用稳定的旧目录。
升级时请保留原数据目录。账号授权可能与 Windows 用户和数据库路径绑定。
关闭浏览器后任务还会继续。请先暂停任务，在启动器窗口按 Enter 或 Ctrl+C，等工作台完全退出。
本包不携带账号缓存。点击本机账号会联网读取可用模型。更换登录账号后请重新选择模型。

在侧栏打开「软件更新」，点击「检查更新」。有新版时可查看更新日志，选择「下载更新」。
更新包来自官方 GitHub Releases。下载校验完成后按 Enter 退出，再从原入口启动。
新版本保存在原程序旁的 .updates 子目录。请保留最初的程序目录及启动入口。
手动升级请解压到新目录，先关闭旧版，再用同一数据目录启动。
需要升级数据库时，启动器先保存一份一致快照。快照失败就停止迁移。
快照保存在数据目录的私有 .local-checkpoints 中，以 COMPLETE 标记和逐文件哈希记录完成状态。
快照需手动核对后恢复。旧版无法直接打开升级后的新版小说库。
作品备份包含发给模型的选段、上下文和返回的建议，不含本机设置和账号凭据。
请勿用旧账号库覆盖当前授权。启动前先退出仍在使用同一书库的旧版程序和命令行工具。

扩展与许可

MCP 示例位于 app/examples/mcp-notes-server.mjs，配置应使用本包 runtime/node.exe 的绝对路径加脚本参数。
移动程序目录后需重新核对 MCP 绝对路径。外部资料目录、程序和工具仍须明确配置。

项目代码按 MIT 许可发布，详见 LICENSE。第三方条款见 THIRD_PARTY_NOTICES.md、
runtime/LICENSE、licenses/ 与 app/node_modules 各包。
Copilot SDK 与 CLI runtime 许可分别保留。CLI runtime 仅原样作为本应用组成部分提供。
release-manifest.json 记录源码、运行时来源、依赖与逐文件校验值。
下载页的 SHA256SUMS 可用于核对 ZIP，windows-x64.json 供应用内更新使用。
Node 官方校验清单签名及 ZIP 哈希验证不等同于本应用获得代码签名或官方认可。
