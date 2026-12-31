# Windows 便携版首用指南

本指南适用于仓库 CI 生成的 Windows x64 ZIP。包内程序未签名，且需要电脑已安装 Microsoft Edge WebView2 Runtime；便携是指不用运行安装器，并不表示 WebView2 已随包提供。新电脑安装/启动仍未完成真实验收，本指南不是安装保证。

## 校验并启动

1. 从受信任的 GitHub Actions 成功工作流下载 ZIP 和同名 SHA-256 文件。artifact 有保留期限，下载前先确认来源与运行结果。
2. 解压前按独立可信发布渠道提供的 SHA-256 期望值核对 ZIP。随包 sidecar 可帮助检测文件损坏；若 ZIP 与 sidecar 同源且一并被替换，它不能证明发布者身份，也不是代码签名。在 PowerShell 中读取 sidecar 并计算 ZIP 哈希：
   `Get-Content .RemoteAssist-Portable-Windows-x64.zip.sha256`
   `Get-FileHash .RemoteAssist-Portable-Windows-x64.zip -Algorithm SHA256`
   对比两个 64 位十六进制哈希；如果 ZIP 文件名不同，请相应替换命令中的文件名。确认与可信来源提供的期望哈希一致后再继续。Windows SmartScreen 可能提示未知发布者。
3. 解压 ZIP，阅读包内 README-Portable.txt，再手动双击 RemoteAssist.exe。本地启动不会自动创建或加入远程会话。

## 手动配置服务

1. 在 RemoteAssist 打开“设置 → 连接服务”，输入你控制或信任的 signaling 服务 HTTPS 根地址。
2. 点击“测试连接”；检查结果符合预期后，再点击“保存并重新载入”。重新载入只应用设置，不会自动连接。
3. 另一台参与连接的设备也需由用户输入并确认同一个服务地址。随后按屏幕中的设备或邀请码流程，明确点击连接后才开始会话；客户端不会静默切换服务地址或自动连接。

账户凭据和应用数据使用当前 Windows 用户 profile，不写入便携 EXE 所在目录。请先确认自行选择的 HTTPS 服务与信任配置；不要关闭证书校验。
