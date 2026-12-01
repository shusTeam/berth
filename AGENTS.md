# Berth 项目规范

## 架构与命令

- 本项目采用 Go + Wails 3 双二进制架构（见 `docs/decisions/0001`–`0009`）：
  - Windows：`bin/berth.exe`（图形界面 + 托盘 + IPC 常驻守护，`-H=windowsgui`）与 `bin/berth.com`（控制台 CLI）。
  - macOS：`bin/berth` 单一二进制（无参启动界面，`--tray` 常驻托盘，其余参数执行 CLI）。
- 构建与检查命令（环境变量建议带 `GOTOOLCHAIN=auto`）：
  - 后端测试：`go test ./...`
  - 前端安装与检查：`pnpm --dir frontend install`、`pnpm --dir frontend typecheck`、`pnpm --dir frontend lint`、`pnpm --dir frontend test`、`pnpm --dir frontend build`
  - 前端设计变量与奇数刻度扫描：`node frontend/scripts/check-tokens.mjs`
  - 构建双二进制（Windows）：
    - `task build:windows-resources`（直接运行下面的 Go 命令前先生成 Wails 图标资源，`task build:windows` 会自动执行）
    - `go build -ldflags "-H=windowsgui" -o bin/berth.exe ./cmd/berth-gui`
    - `go build -o bin/berth.com ./cmd/berth-cli`
  - `task build:windows`、`task build:darwin` 只构建前端产物并构建应用；完整检查运行 `task test` 或 `task frontend:check`
  - 本机测试沙箱：`task build:sandbox` 产出 `bin/berth-sandbox.exe`（`berth_devtools berth_sandbox` 标签）与 `bin/berth-sandbox.com`。必须设置临时 `BERTH_DATA_DIR`；HOME/LOCALAPPDATA/TEMP、扫描根、环境变量（假 EnvStore）、Docker（假实现）、回收站都重定向到数据目录内，结束进程只允许沙箱夹具 PID，运行台只显示沙箱进程。夹具端口与野进程 PID 见 `<BERTH_DATA_DIR>/sandbox-state/fixtures.json`；`BERTH_DEVTOOLS_PORT` 开 WebView2 调试端口供 CDP 驱动；`BERTH_SANDBOX_FAIL_STEP=<journal 步骤 kind>` 注入该步骤失败以验证自动回滚。正式构建不得依赖 `internal/sandbox`（见 `internal/core/sandbox_isolation_test.go`）。

## RC 阶段开发规范

- 代码组织、文档和开发流程优先让开发 Agent 能定位正式入口、理解当前契约、复现问题并验证改动。文档链接到现行实现，构建和验证沿用仓库内可重复执行的命令与夹具。
- RC 阶段改动接口、配置或数据结构时直接替换旧实现，同批更新调用方、文档、示例和测试。禁止为旧契约新增兼容代码。清理本次变更涉及的旧入口、格式回退和并行实现。见 [ADR 0019](docs/decisions/0019-发布候选阶段以Agent开发为先.md)。

## 核心约束

- 不开启任何 TCP 端口对外暴露管理能力；CLI 与守护进程仅通过当前用户受限的命名管道（Windows SID DACL）或 Unix Socket（macOS `0600` + UID 核验）加本机令牌通信。
- 所有写操作必须在库函数层核验确认凭证（`Confirmed` 或未过期的 `PlanDigest`），每一步修改系统前先写入预写式 Journal，失败自动逆序回滚；删除文件一律移入系统回收站/废纸篓，Git 仓库有未提交或未推送改动时拦截删除。
- 配置严格按 5 层 TOML（`builtin < sync < user < projects/<id> < local`）叠加，界面改动只写 `managed/`；所有文件要求 `schema = 1` 且拒绝未知字段。
- **全站贯彻「确定性代码底座 + 5 层 TOML 增量声明 + 外部 Agent 勘察写回」，禁止硬编码穷举**（见 [ADR 0004](docs/decisions/0004-toml-配置分层与导入.md)、[ADR 0008](docs/decisions/0008-智能交给外部-agent.md)、[ADR 0030](docs/decisions/0030-能声明的交给TOML.md)）：
  - **代码只做通用执行引擎与不可绕过的安全护栏**：任务与流水线编排、进程/空间/环境/远程采样底座、传输与同步引擎、确认凭证、预写式 Journal 自动回滚、回收站与未提交改动拦截、通用界面渲染及 CLI/IPC 留在代码中；Berth 自身不内置 LLM。
  - **各领域规则与适配一律走 5 层 TOML 增量沉淀**：无论是项目服务与发版动作、本机进程归属与门禁、磁盘缓存与清理规则、开发环境与打开方式、插件目录，还是远程运维配方与环境/备份迁移清单，凡属「识别特征、路径约定、参数与命令模板、阈值与保留策略」，统一用 `schema = 1` 的 TOML 声明（通用基线放 `builtin`，跨设备个人习惯放 `sync` / `user`，项目随仓放 `.berth/`，单机/单项目覆盖放 `projects/<id>` / `local`，界面与受控写回落 `managed/`），做到扩充规则少发版、零改代码。
  - **未知与非标场景交由外部 Agent 事实勘察并写回 TOML 闭环**：遇到未知项目结构、未归属进程或大目录、非标环境路径或复杂配置转译时，不在代码里堆砌脆弱猜测，而是由 Berth `inspect` 命令输出只读事实（或调起外部 Agent 受控勘察），由 Agent 判断后生成增量 TOML 配置并经 `berth config check` 校验落盘；落盘后全站一切检测、执行、清理、同步与运维均按配置确定性复现。
