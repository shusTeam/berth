package skills

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"berth/internal/buildinfo"
	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

type SkillTarget struct {
	ID         string `json:"id"`
	Label      string `json:"label"`
	TargetPath string `json:"target_path"`
	State      string `json:"state"` // injected | not_injected | conflict
	Detail     string `json:"detail,omitempty"`
}

type SkillStatus struct {
	BundleDir    string        `json:"bundle_dir"`
	BinDir       string        `json:"bin_dir"`
	PathInjected bool          `json:"path_injected"`
	Targets      []SkillTarget `json:"targets"`
}

type Manager struct {
	dataDir string
	homeDir string
	binDir  string
	tel     *telemetry.Manager
	pathMod PathMutator
	rules   *config.Store
}

type PathMutator interface {
	HasEntry(dir string) (bool, error)
	GetRaw() (string, error)
	AddEntry(dir string) (before string, err error)
	RemoveEntry(dir string) (before string, err error)
	RestoreRaw(raw string) error
}

func NewManager(dataDir, homeDir, binDir string, tel *telemetry.Manager, pathMod PathMutator, rules *config.Store) *Manager {
	if homeDir == "" {
		homeDir, _ = os.UserHomeDir()
	}
	if binDir == "" {
		if exe, err := os.Executable(); err == nil {
			binDir = filepath.Dir(exe)
		}
	}
	return &Manager{
		dataDir: dataDir,
		homeDir: homeDir,
		binDir:  binDir,
		tel:     tel,
		pathMod: pathMod,
		rules:   rules,
	}
}

