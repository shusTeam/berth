package core

import (
	"context"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"berth/internal/projects"
	"github.com/shirou/gopsutil/v4/process"
)

type TaskProcess struct {
	PID       int32    `json:"pid"`
	Created   int64    `json:"created"`
	Name      string   `json:"name"`
	Category  string   `json:"category"`
	Ports     []int    `json:"ports,omitempty"`
	CmdHint   string   `json:"cmd_hint,omitempty"`
	CPU       *float64 `json:"cpu,omitempty"`
	Memory    *uint64  `json:"memory,omitempty"`
	ProjectID string   `json:"project_id,omitempty"`
	Project   string   `json:"project,omitempty"`
	Rule      string   `json:"rule,omitempty"`
}

type TaskManagerView struct {
	MonitorView
	Processes []TaskProcess `json:"processes"`
}

type taskCPU struct {
	created int64
	total   float64
}

type taskEMAState struct {
	created int64
	cpu     float64
}

type taskProcMeta struct {
	created      int64
	name         string
	exe          string
	cwd          string
	cmdline      string
	cmdHint      string
	baseCategory string
}

func (e *Engine) TaskManager(ctx context.Context) (TaskManagerView, error) {
	sc := e.Sampler
	now := time.Now()
	sc.taskMu.Lock()
	if sc.taskView != nil && now.Sub(sc.taskAt) < 1500*time.Millisecond {
		cached := *sc.taskView
		sc.taskMu.Unlock()
		return cached, nil
	}
	sc.taskMu.Unlock()

	v, err := sc.doCoalesced("task_manager", func() (any, error) {
		return e.sampleTaskManager(ctx)
	})
	if err != nil {
		return TaskManagerView{Processes: []TaskProcess{}}, err
	}
	return v.(TaskManagerView), nil
}

