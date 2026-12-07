# Berth 项目规范

## 架构与命令

- 本项目采用 Go + Wails 3 双二进制架构（ADR 0001–0009）：Windows 为 `bin/berth.exe`（界面/托盘/IPC 守护，`-H=windowsgui`）与 `bin/berth.com`（CLI）；macOS 为单一 `bin/berth`（无参界面、`--tray` 托盘、其余 CLI）。
- 构建与检查命令（环境变量建议带 `GOTOOLCHAIN=auto`）：
  - 后端测试：`go test ./...`
  - 前端检查与构建（根目录 pnpm workspace，只保留根目录 `pnpm-lock.yaml`）：`pnpm install`、`pnpm typecheck`、`pnpm lint`（串联 `tsc --noEmit` + `check-tokens.mjs` + `check-structure.mjs` + `check-i18n.mjs` 四合一门禁）、`pnpm test`（含 `contractGuard.test.ts` 对 Go `desktop.Service` 的 AST RPC 守卫与 `strictBridgeMock.ts` 严格桩）、`pnpm build`、`node frontend/scripts/check-tokens.mjs`
  - 真实 WebView2 CDP 7 泳道沙箱回归：`task test:lane`（`frontend/e2e/lane1`–`lane6` 与 `lane5-native-operations`）
  - 热更新开发环境：`task dev`（vite `5273` + 开发沙箱 CDP `9273`，数据目录 `bin/dev-data`，Go 改动自动重编重启）；截图与测量用 `node frontend/scripts/dev-cdp.mjs`
  - 构建双二进制（Windows）：直接跑 `go build -ldflags "-H=windowsgui" -o bin/berth.exe ./cmd/berth-gui` 与 `go build -o bin/berth.com ./cmd/berth-cli` 前先运行 `task build:windows-resources`；仅构建前后端产物运行 `task build:windows` / `task build:darwin`，完整检查运行 `task test` 或 `task frontend:check`
  - 本机测试沙箱：`task build:sandbox` 产出 `bin/berth-sandbox.exe`（`berth_devtools berth_sandbox` 标签）与 `bin/berth-sandbox.com`。须设临时 `BERTH_DATA_DIR`（HOME/LOCALAPPDATA/TEMP/扫描根/假 EnvStore/假 Docker/回收站全隔离，仅显示与结束沙箱进程）；夹具与 PID 见 `<BERTH_DATA_DIR>/sandbox-state/fixtures.json`，`BERTH_DEVTOOLS_PORT` 开 CDP 调试端口，`BERTH_SANDBOX_FAIL_STEP=<kind>` 注入失败测回滚。正式构建严禁依赖 `internal/sandbox`（`internal/core/sandbox_isolation_test.go`）。

## RC 阶段开发规范

- Agent 事实入口为 `berth inspect <cache|project|docker|git|ssh|ssh-migrate|database>`。CLI JSON Envelope 带 `schema: 1`，`berth schema` 输出 IPC 与桌面方法契约。改动方法或 DTO 后依 ADR 0052 重新生成并验证契约。

- 文档与代码组织优先让 Agent 定位正式入口并可重复验证；改动接口、配置或数据结构时直接替换旧实现并同批更新调用方、文档与测试，禁止为旧契约留兼容层或并行实现（ADR 0019）。

## 核心约束

- **本地 IPC 与零端口暴露**：不开启任何 TCP 端口对外暴露管理能力；CLI 与守护进程仅通过当前用户受限的命名管道（Windows SID DACL）或 Unix Socket（macOS `0600` + UID 核验）加本机令牌通信。
- **写操作安全护栏**：写操作必须在库函数层核验确认凭证（`Confirmed` 或未过期 `PlanDigest`），每一步修改系统前先写入预写式 Journal，失败自动逆序回滚；删除文件一律移入系统回收站/废纸篓，Git 仓库有未提交或未推送改动时拦截删除。
- **5 层 TOML 与外部 Agent 勘察**（ADR 0004、ADR 0008、ADR 0030）：配置按 `builtin < sync < user < projects/<id> < local` 叠加，界面与受控写回落 `managed/`，全文件须带 `schema = 1` 且拒绝未知字段；代码只做确定性执行底座与护栏（不内置 LLM），各领域特征/路径/规则/配方一律 TOML 声明；未知或非标场景由 `berth inspect` 输出只读事实，交由外部 Agent 判定后生成增量 TOML 并经 `berth config check` 校验落盘。
- **前端与界面硬红线**：涉及前端组件、样式、右栏或三段式窗口壳层改动前，**必先读取 berth-ui**（参考 `frontend/src/workspaces/hosts/`）。全部使用 `tokens.css` 三层变量、奇数 `px` 刻度与 `MorphIcon`，图表优先 `frontend/src/charts/`；页面代码禁止原生 `<table>/<button>/<select>/<input>/<textarea>/<details>`、`role="button"`、非变量内联 `style`、中文业务哨兵、`as any`/`as unknown`、`VITEST` 探测与双 `localStorage` 回退，单文件 `<= 600` 行，按工作区使用 `ws-*.css` 前缀；可见文本走 `useI18n()` / `t(...)`。
- **测试隔离与桌面验收**：自动化测试必设独立临时 `BERTH_DATA_DIR`，守护进程验证用 `--tray` 防污染或抢焦点；桌面/VM 验收按影响范围选择，口径按对应影响范围在隔离桌面环境中验证。
- **监视条与插件隔离**：设备监视条不用 WebView（Windows 由 `internal/monitor/strip` 画位图，macOS 用原生文字），状态由守护进程推送不新增前端轮询（ADR 0010）；可选能力放在 `plugins/<id>/` 由 `plugins/all` 引入，`internal/` 不得引用 `plugins/`；缺插件用 `PluginHint` 不静默隐藏（ADR 0035）。
- **Worktree 与自更新发布**：受管 worktree 落同盘 `<父目录>/.berth-worktrees/<project-id>/<slug>`，按项目继承 `.env*`、共享店/`shared_dirs` 与槽位端口隔离，工作台按 Sourcetree 心智构建而非嵌套终端 TUI（ADR 0036）；桌面自更新走 `internal/updaterext` 与 `/?view=updater`，**严禁在私有开发仓运行发版流水线、推送 `v*` 标签或触发 `release.yml`**；发版必须经 `scripts/sync_public_release.py` 脱敏同步至公开仓 `shusTeam/berth` 后，仅在公开仓推送 `v*` 标签触发 `.github/workflows/release.yml`（ADR 0049、ADR 0050）。