func RenderSkillGuide() string {
	return fmt.Sprintf(`# Berth 开发环境治理指南 (v%s)

开始安装依赖、构建、测试、启动或更新本地预览服务、管理缓存或 Docker 资源时使用 Berth CLI。常规命令输出单份 JSON Envelope，包含 schema: 1。运行 berth schema 查看 IPC 与桌面方法契约。--json 在所有子命令中一致接受，表示显式要求 JSON Envelope（berth skill 默认输出可直接阅读的指南文本）。退出码：0=成功，1=部分失败，2=参数/校验错误，3=被安全或门禁规则拦截（门禁拦截时 result 仍返回完整诊断）。

## 1. 开工与接入必跑门禁：磁盘介质 + 项目自动导入 + 固定入口复用约束

~~~bash
berth placement audit
berth gate check <项目目录>
~~~

- placement status = "ok"：按已确认磁盘规则继续执行；"ask" 或 "remind" 先向用户展示并执行 `+"`berth placement apply --accept <项> --confirmed`"+`。
- **未导入项目自动收编（Agent 接入必做）**：若 `+"`berth gate check <项目目录>`"+` 返回 `+"`imported = false`"+`，或项目尚未登记受管启动服务，必须立即执行只读识别并导入 Berth 舰队（零仓库侵入，绝不在项目目录内写 Berth 文件）：
  ~~~bash
  berth inspect project <项目目录>
  berth project import <项目目录> [--service dev --cmd "pnpm dev" --port 5173] [--preview-url http://127.0.0.1:5173/] --confirmed
  ~~~
  （多服务复杂依赖可使用 `+"`berth project import --file <临时.toml> --confirmed`"+`；扫描整个工作区文件夹用 `+"`berth project scan <父目录> [--import] [--add-root] --confirmed`"+`。）
- `+"`berth gate check <项目目录>`"+` 复用纪律：
  - 若 `+"`bound_resources`"+` 已列出常驻预览容器或常驻数据库（`+"`protected = true`"+`），方案与实现**必须原地复用现有容器与数据库**，严禁提议新建独立数据库、平行容器，也严禁临时另开端口或自动递增端口。
  - 若 `+"`contract_configured = false`"+` 且 `+"`clues`"+` 返回了项目文档/Compose 中的固定预览地址或运行容器线索，核对后收编门禁契约：
    ~~~bash
    berth gate adopt <项目目录> --preview-url http://127.0.0.1:28741/ --bind <预览容器>:preview:28741 --bind <数据库容器>:database:5432 --confirmed
    ~~~
  - **项目 Logo 缺失轻提醒（不阻断开工）**：若 `+"`logo_status = \"missing\"`"+`（项目内未探测到 Logo、未手动绑定且未标记跳过），在本次回复中顺口提醒用户一次要不要给项目配一个 Logo（如应用图标 PNG / 网页图标 SVG / ICO 等，按项目类型放入项目标准位置即可被 Berth 自动识别并缓存备份）；若用户选择暂不设置，执行 `+"`berth project logo <项目ID> --decline --confirmed`"+` 记录决定，之后不再重复提醒。
  - **受管 Worktree 纪律（ADR 0036）**：需要多分支并行开发时，**必须通过 `+"`berth worktree create`"+` 创建受管工作树**（自动收纳到同盘兄弟目录 `+"`.berth-worktrees/<项目ID>/<slug>`"+`、复制 `+"`.env*`"+`、挂载共享依赖目录并分配独立端口槽位），严禁在 `+"`.claude/worktrees`"+` 或临时目录私自乱建；任务结束合并后必须及时执行 `+"`berth worktree remove`"+` 清理：
    ~~~bash
    berth worktree list <项目ID或目录>
    berth worktree create <项目ID或目录> --branch <分支名> -b [--slug <短名>] --confirmed
    berth worktree remove <项目ID或目录> --path <工作树路径> [--delete-branch] --confirmed
    ~~~

## 2. 项目服务、固定预览单步更新与收口门禁（严禁拼复合命令）

~~~bash
berth status                              # 查看受管服务、容器端口归属、门禁违规与未登记进程
berth inspect project <项目目录>           # 只读提取清单、脚本、文档固定端口与 Compose 线索
berth project import --file <项目.toml> --confirmed
berth up <项目ID> [--service 名称] --confirmed [--approve-command]   # 仅当启动命令来自同步仓库、或开了开机自启/自动重启时，首次执行需加 --approve-command 批准一次（ADR 0006，按命令哈希记住，命令变更后需重新批准）
berth down <项目ID> --confirmed
berth logs <项目ID> <服务名> --tail 200
~~~

更新已绑定的固定预览容器时，**严禁把停止容器、替换文件、启动容器拼进单条复合 shell 命令**；必须逐步独立执行并逐条核对返回结果：

~~~bash
berth docker stop --id <预览容器名> --confirmed
berth gate replace-file --dir <项目目录> --src <新构建产物> --dst <目标路径> --confirmed
berth docker start --id <预览容器名> --confirmed
berth docker logs <预览容器名> --since-start --tail 200
berth gate check <项目目录> --strict
~~~

- `+"`gate replace-file`"+` 自动备份原构建文件并写入预写式 Journal，异常可 `+"`berth rollback --confirmed`"+` 恢复。
- 若任一步被工具或门禁拦截，必须如实报告具体失败的那一步命令与原始错误，严禁在固定端口仍在运行旧构建（`+"`stale_instance`"+`）时宣称完成。
- 任务交付前必须运行 `+"`berth gate check <项目目录> --strict`"+` 且退出码为 0（固定入口运行最新构建、零漂移端口、零未收口测试容器）。

## 3. 项目动作与运行记录

~~~bash
berth action list --project <项目ID>
berth project-config worktrees --project <项目ID>
berth action preview --project <项目ID> --id <动作ID> --param <名称=值>
berth action start --project <项目ID> --id <动作ID> --request-id <本次请求ID> --confirmed
berth action get --run <运行ID>
berth action logs --run <运行ID> --cursor 0 --limit 50
~~~

为项目接入构建、测试或发布时，以项目现有脚本为准，用 `+"`berth project-config check`"+` 校验每个 TOML，再通过 `+"`berth project-config import`"+` 导入。指定 `+"`--kind action|attribution|backups`"+` 和 `+"`--file`"+`，动作再指定 `+"`--id`"+`。发布须获得当前任务明确授权，执行时把预检返回的计划 ID 和摘要传给 `+"`--plan-id`"+` 和 `+"`--digest`"+`，并传入同样的动作参数。

## 4. 多 Agent 任务登记、缓存与产物清理、Docker 治理

~~~bash
berth task register --file <登记.json>
berth task release --task <任务ID>
berth clean artifacts --path <产物目录> --confirmed
berth inspect cache --measure
berth cache plan --tool uv|pip|go
berth cache apply --plan <计划ID> --confirmed --idle-confirmed
berth inspect docker [--cache-builder engine]
berth docker plan --kind container|image|volume|build-cache --id <完整ID> [--disposable-confirmed]
berth docker apply --plan <计划ID> --confirmed --idle-confirmed
~~~

## 5. 远程主机免密代执行（SSH 备注账本、结构化运维与原生 SFTP）

操作任何远程服务器前，**必须先运行 `+"`berth inspect ssh <主机ID>`"+` 阅读主人记录的 `+"`note`"+`（服务目录、端口、操作禁区）与 `+"`env_tag`"+` 分级**；密码与私钥口令由 Berth 守护进程从系统钥匙串托管读取，严禁向用户索要明文 SSH 密码：

~~~bash
berth ssh list                                          # 列出受管远程主机、关联项目与备注
berth inspect ssh <主机ID> [--probe]                    # 查看单台主机备注、连接池状态与实时 CPU/内存/磁盘/能力
berth ssh ops <主机ID>                                  # 一次性结构化采集远端 systemd 服务、Docker 容器与监听端口
berth ssh test <主机ID>                                 # 测连并预热常驻连接；首次连接未知指纹时返回 plan_id 与 digest
berth ssh trust <主机ID> --plan-id <ID> --digest <摘要> --confirmed   # 核对主机指纹后写入 known_hosts
berth ssh exec <主机ID> [--stateful] [--confirmed] -- "<远程命令>"  # 免密直连同步返回输出与退出码；--stateful 保持工作目录与环境变量，长任务加 --async
berth ssh exec <生产主机ID> --request-approval --reason "<原因>" -- "<命令>"  # 生产机未批准时挂入桌面待批队列由用户一键放行
berth ssh unit <主机ID> <systemd|docker> <start|stop|restart|reload> <名称> --confirmed
berth ssh recipe list                                   # 查看声明式运维配方（自动备份 .berth-bak）
berth ssh recipe run <主机ID> <配方ID> [--param k=v] --confirmed
berth ssh recipe rollback <主机ID> <配方ID> [--param k=v] --confirmed
berth ssh ls <主机ID> [远端路径]                         # 原生 SFTP 浏览目录（免 shell 转义）
berth ssh cat <主机ID> <远端文件路径>                    # 原生 SFTP 读取远端配置或日志
berth ssh write <主机ID> <远端路径> --file <本地文件> --confirmed     # 覆盖前自动生成 .berth-bak
berth ssh cp <本地文件> <主机ID>:<远端路径> --confirmed  # SFTP 流式上传（反向参数即可下载到本地并受 Journal 保护）
berth ssh mkdir <主机ID> <远端目录> --confirmed          # SFTP 创建远端目录（另有 mv、chmod、unlink）
berth ssh tunnel start <主机ID> --remote-port <远端端口> [--local-port <本地端口>] --confirmed  # 仅绑定 127.0.0.1 的本地端口转发
berth ssh harden <主机ID> [--disable-password] [--port <高位端口> | --finalize | --revert] --confirmed  # 防锁死 SSH 安全加固
berth ssh note <主机ID> "<新增目录/端口备注>" --append --confirmed    # 排查后协助沉淀主机台账备注
berth ssh discover                                      # 扫描 ~/.ssh/config 可导入主机（保留 ProxyJump）
~~~

## 6. 外部插件工具与配置溯源

~~~bash
berth plugin market                       # 查看外部插件市场与已启用工具（如 winc、lazydocker、dbview）
berth tool <插件ID>.<工具名> <目标参数>     # 调用外部插件向 Agent 暴露的受控工具
berth config check
berth config explain
berth config schema --kind rules|project
berth journal list
berth rollback [--op <操作ID>] --confirmed
berth sync status
berth restore --plan
~~~

[berth:skill] end of guide
`, buildinfo.Version)
}

