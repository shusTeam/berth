package sshbroker

import (
	"context"
	"fmt"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

type RemoteComposeStack struct {
	Name         string   `json:"name"`
	Dir          string   `json:"dir"`
	ComposeFile  string   `json:"compose_file"`
	HasEnv       bool     `json:"has_env"`
	Source       string   `json:"source"` // native | 1panel | bt-panel | custom
	Status       string   `json:"status"` // running | partial | stopped
	RunningCount int      `json:"running_count"`
	TotalCount   int      `json:"total_count"`
	Services     []string `json:"services"`
	Ports        []string `json:"ports"`
}

type ComposeStackFiles struct {
	StackDir    string `json:"stack_dir"`
	ComposePath string `json:"compose_path"`
	ComposeYAML string `json:"compose_yaml"`
	EnvPath     string `json:"env_path"`
	EnvContent  string `json:"env_content"`
}

type RemoteStacksOverview struct {
	DockerInstalled  bool                        `json:"docker_installed"`
	ComposeInstalled bool                        `json:"compose_installed"`
	Stacks           []RemoteComposeStack        `json:"stacks"`
	Templates        []config.StackTemplateSpec  `json:"templates"`
}

var stackSlugPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)

func classifyStackSource(dir string) string {
	switch {
	case strings.Contains(dir, "/1panel/"):
		return "1panel"
	case strings.Contains(dir, "/www/dk_project") || strings.Contains(dir, "/www/server/panel"):
		return "bt-panel"
	default:
		return "native"
	}
}

func (m *Manager) ListComposeStacks(ctx context.Context, idOrName string) (RemoteStacksOverview, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return RemoteStacksOverview{}, err
	}
	assets, _ := m.GetHostAssets(h.ID)
	probe := m.CachedProbe(h.ID)
	base1Panel := "/opt/1panel"
	if probe.Panel != nil && probe.Panel.Kind == "1panel" && probe.Panel.BaseDir != "" {
		base1Panel = probe.Panel.BaseDir
	}

	var globs []string
	seenGlob := map[string]bool{}
	addGlob := func(g string) {
		g = strings.ReplaceAll(strings.TrimSpace(g), "{base_dir}", base1Panel)
		if g != "" && !seenGlob[g] {
			seenGlob[g] = true
			globs = append(globs, g)
		}
	}
	for _, ad := range m.effectiveAdapters() {
		for _, g := range ad.StackGlobs {
			addGlob(g)
		}
	}
	for _, extra := range assets.ExtraStackDirs {
		addGlob(extra)
	}

	var quotedGlobs []string
	for _, g := range globs {
		// Keep glob wildcards unquoted while quoting static prefix safely if free of shell metacharacters
		if !strings.ContainsAny(g, ";|&$`\"'\\\n\r") {
			quotedGlobs = append(quotedGlobs, g)
		}
	}

	script := fmt.Sprintf(`sh -c '
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
dk=0; dc=0
command -v docker >/dev/null 2>&1 && dk=1
if [ "$dk" = "1" ] && (docker compose version >/dev/null 2>&1 || command -v docker-compose >/dev/null 2>&1); then dc=1; fi
printf "META\t%%s\t%%s\n" "$dk" "$dc"
if [ "$dk" = "1" ]; then
  docker ps -a --format "CONT\t{{.Label \"com.docker.compose.project\"}}\t{{.Label \"com.docker.compose.project.working_dir\"}}\t{{.Label \"com.docker.compose.project.config_files\"}}\t{{.Names}}\t{{.State}}\t{{.Ports}}" 2>/dev/null
fi
for d in %s; do
  [ -d "$d" ] || continue
  for cf in "$d/docker-compose.yml" "$d/docker-compose.yaml" "$d/compose.yml" "$d/compose.yaml"; do
    if [ -f "$cf" ]; then
      he=0; [ -f "$d/.env" ] && he=1
      printf "DIR\t%%s\t%%s\t%%d\n" "$d" "$cf" "$he"
      break
    fi
  done
done
'`, strings.Join(quotedGlobs, " "))

	cctx, cancel := context.WithTimeout(ctx, 14*time.Second)
	defer cancel()
	out, _, err := m.execViaPool(cctx, h, script)
	if err != nil {
		return RemoteStacksOverview{}, err
	}
	res := parseComposeStacksOutput(string(out))
	res.Templates = m.effectiveStackTemplates()
	return res, nil
}

