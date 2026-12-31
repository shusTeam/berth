<p align="center">
  <img src="assets/berth-icon.png" alt="Berth" width="88" height="88" />
</p>

<h1 align="center">Berth</h1>

<p align="center">
  <strong>本机与远程开发环境的统一桌面工作台与节点内核</strong>
</p>

<p align="center">
  <a href="https://shusber.fun">官方网站 shusber.fun</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/shusTeam/berth/releases">下载安装包 (Releases)</a>
  &nbsp;·&nbsp;
  <a href="#安装与首次打开">安装指南</a>
  &nbsp;·&nbsp;
  <a href="#校验与安全边界">签名校验</a>
</p>

---

> **⚠️ 快速 RC 迭代说明**：Berth 当前处于**快速 RC（Release Candidate）演进阶段**，版本更新频繁且**经常会有破坏式更新**（包括但不限于配置文件、本地状态、安装目录布局、CLI 参数与插件契约的不向后兼容变更）。升级时若遇到旧版状态不兼容，请以最新版文档或重新安装为准。
>
> 本仓库仅作为 **Berth** 官方分发仓库，提供正式安装包、更新归档、校验清单与第三方许可声明，不包含源代码。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/berth-workbench-light.png" />
    <source media="(prefers-color-scheme: dark)" srcset="assets/berth-workbench-dark.png" />
    <img src="assets/berth-workbench-dark.png" alt="Berth 工作台界面（支持深色与浅色主题）" width="100%" />
  </picture>
</p>

## 为什么做 Berth

日常在多台电脑（Windows / macOS）与多台 Linux 服务器之间来回切换时，环境治理、SSH 终端、文件互传、端口转发、后台资源调控、局域网设备互联与插件扩展往往散落在七八个工具里。

**Berth** 把这些能力收口到一个本地优先、默认高密度克制的桌面工作台与独立守护进程内核（`berth` CLI + 桌面客户端）：

- **本机节点与空间治理**：统一查看磁盘盘位、端口监听、后台组件、项目与开发运行态，写操作先预览计划再确认，失败自动回滚。
- **服务器 / VPS 一体化工作台**：内置 SSH 多会话终端、双栏文件传输、端口转发、主机配方与定时备份策略，开箱即用。
- **跨设备直连与远程桌面**：局域网直连配对、受控设备网络与低延迟远程桌面，无需折腾复杂中转。
- **可验签扩展体系与网络托管**：支持 Ed25519 供应链签名验证的原生扩展，外联目标、读取凭据与系统代理 / TUN 托管全部透明披露、逐项可控。
- **独立守护进程与 CLI 协同**：图形界面关闭不影响后台内核与 CLI 工作流；所有敏感写入强制确认门禁，零静默越权。

## 界面一览

| 浅色工作台（自动跟随系统主题） | SSH 终端工作区 |
| :---: | :---: |
| ![Berth 浅色工作台](assets/berth-workbench-light.png) | ![Berth SSH 终端](assets/berth-terminal-dark.png) |

| 双栏远程文件传输 | 深色主机舰队总览 |
| :---: | :---: |
| ![Berth 远程文件传输](assets/berth-files-dark.png) | ![Berth 深色主机总览](assets/berth-workbench-dark.png) |

## 安装与首次打开

前往 [shusber.fun](https://shusber.fun) 或本仓库 [Releases](https://github.com/shusTeam/berth/releases) 页面下载对应平台的安装包：

### Windows (x64)

- 下载并运行 `Berth-<版本>-windows-amd64-setup.exe`。
- 默认每用户安装至 `%LOCALAPPDATA%\Programs\Berth`（免管理员弹窗），自动将 `berth` 命令行工具加入用户 `PATH`，保留 `%LOCALAPPDATA%\Berth` 个人数据。

### macOS (Apple Silicon & Intel 通用包)

- 下载并打开 `Berth-<版本>-darwin-universal.dmg`，将 `Berth.app` 拖入「应用程序 / Applications」。
- **首次打开提示（只需操作一次）**：首次手动安装后第一次打开时，系统会提示「未打开 “Berth”」。请先点击弹窗上的 **「完成」**，再打开 **「系统设置 → 隐私与安全性」**，在底部「安全性」区域点击 **「仍要打开」**。之后的应用内自更新不会再提示，且已授予的系统权限会自动保留。

<p align="center">
  <img src="assets/macos-gatekeeper-alert.png" alt="macOS 首次打开提示" width="520" />
</p>

## 校验与安全边界

每个 Release 均附带完整的供应链签名与校验文件：

- `SHA256SUMS.txt` 与 `SHA256SUMS.txt.sig`：全部安装包与更新包的 SHA-256 摘要及域分离 Ed25519 签名。
- `manifest.json`、`manifest.json.sig`、`manifest.json.root.json`、`manifest.json.root.json.sig`：用于客户端应用内安全自更新与防降级校验的签名更新清单。
- 所有安装包均内嵌 `LICENSE`、`THIRD_PARTY_NOTICES.md` 与 `licenses/` 完整合规文件。

## 许可声明

Berth 为闭源专有软件，`Copyright (c) shusTeam. All rights reserved.`，未经书面许可不得复制、修改、再分发或反向工程，详见 [LICENSE](LICENSE)。

第三方开源组件及许可全文见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 [`licenses/`](licenses/)。

---

<details>
<summary><strong>English Quick Start</strong></summary>

Berth is a local-first desktop workbench and node daemon for unified local environment governance, SSH/SFTP server management, peer device networking, and Ed25519-signed native extensions. This repository hosts official release installers, signed update manifests, and compliance notices only (no source code).

> **Fast RC Notice**: Berth is currently in a rapid Release Candidate phase with **frequent breaking changes** across configuration formats, local state, install layout, CLI flags, and extension contracts.

- **Website**: [https://shusber.fun](https://shusber.fun)
- **Downloads**: [GitHub Releases](https://github.com/shusTeam/berth/releases)
  - **Windows (x64)**: Run `Berth-<version>-windows-amd64-setup.exe` (per-user install, adds `berth` CLI to user `PATH`).
  - **macOS (Universal — Apple Silicon & Intel)**: Open `Berth-<version>-darwin-universal.dmg` and drag `Berth.app` into **Applications**. On first launch after manual install, click **Done** on the alert, then go to **System Settings → Privacy & Security → Security** and click **Open Anyway**. Subsequent in-app updates do not prompt again.

</details>