func (e *Engine) sampleTaskManager(ctx context.Context) (TaskManagerView, error) {
	sc := e.Sampler
	now := time.Now()

	sc.taskMu.Lock()
	prevAt := sc.taskAt
	prevCPU := make(map[int32]taskCPU, len(sc.taskCPU))
	for k, v := range sc.taskCPU {
		prevCPU[k] = v
	}
	prevEMA := make(map[int32]taskEMAState, len(sc.taskEMA))
	for k, v := range sc.taskEMA {
		prevEMA[k] = v
	}
	prevMeta := make(map[int32]taskProcMeta, len(sc.taskMeta))
	for k, v := range sc.taskMeta {
		prevMeta[k] = v
	}
	sc.taskMu.Unlock()

	_, monitor := sc.MonitorLines()
	sc.mu.RLock()
	trends := append([]VitalTrendPoint(nil), sc.trends...)
	sc.mu.RUnlock()
	response := TaskManagerView{
		MonitorView: MonitorView{Snapshot: monitor, Trends: trends},
		Processes:   []TaskProcess{},
	}

	type runtimeOverlay struct {
		projectID string
		project   string
		category  string
		cmdHint   string
		ports     map[int]bool
	}
	overlays := map[int32]*runtimeOverlay{}
	ensureOverlay := func(pid int32) *runtimeOverlay {
		ov, ok := overlays[pid]
		if !ok {
			ov = &runtimeOverlay{ports: map[int]bool{}}
			overlays[pid] = ov
		}
		return ov
	}

	rtSnap, rtErr := sc.GetRuntime(ctx, false)
	if rtErr == nil {
		// Priority 1: runtime.ActiveApps managed service PIDs
		for _, app := range rtSnap.ActiveApps {
			for _, slot := range app.Slots {
				if slot.PID > 0 {
					ov := ensureOverlay(slot.PID)
					if ov.category == "" {
						ov.projectID = app.ProjectID
						ov.project = app.Title
						ov.category = "project"
					}
					if slot.Port > 0 {
						ov.ports[slot.Port] = true
					}
				}
			}
		}
		for _, mv := range rtSnap.ManagedServices {
			if mv.PID > 0 {
				ov := ensureOverlay(int32(mv.PID))
				if ov.category == "" {
					ov.projectID = mv.ProjectID
					ov.project = mv.ProjectName
					ov.category = "project"
				}
				if mv.Port > 0 {
					ov.ports[mv.Port] = true
				}
			}
		}
		// Priority 2: runtime.Unregistered
		for _, u := range rtSnap.Unregistered {
			if u.Identity.PID <= 0 {
				continue
			}
			ov := ensureOverlay(u.Identity.PID)
			for _, pt := range u.Ports {
				if pt > 0 {
					ov.ports[pt] = true
				}
			}
			if ov.category == "" {
				ov.projectID = u.ProjectID
				ov.project = u.ProjectName
				if u.ShortLabel != "" {
					ov.cmdHint = sanitizeCmdHint(u.ShortLabel)
				}
				ov.category = "unregistered"
			}
		}
		// Merge listening ports from PortListeners
		for _, pl := range rtSnap.PortListeners {
			if pl.Port <= 0 {
				continue
			}
			if pl.PID > 0 {
				ensureOverlay(pl.PID).ports[pl.Port] = true
			}
			for _, lpid := range pl.ListenerPIDs {
				if lpid > 0 {
					ensureOverlay(lpid).ports[pl.Port] = true
				}
			}
		}
	}

	snap, _ := e.Config.Snapshot()
	var rules []projects.ResolvedAttribution
	if snap != nil {
		rules = projects.AttributionRules(snap, "process")
	}

	rows, err := process.ProcessesWithContext(ctx)
	if err != nil {
		return response, err
	}

	numCPU := runtime.NumCPU()
	if numCPU < 1 {
		numCPU = 1
	}
	elapsed := now.Sub(prevAt)

	nextCPU := make(map[int32]taskCPU, len(rows))
	nextEMA := make(map[int32]taskEMAState, len(rows))
	nextMeta := make(map[int32]taskProcMeta, len(rows))

	for _, p := range rows {
		if err := ctx.Err(); err != nil {
			return response, err
		}
		created, _ := p.CreateTimeWithContext(ctx)

		meta, hit := prevMeta[p.Pid]
		if !hit || meta.created != created || (created == 0 && meta.name == "") {
			name, _ := p.NameWithContext(ctx)
			exe, _ := p.ExeWithContext(ctx)
			baseCat := classifyProcessCategory(name, exe)
			var cwd, cmdline, hint string
			// Skip expensive Cwd/Cmdline reads for obvious OS system daemons unless rules exist or runtime flagged it.
			_, hasOverlay := overlays[p.Pid]
			if baseCat != "system" || hasOverlay || len(rules) > 0 {
				cwd, _ = p.CwdWithContext(ctx)
				cmdline, _ = p.CmdlineWithContext(ctx)
				hint = buildCmdHint(name, cmdline, cwd)
			}
			meta = taskProcMeta{
				created:      created,
				name:         name,
				exe:          exe,
				cwd:          cwd,
				cmdline:      cmdline,
				cmdHint:      hint,
				baseCategory: baseCat,
			}
		}
		nextMeta[p.Pid] = meta

		row := TaskProcess{
			PID:      p.Pid,
			Created:  created,
			Name:     meta.name,
			Category: meta.baseCategory,
			CmdHint:  meta.cmdHint,
		}

		// Attach runtime overlays (Priorities 1 & 2)
		if ov, ok := overlays[p.Pid]; ok {
			if len(ov.ports) > 0 {
				ports := make([]int, 0, len(ov.ports))
				for pt := range ov.ports {
					ports = append(ports, pt)
				}
				sort.Ints(ports)
				row.Ports = ports
			}
			if ov.category != "" {
				row.Category = ov.category
				row.ProjectID = ov.projectID
				row.Project = ov.project
			}
			if row.CmdHint == "" && ov.cmdHint != "" {
				row.CmdHint = ov.cmdHint
			}
		}

		// Priority 3: User attribution_rules (when not already attributed to a managed service)
		if row.ProjectID == "" && len(rules) > 0 {
			hitRule := projects.MatchProcessRules(rules, meta.cwd, meta.exe, meta.cmdline)
			if hitRule.Conflict {
				row.ProjectID = ""
				row.Project = "归属待确认"
				if row.Category != "unregistered" {
					row.Category = "project"
				}
			} else if hitRule.ProjectID != "" {
				row.ProjectID = hitRule.ProjectID
				row.Project = hitRule.Label
				row.Rule = hitRule.RuleID
				if row.Category != "unregistered" {
					row.Category = "project"
				}
			}
		}

		// Priority 4: ResolvePathAttribution(cwd) / ResolvePathAttribution(exe)
		if row.ProjectID == "" && row.Project == "" && e.Projects != nil && meta.baseCategory != "system" {
			var pidStr, pName string
			var imported bool
			if meta.cwd != "" {
				pidStr, pName, _, imported = e.Projects.ResolvePathAttribution(meta.cwd)
			}
			if (!imported || pidStr == "") && meta.exe != "" {
				if exePID, exeName, _, exeImp := e.Projects.ResolvePathAttribution(meta.exe); exePID != "" && exeImp {
					pidStr, pName, imported = exePID, exeName, exeImp
				}
			}
			if pidStr != "" && imported {
				row.ProjectID = pidStr
				row.Project = pName
				if row.Category != "unregistered" {
					row.Category = "project"
				}
			}
		}

		if mem, err := p.MemoryInfoWithContext(ctx); err == nil && mem != nil {
			rss := mem.RSS
			row.Memory = &rss
		}
		if times, err := p.TimesWithContext(ctx); err == nil && times != nil {
			total := times.User + times.System
			nextCPU[p.Pid] = taskCPU{created: created, total: total}
			previous, ok := prevCPU[p.Pid]
			if ok && created > 0 && previous.created == created && elapsed > 0 && elapsed < 12*time.Second && total >= previous.total {
				rawUsage := normalizeCPU(total-previous.total, elapsed.Seconds(), numCPU)
				prevState, hasPrevEMA := prevEMA[p.Pid]
				smoothed := smoothCPU(rawUsage, prevState.cpu, hasPrevEMA && prevState.created == created)
				nextEMA[p.Pid] = taskEMAState{created: created, cpu: smoothed}
				row.CPU = &smoothed
			} else if prevState, hasPrevEMA := prevEMA[p.Pid]; hasPrevEMA && created > 0 && prevState.created == created {
				v := prevState.cpu
				nextEMA[p.Pid] = prevState
				row.CPU = &v
			}
		}
		if row.Name == "" {
			row.Name = "PID " + strconv.FormatInt(int64(p.Pid), 10)
		}
		if row.Category == "" {
			row.Category = "app"
		}
		response.Processes = append(response.Processes, row)
	}

	sort.Slice(response.Processes, func(i, j int) bool { return response.Processes[i].PID < response.Processes[j].PID })

	sc.taskMu.Lock()
	sc.taskAt = now
	sc.taskCPU = nextCPU
	sc.taskEMA = nextEMA
	sc.taskMeta = nextMeta
	sc.taskView = &response
	sc.taskMu.Unlock()
	return response, nil
}