func (m *Manager) BundleDir() string {
	return filepath.Join(m.dataDir, "agent-skills", "berth")
}

func (m *Manager) EnsureBootstrapBundle() (string, error) {
	bundle := m.BundleDir()
	if err := os.MkdirAll(filepath.Join(bundle, "agents"), 0o755); err != nil {
		return "", err
	}
	skillMD := fmt.Sprintf(`---
name: berth
description: 开始开发任务（安装依赖、构建、测试、启动或停止本地服务、查询端口、管理开发缓存与 Docker 资源、跨设备恢复）时默认使用。取代 dev-environment，通过 berth CLI 与本机常驻守护通信。
metadata:
  version: %q
  bootstrap: "true"
---

# berth

执行任何开发环境检查、服务启停、端口查询、缓存或 Docker 治理前，先运行：

~~~bash
berth skill
~~~

按其输出的当前安装版本指南操作。确保输出末尾包含 `+"`[berth:skill] end of guide`"+` 标记。
`, buildinfo.Version)
	openaiYAML := `interface:
  display_name: "berth"
  short_description: "本机开发环境、服务端口、磁盘缓存与 Docker 统一治理"
  brand_color: "#2563EB"
  default_prompt: "使用 $berth 检查并治理本机开发环境与服务。"
`
	if err := safety.WriteFileAtomic(filepath.Join(bundle, "SKILL.md"), []byte(skillMD), 0o644); err != nil {
		return "", err
	}
	if err := safety.WriteFileAtomic(filepath.Join(bundle, "agents", "openai.yaml"), []byte(openaiYAML), 0o644); err != nil {
		return "", err
	}
	return bundle, nil
}

