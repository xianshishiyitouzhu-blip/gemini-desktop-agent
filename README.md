# Gemini Desktop Agent

**在 Windows 上，用自己的 Gemini 网页会话完成本地项目任务。** 选择一个文件夹，说明想要的结果，让 Agent 读文件、修改代码、运行测试，再核对改动和执行结果。只想聊天时，开普通聊天即可。

[下载 Windows x64 免安装版](https://github.com/xianshishiyitouzhu-blip/gemini-desktop-agent/releases/download/v1.0.0-beta.3/Gemini-Desktop-Agent-1.0.0-beta.3-win-x64.zip) · [发行说明与校验](https://github.com/xianshishiyitouzhu-blip/gemini-desktop-agent/releases/tag/v1.0.0-beta.3) · [使用手册](docs/USER-GUIDE.md) · [备份与更新](docs/MAINTENANCE.md) · [源码构建](docs/DEVELOPMENT.md) · [English](#english)

**公开测试版 · v1.0.0-beta.3**　这是非官方项目，与 Google 无隶属关系。它操作登录后的网页，不是 Gemini API，也不包含账号或额度。需要网络和可用的 Gemini 网页账号。网页调整、模型变更、验证和用量限制都可能影响任务。

**Beta 3 更新**：修复实况面板收起时重启后卡在账号核对、关窗后再次打不开，以及最后一次改动后漏跑指定测试的问题。[真实 Low 档中断实测与限制](docs/VALIDATION.md) · [全部改动](CHANGELOG.md)

**从 Beta 2 升级**：先退出旧版，打开旧目录中的 `Maintenance.cmd`，按 **3** 备份会话数据库，再按 **D** 下载并校验新版。把新 ZIP 完整解压到另一目录，保留旧目录。项目文件和登录状态不在数据库备份内。

![独立测试资料中的工作台：左侧选择聊天或项目，右侧选择目标目录、模型和任务](docs/workbench.png)

*界面来自隔离的桌面自检，使用示例会话，不是用户资料或真实账号截图。*

## 第一次使用

1. 在 [Releases](https://github.com/xianshishiyitouzhu-blip/gemini-desktop-agent/releases/tag/v1.0.0-beta.3) 下载 **`Gemini-Desktop-Agent-1.0.0-beta.3-win-x64.zip`**，不是 GitHub 自动生成的 Source code。请对照发行页的 SHA-256。新版提供可独立校验的签名清单，不是 Windows 应用代码签名。
2. 把整个 ZIP 解压到一个新目录，双击 **`Start.cmd`**。启动器会先检查文件。运行桌面应用不需要另外安装 Node.js 或 pnpm；要构建自己的项目，仍需该项目所用的开发工具。
3. 在左侧 **实况 Gemini Web** 登录自己的账号，等到「就绪」。需要时用左下角账号里的「系统 Chrome 登录」。模型和思考档位以你账号的网页选择为准。
4. 按 **Ctrl+N** 选择一个空目录或可丢弃的项目副本。首次建议选「严格」审批，保留命令沙箱。试试下面的例子：

> /goal 做一个单文件离线待办清单，能新增、完成、删除任务，刷新后保留数据。不安装任何依赖。请自己用内置浏览器新增两项、完成一项并刷新核对，最后说明改了什么、验证了什么。

| 想做什么 | 怎么做 |
| --- | --- |
| 普通聊天 | **Ctrl+Shift+N**。不会自动附加项目文件，斜杠指令按文字发送。 |
| 让 Agent 修改项目 | **Ctrl+N**。可在首次发送前打开「独立分支」，核对结果后再合并。 |
| 跟踪多步目标 | 在项目任务中以 **`/goal`** 开头，写清范围、限制与可验证的完成条件。 |
| 收起网页继续工作 | 「设置 → 通用」关闭「新任务自动展开实况网页」。该开关只影响展示。 |
| 限制单次用量 | 在任务第一行写 **`预算：8 次，20 分钟`**，另起一行写目标。只能收紧「设置 → 自动检查」中的上限。 |
| 备份、恢复或更新 | 先关闭客户端，双击 **`Maintenance.cmd`**。输入 1 自检，3 备份，R 查看恢复菜单，C 联网检查更新。 |

## 怎么判断任务做完了

对明确指定的输出文件、可识别的测试命令和本地页面操作，客户端会检查写入记录、实际退出码和浏览器操作。没做、写错指定值或漏测时会要求补做；仍无证据则暂停。规则无法理解所有自然语言，也不代表程序一定正确。[验收条件与实测范围](docs/VALIDATION.md)

## 任务中断时

`/goal` 可以在原会话里进行有限的自动恢复。启动器遇到可识别的异常退出且有有效断点时，最多重开一次。续做前核对账号、原对话和文件，先读进度，不重放原始任务。可以沿用已确认并通过复核的沙箱测试；原账号加载慢时会保留等待机会。回执不明、文件变化、待审批、已有草稿、要求验证或主动停止时会暂停。**正常退出、关机、强制结束进程和任意工具执行中断不保证自动恢复。** [完整条件](docs/USER-GUIDE.md)

## 数据与权限

- 一条任务可能产生多轮网页提交。项目内容、工具输出、规则、图片和附件可能随任务发送给 Gemini。不要用含密钥或私人数据的工程试跑。
- 数据保存在 `%APPDATA%\GeminiDesktopAgent`，更换解压目录不会清除登录状态。更新前退出旧版，在新目录解压；不要将个人资料目录提交到 GitHub。
- 受信任项目的扩展和本机已有的全局配置可能运行外部命令。命令沙箱不等于整个桌面应用都在沙箱中。[隐私、权限与问题反馈](SECURITY.md)

## 开发与使用许可

源码版：安装 Windows x64 的 Node.js 24（24.14 或更新的 24.x），运行 `install-agent.cmd`，再运行 `start-agent.bat`。[构建、离线测试和打包步骤](docs/DEVELOPMENT.md) · [版本记录](CHANGELOG.md)

允许下载、在本地构建和使用，详见 [使用许可](LICENSE.md)。发行包保留第三方许可。问题反馈请使用[脱敏、可复现的示例](https://github.com/xianshishiyitouzhu-blip/gemini-desktop-agent/issues)。

## English

**Unofficial Windows desktop agent for Gemini Web.** [Download the Windows x64 ZIP](https://github.com/xianshishiyitouzhu-blip/gemini-desktop-agent/releases/download/v1.0.0-beta.3/Gemini-Desktop-Agent-1.0.0-beta.3-win-x64.zip), extract the entire folder and run `Start.cmd`. The UI is primarily in Chinese. No separate Node.js installation is needed for the desktop client. Sign in with your own Gemini account. **Ctrl+Shift+N** opens a plain chat; **Ctrl+N** opens a project. Start a multi-step task with `/goal`.

This is a public beta, not a Google product. Web changes and account limits can interrupt tasks. Use disposable workspaces first: files and tool output may be sent to Gemini. Recovery is bounded and will pause if the previous submission or local state is uncertain. Close the client and open `Maintenance.cmd` to diagnose the installation, back up local state or check for a signed update. The update tool stages a ZIP only; it never installs a release automatically. A first line such as `Budget: 8 sends, 20 minutes` can reduce the task budget. See [security](SECURITY.md) and [local use terms](LICENSE.md).
