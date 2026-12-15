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
- `test:resume` 在实际 Electron 进程中用本地回复测试后台绘制、2,000 条长会话导航与 10 种跨进程场景。回执不明、手动停止不会自动重开；被外部改动的文件不会继续写入。
- Windows CI 在用户级和系统级标准目录以外，还会识别 [GitHub 托管 Windows 运行器的 Python 工具缓存](https://docs.github.com/en/actions/tutorials/build-and-test-code/python)。沙箱实际运行标准库 unittest、npm 红绿用例，以及先失败再修好的自动检查。常规桌面不会将任意 PATH、虚拟环境或项目里的解释器作为主机工具导入。
- CI 运行类型检查、选定的跨机器回归、桌面启动、网页和重启测试。它不是所有本机测试或真实 Google 账号的替代。

开发热重载：`pnpm.cmd dev`。使用 `pnpm.cmd start` 直接运行构建时，启动器不负责异常重开。开发环境测试应使用单独的配置目录，不能把登录或浏览器数据提交到 Git。

## 打包 Windows x64

在**干净检出**中完成以上安装与构建后，运行 `pnpm.cmd package:win`。需要 Windows 自带的 `tar.exe` 与 pnpm 命令。脚本在 `release` 下创建单独的临时目录，从本地依赖缓存按锁文件准备扁平依赖，只复制运行所需文件并保留第三方许可。自检成功才生成 ZIP 和 SHA-256 文件。再次打包前先移走同名 ZIP 和校验文件。

在另一目录完整解压，再执行 `.\Start.cmd --self-test`。这一步会用包内运行环境检查应用文件并在独立配置中做一次工作台自检，然后另行检查现有数据库。不要在打包测试中继承用户的 APPDATA 或 LOCALAPPDATA。打包目录、浏览器配置、测试输出和缓存都不应出现在源码仓库中。

## 发布与验证

- 一般使用者不需要签名工具。将下载的 ZIP 与同名 `.zip.json` 放在一起，用**已经信任的源码版本**离线验证，例如：
  `node scripts/release-update.cjs --verify .\Gemini-Desktop-Agent-1.0.0-beta.3-win-x64.zip`。
  这只验证发布者密钥、文件名、大小和内容，不代表它一定是新版。检查更新使用 `node scripts/release-update.cjs --check-update`，下载使用 `--download-update`。免安装版另有[维护工具](MAINTENANCE.md)。
- 更新只读取本仓库的公开发行记录，不传访问令牌，不跟随任意下载站或读取远端脚本。清单采用 Ed25519；签名内容包含固定域、协议版本、仓库、版本、归档名、大小和 SHA-256。客户端事先固定验证公钥。检查不代表从未发布过更新：服务不可达、发布被隐藏或网络返回旧列表时，应直接查看发行页。
- 仅发布维护者：在独立可信 Windows 用户环境中，首次使用 `node scripts/sign-release.cjs --init` 生成一组专属密钥。私钥用 Windows 当前用户的数据保护功能保存在仓库以外的本机用户目录，不能作为普通明文密钥跨机器使用。脚本拒绝覆盖已有目录。`--public` 只展示公钥。不要在现有发行链上重新生成或随意更换公钥。丢失密钥后应另行公布可信的换钥渠道，旧客户端不会自动接受新的签名。
- 构建并验收通过后，由持有对应发布密钥的用户执行 `node scripts/sign-release.cjs --sign`。它核对构建摘要和分发公钥，再创建并回读验证 `.zip.json`。只上传本版 ZIP、`.sha256` 和 `.zip.json`，不要上传任何密钥文件或本机配置。签名工具不随 ZIP 分发。
- 发行说明应分开记录：全套本机测试、CI 子集、隔离安装包、真实网页及未覆盖的环境。详见[验收方法](VALIDATION.md)。