func parseComposeStacksOutput(raw string) RemoteStacksOverview {
	out := RemoteStacksOverview{
		Stacks:    []RemoteComposeStack{},
		Templates: []config.StackTemplateSpec{},
	}
	byDir := map[string]*RemoteComposeStack{}
	byProj := map[string]*RemoteComposeStack{}

	ensureStack := func(name, dir, cf string) *RemoteComposeStack {
		dir = strings.TrimRight(strings.TrimSpace(dir), "/")
		if dir != "" {
			if ex, ok := byDir[dir]; ok {
				if cf != "" && ex.ComposeFile == "" {
					ex.ComposeFile = cf
				}
				return ex
			}
		}
		if name != "" {
			if ex, ok := byProj[name]; ok {
				if dir != "" && ex.Dir == "" {
					ex.Dir = dir
					byDir[dir] = ex
				}
				return ex
			}
		}
		if name == "" && dir != "" {
			name = path.Base(dir)
		}
		st := &RemoteComposeStack{
			Name:        name,
			Dir:         dir,
			ComposeFile: cf,
			Source:      classifyStackSource(dir),
			Status:      "stopped",
			Services:    []string{},
			Ports:       []string{},
		}
		if dir != "" {
			byDir[dir] = st
		}
		if name != "" {
			byProj[name] = st
		}
		return st
	}

	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		parts := strings.Split(strings.TrimSpace(line), "\t")
		if len(parts) == 0 || parts[0] == "" {
			continue
		}
		switch parts[0] {
		case "META":
			if len(parts) >= 3 {
				out.DockerInstalled = parts[1] == "1"
				out.ComposeInstalled = parts[2] == "1"
			}
		case "CONT":
			if len(parts) < 6 {
				continue
			}
			proj, wdir, cfiles, cname, state := parts[1], parts[2], parts[3], parts[4], parts[5]
			ports := ""
			if len(parts) >= 7 {
				ports = parts[6]
			}
			if proj == "" && wdir == "" {
				continue
			}
			cf := ""
			if cfiles != "" {
				cf = strings.Split(cfiles, ",")[0]
			}
			st := ensureStack(proj, wdir, cf)
			st.TotalCount++
			if state == "running" {
				st.RunningCount++
			}
			if cname != "" {
				st.Services = append(st.Services, cname)
			}
			if ports != "" {
				st.Ports = append(st.Ports, ports)
			}
		case "DIR":
			if len(parts) < 4 {
				continue
			}
			d, cf, he := parts[1], parts[2], parts[3]
			st := ensureStack("", d, cf)
			st.HasEnv = he == "1"
		}
	}

	seen := map[*RemoteComposeStack]bool{}
	for _, st := range byDir {
		seen[st] = true
	}
	for _, st := range byProj {
		seen[st] = true
	}
	for st := range seen {
		if st.ComposeFile == "" && st.Dir != "" {
			st.ComposeFile = path.Join(st.Dir, "docker-compose.yml")
		}
		switch {
		case st.RunningCount > 0 && st.RunningCount >= st.TotalCount:
			st.Status = "running"
		case st.RunningCount > 0:
			st.Status = "partial"
		default:
			st.Status = "stopped"
		}
		out.Stacks = append(out.Stacks, *st)
	}
	sort.Slice(out.Stacks, func(i, j int) bool {
		if (out.Stacks[i].RunningCount > 0) != (out.Stacks[j].RunningCount > 0) {
			return out.Stacks[i].RunningCount > 0
		}
		return strings.ToLower(out.Stacks[i].Name) < strings.ToLower(out.Stacks[j].Name)
	})
	return out
}

