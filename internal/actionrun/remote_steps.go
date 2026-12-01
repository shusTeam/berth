package actionrun

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"

	"berth/internal/config"
	"berth/internal/safety"
)

// RemoteStepRunner decouples actionrun from sshbroker so release pipelines can execute native SSH steps cleanly.
type RemoteStepRunner interface {
	UploadReleaseArtifact(ctx context.Context, hostID, localPath, remotePath string, keepPrev bool, emit func(string)) error
	StreamDockerImage(ctx context.Context, hostID, imageRef string, emit func(string)) error
	ExecReleaseCommand(ctx context.Context, hostID, command string, emit func(string)) error
	RollbackReleasePrev(ctx context.Context, hostID, prevTarget, rollbackCommand string, tok safety.ConfirmToken, emit func(string)) error
}

func (m *Manager) SetRemoteRunner(r RemoteStepRunner) {
	m.mu.Lock()
	m.remoteRunner = r
	m.mu.Unlock()
}

func (m *Manager) getRemoteRunner() RemoteStepRunner {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.remoteRunner
}

type ExpandedRemoteStep struct {
	Kind             string `json:"kind"`
	Host             string `json:"host"`
	LocalPath        string `json:"local_path,omitempty"`
	RemotePath       string `json:"remote_path,omitempty"`
	KeepPrevious     bool   `json:"keep_previous,omitempty"`
	Image            string `json:"image,omitempty"`
	Command          string `json:"command,omitempty"`
	RollbackPrevPath string `json:"rollback_prev_path,omitempty"`
	RollbackCommand  string `json:"rollback_command,omitempty"`
}

func expandTemplateText(action config.ProjectAction, raw string, values map[string]string) (string, error) {
	if raw == "" || !strings.Contains(raw, "{{") {
		return raw, nil
	}
	out := raw
	for name, param := range action.Parameters {
		token := "{{" + name + "}}"
		if !strings.Contains(out, token) {
			continue
		}
		val := values[name]
		if val == "" {
			val = param.Default
		}
		if val == "" {
			return "", fmt.Errorf("缺少动作参数 %s", name)
		}
		if len(param.Choices) > 0 && !containsChoice(param.Choices, val) {
			return "", fmt.Errorf("参数 %s 的值 %q 不在允许列表内", name, val)
		}
		out = strings.ReplaceAll(out, token, val)
	}
	if strings.Contains(out, "{{") && strings.Contains(out, "}}") {
		return "", fmt.Errorf("模板包含未声明的参数占位符: %s", out)
	}
	return out, nil
}

