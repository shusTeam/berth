# Third-Party Notices

Berth 随二进制分发或引用的第三方开源组件及其版本与许可如下。完整许可文本见 `licenses/` 目录；本清单由 `scripts/check_third_party_notices.py` 与 `go.mod`、`frontend/package.json`、`native/Cargo.lock` 及 `native/sensors-lhm/berth-sensors-lhm.csproj` 强制校验一致。

## 随包分发的许可全文

- `licenses/process-compose-Apache-2.0.txt` — `github.com/f1bonacc1/process-compose`（Apache License 2.0；本地修改：Windows 进程停止优先尝试正常退出 `shutdown.command` 或 `CTRL_BREAK_EVENT`，等待超时后再结束受管进程组，不再无条件直接执行 `taskkill /T /F`）
- `licenses/Onest-OFL-1.1.txt` — Onest 字体（SIL Open Font License 1.1，Copyright 2021 The Onest Project Authors，https://github.com/googlefonts/onest）
- `licenses/lucide-ISC.txt` — `lucide`（v1.96.0，ISC License，Copyright (c) 2026 Lucide Icons and Contributors，https://github.com/lucide-icons/lucide；含 Feather 派生图标的 MIT 声明，Copyright (c) 2013-present Cole Bemis）
- `licenses/OpenUU-MIT.txt` — OpenUU（v0.13.0，commit 99d4a9c7667e279b60341b479637bd02ccfb0268，MIT License，Copyright (c) 2026 onekb，https://github.com/onekb/OpenUU；远程桌面媒体核心 fork，见下方「源码归属与参考说明」第 5 条）

## Go 直接依赖（`go.mod`）

| Component | Version | License |
| --- | --- | --- |
| `github.com/charlievieth/fastwalk` | `v1.0.14` | MIT |
| `github.com/coder/websocket` | `v1.8.17` | ISC |
| `github.com/creack/pty` | `v1.1.24` | MIT |
| `github.com/ebitengine/purego` | `v0.11.3` | Apache-2.0 |
| `github.com/f1bonacc1/process-compose` | `v1.130.0` | Apache-2.0 (`licenses/process-compose-Apache-2.0.txt`) |
| `github.com/fsnotify/fsnotify` | `v1.10.1` | BSD-3-Clause |
| `github.com/go-ole/go-ole` | `v1.3.0` | MIT |
| `github.com/go-sql-driver/mysql` | `v1.11.0` | MPL-2.0 |
| `github.com/invopop/jsonschema` | `v0.14.0` | MIT |
| `github.com/jackc/pgx/v5` | `v5.13.0` | MIT |
| `github.com/joho/godotenv` | `v1.5.1` | MIT |
| `github.com/pelletier/go-toml/v2` | `v2.4.3` | MIT |
| `github.com/rs/zerolog` | `v1.35.1` | MIT |
| `github.com/shirou/gopsutil/v4` | `v4.26.11` | BSD-3-Clause |
| `github.com/wailsapp/wails/v3` | `v3.1.0` | MIT |
| `github.com/zalando/go-keyring` | `v0.2.9` | MIT |
| `go.opentelemetry.io/otel` | `v1.48.0` | Apache-2.0 |
| `go.opentelemetry.io/otel/sdk` | `v1.48.0` | Apache-2.0 |
| `go.opentelemetry.io/otel/trace` | `v1.48.0` | Apache-2.0 |
| `golang.org/x/crypto` | `v0.62.0` | BSD-3-Clause |
| `golang.org/x/image` | `v0.49.0` | BSD-3-Clause |
| `golang.org/x/mod` | `v0.44.0` | BSD-3-Clause |
| `golang.org/x/net` | `v0.65.0` | BSD-3-Clause |
| `golang.org/x/sync` | `v0.25.0` | BSD-3-Clause |
| `golang.org/x/sys` | `v0.51.0` | BSD-3-Clause |
| `golang.org/x/tools` | `v0.54.0` | BSD-3-Clause |
| `modernc.org/sqlite` | `v1.64.0` | BSD-3-Clause |

## Go 间接依赖（`go.mod`）

