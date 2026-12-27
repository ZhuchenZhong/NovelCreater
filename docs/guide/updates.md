# 更新与排错

在侧栏打开「软件更新」就能看到当前版本。窗口较窄时，点底栏的「更新」。

[![Windows x64 版的软件更新窗口，显示已是最新版本 v0.2.0，下方列出正文编辑、跨章阅读和开书用量的变化](images/updates.png)](images/updates.png)

从 v0.1.0 升到 v0.2.0 后，用原来的浏览器打开读过的书库，书架上可能出现一次更新提示。点它可以看新增的编辑和阅读功能。收起以后，仍可在「软件更新」里查看。

<a id="upgrade"></a>

## 检查并启用新版

1. 点「检查更新」。若显示「已是最新版本」，可以关闭窗口。新提交或预发布版本不会触发升级。
2. 有新版时，先看「更新日志」，确认要升级后点「下载更新」。可以关掉对话框继续写作，重新打开查看进度。要中止下载，点「取消」。
3. 看到「已准备好」后，保存手头的修改，暂停运行中的任务，再[备份作品](backup.md)。有草稿、书签或批注时，还要[另存草稿与标记](backup.md#personal)。
4. 在启动窗口按 Enter，等到「工作台已关闭」。从原来的入口重新启动，再打开「软件更新」核对版本号。

工作台只在手动检查时查询 [GitHub 上最新的正式版](https://github.com/ZhuchenZhong/NovelCreater/releases/latest)。检查无需 GitHub 账号，不发送书稿、API 密钥或本机模型账号。

Windows 程序包会校验下载文件并准备运行组件。新版放在原程序目录的 `.updates\v版本号` 下，原版仍然保留。重启时会选择已安装的最高版本。源码方式启动时，发现新版会显示「到 GitHub 下载」，不会替换本地源码。

<a id="install"></a>

## 手动下载和校验

在[正式版下载页](https://github.com/ZhuchenZhong/NovelCreater/releases/latest)的 Assets 中下载 `NovelCreater-版本号-win-x64.zip`。要核对文件，请同时下载该版本的 `SHA256SUMS`。`windows-x64.json` 供工作台检查更新使用。

把 ZIP 和清单单独放在一个文件夹里，保留原文件名。在这个文件夹打开 PowerShell，执行以下命令。

```powershell
& {
    $files = @(Get-ChildItem -File -Filter 'NovelCreater-*-win-x64.zip')
    if ($files.Count -ne 1) { throw '请只保留一个待校验的 ZIP' }
    $zip = $files[0]
    $expected = (Get-Content -LiteralPath .\SHA256SUMS -Raw -ErrorAction Stop).Trim()
    $actual = (Get-FileHash -LiteralPath $zip.FullName -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
    if ($expected -cne "$actual  $($zip.Name)") { throw '文件名或校验值不匹配' }
    '校验通过'
}
```

看到「校验通过」后，把 ZIP 完整解压到新目录，避免覆盖正在使用的程序。退出旧程序，双击新目录里的 `Start.cmd`。用过 `--data-dir` 时，启动新版本也要[指定原数据目录](backup.md#library)。

校验可以发现下载损坏。Windows 启动包未做代码签名，请核对下载页属于 `ZhuchenZhong/NovelCreater`。校验失败时先停下，核对文件名与版本，重新下载。

<a id="startup"></a>

## 没看到书架

第一次启动时，`Start.cmd` 会从 `registry.npmjs.org` 下载并校验三个组件，用 Windows 自带的 `tar.exe` 解包。正式版已经带了 Node.js，不用另装 npm 或 Git。等组件装好，以后断网也能打开书库。

| 现象 | 先检查什么 |
| --- | --- |
| 找不到 `Start.cmd` | 确认下载的是 `-win-x64.zip`，完整解压后打开里面的程序文件夹。`Source code` 需要[从源码构建](development.md) |
| 提示「运行组件准备失败」 | 检查 `registry.npmjs.org` 能否访问、程序目录能否写入、空间是否充足。用 `Get-Command tar.exe` 检查系统解压工具。组件损坏时解压到新目录重试 |
| 浏览器没打开 | 看到「工作台已就绪」后，把启动窗口里的地址复制到浏览器，默认是 `http://127.0.0.1:3210/` |
| 端口已被占用 | 先找原来的启动窗口。若是其他程序占用了端口，可在解压目录运行 `.\Start.cmd --port 3211` |
| 提示数据目录已有工作台运行 | 退出占用这份书库的工作台。换端口不能解除书库占用，不要删除锁文件 |
| 更新后书架为空 | 对照启动窗口里的[数据目录](backup.md#library)，看看打开的是不是原来的书库 |

## 检查失败或版本没有变化

- **无法连接 GitHub**。检查 `github.com`、`release-assets.githubusercontent.com` 和 `objects.githubusercontent.com` 的网络连接。若提示访问受限，稍后再试。下载或准备组件时还需要访问 npm 官方源。
- **校验失败、文件不完整或空间不足**。保留原程序，检查可用空间和写入权限，再点「重新检查」。仍然失败时按[手动安装](#install)操作，不要从临时目录启动。
- **已准备好，版本仍未变**。刷新网页或点「完成」不会重启工作台。确认旧启动窗口已经退出，从原来的 `Start.cmd` 重新打开。
- **新版无法启动**。保留程序和书库。把同一版本重新解压到新目录后再试。若提示数据库或快照问题，先看[升级前快照](backup.md#checkpoint)。

如果网络环境需要代理，在程序目录打开 PowerShell，把下面的地址和端口换成本机实际值，在同一窗口启动。这个变量用于启动组件和更新请求。

```powershell
$env:NOVEL_UPDATE_PROXY = 'http://127.0.0.1:7890'
.\Start.cmd
```

仍未解决时，请在 [GitHub Issues](https://github.com/ZhuchenZhong/NovelCreater/issues/new/choose) 提供版本、系统、启动方式和脱敏后的报错。请勿附上书库、原稿、登录缓存或凭据。