func expandRemoteStep(worktreePath string, action config.ProjectAction, st config.ActionStep, values map[string]string) (ExpandedRemoteStep, PipelinePreviewStep, error) {
	for k, v := range values {
		param, ok := action.Parameters[k]
		if !ok {
			return ExpandedRemoteStep{}, PipelinePreviewStep{}, fmt.Errorf("未知动作参数 %s", k)
		}
		if len(param.Choices) > 0 && v != "" && !containsChoice(param.Choices, v) {
			return ExpandedRemoteStep{}, PipelinePreviewStep{}, fmt.Errorf("参数 %s 的值 %q 不在允许列表内", k, v)
		}
	}
	host, err := expandTemplateText(action, st.Host, values)
	if err != nil {
		return ExpandedRemoteStep{}, PipelinePreviewStep{}, err
	}
	localRel, err := expandTemplateText(action, st.LocalPath, values)
	if err != nil {
		return ExpandedRemoteStep{}, PipelinePreviewStep{}, err
	}
	remotePath, err := expandTemplateText(action, st.RemotePath, values)
	if err != nil {
		return ExpandedRemoteStep{}, PipelinePreviewStep{}, err
	}
	image, err := expandTemplateText(action, st.Image, values)
	if err != nil {
		return ExpandedRemoteStep{}, PipelinePreviewStep{}, err
	}
	cmdStr, err := expandTemplateText(action, st.Command, values)
	if err != nil {
		return ExpandedRemoteStep{}, PipelinePreviewStep{}, err
	}
	rbPrev, err := expandTemplateText(action, st.RollbackPrevPath, values)
	if err != nil {
		return ExpandedRemoteStep{}, PipelinePreviewStep{}, err
	}
	rbCmd, err := expandTemplateText(action, st.RollbackCommand, values)
	if err != nil {
		return ExpandedRemoteStep{}, PipelinePreviewStep{}, err
	}

	resolvedLocal := ""
	if st.Kind == "ssh_upload" {
		root, sErr := filepath.EvalSymlinks(worktreePath)
		if sErr != nil {
			root = worktreePath
		}
		cleanRel := filepath.FromSlash(strings.TrimSpace(localRel))
		if cleanRel == "" || filepath.IsAbs(cleanRel) || !filepath.IsLocal(cleanRel) {
			return ExpandedRemoteStep{}, PipelinePreviewStep{}, safety.NewInvalidError("ssh_upload 的 local_path 必须为工作树内相对路径")
		}
		resolvedLocal = filepath.Join(root, cleanRel)
	}

	exp := ExpandedRemoteStep{
		Kind:             st.Kind,
		Host:             strings.TrimSpace(host),
		LocalPath:        resolvedLocal,
		RemotePath:       strings.TrimSpace(remotePath),
		KeepPrevious:     st.KeepPrevious,
		Image:            strings.TrimSpace(image),
		Command:          strings.TrimSpace(cmdStr),
		RollbackPrevPath: strings.TrimSpace(rbPrev),
		RollbackCommand:  strings.TrimSpace(rbCmd),
	}

	var previewArgs []string
	switch st.Kind {
	case "ssh_upload":
		previewArgs = []string{"host=" + exp.Host, localRel + " -> " + exp.RemotePath}
	case "ssh_docker_load":
		previewArgs = []string{"host=" + exp.Host, "image=" + exp.Image}
	case "ssh_exec", "ssh_verify":
		previewArgs = []string{"host=" + exp.Host, exp.Command}
	}
	return exp, PipelinePreviewStep{
		ID:      st.ID,
		Title:   st.Title,
		Command: st.Kind,
		Args:    previewArgs,
	}, nil
}

func (m *Manager) executeRemotePipelineStep(ctx context.Context, exp ExpandedRemoteStep, lastUploadedRemotePath string, emit func(LogLine)) error {
	runner := m.getRemoteRunner()
	if runner == nil {
		return safety.NewBlockedError("ssh_runner_unavailable", "远程主机执行引擎未就绪")
	}
	logOut := func(msg string) {
		emit(LogLine{Stream: "stdout", Text: redact(msg)})
	}
	switch exp.Kind {
	case "ssh_upload":
		return runner.UploadReleaseArtifact(ctx, exp.Host, exp.LocalPath, exp.RemotePath, exp.KeepPrevious, logOut)
	case "ssh_docker_load":
		return runner.StreamDockerImage(ctx, exp.Host, exp.Image, logOut)
	case "ssh_exec":
		return runner.ExecReleaseCommand(ctx, exp.Host, exp.Command, logOut)
	case "ssh_verify":
		vErr := runner.ExecReleaseCommand(ctx, exp.Host, exp.Command, logOut)
		if vErr == nil {
			return nil
		}
		prevTarget := exp.RollbackPrevPath
		if prevTarget == "" {
			prevTarget = lastUploadedRemotePath
		}
		if prevTarget != "" || exp.RollbackCommand != "" {
			emit(LogLine{Stream: "stderr", Text: fmt.Sprintf("远端健康探针未通过 (%v)，正在自动回滚至 .prev 上一版本...", vErr)})
			rbErr := runner.RollbackReleasePrev(ctx, exp.Host, prevTarget, exp.RollbackCommand, safety.ConfirmToken{Confirmed: true}, logOut)
			if rbErr != nil {
				return fmt.Errorf("健康检查失败 (%v)，且自动回滚异常: %w", vErr, rbErr)
			}
			return fmt.Errorf("健康检查未通过，已自动回滚线上服务至 .prev 稳定版本: %w", vErr)
		}
		return vErr
	default:
		return safety.NewInvalidError("未知远程步骤类型: " + exp.Kind)
	}
}

