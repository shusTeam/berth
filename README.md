# Berth

Berth 是本机开发环境的统一入口：所有项目的服务、端口、日志，开发工具与缓存位置、清理与迁移，git 总览、新设备恢复和 Docker 资源，都在这里查看和治理。开发者通过桌面应用（常驻托盘）使用，agent 通过 CLI 使用，两者共用同一个核心。

Berth 取代 `dev-environment` 技能、DevStop 和 LocalSweep。## 常用入口

| 要做的事 | 桌面入口 | CLI |
|---|---|---|
| 找到端口及其监听者 | 运行台 → 点击端口带刻度，按项目目录或应用定位 | `berth status` |
| 检查项目门禁、固定预览与常驻容器复用 | 运行台 → 门禁状态、项目舰队 → 展开项目卡片 → 环境门禁 | `berth gate check [DIR] [--strict]`、`berth gate adopt DIR ... --confirmed` |
| 单步安全更新预览实例与核对容器日志 | 运行台 → 应用卡片内原地操作与实时日志 | `berth docker stop\|start\|restart --id NAME --confirmed`、`berth gate replace-file ... --confirmed`、`berth docker logs NAME --since-start` |
| 启停项目、看单个服务日志 | 项目舰队 → 原地展开项目卡片 | `berth up`、`berth down`、`berth logs` |
| 检查 Windows 文件字节、选择文件提交 | 项目舰队 → 展开项目卡片 → Git 工作区 | `berth inspect git PATH`、`berth git commit --dir PATH --file FILE --message MESSAGE --confirmed` |
| 登记远程主机、托管 `.pem` 私钥与免密代执行 | 远程主机 → 添加或拖入 `.pem` 托管、受控命令执行 | `berth ssh list`、`berth inspect ssh <id>`、`berth ssh test <id>`、`berth ssh exec <id> [--confirmed] -- <cmd>` |
| 克隆仓库、安装或切换指定运行时 | 项目舰队 → 克隆仓库、存储与环境 → 工具链 | `berth git clone --remote URL --dir PATH --confirmed`、`berth placement mise-install --spec node@22 --confirmed`、`berth placement mise-use --spec node@22 --confirmed` |
| 查看规则生效值和来源、导入 TOML 或导出 Schema | 偏好与同步 → 环境规则（行内展开来源） | `berth config explain`、`berth config schema --kind rules` |
| 扫描 `gh` 授权、同步或恢复设备 | 偏好与同步 → 同步与恢复 | `berth sync auth`、`berth sync preview --direction pull`、`berth sync pull --digest DIGEST --confirmed`、`berth restore --plan` |
| 迁移目录并回收旧备份 | 存储与环境 → 原地展开停机迁移预检、偏好与同步 → 操作记录 | `berth placement plan-relocation --src PATH --dst PATH`、`berth placement trash-backup --id OPERATION --confirmed` |
| 设置外观和状态栏编排 | 偏好与同步 → 监视与外观。主题切换位于标题栏右侧 | — |

同步先预览项目及规则变化，再确认推送或拉取。分支分叉时在 Git 中解决后重试。设备专属设置和壁纸留在本机。Windows 可启用桌面状态条，macOS 使用原生菜单栏。

Agent 可运行 `berth inspect project PATH`、`berth inspect cache --measure` 或 `berth inspect docker --context NAME` 读取事实。`berth inspect lock PATH` 查看工作目录和可执行文件路径线索，附加 `--os-probe --timeout-ms 1500` 可查询操作系统的文件锁证据。`berth schema` 可读取 IPC 与桌面方法契约，CLI 的 JSON Envelope 包含 `schema: 1`。生成命令见 ADR 0052。

构建桌面二进制前先在仓库根目录运行 `pnpm build`，再运行 `go run ./scripts/sync_assets.go` 将前端构建产物复制到嵌入目录。

Windows 原生交互使用独立虚拟机验收，GPU 读数和真机性能在宿主后台核对。


## 配置项目动作

每个动作使用独立 TOML。项目登记后，用以下命令校验、导入和执行。桌面从「项目管理 → 项目动作、工作树与备份」读取同一份配置。

~~~powershell
berth project-config check --project ID --kind action --id release --file <path/to/release.toml>
berth project-config import --project ID --kind action --id release --file <path/to/release.toml> --confirmed
berth action preview --project ID --id release --param environment=pre
berth action start --project ID --id release --param environment=pre --plan-id PLAN_ID --digest DIGEST --request-id REQUEST_ID --confirmed
berth action get --run RUN_ID
berth action logs --run RUN_ID --cursor 0 --limit 50
~~~

发布执行需要当次明确授权。重复请求使用相同的 `--request-id`。可以从 `berth project-config worktrees --project ID` 获取工作树 ID，并用 `--worktree` 选择目标。归属规则使用 `--kind attribution`，备份来源使用 `--kind backups`。自动弹窗在「设置 → 活动与窗口」按操作类型配置。

回收构建产物、应用迁移计划、同步配置、执行恢复和远程命令返回任务的 `run_id`。用 `berth action get --run RUN_ID` 确认最终状态，用 `berth action logs --run RUN_ID --cursor 0` 读取输出。桌面可从活动窗口重新打开同一任务。

## 设备监视与插件

- Windows：监视条显示在任务栏（托盘区左侧或最左侧）或桌面悬浮，二选一；右键出面板，单击出监视卡片，双击开主窗口。
- macOS：菜单栏显示两行指标，单击出监视卡片。
- `berth monitor [--top N]` 读取同一份监视数据，`berth monitor history [--window 10m|1h|24h] [--series local,host:*]` 按窗口读 RingStore 历史（断档为 null，见 ADR 0053）；`berth plugin list|enable|disable <id> --confirmed` 管理内置插件。
- 硬件读数插件：`sensors-nvidia`（默认开）、`sensors-lhm`（Windows，默认关，组件用 `task build:sensors-lhm` 构建）、`sensors-darwin`。
