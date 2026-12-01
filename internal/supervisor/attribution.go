package supervisor

import (
	"context"
	"path/filepath"
	"sort"
	"strings"

	"berth/internal/config"
	"berth/internal/projects"
	"berth/internal/safety"

	"github.com/shirou/gopsutil/v4/process"
)

type ActiveAppSlot struct {
	Kind          string  `json:"kind"` // managed | container | wild | workload
	Role          string  `json:"role"` // service | foundation | drift | warn | starting | workload
	Name          string  `json:"name"`
	Port          int     `json:"port,omitempty"`
	PID           int32   `json:"pid,omitempty"`
	Status        string  `json:"status"`
	ContainerName string  `json:"container_name,omitempty"`
	Command       string  `json:"command,omitempty"`
	CPUPercent    float64 `json:"cpu_percent,omitempty"`
	MemMB         float64 `json:"mem_mb,omitempty"`
}

type ActiveAppUnit struct {
	Key        string          `json:"key"`
	ProjectID  string          `json:"project_id,omitempty"`
	Title      string          `json:"title"`
	LocalPath  string          `json:"local_path,omitempty"`
	Imported   bool            `json:"imported"`
	PreviewURL string          `json:"preview_url,omitempty"`
	EntryPort  int             `json:"entry_port,omitempty"`
	State      string          `json:"state"` // ok | starting | warn | drift
	Slots      []ActiveAppSlot `json:"slots"`
}

var passiveShellOrEditor = map[string]bool{
	"powershell": true, "pwsh": true, "cmd": true, "conhost": true, "openconsole": true,
	"bash": true, "zsh": true, "fish": true, "sh": true,
	"code": true, "cursor": true, "windsurf": true, "winc": true, "zed": true, "devenv": true,
	"git": true, "ssh": true, "rg": true, "fd": true, "gopls": true, "rust-analyzer": true,
	"tsserver": true, "eslint_d": true,
}

func classifyWorkloadKind(cmdline, baseName string, hasPorts bool) string {
	if hasPorts {
		return "listener"
	}
	low := strings.ToLower(cmdline + " " + baseName)
	switch {
	case strings.Contains(low, "test") || strings.Contains(low, "vitest") || strings.Contains(low, "pytest") || strings.Contains(low, "jest"):
		return "test"
	case strings.Contains(low, "build") || strings.Contains(low, "compile") || baseName == "rustc" || baseName == "esbuild" || strings.Contains(low, "tsc"):
		return "build"
	default:
		return "worker"
	}
}

func (m *Manager) resolveProjectByPath(snap *config.Snapshot, cwd, exe, args string) (projID, projName, projRoot string, imported bool) {
	match := projects.MatchProcessRules(projects.AttributionRules(snap, "process"), cwd, exe, args)
	if match.Conflict {
		return "", "", "", false
	}
	if match.ProjectID != "" {
		project := snap.Projects[match.ProjectID].Project
		return project.ID, project.Name, project.LocalPath, true
	}
	if id, name := matchProjectByPath(snap, cwd); id != "" {
		root := ""
		if rp, ok := snap.Projects[id]; ok {
			root = rp.Project.LocalPath
		}
		return id, name, root, true
	}
	m.mu.Lock()
	pm := m.projMgr
	m.mu.Unlock()
	if pm != nil {
		if id, name, root, imp := pm.ResolvePathAttribution(cwd); id != "" {
			return id, name, root, imp
		}
		if exe != "" && !isBundledNonDevApp(exe) {
			if id, name, root, imp := pm.ResolvePathAttribution(exe); id != "" {
				return id, name, root, imp
			}
		}
	}
	return "", "", "", false
}