| Component | Version | License |
| --- | --- | --- |
| `dario.cat/mergo` | `v1.0.2` | BSD-3-Clause |
| `filippo.io/edwards25519` | `v1.2.0` | BSD-3-Clause |
| `git.sr.ht/~jackmordaunt/go-toast/v2` | `v2.0.3` | MIT |
| `github.com/InVisionApp/go-logger` | `v1.0.1` | MIT |
| `github.com/adrg/xdg` | `v0.5.3` | MIT |
| `github.com/bahlo/generic-list-go` | `v0.2.0` | BSD-3-Clause |
| `github.com/bmatcuk/doublestar/v4` | `v4.10.7` | MIT |
| `github.com/buger/jsonparser` | `v1.7.0` | MIT |
| `github.com/cespare/xxhash/v2` | `v2.3.0` | MIT |
| `github.com/danieljoos/wincred` | `v1.2.3` | MIT |
| `github.com/drone/envsubst` | `v1.0.3` | MIT |
| `github.com/dustin/go-humanize` | `v1.1.0` | MIT |
| `github.com/f1bonacc1/go-health/v2` | `v2.1.6` | MIT |
| `github.com/f1bonacc1/netstat` | `v1.0.2` | MIT |
| `github.com/fatih/color` | `v1.19.0` | MIT |
| `github.com/gdamore/encoding` | `v1.0.1` | Apache-2.0 |
| `github.com/gdamore/tcell/v2` | `v2.13.10` | Apache-2.0 |
| `github.com/go-co-op/gocron/v2` | `v2.23.2` | MIT |
| `github.com/go-logr/logr` | `v1.4.4` | Apache-2.0 |
| `github.com/go-logr/stdr` | `v1.2.2` | Apache-2.0 |
| `github.com/godbus/dbus/v5` | `v5.2.2` | BSD-2-Clause |
| `github.com/google/uuid` | `v1.6.0` | BSD-3-Clause |
| `github.com/jackc/pgpassfile` | `v1.0.0` | MIT |
| `github.com/jackc/pgservicefile` | `v0.0.0-20240606120523-5a60cdf6a761` | MIT |
| `github.com/jackc/puddle/v2` | `v2.2.3` | MIT |
| `github.com/jonboulle/clockwork` | `v0.5.0` | Apache-2.0 |
| `github.com/kr/text` | `v0.2.0` | MIT |
| `github.com/lucasb-eyer/go-colorful` | `v1.4.1` | MIT |
| `github.com/lufia/plan9stats` | `v0.0.0-20261101121723-be84dd9509a0` | BSD-3-Clause |
| `github.com/mattn/go-colorable` | `v0.1.16` | MIT |
| `github.com/mattn/go-isatty` | `v0.0.24` | MIT |
| `github.com/ncruces/go-strftime` | `v1.1.0` | MIT |
| `github.com/pb33f/go-yaml` | `v0.2.0` | Apache-2.0 |
| `github.com/pb33f/ordered-map/v2` | `v2.3.2` | Apache-2.0 |
| `github.com/power-devops/perfstat` | `v0.0.0-20260916203055-22a1a467d9f0` | MIT |
| `github.com/remyoudompheng/bigfft` | `v0.0.0-20230129092748-24d4a6f8daec` | BSD-3-Clause |
| `github.com/rivo/tview` | `v0.42.0` | MIT |
| `github.com/rivo/uniseg` | `v0.4.7` | MIT |
| `github.com/robfig/cron/v3` | `v3.0.1` | MIT |
| `github.com/rogpeppe/go-internal` | `v1.16.0` | BSD-3-Clause |
| `github.com/tklauser/go-sysconf` | `v0.4.0` | BSD-3-Clause |
| `github.com/tklauser/numcpus` | `v0.12.0` | Apache-2.0 |
| `github.com/yusufpapurcu/wmi` | `v1.2.4` | MIT |
| `go.opentelemetry.io/auto/sdk` | `v1.2.2` | Apache-2.0 |
| `go.opentelemetry.io/otel/log` | `v1.48.0` | Apache-2.0 |
| `go.opentelemetry.io/otel/metric` | `v1.48.0` | Apache-2.0 |
| `golang.org/x/telemetry` | `v0.0.0-20261209163622-71384a4e5764` | BSD-3-Clause |
| `golang.org/x/term` | `v0.49.0` | BSD-3-Clause |
| `golang.org/x/text` | `v0.45.0` | BSD-3-Clause |
| `gopkg.in/natefinch/lumberjack.v2` | `v2.2.1` | MIT |
| `gopkg.in/yaml.v3` | `v3.0.1` | Apache-2.0 |
| `modernc.org/libc` | `v1.80.1` | BSD-3-Clause |
| `modernc.org/mathutil` | `v1.7.1` | BSD-3-Clause |
| `modernc.org/memory` | `v1.12.1` | BSD-3-Clause |

