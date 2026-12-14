# 安全与隐私 / Security and privacy

## 使用边界

这是非官方 Windows 客户端，网页通信不是离线推理。Gemini 网页可能收到提示、附件、工具返回的代码和命令输出、选用的规则与记忆、截图等上下文。发起一个目标可能产生多次网页提交。在非敏感的项目副本上试用，逐项核对权限和文件变化。

- 数据目录：`%APPDATA%\GeminiDesktopAgent`。包含浏览器资料、会话数据库及其他本地状态，**不是用于分享的配置包**。免安装版和本仓库的源码版默认共用该目录。
- 可选「系统 Chrome 登录」使用专门的本机浏览器资料目录，完成登录后将 Google 会话状态同步至对应的本机 Electron 分区。不要把此目录、调试日志、会话截图或数据库传给任何人。
- 默认使用自动审批与 Windows 命令沙箱。普通文件编辑、外部 MCP、钩子、网页、电脑操作不等同于沙箱命令。接触陌生项目时选「严格」审批，不信任未经检查的项目配置。应用会读取本机已有的 `~/.gemini` 全局规则、技能、MCP 和钩子；首次使用前先检查这些配置。
- 电脑操作默认关闭。不要在敏感窗口授权，也不要把密码、验证码、API Key 或恢复码发给模型。需要人工登录时，在自己的浏览器窗口完成。
- Windows ZIP 没有本项目的 Authenticode 签名。先从可信渠道核对首份程序和 SHA-256。Beta 2 起提供 Ed25519 签名清单，已信任版本的更新工具会核对仓库、版本、归档名称、大小和摘要；不会自动安装。ZIP 内的本地完整性检查主要用于发现损坏。不能用可疑压缩包内的公钥来证明它自己可信。
- 启动前数据库备份与恢复时保留的原件都可能含聊天、命令和路径等隐私数据，不要上传。诊断 JSON 只在用户选择导出时生成，字段限定为版本、运行平台、资料健康状态和备份数量等。发送前自行检查，不要附加日志目录。见[数据范围与恢复](docs/MAINTENANCE.md)。

## 反馈

普通问题用 [Issues](https://github.com/xianshishiyitouzhu-blip/gemini-desktop-agent/issues) 和合成样例。涉及安全的问题优先使用仓库 Security 页的私密报告入口（如可用）；若没有入口，请只请求私下联系，不要在公开工单中粘贴复现细节、密钥、原始日志或私人数据。

## English

This is an unofficial Windows client, not a local model. Gemini may receive files, tool output, screenshots, rules and other agent context. The optional system browser sign-in uses an app-managed profile and syncs Google session state locally. Keep the data directory private. Review global Gemini integrations and use strict approvals in an expendable workspace.

Use synthetic examples in issues. Please use private reporting under Security if available; otherwise request a private channel without exposing sensitive details. The ZIP is unsigned. Compare the hash with the release before use.