func (m *Manager) Status() (SkillStatus, error) {
	bundle := m.BundleDir()
	snapshot, _ := m.rules.Snapshot()
	targets := make([]SkillTarget, 0)
	for _, preset := range snapshot.AgentPresets {
		if preset.SkillRelDir == "" {
			continue
		}
		id, label := preset.ID, preset.Label
		if preset.SkillID != "" {
			id = preset.SkillID
		}
		if preset.SkillLabel != "" {
			label = preset.SkillLabel
		}
		tp := filepath.Join(m.homeDir, filepath.FromSlash(preset.SkillRelDir))
		state, detail := inspectSkillLink(tp, bundle)
		targets = append(targets, SkillTarget{
			ID:         id,
			Label:      label,
			TargetPath: tp,
			State:      state,
			Detail:     detail,
		})
	}
	pathIn := false
	if m.pathMod != nil && m.binDir != "" {
		pathIn, _ = m.pathMod.HasEntry(m.binDir)
	}
	return SkillStatus{
		BundleDir:    bundle,
		BinDir:       m.binDir,
		PathInjected: pathIn,
		Targets:      targets,
	}, nil
}

func (m *Manager) Inject(ctx context.Context, targetIDs []string, includePath bool, tok safety.ConfirmToken) (SkillStatus, error) {
	ctx, span := m.tel.StartFlow(ctx, "注入技能")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "手动注入 Berth 技能"); err != nil {
		retErr = err
		return SkillStatus{}, err
	}
	bundle, err := m.EnsureBootstrapBundle()
	if err != nil {
		retErr = err
		return SkillStatus{}, err
	}
	cur, err := m.Status()
	if err != nil {
		retErr = err
		return SkillStatus{}, err
	}

	var steps []safety.TxStep
	for _, t := range cur.Targets {
		if len(targetIDs) > 0 && !hasID(targetIDs, t.ID) {
			continue
		}
		if t.State == "conflict" {
			retErr = safety.NewBlockedError("skill_target_conflict", fmt.Sprintf("目标目录 %s 已存在非 Berth 内容，拒绝覆盖", t.TargetPath))
			return cur, retErr
		}
		if t.State == "injected" {
			continue
		}
		dst := t.TargetPath
		steps = append(steps, safety.TxStep{
			Kind:    "skill_link_create",
			Target:  dst,
			Summary: "建立技能目录联接 " + dst,
			Payload: linkStepPayload{LinkPath: dst, TargetPath: bundle},
			Apply: func(context.Context) error {
				if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
					return err
				}
				return createDirLink(dst, bundle)
			},
			Rollback: func(context.Context) error {
				return removeDirLink(dst)
			},
		})
	}
	pathStepIncluded := false
	if includePath && m.pathMod != nil && m.binDir != "" && !cur.PathInjected {
		prevRaw, _ := m.pathMod.GetRaw()
		pathStepIncluded = true
		steps = append(steps, safety.TxStep{
			Kind:    "skill_path_add",
			Target:  m.binDir,
			Summary: "将 Berth CLI 目录加入用户 PATH",
			Payload: map[string]string{"bin_dir": m.binDir, "prev_raw": prevRaw},
			Apply: func(context.Context) error {
				_, pErr := m.pathMod.AddEntry(m.binDir)
				return pErr
			},
			Rollback: func(context.Context) error {
				return m.pathMod.RestoreRaw(prevRaw)
			},
		})
	}

	if len(steps) > 0 {
		if _, err := safety.RunJournaled(ctx, m.dataDir, "注入技能", telemetry.TraceIDFromContext(ctx), tok, steps); err != nil {
			retErr = err
			return cur, err
		}
	}
	if pathStepIncluded {
		_ = m.writePathMarker()
	}
	m.tel.Audit(ctx, "注入技能", "inject", strings.Join(targetIDs, ","), "ok", nil)
	return m.Status()
}