## 前端运行时依赖（`frontend/package.json`）

| Component | Version | License |
| --- | --- | --- |
| `@base-ui/react` | `1.10.0` | MIT |
| `@tanstack/react-table` | `9.3.5` | MIT |
| `@tanstack/react-virtual` | `3.15.4` | MIT |
| `@xterm/addon-fit` | `0.11.0` | MIT |
| `@xterm/addon-webgl` | `0.19.0` | MIT |
| `@xterm/xterm` | `6.0.0` | MIT |
| `d3-hierarchy` | `3.1.3` | ISC |
| `lucide` | `1.96.0` | ISC (`licenses/lucide-ISC.txt`；界面图标按需逐个导入；其中源自 Feather 的图标另为 MIT，Copyright (c) 2013-present Cole Bemis，全文同文件) |
| `react` | `19.3.1` | MIT |
| `react-dom` | `19.3.1` | MIT |
| `uplot` | `1.6.32` | MIT |

## 原生 Rust 组件依赖（`native/berth-net`、`native/berth-net-proto`、`native/berth-screen/core`、`native/berth-screen/windows` 与 `native/Cargo.lock`）

| Component | Version | License |
| --- | --- | --- |
| `base64` | `0.22.1` | MIT OR Apache-2.0 |
| `bytes` | `1.12.2` | MIT |
| `curve25519-dalek` | `4.1.3` | BSD-3-Clause |
| `data-encoding` | `2.11.1` | MIT |
| `ed25519-dalek` | `2.2.0` | BSD-3-Clause |
| `futures-util` | `0.3.34` | MIT OR Apache-2.0 |
| `getrandom` | `0.2.17` | MIT OR Apache-2.0 |
| `hex` | `0.4.3` | MIT OR Apache-2.0 |
| `hmac` | `0.12.1` | MIT OR Apache-2.0 |
| `if-addrs` | `0.13.4` | MIT OR Apache-2.0 |
| `libc` | `0.2.192` | MIT OR Apache-2.0 |
| `mdns-sd` | `0.11.5` | MIT OR Apache-2.0 |
| `prost` | `0.13.5` | Apache-2.0 |
| `quinn` | `0.11.12` | MIT OR Apache-2.0 |
| `rand` | `0.8.8` | MIT OR Apache-2.0 |
| `rcgen` | `0.13.2` | MIT OR Apache-2.0 |
| `ring` | `0.17.14` | ISC / OpenSSL-style |
| `rustls` | `0.23.49` | Apache-2.0 OR ISC OR MIT |
| `rustls-webpki` | `0.103.17` | ISC |
| `serde` | `1.0.230` | MIT OR Apache-2.0 |
| `serde_json` | `1.0.157` | MIT OR Apache-2.0 |
| `sha2` | `0.10.9` | MIT OR Apache-2.0 |
| `socket2` | `0.5.10` | MIT OR Apache-2.0 |
| `thiserror` | `2.0.24` | MIT OR Apache-2.0 |
| `tokio` | `1.55.0` | MIT |
| `tokio-tungstenite` | `0.24.0` | MIT |
| `tracing` | `0.1.45` | MIT |
| `tracing-subscriber` | `0.3.24` | MIT |
| `uuid` | `1.30.0` | Apache-2.0 OR MIT |
| `windows` | `0.58.0` | MIT OR Apache-2.0 |
| `windows-sys` | `0.61.2` | MIT OR Apache-2.0 |
| `x509-parser` | `0.16.0` | MIT OR Apache-2.0 |
| `zeroize` | `1.9.2` | Apache-2.0 OR MIT |

## 可选组件依赖（`native/sensors-lhm/berth-sensors-lhm.csproj`）

| Component | Version | License |
| --- | --- | --- |
| `LibreHardwareMonitorLib` | `0.9.4` | MPL-2.0（仅 `native/sensors-lhm` 可选组件引用，不随主程序链接） |

## 源码归属与参考说明

1. **kondo（仅参考构建产物识别目录模式，自写 TOML 规则数据，未嵌入其代码）**
   - Source: https://github.com/tbillington/kondo
   - License: MIT License

