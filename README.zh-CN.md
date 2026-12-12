# RemoteAssist

RemoteAssist 是一个面向自托管和局域网使用的 Windows 远程桌面项目。项目作者不提供或运营公共信令服务器、TURN 服务器或中继流量服务。用户需要配置自己运营、信任且有权使用的服务端。桌面正式构建不会默认连接作者或未经用户选择的第三方公共服务器。

项目目前仍处于 `0.15.1-alpha`。RemoteAssist 自有项目代码采用 Apache License 2.0，见根目录的 [`LICENSE`](LICENSE)。第三方组件继续遵循各自许可证，清单见 [`LICENSES.md`](LICENSES.md) 和 [组件清单](docs/third-party-components.csv)。Windows 安装包未签名，目前还没有正式二进制 Release。获取临时 Windows x64 客户端测试包时，请打开 [Windows CI 工作流](https://github.com/hajimi1214/RemoteAssist/actions/workflows/ci.yml)，选择最新一次成功且 `windows-installer` 作业成功的运行，再下载 `RemoteAssist-Windows-x64-unsigned`。自托管服务端工具包位于同一工作流的 `self-hosted-bundle` 作业产物 `RemoteAssist-SelfHosted-Windows-x64`，内含服务端构建上下文、配置/启动/状态/诊断/停止脚本和 `START-HERE.md`。CI artifact 保留 14 天。客户端包包含许可证清单和 SHA-256 文件，内置的是示例服务地址，使用前必须在设置中改为你自己的服务地址；它不是正式 Release。自托管 ZIP 附有独立的 SHA-256 文件。

## 快速开始

1. 正式版请查看 [GitHub Releases](https://github.com/hajimi1214/RemoteAssist/releases)，目前尚无正式安装包。获取临时客户端测试包，请打开 [Windows CI 工作流](https://github.com/hajimi1214/RemoteAssist/actions/workflows/ci.yml)，选择最新一次成功且 `windows-installer` 作业成功的运行，再下载 `RemoteAssist-Windows-x64-unsigned` artifact。自托管部署请下载同一工作流里最新成功的 `self-hosted-bundle` 作业产物 `RemoteAssist-SelfHosted-Windows-x64`，并按包内 `START-HERE.md` 操作。Artifact 保留 14 天。客户端包未签名，使用示例服务器地址，必须先配置自己的服务；也可以按下方步骤从源码构建。
2. 准备一个你自行部署或明确选择的 HTTPS 信令服务。项目不提供作者运营的公共服务器。跟随[服务端部署指南](docs/public-server-deployment.md)启动信令、PostgreSQL、Coturn 和 Caddy。
3. 打开 RemoteAssist，在“设置 → 连接服务”填写服务 HTTPS 地址。两台 Windows 设备必须使用同一个服务地址。若不需要服务端或公网接入，可先按[双机 LAN HTTPS 手册](docs/lan-two-pc-runbook.md)在同一可信局域网测试。
4. 登录同一账号，在“我的设备”选择在线电脑开始连接。协助另一位用户时，由主机生成一次性连接码，控制端使用自己的账号输入连接码。

连接设置会根据地址提示本机开发、局域网或公网 HTTPS 类型；这只是地址分类，不代表验证了服务运营者身份。只连接你自行部署或信任的服务。当前没有社区服务器，客户端也不会默认选择第三方服务器。

**注意：** 当前 `main` 尚无正式 Release。通过 GitHub Releases 安装需要等首个安装包发布；也可以按[源码安装](#从源码构建-windows-客户端)自行构建。

## 当前功能

- **我的设备**通过同一账号下的设备列表发起直连。
- **远程协助**由主机生成一次性八位码，另一位已登录用户输入该码连接。
- Windows 客户端保持可见，主机可暂停或结束控制。
- 视频通过 WebRTC 传输。局域网和可直连网络优先 P2P，TURN 用于 NAT 或防火墙阻止直连时的中继候选。
- Go 信令服务支持内存存储与 PostgreSQL 账号、设备数据。
- Docker Compose 部署配置包括 Go 信令服务、PostgreSQL、Coturn 和 Caddy。
- Android ARM64 控制端构建路径已存在，但当前版本的真实设备验收仍待完成。

功能状态和验证边界见[验证矩阵](docs/verification-matrix.md)及[已知限制](docs/known-limitations.md)。构建成功或合成浏览器回环不能替代第二台真实电脑、公网部署或 TURN 中继的验收。

Windows 10/11 x64 是当前首要桌面目标。Android ARM64 控制端有构建路径，但尚未完成当前版本的真实设备验证；macOS 和 Linux 桌面尚未验证。系统音频、文件传输、剪贴板同步和完整多显示器支持尚未实现。持续高分辨率性能、物理输入到显示延迟、独立电脑安装、公网 P2P/TURN 仍需进一步验证。详见[架构说明](docs/architecture.md)、[验证矩阵](docs/verification-matrix.md)和[已知限制](docs/known-limitations.md)。

## 服务端选择与连接

RemoteAssist 不要求使用官方云服务。可以在可信局域网启动测试信令服务，也可以按[自建服务端指南](docs/public-server-deployment.md)部署自己的 HTTPS 信令和 TURN 服务。所有客户端必须配置到同一个服务端。

正式客户端应使用 HTTPS/WSS 服务。仅为隔离的局域网测试提供的 HTTP 构建不能用于公网或生产部署。信令服务器转发认证、会话和 WebRTC 协商消息，视频和输入数据通道由 WebRTC 在客户端之间传输，无法直连时媒体可能经用户部署的 TURN 中继。

## Windows 本地开发

需要 Node.js 24、Go 1.26.11 和稳定版 Rust 工具链。首次安装前端依赖并运行测试：

```powershell
npm ci
npm test
npm run build
```

分别在两个 PowerShell 窗口中启动本地信令服务和 Tauri 客户端：

```powershell
.\scripts\dev.ps1 -Mode Server
```

```powershell
.\scripts\dev.ps1
```

本地 `Server` 模式只监听 `127.0.0.1:8080`，账号和设备使用内存存储。局域网 HTTPS 信令服务的 IP 证书、信任安装及撤销步骤见[双机测试手册](docs/lan-two-pc-runbook.md)。单独的 `lan-test` HTTP 调试包和 `-InsecureHttpTest` 服务会明文传输测试账号凭据，只适用于隔离的一次性测试。

服务器端和原生客户端的完整回归可以运行：

```powershell
.\scripts\test.ps1
```

### 从源码构建 Windows 客户端

需要 Node.js 24、Go 1.26.11 和 Windows 稳定版 Rust 工具链。构建会生成 x64 NSIS 安装程序。你必须指定自己的 HTTPS 信令服务地址；构建产物不会默认连接作者的服务。

```powershell
npm ci
.\scripts\package-windows.ps1 -SignalingUrl "https://your-signaling.example.com"
```

安装包位于 `src-tauri\target\release\bundle\nsis\`。打包成功后，脚本会为便携程序和对应版本安装包刷新相邻的 `.sha256` 文件。当前安装包未签名，请在分发前核对 SHA-256，并保留所用第三方依赖的许可声明。

已有客户端构建后，可复用这些产物生成同时包含客户端和自托管服务的首次使用包：

```powershell
.\scripts\package-self-hosted-bundle.ps1 -IncludeWindowsClient
```

输出为 `src-tauri\target\release\RemoteAssist-Start-Windows-x64.zip`。完整解压后双击 `Start-RemoteAssist.cmd`，在同一入口选择包校验、服务管理或打开客户端，按 `START-HERE.txt` 继续配置、登录和发起协助。构建器会核对两个客户端的校验文件；不会重新编译、运行客户端或部署服务。CI 的 `windows-installer` 作业也会上传同名 `RemoteAssist-Start-Windows-x64` artifact，客户端与服务源自该次工作流的同一源码。首次操作说明及失败后的继续步骤见 [Windows 首次使用指南](docs/windows-first-run.zh-CN.txt)。

从 GitHub 获取时，打开研发分支一次成功的 [CI 运行](https://github.com/hajimi1214/RemoteAssist/actions/workflows/ci.yml)，在 Artifacts 中下载 **RemoteAssist-Start-Windows-x64**。本次工作流修改前的运行不含此包；产物保留 14 天。先解压下载的 artifact，再解压里面的首次使用 ZIP。服务菜单的 **15** 显示应填入两端客户端的 HTTPS 地址，**0** 返回首次使用菜单。这是未签名的开发产物，不是正式 Release。

服务端可按仓库的 [自建部署指南](docs/public-server-deployment.md) 和 `deploy/` Compose 配置部署。默认不配置公共 STUN 服务。同一局域网连接不要求 TURN，公网或受限网络中继需要管理员自行部署 Coturn 并配置 `TURN_URLS`。

## 自建部署

将 `deploy/.env.example` 复制为 `deploy/.env`，为域名、数据库密码、Token 签名密钥和 TURN 共享密钥设置唯一强随机值，然后运行部署配置校验和 Compose：

```powershell
Copy-Item deploy/.env.example deploy/.env
.\scripts\verify-deploy-config.ps1
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --wait postgres
docker compose --env-file deploy/.env -f deploy/docker-compose.yml build signaling
docker compose --env-file deploy/.env -f deploy/docker-compose.yml run --rm --no-deps signaling-migrate
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --wait --no-build
```

完整端口、TLS、数据库备份/恢复、升级和回滚步骤见[部署指南](docs/public-server-deployment.md)。实时公网 TLS、P2P 和 TURN 运行尚未被本项目验证。

## 安全边界

RemoteAssist 不实现远程 Shell、命令或脚本执行、静默安装、隐藏运行、默认开机自启、UAC 绕过、Defender 规避、凭据抓取、键盘记录或会话结束后的采集。请勿在公开 Issue 中发布密码、Token、服务器密钥、屏幕画面或输入内容。

项目的安全报告规则见 [`SECURITY.md`](SECURITY.md)。请通过[GitHub 私密漏洞报告表](https://github.com/hajimi1214/RemoteAssist/security/advisories/new)提交安全问题，不要在公开 Issue 或 PR 中披露漏洞详情，也不要附上真实屏幕画面、输入内容或凭据。第三方依赖及其许可见[`LICENSES.md`](LICENSES.md)和[G0 审计报告](docs/g0-open-source-audit.md)。

## 许可证与第三方组件

RemoteAssist 自有项目代码按 Apache-2.0 许可。第三方库、基础镜像和运行组件不自动纳入该许可，需按各自许可证使用。发布 Windows 或 Android 二进制前，请先核对 [`LICENSES.md`](LICENSES.md) 中的依赖清单和需要随包提供的许可证/声明。

## 参与项目

使用问题和社区讨论见[社区指南](docs/community.md)及 [GitHub Discussions](https://github.com/hajimi1214/RemoteAssist/discussions)。开发环境、测试要求和补丁提交方式见[贡献指南](CONTRIBUTING.md)。提交 Issue 或 PR 前请阅读模板，并在已有测试上标明 `PASS`、`FAIL` 或 `NOT VERIFIED`。

当前 GitHub 发布状态、CI 测试包和正式二进制发布尚需完成的事项见[发布准备说明](docs/publication-readiness.md)。