func (m *Manager) Eject(ctx context.Context, targetIDs []string, tok safety.ConfirmToken) (SkillStatus, error) {
	ctx, span := m.tel.StartFlow(ctx, "注入技能")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "移除已注入的 Berth 技能"); err != nil {
		retErr = err
		return SkillStatus{}, err
	}
	bundle := m.BundleDir()
	cur, err := m.Status()
	if err != nil {
		retErr = err
		return SkillStatus{}, err
	}
	var steps []safety.TxStep
	remaining := 0
	for _, t := range cur.Targets {
		if len(targetIDs) > 0 && !hasID(targetIDs, t.ID) {
			if t.State == "injected" {
				remaining++
			}
			continue
		}
		if t.State != "injected" {
			continue
		}
		dst := t.TargetPath
		steps = append(steps, safety.TxStep{
			Kind:    "skill_link_remove",
			Target:  dst,
			Summary: "移除技能目录联接 " + dst,
			Payload: linkStepPayload{LinkPath: dst, TargetPath: bundle},
			Apply: func(context.Context) error {
				return removeDirLink(dst)
			},
			Rollback: func(context.Context) error {
				return createDirLink(dst, bundle)
			},
		})
	}
	// PATH 条目是注入时由本工具加入的全局项：本次移除后不再有任何已注入目标时对称撤销，
	// 且仅在有注入标记（确为本工具所加）时移除，绝不动用户自己加的同名条目。
	pathStepIncluded := false
	if remaining == 0 && cur.PathInjected && m.pathMod != nil && m.binDir != "" && m.hasPathMarker() {
		binDir := m.binDir
		pathStepIncluded = true
		steps = append(steps, safety.TxStep{
			Kind:    "skill_path_remove",
			Target:  binDir,
			Summary: "将 Berth CLI 目录移出用户 PATH",
			Payload: map[string]string{"bin_dir": binDir},
			Apply: func(context.Context) error {
				_, pErr := m.pathMod.RemoveEntry(binDir)
				return pErr
			},
			Rollback: func(context.Context) error {
				_, pErr := m.pathMod.AddEntry(binDir)
				return pErr
			},
		})
	}
	if len(steps) > 0 {
		if _, err := safety.RunJournaled(ctx, m.dataDir, "移除注入技能", telemetry.TraceIDFromContext(ctx), tok, steps); err != nil {
			retErr = err
			return cur, err
		}
	}
	if pathStepIncluded {
		_ = os.Remove(m.pathMarkerPath())
	}
	m.tel.Audit(ctx, "注入技能", "eject", strings.Join(targetIDs, ","), "ok", nil)
	return m.Status()
}

