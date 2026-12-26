# 更新与排错

打开侧栏的 **软件更新**。在较窄的窗口里，它位于底栏最右边，名称为「更新」。

![软件更新窗口显示当前版本和检查更新按钮](images/updates.png)

## 更新到正式版

1. 点击「检查更新」。程序读取 [GitHub Releases](https://github.com/ZhuchenZhong/NovelCreater/releases/latest) 中标记为最新的正式版。检查不需要 GitHub 账号，书稿、API 密钥和本机模型账号不会随请求发出。
2. 有新版时可以先看「更新日志」，再点「下载更新」。可以关掉对话框继续写作，重新打开即可查看进度。要中止下载请点「取消」。
3. 看到「已准备好」后，先保存未提交的文字。在启动窗口按 Enter 退出，等待关闭，再从原来的入口启动。再次打开「软件更新」可核对当前版本。

程序只在手动检查时查询 GitHub。草稿、预发布、普通推送和 PR 都不会直接进入更新。更新写入初始程序目录下的 `.updates\v版本号`，保留原程序和旧版文件。下次启动选择已安装的最高版本。源码模式提供发布页链接，由开发者自行切换源码。

## 手动安装和校验

从同一版本的发布页下载 ZIP 和 `SHA256SUMS`，在下载目录运行以下 PowerShell 命令。目录中应只放这一个版本的 ZIP 和校验清单。

```powershell
$zip = Get-Item .\NovelCreater-*-win-x64.zip
if (@($zip).Count -ne 1) { throw '请只保留一个待校验的 ZIP' }
$expected = (Get-Content -LiteralPath .\SHA256SUMS -Raw).Trim()
$actual = (Get-FileHash -LiteralPath $zip.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
if ($expected -cne "$actual  $($zip.Name)") { throw '文件名或校验值不匹配' }
'校验通过'
```

完整解压到新目录，停止旧程序后再启动新版本。用了自定义数据目录时需要继续指定原位置，见[备份与恢复](backup.md)。请只信任官方仓库中的发布文件。哈希可查出下载损坏，不能替代对发布者的身份判断。

## 常见情况

| 看到的情况 | 建议操作 |
| --- | --- |
| 浏览器没有自动打开 | 检查启动窗口是否仍在运行，复制窗口显示的 `127.0.0.1` 地址 |
| 端口占用 | 先退出旧程序，或改用 `.\Start.cmd --port 3211`。同一个数据目录不能被两个实例同时打开 |
| 首次启动无法准备组件 | 检查 npm 官方源、磁盘空间和写入权限，运行 `Get-Command tar.exe` 确认系统自带解压工具可用。已装文件受损时解压到新目录重试 |
| 检查失败或下载无响应 | 检查 GitHub 及其下载域名的网络连接。需要代理时，从同一 PowerShell 窗口设置 `$env:NOVEL_UPDATE_PROXY = 'http://127.0.0.1:7890'` 后启动，端口换成自己的 |
| 校验未通过或空间不足 | 当前程序仍可使用。请重新检查或手动下载，不要从临时目录启动 |
| 已准备好但版本没变 | 确认旧启动窗口已退出，使用原来的 `Start.cmd` 重新打开。刷新网页不能切换程序 |
| 升级后找不到作品 | 核对启动窗口中显示的数据目录，原书库可能使用另一个入口 |
| 新版无法启动 | 保留程序和数据，重新下载同一版本解压到新目录。切换到更旧的版本前先核对[数据格式与快照](backup.md) |

向维护者[反馈问题](https://github.com/ZhuchenZhong/NovelCreater/issues/new/choose)时请提供版本、系统、启动方式及脱敏后的报错。请不要上传原书库、登录缓存或原稿。