2. **SMC 读取（macOS 传感器）**
   - 移植自 DevStop 的 `SMCReader.swift`，后者改编自 Burrow `SMC.swift`（copyright (c) 2026 Henry Zhang）
   - License: MIT License

3. **TrafficMonitor（仅参考任务栏挂载做法，未使用其代码）**
   - Source: https://github.com/zhongyang219/TrafficMonitor

4. **外部插件生态对接项目（仅在独立进程外调用官方二进制，未复制或静态链接其源码）**
   - **Winc**: https://github.com/DEEIX-AI/Winc (Apache License 2.0)
   - **Cardinal**: https://github.com/cardisoft/Cardinal (MIT License)
   - **goz**: https://github.com/mustafaahci/goz (MIT License)

5. **OpenUU（v0.13.0，commit 99d4a9c7667e279b60341b479637bd02ccfb0268）**
   - Source: https://github.com/onekb/OpenUU
   - License: MIT License（`licenses/OpenUU-MIT.txt`）
   - Copyright: Copyright (c) 2026 onekb
   - Modifications in Berth：fork 其远程桌面媒体部分（控制协议、视频/音频帧格式、视频队列与码率阶梯、macOS 采集编码与输入回放、Windows Media Foundation 采集编解码库、浏览器 WebCodecs 解码与键位表）；删除其身份、配对、协调服务器、中继、Tailscale、更新器与原生界面，传输改接 Berth `berth-net`；Windows 调度层由 C# 改写为 Rust；增加多显示器选择。

## 品牌标识（Simple Icons）

- **数据来源**：`simple-icons` `16.41.0`（数据包许可 `CC0-1.0`，仅作为 `frontend/package.json` 的 `devDependency` 在构建期通过 `frontend/scripts/gen-brand-icons.mjs` 提取单色矢量路径，运行时不引入该包）。
- **商标声明**：各品牌标识的商标权与版权归各自权利人所有；Simple Icons 的 `CC0-1.0` 不涵盖各标识本身，也不免除商标限制。Berth 仅在界面中用于指示性识别对应的操作系统、工具链、托管平台与开源软件，不暗示任何官方背书或联名关系。受商标政策限制的品牌（如 `vscode`、`windows`、`apple`、`macos`、`ios`、`openai`、`google-antigravity`、`codeup`、`openresty`、`rustrover`）未纳入登记表，统一回退通用字形与文字名称；JetBrains 全系标识强制单色原样显示。
- **CC-BY* 许可标识逐条署名表**：

| Slug | 许可 | 作者 / 来源 |
| --- | --- | --- |
| `android` | CC-BY-3.0 | Google — [Android Brand Guidelines](https://developer.android.com/distribute/marketing-tools/brand-guidelines#brand-android) / [Source](https://partnermarketinghub.withgoogle.com/brands/android/visual-identity/visual-identity/logo-lock-ups)（经 `simple-icons@16.41.0` 提取单色路径） |
| `debian` | CC-BY-SA-3.0 | Software in the Public Interest, Inc. — [Debian Logos](https://www.debian.org/logos/)（经 `simple-icons@16.41.0` 提取单色路径） |
| `git` | CC-BY-3.0 | Jason Long — [Git Community Logos](https://git-scm.com/community/logos)（经 `simple-icons@16.41.0` 提取单色路径） |
| `rockylinux` | CC-BY-SA-4.0 | Rocky Enterprise Software Foundation — [Rocky Linux Branding](https://github.com/rocky-linux/branding/blob/94e97dd30b87d909cc4f6a6838a2926f77f9ac47/logo/src/icon-black.svg)（经 `simple-icons@16.41.0` 提取单色路径） |
| `rust` | CC-BY-SA-4.0 | Rust Project Developers — [Rust Media Guide](https://www.rust-lang.org/policies/media-guide)（经 `simple-icons@16.41.0` 提取单色路径） |
| `yarn` | CC-BY-4.0 | Yarn Contributors — [Yarn Assets](https://github.com/yarnpkg/assets/blob/76d30ca2aebed5b73ea8131d972218fb860bd32d/yarn-kitten-circle.svg)（经 `simple-icons@16.41.0` 提取单色路径） |

- **其他附带显式许可的标识**：`deno`（MIT）、`githubcopilot`（MIT）、`openjdk`（BSD-3-Clause）、`fedora`（custom，[Fedora Brand](https://docs.fedoraproject.org/en-US/project/brand/)）。