func (m *Manager) enrichPulseAttribution(ctx context.Context, snap *config.Snapshot, pulse *PortPulse) {
	if pulse.PID <= 4 {
		return
	}
	proc, err := process.NewProcessWithContext(ctx, pulse.PID)
	if err != nil {
		return
	}
	ct, _ := proc.CreateTimeWithContext(ctx)
	m.mu.Lock()
	meta, hasMeta := m.procMeta[pulse.PID]
	m.mu.Unlock()
	if !hasMeta || meta.createTime != ct {
		name, _ := proc.NameWithContext(ctx)
		exe, _ := proc.ExeWithContext(ctx)
		cwd, _ := proc.CwdWithContext(ctx)
		cmdline, _ := proc.CmdlineWithContext(ctx)
		meta = cachedProcMeta{
			createTime: ct,
			name:       name,
			exe:        exe,
			cmdline:    cmdline,
			cwd:        cwd,
		}
		m.mu.Lock()
		m.procMeta[pulse.PID] = meta
		m.mu.Unlock()
	}
	pulse.ProcName = strings.TrimSuffix(meta.name, ".exe")
	id, name, root, _ := m.resolveProjectByPath(snap, meta.cwd, meta.exe, meta.cmdline)
	pulse.ProjectID = id
	pulse.ProjectName = name
	pulse.ProjectDir = root
}

// scanPortlessProjectWorkloads 采集未监听 TCP 端口、但正在已知项目目录内运行的活跃开发进程（如 go test、cargo build、pnpm build、Python 脚本等）。
func (m *Manager) scanPortlessProjectWorkloads(
	ctx context.Context,
	snap *config.Snapshot,
	managed map[int32]ManagedServiceView,
	pidPorts map[int32][]int,
	devSet map[string]bool,
	protSet map[string]bool,
	selfChain map[int32]bool,
) []UnregisteredService {
	m.mu.Lock()
	pm := m.projMgr
	m.mu.Unlock()
	if pm == nil {
		return nil
	}
	knownRoots := pm.KnownProjectRoots(ctx)
	if len(knownRoots) == 0 {
		return nil
	}

	procs, err := m.listProcs(ctx)
	if err != nil {
		return nil
	}

	var out []UnregisteredService
	checked := 0
	for _, proc := range procs {
		pid := proc.Pid
		if pid <= 4 || selfChain[pid] || len(pidPorts[pid]) > 0 {
			continue
		}
		if _, isManaged := managed[pid]; isManaged {
			continue
		}

		m.mu.Lock()
		meta, hasMeta := m.procMeta[pid]
		m.mu.Unlock()

		var baseName string
		if hasMeta {
			baseName = strings.TrimSuffix(strings.ToLower(meta.name), ".exe")
		} else {
			rawName, nErr := proc.NameWithContext(ctx)
			if nErr != nil {
				continue
			}
			baseName = strings.TrimSuffix(strings.ToLower(rawName), ".exe")
		}
		if protSet[baseName] || passiveShellOrEditor[baseName] {
			continue
		}
		// 仅对开发工具名匹配的进程进一步读取 CWD，严格控制跨进程句柄开销
		if !devSet[baseName] {
			continue
		}
		checked++
		if checked > 96 {
			break
		}

		ct, _ := proc.CreateTimeWithContext(ctx)
		if !hasMeta || meta.createTime != ct {
			name, _ := proc.NameWithContext(ctx)
			exe, _ := proc.ExeWithContext(ctx)
			cwd, _ := proc.CwdWithContext(ctx)
			cmdline, _ := proc.CmdlineWithContext(ctx)
			meta = cachedProcMeta{
				createTime: ct,
				name:       name,
				exe:        exe,
				cmdline:    cmdline,
				cwd:        cwd,
			}
			m.mu.Lock()
			m.procMeta[pid] = meta
			m.mu.Unlock()
		}
		if isBundledNonDevApp(meta.exe) || mcpRegex.MatchString(meta.cmdline) {
			continue
		}
		projID, projName, projRoot, _ := m.resolveProjectByPath(snap, meta.cwd, meta.exe, meta.cmdline)
		if projID == "" {
			continue
		}
		if _, underManaged := supervisedAncestor(ctx, proc, ct, managed); underManaged {
			continue
		}

		var memMB float64
		if mi, mErr := proc.MemoryInfoWithContext(ctx); mErr == nil && mi != nil {
			memMB = float64(mi.RSS) / (1024.0 * 1024.0)
		}
		cpuPct, _ := proc.CPUPercentWithContext(ctx)
		short := summarizeCmdline(meta.cmdline, meta.name)
		out = append(out, UnregisteredService{
			Identity: safety.ProcessIdentity{
				PID:        pid,
				CreateTime: ct,
				Exe:        meta.exe,
				Name:       meta.name,
			},
			ShortLabel:   short,
			Cmdline:      meta.cmdline,
			Cwd:          meta.cwd,
			Ports:        []int{},
			ProjectID:    projID,
			ProjectName:  projName,
			ProjectDir:   projRoot,
			WorkloadKind: classifyWorkloadKind(meta.cmdline, baseName, false),
			CPUPercent:   cpuPct,
			MemMB:        memMB,
		})
	}
	return out
}

