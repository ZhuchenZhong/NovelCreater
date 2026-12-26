# 模型与用量

首次打开书架无需模型。要试写一章，先在侧栏选择 **模型连接**，再为作品选择这条连接。窄屏底栏显示「模型」。

## 选一种连接

| 方式 | 需要准备 | 适合的操作 |
| --- | --- | --- |
| 本机 Codex | 已安装原生 Codex CLI，且已登录 ChatGPT | 普通文字写作、修订 |
| 本机 GitHub Copilot | 已在当前 Windows 账户下登录 Copilot CLI | 普通文字写作、修订，无需 OAuth Client ID |
| 独立登录 | 按应用提供的登录步骤授权。独立 Copilot 需要自己的 GitHub OAuth App 开启 Device Flow | 页面上可选的写作、审读和规划任务 |
| OpenRouter 或自定义 API | 兼容的服务地址、模型 ID 和自己的 API 密钥 | 由协议和模型能力决定，可产生按量费用 |
| 图像连接 | 兼容的 Images 服务及相应凭据 | 绘制封面和插图，文字或读图连接另选 |

点击「本机账号」中的服务会读取账号和模型目录。输入名称或模型 ID 可以过滤，多个词用空格分开。方向键选择，Enter 确认，Esc 收起。选择好模型后点「使用订阅添加」。切换了客户端的登录账号后，请重新核对连接。

本机连接指登录方式。生成请求会把任务所需的文字发送给对应服务商。若任务需要读图、自动应用材料、整书审读或结构规划，请选任务面板中支持该能力的连接。订阅与绘图服务分别授权和计量。

### 找不到 Codex

先在 PowerShell 用 `Get-Command codex.exe` 找到原生程序。若命令不在 PATH 中，可将 `NOVEL_CODEX_EXE` 设为实际的绝对路径，再从同一窗口启动工作台。

```powershell
$env:NOVEL_CODEX_EXE = 'C:\Tools\Codex\codex.exe'
.\Start.cmd
```

### 使用自己的 GitHub OAuth App

只有在 NovelCreater 内单独登录 Copilot 时需要这一步。在 GitHub 注册自己的 OAuth App，启用 [Device Flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow)，用 `--copilot-client-id` 传入公开 Client ID。不要在启动参数中填写 Client Secret、个人访问令牌或设备验证码。

### 自定义服务

选择服务端实际支持的协议。填写 API 基地址、模型 ID 和凭据。外部服务需使用 HTTPS，回环地址支持 HTTP。设置文本上下文长度与最大输出，并按模型实际能力决定是否启用读图。配置格式见[写作配置](formats.md)。

## 给任务设预算

1. 在作品右栏选择「任务控制」，选连接、目标章数和请求上限。先从一章开始。
2. 设定 token 阈值。单次返回可能超过阈值，到达后不再开始下一次请求。用量未知时建议选择停止。
3. 在「用量与费用」中查看具体请求和来源。订阅用量与 API 金额分列。没有报价或用量时不要按零费用估算。
4. 任务停止后，先检查最后一次请求、当前稿件和累计用量，再决定是否继续。恢复不会清零已有用量。

## 材料和扩展

仅上传允许交给所选服务处理的资料。使用外部 MCP 工具时，先核对其启动命令、可访问目录和服务地址。工作台会保留写作依据和任务记录，分享项目备份或评审材料前请确认其内容。