type skillPathMarker struct {
	BinDir     string    `json:"bin_dir"`
	InjectedAt time.Time `json:"injected_at"`
}

func (m *Manager) pathMarkerPath() string {
	return filepath.Join(m.dataDir, "state", "skill-path-inject.json")
}

func (m *Manager) writePathMarker() error {
	return safety.WriteJSONAtomic(m.pathMarkerPath(), skillPathMarker{BinDir: m.binDir, InjectedAt: time.Now().UTC()})
}

func (m *Manager) hasPathMarker() bool {
	var marker skillPathMarker
	if err := safety.ReadJSON(m.pathMarkerPath(), &marker); err != nil {
		return false
	}
	return marker.BinDir != "" && filepath.Clean(marker.BinDir) == filepath.Clean(m.binDir)
}

type linkStepPayload struct {
	LinkPath   string `json:"link_path"`
	TargetPath string `json:"target_path"`
}

func init() {
	safety.RegisterReplayer("skill_link_create", func(_ context.Context, raw json.RawMessage) error {
		var p linkStepPayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		return removeDirLink(p.LinkPath)
	})
	safety.RegisterReplayer("skill_link_remove", func(_ context.Context, raw json.RawMessage) error {
		var p linkStepPayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		return createDirLink(p.LinkPath, p.TargetPath)
	})
}

func inspectSkillLink(linkPath, bundleDir string) (string, string) {
	if _, err := os.Lstat(linkPath); os.IsNotExist(err) {
		return "not_injected", ""
	} else if err != nil {
		return "conflict", err.Error()
	}
	if target, err := os.Readlink(linkPath); err == nil {
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(linkPath), target)
		}
		if normCase(target) == normCase(bundleDir) {
			return "injected", filepath.Clean(strings.TrimPrefix(strings.TrimPrefix(target, `\\?\`), `\??\`))
		}
	}
	return "conflict", "已存在非 Berth 管理的同名目录"
}

func createDirLink(linkPath, targetDir string) error {
	if strings.ContainsAny(linkPath, "\r\n\x00") || strings.ContainsAny(targetDir, "\r\n\x00") {
		return safety.NewInvalidError("技能联接路径包含非法控制字符")
	}
	if runtime.GOOS == "windows" {
		cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
			"New-Item -ItemType Junction -Path $env:BERTH_LINK_PATH -Target $env:BERTH_LINK_TARGET -ErrorAction Stop | Out-Null")
		cmd.Env = append(os.Environ(), "BERTH_LINK_PATH="+linkPath, "BERTH_LINK_TARGET="+targetDir)
		hideSkillWindow(cmd)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("建立目录联接失败 (%s -> %s): %w (%s)", linkPath, targetDir, err, strings.TrimSpace(string(out)))
		}
		return nil
	}
	return os.Symlink(targetDir, linkPath)
}

func removeDirLink(linkPath string) error {
	if strings.ContainsAny(linkPath, "\r\n\x00") {
		return safety.NewInvalidError("技能联接路径包含非法控制字符")
	}
	if _, err := os.Lstat(linkPath); os.IsNotExist(err) {
		return nil
	}
	if runtime.GOOS == "windows" {
		if err := os.Remove(linkPath); err == nil {
			return nil
		}
		cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
			"[System.IO.Directory]::Delete($env:BERTH_LINK_PATH, $false)")
		cmd.Env = append(os.Environ(), "BERTH_LINK_PATH="+linkPath)
		hideSkillWindow(cmd)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("移除目录联接失败 (%s): %w (%s)", linkPath, err, strings.TrimSpace(string(out)))
		}
		return nil
	}
	return os.Remove(linkPath)
}

func normCase(p string) string {
	p = strings.TrimPrefix(p, `\\?\`)
	p = strings.TrimPrefix(p, `\??\`)
	c := filepath.Clean(p)
	if runtime.GOOS == "windows" {
		return strings.ToLower(c)
	}
	return c
}

func hasID(ids []string, id string) bool {
	for _, x := range ids {
		if x == id {
			return true
		}
	}
	return false
}
