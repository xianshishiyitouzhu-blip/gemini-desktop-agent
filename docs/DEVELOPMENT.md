# 从源码运行与验收

**测试环境**：Windows 11 x64，Node.js 24.19.0、pnpm 11.21.0。源码脚本接受 Node 24.14 及以上的 24.x x64 版本。请先安装带 npm 的 Node.js 24 和 Git for Windows。推荐放到较短的本地路径，不要从压缩包里运行。

## 最短路径

```powershell
git clone https://github.com/xianshishiyitouzhu-blip/gemini-desktop-agent.git
cd gemini-desktop-agent
.\install-agent.cmd
.\start-agent.bat
```

安装脚本使用锁文件。未安装指定版本的 pnpm 时，由 npm 临时调用，不会替换全局版本。第一次需要联网下载依赖和 Electron。项目不指定镜像；若下载失败，先检查本机 npm 配置、网络及对 Electron 发布文件的访问，不要关闭 TLS 或文件校验。正常使用时运行 `start-agent.bat`，它会检查源码与构建产物是否一致。更新前退出旧版窗口。

## 手工安装与测试

以下命令需要 pnpm 11.21.0。安装与审计需要网络，测试本身不需要真实 Google 账号。完整回归会在临时文件夹启动 Git、Windows 命令和 AppContainer，运行时间及个别用例取决于机器与已安装工具。

```powershell
pnpm.cmd install --frozen-lockfile
pnpm.cmd setup:electron
pnpm.cmd typecheck
pnpm.cmd desktop:build
pnpm.cmd desktop:check
pnpm.cmd test
pnpm.cmd test:workbench
pnpm.cmd test:web
pnpm.cmd test:agent
pnpm.cmd test:resume
pnpm.cmd audit --registry=https://registry.npmjs.org
```

- `test:workbench` 启动隔离的空白桌面并检查 IPC、渲染与依赖导入，不使用真实登录。
- `test:web` 使用临时网页验证编辑器、模型、草稿、延迟回执和混合布局中的最终答复。
- `test:agent` 故意制造失败、错误修复，再让一次成功检查结束任务。中间的 `Checks: failed` 是测试步骤；看最终退出码和 PASS 记录。
- `test:resume` 在实际 Electron 进程中用本地回复测试后台绘制与异常退出。回执不明、手动停止不会自动重开；被外部改动的文件不会继续写入。
- CI 运行类型检查、选定的跨机器回归、桌面启动、网页和重启测试。它不是所有本机测试或真实 Google 账号的替代。

开发热重载：`pnpm.cmd dev`。使用 `pnpm.cmd start` 直接运行构建时，启动器不负责异常重开。开发环境测试应使用单独的配置目录，不能把登录或浏览器数据提交到 Git。

## 打包 Windows x64

在**干净检出**中完成以上安装与构建后，运行 `pnpm.cmd package:win`。需要 Windows 自带的 `tar.exe` 与 pnpm 命令。脚本在 `release` 下创建单独的临时目录，从本地依赖缓存按锁文件准备扁平依赖，只复制运行所需文件并保留第三方许可。自检成功才生成 ZIP 和 SHA-256 文件。再次打包前先移走同名 ZIP 和校验文件。

在另一目录完整解压，再执行 `.\Start.cmd --self-test`。这一步会用包内运行环境检查应用文件并在独立配置中做一次工作台自检，不登录、不发送消息。打包目录、浏览器配置、测试输出和缓存都不应出现在源码仓库中。
