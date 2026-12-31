# RemoteAssist

RemoteAssist 是一个面向自托管和局域网使用的 Windows 远程桌面项目。项目作者不提供或运营公共信令服务器、TURN 服务器或中继流量服务。用户需要配置自己运营、信任且有权使用的服务端。桌面正式构建不会默认连接作者或未经用户选择的第三方公共服务器。

项目目前仍处于 `0.15.1-alpha`。RemoteAssist 自有项目代码采用 Apache License 2.0，见根目录的 [`LICENSE`](LICENSE)。第三方组件继续遵循各自许可证，清单见 [`LICENSES.md`](LICENSES.md) 和 [组件清单](docs/third-party-components.csv)。Windows 安装包未签名，目前还没有正式二进制 Release。Windows 首次使用优先选择包含匹配客户端和自托管工具的 **`RemoteAssist-Start-Windows-x64`**，不要分别挑选不同 CI 运行的客户端和服务包。它由成功的 `windows-installer` 作业生成，CI artifact 保留 14 天；只有在工作流运行成功且该 artifact 仍可见时才能下载。若当前没有可用 artifact，可按下方说明从源码构建。客户端使用示例服务地址，使用前必须改为你控制或信任的 HTTPS 服务；组合包不是正式 Release。

## 快速开始

1. 打开 [Windows CI 工作流](https://github.com/hajimi1214/RemoteAssist/actions/workflows/ci.yml)，选择 `windows-installer` 作业成功且 **`RemoteAssist-Start-Windows-x64` artifact 仍可见**的一次运行。下载并解压 GitHub artifact 后，先用随附 `.sha256` 文件校验其中的 `RemoteAssist-Start-Windows-x64.zip`，再完整解压此 ZIP。运行根目录的 `Start-RemoteAssist.cmd`，选择 **4** 核验包内文件和客户端哈希。CI artifact 保留 14 天；若 artifact 缺失或已过期，当前无法从该运行下载，请改用本地构建步骤。不要把未签名开发包当作正式 Release。
2. 若要自托管，在首次使用菜单选择 **1** 打开服务管理，按菜单依次配置、校验并启动服务；Docker Engine 和域名、受信任 HTTPS 证书、TURN 网络条件需由你自行准备。已有可用 HTTPS 服务时可跳过部署。部署与验收边界见[服务端部署指南](docs/public-server-deployment.md)。可信局域网测试请按[双机 LAN HTTPS 手册](docs/lan-two-pc-runbook.md)，不能关闭证书校验改用 HTTP。
   如果准备直接运行脚本，可先执行 `scripts\start-self-hosted.ps1 -PreflightOnly` 做只读预检；它只检查配置、Docker Engine、已有 signaling 状态和主机端口，不启动服务、不运行迁移，也不请求健康端点。
3. 如果使用现有的管理员服务，直接采用管理员提供的 HTTPS 根地址，不需要在本机创建 `.env`，也不需要选择菜单 **5**。如果刚在此组合包内配置了自托管服务，返回首次使用菜单后选择 **5** 查看其配置地址。选择 **2** 启动便携客户端；安装是可选项，如需安装，在菜单 **4** 核验安装程序后再自行运行。客户端“设置 → 连接服务”中输入服务地址，先点“测试连接”，通过后再点“保存并重新载入”。两台 Windows 设备都必须使用同一个地址。
4. 两端分别登录该服务上的账号；尚无账号时点“创建账号”并按提示注册。连接同一账号的设备时，从“我的设备”选择在线电脑；远程协助时，被协助者生成一次性操控码，协助者输入该码并连接。单机登录或健康检查不能替代第二台电脑的远程桌面验收。

若只下载单独的 Windows 便携 ZIP（而不是推荐的组合首用包），可按 [便携版首用指南](docs/windows-portable-quickstart-zh-CN.md) 校验压缩包、检查 WebView2 前提并手动设置服务；它不会自动连接或切换服务地址。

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

Windows 10/11 x64 是当前首要桌面目标。Android ARM64 控制端有构建路径，但尚未完成当前版本的真实设备验证；macOS 和 Linux 桌面尚未验证。系统音频支持用户显式开启的实验性 Windows 默认播放设备捕获，但真实 WASAPI、权限和 WebView 验收仍未完成；完整多显示器查看仍未实现。文件传输支持手动授权，剪贴板支持手动发送/复制，也可在活动会话中由两端分别显式开启新文本同步。同步仍受本机剪贴板权限和 4096 UTF-8 字节上限影响，真实 WebView、双机和持续高分辨率性能仍需进一步验证。详见[架构说明](docs/architecture.md)、[验证矩阵](docs/verification-matrix.md)和[已知限制](docs/known-limitations.md)。

## 服务端选择与连接

RemoteAssist 不要求使用官方云服务。可以在可信局域网启动测试信令服务，也可以按[自建服务端指南](docs/public-server-deployment.md)部署自己的 HTTPS 信令和 TURN 服务。所有客户端必须配置到同一个服务端。

正式客户端应使用 HTTPS/WSS 服务。仅为隔离的局域网测试提供的 HTTP 构建不能用于公网或生产部署。信令服务器转发认证、会话和 WebRTC 协商消息，视频和输入数据通道由 WebRTC 在客户端之间传输，无法直连时媒体可能经用户部署的 TURN 中继。

## Windows 本地开发

需要 Node.js 24、Go 1.26.12 和稳定版 Rust 工具链。首次安装前端依赖并运行测试：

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

需要 Node.js 24、Go 1.26.12 和 Windows 稳定版 Rust 工具链。构建会生成 x64 NSIS 安装程序。你必须指定自己的 HTTPS 信令服务地址；构建产物不会默认连接作者的服务。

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