- 前端全部使用 `frontend/src/styles/tokens.css` 的三层变量（色板 → 语义 → 材质）、奇数 `px` 刻度与 `MorphIcon` 连续路径形变图标库；状态、分布、拓扑与占比优先用 `frontend/src/charts/` 中的 SVG 图表组件表达，必要标识、动作与风险确认保留清晰直白文案。
- 自动化测试与验证必须指定独立的 `BERTH_DATA_DIR` 临时目录，守护进程验证使用 `--tray`，避免污染正式数据目录或抢占桌面焦点。
- 测试和桌面验收按改动影响范围选择。Windows 原生窗口、托盘、任务栏、WebView2、系统输入或 Explorer 行为受影响时，在独立 Windows VM 只验证对应场景。图标资源改动检查 EXE 内嵌图标资源和尺寸；任务栏固定图标或 Explorer 缓存改动再验证对应的升级与缓存显示。完整桌面夹具和宿主性能预算仅用于影响其覆盖行为的改动。纯逻辑改动按影响运行现有自动化测试。操作入口和证据口径见 [Windows 桌面验收](docs/windows-desktop-verification.md)。
- 设备监视条（Windows 任务栏条与悬浮、macOS 菜单栏项）不使用 WebView：Windows 由 `internal/monitor/strip` 画位图，macOS 用原生文字；界面状态由守护进程推送事件，前端不新增定时轮询（见 `docs/decisions/0010`）。
- 可选能力做成内置插件放在 `plugins/<id>/`，由 `plugins/all` 引入；`internal/` 下的包不得引用 `plugins/`。
- 前端公共控件在 `frontend/src/ui/controls.tsx`（Base UI 打底，含 `FoldCard`、`ListRow`、`InlineCollapse`、`Slider`、`ColorSwatchPicker`）与 `primitives.tsx`（含 `ViewStage`）；按 [ADR 0045](docs/decisions/0045-手风琴双向窗口收展与最小宽单元容器视口自适应.md)，第 2 列主内容区享有 `641px` 最小安全保护宽度（主窗默认最小宽 `699px`，右栏非最大化展开后动态抬升至 `1079px`），当窗口受限、手动拖窄或应用内拉宽右侧面板时按「先收起第 3 列圆角概览窄卡（`OverviewCard`）→ 再收起左侧导航栏为 `57px` 窄轨 → 弹性压缩右侧面板至 `381px`」阶梯让位保护主内容区；第 4 列单槽右侧上下文具体操作面板（`RightWorkbenchPane`，支持左边界拖拽调宽与双击重置、`↗` 弹出独立窗、`⛶` 应用内全屏与 `↙` 收回主窗）仅在二级展开繁多的三大模块（`项目 · 本地项目`、`远程主机` 的主机库/监控墙/备份迁移、`空间`）启用：非最大化下打开右栏按当前基础窗宽向右平滑手风琴展开（贴右缘自动左推）并在关闭或切至非右栏页面时对称缩回基础宽度（`window-main.json` 始终持久化基础几何），展开与收回动画期间锁定左区实测宽度、右栏先展示轻量骨架屏并在窗口落定后读取自身 `@container workspace` 视口淡入真实内容；所有单元组件、卡片内部与固定栏位按保底最小宽度定型，各内容区各自仅读取自身隔离容器视口铺满画布；其余扁平页面不启用第 4 列右侧面板且不提供手动切窗口档位按钮（顶栏按钮保留固定禁用槽位防横跳）；运行台支持全宽自适应多列网格，所有视图切换、面板伸缩、折叠行与浮层均保持平滑过渡，页面里不直接写原生勾选框、下拉、滑块、颜色框、`<details>` 和文件选择框；各工作区保持双层乐观快照水合与按平台隔离展示，避免切页闪骨架屏或异步插入引起布局跳动（见 `docs/decisions/0016`、`0017`、`0045`）；功能入口依赖可选插件时，统一用 `BerthStore.pluginCapability(id)` 判断并在缺插件时渲染公共组件 `PluginHint`（“去安装 / 去启用”并定位到插件页卡片），不隐藏入口、不静默降级（见 `docs/decisions/0035`）。
- 受管 Git Worktree 与项目 Git 可视化工作台按 [ADR 0036](docs/decisions/0036-受管Worktree与现代Git可视化工作台.md) 执行：Agent 创建的 worktree 默认收纳到同盘兄弟目录 `<父目录>/.berth-worktrees/<project-id>/<slug>`，默认复制 `.env` / `.env.local` / `.env.*.local`、复用同盘包 Store 并支持按项目声明 `shared_dirs`、按槽位号自动隔离端口与 `COMPOSE_PROJECT_NAME`；前端以 Sourcetree 操作心智和 Berth 原生现代视觉实现，不以嵌套黑框终端 TUI 作为主交互。