func normalizeCPU(deltaSec, elapsedSec float64, numCPU int) float64 {
	if elapsedSec <= 0 || deltaSec <= 0 {
		return 0
	}
	if numCPU < 1 {
		numCPU = 1
	}
	pct := (deltaSec * 100.0) / (elapsedSec * float64(numCPU))
	if pct < 0 {
		return 0
	}
	if pct > 100 {
		return 100
	}
	return pct
}

func smoothCPU(raw, prev float64, hasPrev bool) float64 {
	val := raw
	if hasPrev {
		val = 0.6*prev + 0.4*raw
	}
	if val < 0.05 {
		return 0
	}
	if val > 100 {
		return 100
	}
	return val
}

var windowsSystemNames = map[string]bool{
	"system": true, "registry": true, "memory compression": true, "secure system": true,
	"system idle process": true, "idle": true, "svchost": true, "dwm": true, "csrss": true,
	"lsass": true, "smss": true, "wininit": true, "winlogon": true, "services": true,
	"spoolsv": true, "fontdrvhost": true, "sihost": true, "ctfmon": true, "taskhostw": true,
	"runtimebroker": true, "searchhost": true, "searchindexer": true, "searchapp": true,
	"msmpeng": true, "nissrv": true, "mpdefendercoreservice": true, "securityhealthservice": true,
	"audiodg": true, "conhost": true, "dllhost": true, "wmiprvse": true, "dashost": true,
	"wlanext": true, "shellexperiencehost": true, "startmenuexperiencehost": true,
	"textinputhost": true, "widgetservice": true, "applicationframehost": true,
	"systemsettings": true, "lockapp": true, "smartscreen": true, "trustedinstaller": true,
	"tiworker": true, "mousocoreworker": true, "usoclient": true, "aggregateservice": true,
	"explorer": true, "lsaiso": true, "ntoskrnl": true, "wudfhost": true,
}