// buildActiveAppUnits 在 Go 后端统一合成按项目归属的实时活动视图（供桌面端与 Agent CLI berth status 同源消费）。
func (m *Manager) buildActiveAppUnits(
	snap *config.Snapshot,
	managed []ManagedServiceView,
	unreg []UnregisteredService,
	listeners []PortSlot,
	violations []GateViolation,
) []ActiveAppUnit {
	groups := map[string]*ActiveAppUnit{}
	driftPIDs := map[int32]bool{}
	driftContainers := map[string]bool{}
	for _, v := range violations {
		if v.Code == "port_drift" {
			if v.PID > 0 {
				driftPIDs[v.PID] = true
			}
			if v.ContainerName != "" {
				driftContainers[v.ContainerName] = true
			}
		}
	}

	ensure := func(key, projID, title, dir string) *ActiveAppUnit {
		if cur, ok := groups[key]; ok {
			if cur.LocalPath == "" && dir != "" {
				cur.LocalPath = dir
			}
			return cur
		}
		imp := false
		preview := ""
		if projID != "" && snap != nil {
			if rp, ok := snap.Projects[projID]; ok {
				imp = true
				preview = rp.Project.Gate.PreviewURL
				if dir == "" {
					dir = rp.Project.LocalPath
				}
				if title == "" {
					title = rp.Project.Name
				}
			}
		}
		if title == "" && dir != "" {
			title = filepath.Base(dir)
		}
		unit := &ActiveAppUnit{
			Key:        key,
			ProjectID:  projID,
			Title:      title,
			LocalPath:  dir,
			Imported:   imp,
			PreviewURL: preview,
			State:      "ok",
			Slots:      []ActiveAppSlot{},
		}
		groups[key] = unit
		return unit
	}

	coveredPIDs := map[int32]bool{}
	for _, svc := range managed {
		active := svc.Status == "Running" || svc.Status == "Launched" || svc.Status == "Launching" || svc.Status == "Pending" || svc.Status == "Restarting"
		if !active && svc.ActionIssue == "" {
			continue
		}
		var mem float64
		var cpu float64
		if len(svc.Sparkline) > 0 {
			last := svc.Sparkline[len(svc.Sparkline)-1]
			mem = last.MemMB
			cpu = last.CPU
		}
		role := "service"
		if svc.Status == "Launching" || svc.Status == "Pending" || svc.Status == "Restarting" {
			role = "starting"
		} else if svc.ActionIssue != "" || svc.Status == "Failed" {
			role = "drift"
		}
		u := ensure("project:"+svc.ProjectID, svc.ProjectID, svc.ProjectName, svc.WorkingDir)
		u.Slots = append(u.Slots, ActiveAppSlot{
			Kind:       "managed",
			Role:       role,
			Name:       svc.Name,
			Port:       svc.Port,
			PID:        int32(svc.PID),
			Status:     svc.Status,
			Command:    svc.Command,
			CPUPercent: cpu,
			MemMB:      mem,
		})
		if svc.Port > 0 && u.EntryPort == 0 {
			u.EntryPort = svc.Port
		}
	}

	for _, slot := range listeners {
		if slot.Kind == "reserved" || slot.Kind == "external" {
			continue
		}
		if slot.ContainerName != "" || slot.ContainerID != "" {
			cName := slot.ContainerName
			if cName == "" && len(slot.ContainerID) >= 12 {
				cName = slot.ContainerID[:12]
			}
			key := "docker:" + cName
			title := cName
			if slot.ProjectID != "" {
				key = "project:" + slot.ProjectID
				if idx := strings.Index(slot.OwnerLabel, "/"); idx > 0 {
					title = strings.TrimSpace(slot.OwnerLabel[:idx])
				}
			}
			role := "service"
			if slot.Protected || slot.ContainerRole == "database" || slot.ContainerRole == "infra" {
				role = "foundation"
			} else if driftContainers[cName] || slot.Kind == "conflict" {
				role = "drift"
			} else if slot.Kind == "starting" {
				role = "starting"
			} else if slot.Kind == "unregistered" {
				role = "warn"
			}
			u := ensure(key, slot.ProjectID, title, slot.GroupLabel)
			u.Slots = append(u.Slots, ActiveAppSlot{
				Kind:          "container",
				Role:          role,
				Name:          cName,
				Port:          slot.Port,
				PID:           slot.PID,
				Status:        slot.Kind,
				ContainerName: cName,
			})
			if role != "foundation" && role != "drift" && u.EntryPort == 0 {
				u.EntryPort = slot.Port
			}
		}
	}

	for _, w := range unreg {
		if coveredPIDs[w.Identity.PID] {
			continue
		}
		coveredPIDs[w.Identity.PID] = true
		key := ""
		title := w.ProjectName
		dir := w.ProjectDir
		if dir == "" {
			dir = w.Cwd
		}
		if w.ProjectID != "" {
			key = "project:" + w.ProjectID
		} else if dir != "" {
			key = "folder:" + normalizePathCase(dir)
			title = filepath.Base(dir)
		} else {
			key = "wild:" + strings.ToLower(w.ShortLabel)
			title = w.ShortLabel
		}
		kind := "wild"
		role := "warn"
		status := "unregistered"
		pt := 0
		if len(w.Ports) > 0 {
			pt = w.Ports[0]
			if driftPIDs[w.Identity.PID] {
				role = "drift"
				status = "port_drift"
			}
		} else {
			kind = "workload"
			role = "workload"
			status = w.WorkloadKind
			if status == "" {
				status = "worker"
			}
		}
		u := ensure(key, w.ProjectID, title, dir)
		u.Slots = append(u.Slots, ActiveAppSlot{
			Kind:       kind,
			Role:       role,
			Name:       w.ShortLabel,
			Port:       pt,
			PID:        w.Identity.PID,
			Status:     status,
			Command:    w.Cmdline,
			CPUPercent: w.CPUPercent,
			MemMB:      w.MemMB,
		})
		if pt > 0 && role != "drift" && u.EntryPort == 0 {
			u.EntryPort = pt
		}
	}

	out := make([]ActiveAppUnit, 0, len(groups))
	for _, u := range groups {
		if len(u.Slots) == 0 {
			continue
		}
		for _, s := range u.Slots {
			switch s.Role {
			case "drift":
				u.State = "drift"
			case "starting":
				if u.State != "drift" {
					u.State = "starting"
				}
			case "warn":
				if u.State == "ok" {
					u.State = "warn"
				}
			}
		}
		out = append(out, *u)
	}
	sort.Slice(out, func(i, j int) bool {
		rank := func(st string) int {
			switch st {
			case "drift":
				return 0
			case "starting":
				return 1
			case "warn":
				return 2
			default:
				return 3
			}
		}
		if rank(out[i].State) != rank(out[j].State) {
			return rank(out[i].State) < rank(out[j].State)
		}
		return strings.ToLower(out[i].Title) < strings.ToLower(out[j].Title)
	})
	return out
}