func (m *Manager) ReadComposeStackFiles(ctx context.Context, idOrName, stackDir string) (ComposeStackFiles, error) {
	stackDir = strings.TrimSpace(stackDir)
	if stackDir == "" || !strings.HasPrefix(stackDir, "/") {
		return ComposeStackFiles{}, safety.NewInvalidError("Compose 项目目录必须为绝对路径")
	}
	candidates := []string{"docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"}
	var composePath, composeContent string
	for _, name := range candidates {
		p := path.Join(stackDir, name)
		fc, err := m.ReadRemoteFile(ctx, idOrName, p, 512*1024)
		if err == nil && !fc.Binary {
			composePath = p
			composeContent = fc.Content
			break
		}
	}
	if composePath == "" {
		composePath = path.Join(stackDir, "docker-compose.yml")
	}
	envPath := path.Join(stackDir, ".env")
	envContent := ""
	if ef, err := m.ReadRemoteFile(ctx, idOrName, envPath, 256*1024); err == nil && !ef.Binary {
		envContent = ef.Content
	}
	return ComposeStackFiles{
		StackDir:    stackDir,
		ComposePath: composePath,
		ComposeYAML: composeContent,
		EnvPath:     envPath,
		EnvContent:  envContent,
	}, nil
}

func (m *Manager) SaveComposeStackFiles(ctx context.Context, idOrName, stackDir, composePath, composeYAML, envContent string, tok safety.ConfirmToken) (ExecResult, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return ExecResult{}, err
	}
	if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "保存远程 Compose 编排文件"); err != nil {
			return ExecResult{}, err
		}
	}
	stackDir = strings.TrimSpace(stackDir)
	if stackDir == "" || !strings.HasPrefix(stackDir, "/") {
		return ExecResult{}, safety.NewInvalidError("Compose 目录必须为绝对路径")
	}
	if strings.TrimSpace(composePath) == "" {
		composePath = path.Join(stackDir, "docker-compose.yml")
	}
	approveTok := safety.ConfirmToken{Confirmed: true}
	if _, err := m.WriteRemoteFile(ctx, h.ID, composePath, []byte(composeYAML), true, approveTok); err != nil {
		return ExecResult{}, err
	}
	envPath := path.Join(stackDir, ".env")
	if strings.TrimSpace(envContent) != "" {
		if _, err := m.WriteRemoteFile(ctx, h.ID, envPath, []byte(envContent), true, approveTok); err != nil {
			return ExecResult{}, err
		}
		_ = m.ChmodRemote(ctx, h.ID, envPath, "0600", approveTok)
	}
	valCmd := fmt.Sprintf("cd %s && (docker compose config -q 2>&1 || docker-compose config -q 2>&1)", shellQuotePOSIX(stackDir))
	start := time.Now()
	out, code, vErr := m.execWithAutoSudo(ctx, h, valCmd)
	if vErr != nil || code != 0 {
		// Restore .berth-bak automatically on invalid compose YAML!
		restoreCmd := fmt.Sprintf("[ -f %s ] && cp -p %s %s || true", shellQuotePOSIX(composePath+".berth-bak"), shellQuotePOSIX(composePath+".berth-bak"), shellQuotePOSIX(composePath))
		_, _, _ = m.execWithAutoSudo(ctx, h, restoreCmd)
		return ExecResult{
			HostID:     h.ID,
			HostLabel:  h.Name,
			Command:    valCmd,
			ExitCode:   code,
			Output:     string(out),
			DurationMS: time.Since(start).Milliseconds(),
		}, safety.NewInvalidError("Compose 语法校验未通过（已自动恢复 .berth-bak 备份）：" + strings.TrimSpace(string(out)))
	}
	return ExecResult{
		HostID:     h.ID,
		HostLabel:  h.Name,
		Command:    valCmd,
		ExitCode:   0,
		Output:     "Compose 配置语法校验通过，已备份旧版本为 .berth-bak",
		DurationMS: time.Since(start).Milliseconds(),
	}, nil
}