// GenerateReleaseTemplate generates a ready-to-save schema = 1 release.toml content for common remote deployment topologies.
func GenerateReleaseTemplate(templateKind string, hostIDs []string, projectSlug string) string {
	if len(hostIDs) == 0 {
		hostIDs = []string{"prod-vps"}
	}
	if strings.TrimSpace(projectSlug) == "" {
		projectSlug = "app"
	}
	var quotedChoices []string
	for _, id := range hostIDs {
		quotedChoices = append(quotedChoices, fmt.Sprintf("%q", id))
	}
	choicesExpr := "[" + strings.Join(quotedChoices, ", ") + "]"
	defHost := fmt.Sprintf("%q", hostIDs[0])

	switch templateKind {
	case "static_site":
		return fmt.Sprintf(`schema = 1
title = "构建前端静态站并发版上线"
category = "release"
gates = ["clean_worktree", "pushed"]

[parameters.target_host]
choices = %s
default = %s

[[steps]]
id = "build-web"
title = "构建前端产物"
kind = "command"
program = "pnpm"
args = ["build"]
skip_if_unchanged = true

[[steps]]
id = "upload-dist"
title = "原子上传 dist 目录并保留 .prev"
kind = "ssh_upload"
host = "{{target_host}}"
local_path = "dist"
remote_path = "/var/www/%s"
keep_previous = true

[[steps]]
id = "verify-site"
title = "回环探活（失败自动回滚 .prev）"
kind = "ssh_verify"
host = "{{target_host}}"
command = "test -f /var/www/%s/index.html"
rollback_prev_path = "/var/www/%s"
`, choicesExpr, defHost, projectSlug, projectSlug, projectSlug)

	case "docker_compose":
		return fmt.Sprintf(`schema = 1
title = "构建镜像直推远端 Compose 更新"
category = "release"
gates = ["clean_worktree", "pushed"]

[parameters.target_host]
choices = %s
default = %s

[[steps]]
id = "docker-build"
title = "本机构建生产镜像"
kind = "command"
program = "docker"
args = ["build", "-t", "%s:release", "."]

[[steps]]
id = "stream-image"
title = "SSH 压缩流直推镜像至服务器"
kind = "ssh_docker_load"
host = "{{target_host}}"
image = "%s:release"

[[steps]]
id = "compose-up"
title = "滚动重建远端 Compose 服务"
kind = "ssh_exec"
host = "{{target_host}}"
command = "cd /opt/stacks/%s && docker compose up -d --remove-orphans"

[[steps]]
id = "verify-health"
title = "容器存活核验"
kind = "ssh_verify"
host = "{{target_host}}"
command = "cd /opt/stacks/%s && docker compose ps --status running | grep -q ."
`, choicesExpr, defHost, projectSlug, projectSlug, projectSlug, projectSlug)

	default: // systemd_binary
		return fmt.Sprintf(`schema = 1
title = "交叉编译二进制并原子发版至 Systemd"
category = "release"
gates = ["clean_worktree", "pushed"]

[parameters.target_host]
choices = %s
default = %s

[[steps]]
id = "test-suite"
title = "运行自动化测试"
kind = "gate"
program = "go"
args = ["test", "./..."]
skip_if_unchanged = true

[[steps]]
id = "upload-bin"
title = "上传二进制并保留 .prev 备份"
kind = "ssh_upload"
host = "{{target_host}}"
local_path = "bin/%s"
remote_path = "/opt/%s/%s"
keep_previous = true

[[steps]]
id = "restart-unit"
title = "重启远端 Systemd 服务"
kind = "ssh_exec"
host = "{{target_host}}"
command = "sudo systemctl restart %s"

[[steps]]
id = "verify-unit"
title = "核验服务健康（失败自动回滚 .prev）"
kind = "ssh_verify"
host = "{{target_host}}"
command = "systemctl is-active --quiet %s"
rollback_prev_path = "/opt/%s/%s"
rollback_command = "sudo systemctl restart %s"
`, choicesExpr, defHost, projectSlug, projectSlug, projectSlug, projectSlug, projectSlug, projectSlug, projectSlug, projectSlug)
	}
}
