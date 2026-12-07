# Berth Powertools for Orca

为 Orca Desktop (`>= 1.4.274`) 提供受支持的 `trusted-worker` 插件增强能力，包含：

1. **右侧边栏「协作与审查概览」面板 (`src/panel.ts`) 与工作台扩展页 (`injected/workspace-reviews-tab.js`)**
   - 支持双场景独立审查配置与手动临时覆盖（代理、模型、思考强度）发起只读审查：`plan` 方案审查（缺省 `claude / claude-opus-4-6 / medium`）与 `diff` / 专项审计（缺省 `codex / gpt-5.4-codex / high`），设置变更后原子投影至本机 `~/.config/orca-powertools/review-profiles.json`（支持跨进程文件锁防并发覆盖）。
   - 自动解析 `P0` / `P1` / `P2` 分级问题与稳定编号（仅未解决 `P0` / `P1` 阻断 `PASS`；`P2` 不阻断 `PASS` 并保留在清单中由主代理顺手修复或供面板勾选），展示大白话业务影响与覆盖范围、支持 `[file:line]` 点击跳转打开文件，勾选后带审查 ID 与证据回填清单一键发回主代理修改；内置含 Git HEAD 与索引指纹的前后快照只读守卫（违规改写工作区直接判为 `ERROR` 作废）。自动闭环受首轮 `PASS` 与 2 轮上限约束，面板与工作台按钮支持用户显式同线程续发与已释放/退出编排派单恢复。
   - 实时聚合工作区主代理与编排 Worker 的中文活动摘要，点击左侧代理标题可直接聚焦对应对话或终端，原生标签页关闭时切入对应工作区并自动展开侧栏实时流；同时支持手动粘贴导入主对话里出现的审查报告。
   - 提供通用命令行辅助脚本 `scripts/review-helper.mjs`（支持 `profile` / `record-dispatch` / `spec` / `rereview` / `snapshot` / `compare`），供外部编排脚本与主代理直接读取当前有效审查档位、`recentDispatches`、通用审查提示词与只读快照核验。
   - 宿主约束说明：若 Orca 原生标签页已关闭，聚焦动作返回 `closedTab` 并引导展示实时流；外部自定义审查代理与模型通过上述 `review-profiles.json` 投影传递。
2. **原生聊天页推理自动展开与划词双引擎翻译 (`src/cdp-client.ts`, `injected/chat-enhancer.js`)**
   - 通过 Orca 支持的调试端口 (`--remote-debugging-port=0` -> `%APPDATA%\orca\DevToolsActivePort`) 连接渲染器，并在独立 `ShadowRoot` (`document.body > #orca-powertools-host`) 中增强交互，零修改 `#root` 内部 React 节点。
   - 自动展开可见/活跃推理折叠块并记忆手动折叠状态；提供桌面与开始菜单用户级快捷方式一键补参数（不修改 Orca 程序目录）。
   - 免 Key 对接 Google GTX 与 Microsoft Edge Batch 双通道（带占位符保护、`auto/custom/direct` 代理探测与严格不回退、仅存哈希不落盘原始推理全文的本地缓存，且首次外发必须由用户主动授权）。

## 本地校验与安装

```powershell
node --test test/*.test.mts
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
orca plugin inspect . --json
```

复制并准备安装到用户目录：

```powershell
node scripts/install.mjs --apply
```

打包离线分发 zip（自动排除测试文件并验证解压产物）：

```powershell
node scripts/pack.mjs --json
```

由用户确认权限后执行安装启用：

```powershell
orca plugin install "%APPDATA%\orca\plugins\local.powertools" --approve --enable
```

### 给其他人安装

1. 维护者在本目录运行 `node scripts/pack.mjs --json`，把输出的 `zipPath`（默认 `dist/orca-powertools-v<版本>.zip`）和 `sha256` 一起发给对方。打包脚本会解压复核文件集：注入脚本与运行期源码齐全，测试文件已排除。
2. 对方核对校验值：`Get-FileHash .\orca-powertools-v<版本>.zip -Algorithm SHA256`，结果要与 `sha256` 一致。
3. 解压到 `%APPDATA%\orca\plugins\`，再把解压出的 `orca-powertools` 文件夹改名为 `local.powertools`。
4. 先查看权限清单：`orca plugin inspect "%APPDATA%\orca\plugins\local.powertools" --json`。确认后执行上面的 `orca plugin install ... --approve --enable`。
5. 页面增强（推理展开、模型选择器、工作台）需要 Orca 带调试端口启动。在 Orca 命令面板执行「修补 Orca 快捷方式调试端口」，然后从快捷方式重启 Orca。