func (m *Manager) ControlComposeStack(ctx context.Context, idOrName, stackDir, action string, tok safety.ConfirmToken) (ExecResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "控制远程服务或容器")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return ExecResult{}, err
	}
	if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "操作远程 Docker Compose 业务栈"); err != nil {
			retErr = err
			return ExecResult{}, err
		}
	}
	stackDir = strings.TrimSpace(stackDir)
	if stackDir == "" || !strings.HasPrefix(stackDir, "/") {
		retErr = safety.NewInvalidError("业务栈目录必须为绝对路径")
		return ExecResult{}, retErr
	}

	var sub string
	switch action {
	case "up":
		sub = "up -d"
	case "stop":
		sub = "stop"
	case "restart":
		sub = "restart"
	case "pull_up":
		sub = "pull && docker compose up -d --remove-orphans"
	case "down":
		sub = "down"
	default:
		retErr = safety.NewInvalidError("不支持的 Compose 动作: " + action)
		return ExecResult{}, retErr
	}

	qDir := shellQuotePOSIX(stackDir)
	var cmd string
	if action == "pull_up" {
		cmd = fmt.Sprintf("cd %s && (if docker compose version >/dev/null 2>&1; then docker compose pull && docker compose up -d --remove-orphans; else docker-compose pull && docker-compose up -d --remove-orphans; fi) 2>&1", qDir)
	} else {
		cmd = fmt.Sprintf("cd %s && (if docker compose version >/dev/null 2>&1; then docker compose %s; else docker-compose %s; fi) 2>&1", qDir, sub, sub)
	}
	if h.User != "root" {
		cmd = fmt.Sprintf("sh -c %s || sudo sh -c %s", shellQuotePOSIX(cmd), shellQuotePOSIX(cmd))
	}

	start := time.Now()
	out, code, runErr := m.execWithAutoSudo(ctx, h, cmd)
	if runErr != nil {
		retErr = runErr
		return ExecResult{}, runErr
	}
	res := ExecResult{
		HostID:     h.ID,
		HostLabel:  h.Name,
		Command:    cmd,
		ExitCode:   code,
		Output:     string(out),
		DurationMS: time.Since(start).Milliseconds(),
	}
	m.tel.Audit(ctx, "控制远程服务或容器", "compose_"+action, h.ID, strconv.Itoa(code), map[string]string{"dir": stackDir})
	return res, nil
}

func (m *Manager) CreateComposeStack(ctx context.Context, idOrName, name, dir, composeYAML, envContent string, startNow bool, tok safety.ConfirmToken) (ExecResult, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return ExecResult{}, err
	}
	if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "新建远程 Docker Compose 业务栈"); err != nil {
			return ExecResult{}, err
		}
	}
	slug := strings.TrimSpace(name)
	if !stackSlugPattern.MatchString(slug) {
		return ExecResult{}, safety.NewInvalidError("业务栈名称仅允许字母、数字、点、下划线与连字符")
	}
	targetDir := strings.TrimSpace(dir)
	if targetDir == "" {
		targetDir = "/opt/stacks/" + slug
	}
	if !strings.HasPrefix(targetDir, "/") {
		return ExecResult{}, safety.NewInvalidError("业务栈目录须以 / 开头")
	}
	mkdirCmd := fmt.Sprintf("mkdir -p %s 2>/dev/null || sudo mkdir -p %s && sudo chown -R %s %s 2>/dev/null || true",
		shellQuotePOSIX(targetDir), shellQuotePOSIX(targetDir), shellQuotePOSIX(h.User), shellQuotePOSIX(targetDir))
	if _, _, mErr := m.execWithAutoSudo(ctx, h, mkdirCmd); mErr != nil {
		return ExecResult{}, mErr
	}
	approveTok := safety.ConfirmToken{Confirmed: true}
	res, sErr := m.SaveComposeStackFiles(ctx, h.ID, targetDir, path.Join(targetDir, "docker-compose.yml"), composeYAML, envContent, approveTok)
	if sErr != nil || !startNow {
		return res, sErr
	}
	return m.ControlComposeStack(ctx, h.ID, targetDir, "up", approveTok)
}

func (m *Manager) PruneDockerResources(ctx context.Context, idOrName, mode string, tok safety.ConfirmToken) (ExecResult, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return ExecResult{}, err
	}
	if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "清理远程主机无用 Docker 资源"); err != nil {
			return ExecResult{}, err
		}
	}
	cmd := "docker image prune -f 2>&1"
	if mode == "system" {
		cmd = "docker system prune -f 2>&1"
	}
	if h.User != "root" {
		cmd = fmt.Sprintf("(%s || sudo %s)", cmd, cmd)
	}
	start := time.Now()
	out, code, err := m.execWithAutoSudo(ctx, h, cmd)
	if err != nil {
		return ExecResult{}, err
	}
	return ExecResult{
		HostID:     h.ID,
		HostLabel:  h.Name,
		Command:    cmd,
		ExitCode:   code,
		Output:     string(out),
		DurationMS: time.Since(start).Milliseconds(),
	}, nil
}
