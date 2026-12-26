NovelCreater · 中文长篇小说工作台
https://github.com/ZhuchenZhong/NovelCreater

在 Windows x64 上解压整个 ZIP，双击 Start.cmd。程序目录可以含中文和空格。
无需安装 npm、Git 或系统 Node。请保留启动器窗口。
GitHub 下载版首次启动需要联网，从 registry.npmjs.org 获取 3 个组件并校验。
请使用包含 tar.exe 的 Windows 10/11，解压到可写的本机目录。准备完成后可离线打开。
需要代理时，可在启动窗口设置 NOVEL_UPDATE_PROXY，例如 http://127.0.0.1:7890。

首次使用

1. 打开书架，选“新建小说”，填写书名、题材和创作简述。已有完整备份时选“导入备份”。
2. 在“模型连接”选“本机账号”下的 GitHub Copilot 或 Codex。选择模型，确认订阅用量后保存。
   需提前在对应的 Copilot CLI 或 Codex CLI 登录。也可在工作台独立登录或配置自己的 API。
   本机账号只用于文字写作。开书使用参考图、整书审读等任务，请用支持相应功能的其他连接。
3. 打开小说，在右栏“任务控制”选择模型、设置本次章节数和请求上限，再开始写作。
   写多章时可勾选“写完一章后暂停”。本次写完第一章后停下，继续时可再次勾选。
   任务运行期间可在“用量与费用”查看记录。实际调用可能消耗订阅额度或产生 API 费用。
4. 在“稿件”查看正式章节。选中原文后点“引用到修订”，填写修改要求并提交。
   新稿及受影响的后文通过复核后才会替换正式稿。刷新或关闭页面会清空未提交的修订输入。
5. 用“导出”保存阅读用的正式稿。要保留设定、规划和历史版本，请在“备份与归档”下载完整备份。

书架可按书名或题材查找，用“继续写作”回到上次阅读的章节。
桌面上按 Ctrl+B 切换目录，Ctrl+Alt+B 切换右栏。拖动分隔条调整宽度，双击复位。
从目录打开的章节会保留为标签，最多八个。焦点位于标签时，按左右键切换、Delete 关闭标签。
正文右上角的 T 可调字体、字号和行距，只影响屏幕阅读。进入专注模式后按 Esc 返回。
窄屏下用顶部按钮打开目录或右栏。动效跟随系统的“减少动态效果”设置。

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
请保留该位置，升级不得改变其规范路径：OAuth 密文同时依赖 Windows 用户与数据库路径。
浏览器页面关闭不代表后台停止。请在启动器窗口按 Enter 或 Ctrl+C，并等待全部任务退出；不要覆盖运行中的程序文件。
本包不携带账号缓存。点击本机账号会联网读取可用模型。更换登录账号后请重新选择模型。

在侧栏打开“软件更新”，点击“检查更新”。有新版时可查看更新日志，选择“下载更新”。
更新包来自官方 GitHub Releases。下载校验完成后按 Enter 退出，再从原入口启动。
新版本保存在原程序旁的 .updates 子目录。请保留最初的程序目录及启动入口。
手动升级请解压到新目录，先关闭旧版，再用同一数据目录启动。
需要升级已有数据库时，启动器先为全部已存在的受管理数据库建立一致快照；快照失败则不开始迁移。
快照保存在数据目录的私有 .local-checkpoints 中，以 COMPLETE 标记和逐文件哈希记录完成状态。
快照需手动核对后恢复。旧版无法直接打开升级后的新版小说库。
单书备份不包含本机设置和账号凭据。
不要任意恢复旧 OAuth token 数据库：刷新轮换后，旧库可能重新引入失效 token 或抹掉待确认状态。
目录锁不能协调不使用此协议的旧版程序或其他命令工具；启动前先退出它们。

扩展与许可

MCP 示例位于 app/examples/mcp-notes-server.mjs，配置应使用本包 runtime/node.exe 的绝对路径加脚本参数。
移动程序目录后需重新核对 MCP 绝对路径。外部资料目录、程序和工具仍须明确配置。

项目代码按 MIT 许可发布，详见 LICENSE。第三方条款见 THIRD_PARTY_NOTICES.md、
runtime/LICENSE、licenses/ 与 app/node_modules 各包。
Copilot SDK 与 CLI runtime 许可分别保留；CLI runtime 仅原样作为本应用组成部分提供。
release-manifest.json 记录源码、运行时来源、依赖与逐文件校验值。
下载页的 SHA256SUMS 可用于核对 ZIP，windows-x64.json 供应用内更新使用。
Node 官方校验清单签名及 ZIP 哈希验证不等同于本应用获得代码签名或官方认可。