var devtoolPrefixes = []string{
	"code", "cursor", "zed", "windsurf", "kiro", "goland", "idea", "pycharm", "webstorm",
	"clion", "rustrover", "rider", "datagrip", "fleet", "devenv",
	"pwsh", "windowsterminal", "wezterm", "alacritty", "kitty", "iterm", "warp",
	"gopls", "tsserver", "esbuild", "vite", "webpack", "turbopack", "rust-analyzer",
	"rustc", "cargo", "node", "deno", "bun", "pnpm", "npm", "yarn", "python", "uv",
	"go", "javac", "java", "gradle", "mvn", "dotnet", "claude", "codex", "gemini",
	"git", "gh", "ssh", "kubectl", "terraform", "cmake", "ninja", "clangd", "pyright",
	"ruff", "eslint", "biome", "wails", "berth", "air", "dlv",
}

func classifyProcessCategory(name, exe string) string {
	low := strings.ToLower(strings.TrimSpace(name))
	stem := strings.TrimSuffix(low, ".exe")
	exeLow := strings.ToLower(filepath.ToSlash(strings.TrimSpace(exe)))

	// 1. Docker / WSL VM runtime
	if strings.HasPrefix(stem, "vmmem") ||
		strings.HasPrefix(low, "com.docker.") ||
		stem == "dockerd" || stem == "containerd" || stem == "docker-proxy" ||
		stem == "vpnkit" || stem == "wslrelay" || stem == "wslservice" ||
		stem == "gvproxy" || stem == "limactl" || stem == "docker desktop" {
		return "docker"
	}

	// 2. OS system daemons & Windows system directory services
	if windowsSystemNames[stem] {
		return "system"
	}
	if exeLow != "" {
		if strings.HasPrefix(exeLow, "c:/windows/") || strings.Contains(exeLow, "/windows/system32/") ||
			strings.Contains(exeLow, "/windows/syswow64/") || strings.HasPrefix(exeLow, "/system/") ||
			strings.HasPrefix(exeLow, "/usr/libexec/") || strings.HasPrefix(exeLow, "/sbin/") {
			return "system"
		}
	}

	// 3. Developer tools (non-system directory processes)
	for _, p := range devtoolPrefixes {
		if stem == p || (len(p) >= 4 && strings.HasPrefix(stem, p)) {
			return "devtool"
		}
	}
	if stem == "wt" || strings.HasPrefix(stem, "go1.") || strings.HasPrefix(stem, "python3") {
		return "devtool"
	}

	return "app"
}

func buildCmdHint(name, cmdline, cwd string) string {
	trimmed := strings.TrimSpace(cmdline)
	if trimmed == "" {
		if cwd != "" {
			return filepath.Base(filepath.Clean(cwd))
		}
		return ""
	}
	fields := strings.Fields(trimmed)
	if len(fields) <= 1 {
		if cwd != "" {
			return filepath.Base(filepath.Clean(cwd))
		}
		return ""
	}
	var parts []string
	for _, f := range fields[1:] {
		if isSensitiveArg(f) {
			continue
		}
		if strings.HasPrefix(f, "-") {
			// Skip flag values that look like secrets or long paths; keep short subcommand flags sparingly
			if strings.Contains(f, "=") {
				continue
			}
			continue
		}
		tok := strings.Trim(f, `"'`)
		if tok == "" {
			continue
		}
		if strings.ContainsAny(tok, `/\`) {
			tok = filepath.Base(tok)
		}
		parts = append(parts, tok)
		if len(parts) >= 3 {
			break
		}
	}
	if len(parts) == 0 {
		if cwd != "" {
			return filepath.Base(filepath.Clean(cwd))
		}
		return ""
	}
	hint := strings.Join(parts, " ")
	if strings.EqualFold(hint, name) {
		return ""
	}
	return sanitizeCmdHint(hint)
}

func isSensitiveArg(arg string) bool {
	low := strings.ToLower(arg)
	for _, kw := range []string{"token", "secret", "password", "passwd", "apikey", "api_key", "api-key", "auth", "bearer", "credential"} {
		if strings.Contains(low, kw) {
			return true
		}
	}
	return false
}

func sanitizeCmdHint(s string) string {
	s = strings.TrimSpace(s)
	if isSensitiveArg(s) {
		return ""
	}
	r := []rune(s)
	if len(r) > 64 {
		return string(r[:61]) + "..."
	}
	return s
}
