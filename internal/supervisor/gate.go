package supervisor

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"berth/internal/config"
	"berth/internal/docker"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/telemetry"

	toml "github.com/pelletier/go-toml/v2"
)

type ContainerInspector interface {
	InspectContainers(ctx context.Context, dockerCtx string) ([]docker.ContainerView, docker.DaemonIdentity, error)
}

type BoundResourceStatus struct {
	Name        string `json:"name"`
	Role        string `json:"role"`
	Port        int    `json:"port,omitempty"`
	Protected   bool   `json:"protected"`
	ContainerID string `json:"container_id,omitempty"`
	Status      string `json:"status"` // running | exited | missing
	Running     bool   `json:"running"`
	StartedAt   string `json:"started_at,omitempty"`
	ReuseRule   string `json:"reuse_rule"`
}

type GateClues struct {
	PreviewClues      []string               `json:"preview_clues,omitempty"`
	ComposeClues      []projects.ComposeClue `json:"compose_clues,omitempty"`
	RunningContainers []string               `json:"running_containers,omitempty"`
}

type GateViolation struct {
	Code          string `json:"code"`     // port_conflict | port_drift | duplicate_instance | orphan_container | stale_instance | preview_down
	Severity      string `json:"severity"` // blocked | warn
	ProjectID     string `json:"project_id"`
	ProjectName   string `json:"project_name"`
	Port          int    `json:"port,omitempty"`
	PID           int32  `json:"pid,omitempty"`
	ContainerID   string `json:"container_id,omitempty"`
	ContainerName string `json:"container_name,omitempty"`
	Summary       string `json:"summary"`
	Remediation   string `json:"remediation"`
}

type ProjectGateReport struct {
	ProjectID          string                `json:"project_id"`
	ProjectName        string                `json:"project_name"`
	LocalPath          string                `json:"local_path,omitempty"`
	Imported           bool                  `json:"imported"`
	ContractConfigured bool                  `json:"contract_configured"`
	StrictMode         bool                  `json:"strict_mode"`
	Status             string                `json:"status"` // ok | advise | warn | blocked
	PreviewURL         string                `json:"preview_url,omitempty"`
	AllowedPorts       []int                 `json:"allowed_ports,omitempty"`
	LatestInputSource  string                `json:"latest_input_source,omitempty"`
	BoundResources     []BoundResourceStatus `json:"bound_resources,omitempty"`
	Violations         []GateViolation       `json:"violations,omitempty"`
	Clues              *GateClues            `json:"clues,omitempty"`
	LogoStatus         string                `json:"logo_status,omitempty"` // configured | detected | missing | declined
	LogoSource         string                `json:"logo_source,omitempty"`
	LogoHint           string                `json:"logo_hint,omitempty"`
}

type GateCheckResponse struct {
	OK           bool                `json:"ok"`
	BlockedCount int                 `json:"blocked_count"`
	WarnCount    int                 `json:"warn_count"`
	CheckedAt    string              `json:"checked_at"`
	Reports      []ProjectGateReport `json:"reports"`
}

type AdoptGateInput struct {
	Dir                    string                      `json:"dir"`
	ProjectID              string                      `json:"project_id,omitempty"`
	Name                   string                      `json:"name,omitempty"`
	PreviewURL             string                      `json:"preview_url,omitempty"`
	FixedPorts             []int                       `json:"fixed_ports,omitempty"`
	DisallowPortDrift      *bool                       `json:"disallow_port_drift,omitempty"`
	DisallowDuplicateInfra *bool                       `json:"disallow_duplicate_infra,omitempty"`
	WatchBuildPaths        []string                    `json:"watch_build_paths,omitempty"`
	BoundContainers        []config.BoundContainerSpec `json:"bound_containers,omitempty"`
}

func (m *Manager) SetDockerInspector(src ContainerInspector) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.dockerSrc = src
}

func (m *Manager) InvalidateContainersCache() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.containersAt = time.Time{}
}

func (m *Manager) SetProjectsManager(pm *projects.Manager) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.projMgr = pm
}

func (m *Manager) SetProjectDirResolver(fn func(context.Context, string) string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.resolveProjectDir = fn
}

func (m *Manager) resolveDirByID(ctx context.Context, id string) string {
	m.mu.Lock()
	fn := m.resolveProjectDir
	pm := m.projMgr
	m.mu.Unlock()
	if fn != nil {
		if dir := fn(ctx, id); dir != "" {
			return dir
		}
	}
	if pm != nil {
		if dir := pm.ResolveLocalPathByID(ctx, id); dir != "" {
			return dir
		}
	}
	return ""
}

func (m *Manager) CheckProtectedContainer(c docker.ContainerView) (string, bool) {
	snap, _ := m.cfg.Snapshot()
	if snap == nil {
		return "", false
	}
	for _, rp := range snap.Projects {
		for _, bc := range rp.Project.Gate.BoundContainers {
			if strings.EqualFold(strings.TrimSpace(bc.Name), strings.TrimSpace(c.Name)) && bc.IsProtected() {
				return fmt.Sprintf("容器 %s 已登记为项目「%s」的常驻受保护资源 (%s)，门禁禁止停止或移除；请直接复用该实例", c.Name, rp.Project.Name, bc.Role), true
			}
		}
	}
	return "", false
}

func (m *Manager) InvalidateContainerCache() {
	m.mu.Lock()
	m.containersAt = time.Time{}
	m.containersErrAt = time.Time{}
	m.containersFreshAt = time.Time{}
	m.lastUnmatchedDockerSig = ""
	m.mu.Unlock()
}

func (m *Manager) peekCachedContainers() []docker.ContainerView {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.cachedContainers) == 0 {
		return nil
	}
	out := make([]docker.ContainerView, len(m.cachedContainers))
	copy(out, m.cachedContainers)
	return out
}

func unmatchedDockerForwarderSig(portOwners map[int][]PortSlot, cached []docker.ContainerView) string {
	known := map[int]bool{}
	for _, c := range cached {
		if !c.Running {
			continue
		}
		for _, pb := range c.Ports {
			if pb.HostPort > 0 && (pb.Protocol == "" || pb.Protocol == "tcp") {
				known[pb.HostPort] = true
			}
		}
	}
	var hits []string
	seen := map[string]bool{}
	for port, slots := range portOwners {
		if known[port] {
			continue
		}
		for _, s := range slots {
			if s.Kind == "external" && s.ContainerID == "" && isDockerForwarderProcess(s.OwnerLabel, s.GroupKey) {
				entry := fmt.Sprintf("%d:%d", port, s.PID)
				if !seen[entry] {
					seen[entry] = true
					hits = append(hits, entry)
				}
			}
		}
	}
	if len(hits) == 0 {
		return ""
	}
	sort.Strings(hits)
	return strings.Join(hits, ",")
}

func hasUnmatchedDockerForwarder(portOwners map[int][]PortSlot, cached []docker.ContainerView) bool {
	return unmatchedDockerForwarderSig(portOwners, cached) != ""
}

const (
	dockerContainerCacheTTL     = 15 * time.Second
	dockerForwarderMinCooldown  = 10 * time.Second
	dockerForwarderSameCooldown = 30 * time.Second
	dockerErrorBackoff          = 15 * time.Second
)

func (m *Manager) fetchDockerContainers(ctx context.Context, fresh bool) []docker.ContainerView {
	return m.fetchDockerContainersInternal(ctx, fresh, "")
}

func (m *Manager) fetchDockerContainersWithSig(ctx context.Context, unmatchedSig string) []docker.ContainerView {
	return m.fetchDockerContainersInternal(ctx, unmatchedSig != "", unmatchedSig)
}

func copyContainerViews(src []docker.ContainerView) []docker.ContainerView {
	if len(src) == 0 {
		return nil
	}
	out := make([]docker.ContainerView, len(src))
	copy(out, src)
	return out
}

func (m *Manager) fetchDockerContainersInternal(ctx context.Context, wantFresh bool, unmatchedSig string) []docker.ContainerView {
	shouldFetch := func() ([]docker.ContainerView, bool) {
		now := time.Now()
		m.mu.Lock()
		defer m.mu.Unlock()
		src := m.dockerSrc
		cached := m.cachedContainers
		at := m.containersAt
		errAt := m.containersErrAt
		freshAt := m.containersFreshAt
		lastSig := m.lastUnmatchedDockerSig
		if src == nil {
			return nil, false
		}
		if (!wantFresh || unmatchedSig != "") && !errAt.IsZero() && now.Sub(errAt) < dockerErrorBackoff {
			return copyContainerViews(cached), false
		}
		cacheValid := cached != nil && !at.IsZero() && now.Sub(at) < dockerContainerCacheTTL
		if !wantFresh {
			if cacheValid {
				return copyContainerViews(cached), false
			}
			return nil, true
		}
		if unmatchedSig != "" && !at.IsZero() {
			if !freshAt.IsZero() && now.Sub(freshAt) < dockerForwarderMinCooldown {
				return copyContainerViews(cached), false
			}
			if unmatchedSig == lastSig && now.Sub(at) < dockerForwarderSameCooldown {
				return copyContainerViews(cached), false
			}
		}
		return nil, true
	}

	if cached, ok := shouldFetch(); !ok {
		return cached
	}

	m.dockerFetchMu.Lock()
	defer m.dockerFetchMu.Unlock()

	if cached, ok := shouldFetch(); !ok {
		return cached
	}

	m.mu.Lock()
	src := m.dockerSrc
	cached := m.cachedContainers
	m.mu.Unlock()
	if src == nil {
		return nil
	}

	cctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	list, _, err := src.InspectContainers(cctx, "")
	now := time.Now()
	if err != nil {
		m.mu.Lock()
		m.containersErrAt = now
		cachedAfter := m.cachedContainers
		m.mu.Unlock()
		if cachedAfter != nil {
			return copyContainerViews(cachedAfter)
		}
		return copyContainerViews(cached)
	}
	m.mu.Lock()
	m.cachedContainers = list
	m.containersAt = now
	m.containersErrAt = time.Time{}
	if wantFresh {
		m.containersFreshAt = now
		m.lastUnmatchedDockerSig = unmatchedSig
	}
	m.mu.Unlock()
	return list
}

func isDockerForwarderProcess(baseName, exe string) bool {
	switch strings.ToLower(strings.TrimSuffix(baseName, ".exe")) {
	case "com.docker.backend", "vpnkit", "wslrelay", "docker-proxy", "gvproxy", "limactl",
		"orbstack helper", "orbstack", "com.orbstack.orbstack":
		return true
	}
	lowExe := strings.ToLower(strings.ReplaceAll(exe, "\\", "/"))
	return (strings.Contains(lowExe, "/docker/") && strings.Contains(lowExe, "backend")) ||
		strings.Contains(lowExe, "/orbstack.app/") ||
		strings.Contains(lowExe, "/.orbstack/")
}

func matchContainerToProject(snap *config.Snapshot, c docker.ContainerView) (string, string, *config.BoundContainerSpec) {
	return matchContainerToProjectWithIndex(snap, nil, c)
}

func matchContainerToProjectWithIndex(snap *config.Snapshot, pm *projects.Manager, c docker.ContainerView) (string, string, *config.BoundContainerSpec) {
	for id, rp := range snap.Projects {
		for i := range rp.Project.Gate.BoundContainers {
			bc := rp.Project.Gate.BoundContainers[i]
			if strings.EqualFold(strings.TrimSpace(bc.Name), strings.TrimSpace(c.Name)) {
				bcCopy := bc
				return id, rp.Project.Name, &bcCopy
			}
		}
	}
	if c.WorkingDir != "" {
		if id, name := matchProjectByPath(snap, c.WorkingDir); id != "" {
			return id, name, nil
		}
		if pm != nil {
			if id, name, _, _ := pm.ResolvePathAttribution(c.WorkingDir); id != "" {
				return id, name, nil
			}
		}
	}
	for _, mt := range c.Mounts {
		if mt.Type == "bind" && mt.Source != "" {
			if id, name := matchProjectByPath(snap, mt.Source); id != "" {
				return id, name, nil
			}
			if pm != nil {
				if id, name, _, _ := pm.ResolvePathAttribution(mt.Source); id != "" {
					return id, name, nil
				}
			}
		}
	}
	lowProjLabel := strings.ToLower(strings.TrimSpace(c.Project))
	lowName := strings.ToLower(strings.TrimSpace(c.Name))
	projectIDs := make([]string, 0, len(snap.Projects))
	for id := range snap.Projects {
		projectIDs = append(projectIDs, id)
	}
	sort.Strings(projectIDs)
	for _, id := range projectIDs {
		rp := snap.Projects[id]
		candidates := []string{
			strings.ToLower(strings.TrimSpace(rp.Project.ID)),
			strings.ToLower(strings.TrimSpace(rp.Project.Name)),
		}
		if rp.Project.LocalPath != "" {
			candidates = append(candidates, strings.ToLower(filepath.Base(filepath.Clean(rp.Project.LocalPath))))
		}
		for _, cand := range candidates {
			if len(cand) < 4 {
				continue
			}
			if lowProjLabel != "" && lowProjLabel == cand {
				return id, rp.Project.Name, nil
			}
			if lowName == cand || strings.HasPrefix(lowName, cand+"-") || strings.HasPrefix(lowName, cand+"_") {
				return id, rp.Project.Name, nil
			}
		}
	}
	return "", "", nil
}

func mergeDockerPortsIntoOwners(snap *config.Snapshot, containers []docker.ContainerView, portOwners map[int][]PortSlot) {
	mergeDockerPortsIntoOwnersWithIndex(snap, nil, containers, portOwners)
}

func mergeDockerPortsIntoOwnersWithIndex(snap *config.Snapshot, pm *projects.Manager, containers []docker.ContainerView, portOwners map[int][]PortSlot) {
	if len(containers) == 0 {
		return
	}
	for _, c := range containers {
		if !c.Running || len(c.Ports) == 0 {
			continue
		}
		projID, projName, bound := matchContainerToProjectWithIndex(snap, pm, c)
		byPort := map[int][]string{}
		for _, pb := range c.Ports {
			if pb.Protocol != "" && pb.Protocol != "tcp" {
				continue
			}
			if pb.HostPort <= 0 {
				continue
			}
			if !containsStr(byPort[pb.HostPort], pb.HostIP) {
				byPort[pb.HostPort] = append(byPort[pb.HostPort], pb.HostIP)
			}
		}
		for port, addrs := range byPort {
			sort.Strings(addrs)
			var forwarderPIDs []int32
			var remaining []PortSlot
			for _, existing := range portOwners[port] {
				if existing.Kind == "external" && existing.ContainerID == "" && isDockerForwarderProcess(existing.OwnerLabel, existing.GroupKey) {
					forwarderPIDs = append(forwarderPIDs, existing.ListenerPIDs...)
					continue
				}
				remaining = append(remaining, existing)
			}
			kind := "external"
			ownerLabel := c.Name + " (docker)"
			groupKey := "docker:" + c.Name
			groupLabel := "Docker 容器"
			role := ""
			prot := false
			if projID != "" {
				root := ""
				var allowed []int
				hasContract := false
				if rp, ok := snap.Projects[projID]; ok {
					root = rp.Project.LocalPath
					allowed = rp.Project.AllowedFixedPorts()
					hasContract = rp.Project.HasGateContract()
				} else if c.WorkingDir != "" {
					root = c.WorkingDir
				}
				groupKey = "project:" + projID
				groupLabel = root
				if groupLabel == "" {
					groupLabel = projName
				}
				ownerLabel = projName + "/" + c.Name + " (docker)"
				if bound != nil && (bound.Port == 0 || bound.Port == port) {
					kind = "managed"
					role = bound.Role
					prot = bound.IsProtected()
				} else if bound == nil && containsInt(allowed, port) && !hasContract {
					kind = "managed"
				} else {
					kind = "unregistered"
				}
			}
			slot := PortSlot{
				Port:          port,
				Kind:          kind,
				OwnerLabel:    ownerLabel,
				ProjectID:     projID,
				ServiceName:   c.Name,
				ContainerID:   c.ID,
				ContainerName: c.Name,
				ContainerRole: role,
				Protected:     prot,
				GroupKey:      groupKey,
				GroupLabel:    groupLabel,
				Addresses:     addrs,
				ListenerPIDs:  forwarderPIDs,
			}
			if len(forwarderPIDs) > 0 {
				slot.PID = forwarderPIDs[0]
			}
			portOwners[port] = append(remaining, slot)
		}
	}
}

// promoteContractListeningPorts 当端口已在内核 LISTEN、但容器或子进程详情尚未追上时，
// 若该端口属于项目的契约端口/服务端口，立即将其从隐藏的 external 提升为该项目的 starting 槽位。
func promoteContractListeningPorts(snap *config.Snapshot, portOwners map[int][]PortSlot) {
	if snap == nil {
		return
	}
	promote := func(port int, projID string, rp config.ResolvedProject, svcLabel, cName, role string, prot bool) {
		if port <= 0 {
			return
		}
		slots := portOwners[port]
		if len(slots) == 0 {
			return
		}
		for _, existing := range slots {
			if existing.ProjectID != "" {
				return
			}
		}
		var promoted []PortSlot
		changed := false
		for _, s := range slots {
			if s.Kind == "external" && s.ContainerID == "" {
				s.Kind = "starting"
				s.ProjectID = projID
				s.ServiceName = svcLabel
				s.ContainerName = cName
				s.ContainerRole = role
				s.Protected = prot
				s.OwnerLabel = rp.Project.Name + "/" + svcLabel
				s.GroupKey = "project:" + projID
				if rp.Project.LocalPath != "" {
					s.GroupLabel = rp.Project.LocalPath
				} else {
					s.GroupLabel = rp.Project.Name
				}
				changed = true
			}
			promoted = append(promoted, s)
		}
		if changed {
			portOwners[port] = promoted
		}
	}

	for projID, rp := range snap.Projects {
		for svcName, svc := range rp.Project.Services {
			if svc.Port > 0 {
				promote(svc.Port, projID, rp, svcName, "", "service", false)
			}
		}
		for _, bc := range rp.Project.Gate.BoundContainers {
			if bc.Port > 0 {
				promote(bc.Port, projID, rp, bc.Name, bc.Name, bc.Role, bc.IsProtected())
			}
		}
		if rp.Project.Gate.PreviewURL != "" {
			if pt, err := config.PreviewPortFromURL(rp.Project.Gate.PreviewURL); err == nil {
				promote(pt, projID, rp, "preview", "", "preview", false)
			}
		}
		for _, fp := range rp.Project.Gate.FixedPorts {
			if fp > 0 {
				promote(fp, projID, rp, fmt.Sprintf("port-%d", fp), "", "service", false)
			}
		}
	}
}

func appendGateReservedPorts(snap *config.Snapshot, portOwners map[int][]PortSlot) {
	for projID, rp := range snap.Projects {
		root := rp.Project.LocalPath
		addReserved := func(port int, svcLabel, cName, role string, prot bool) {
			if port <= 0 {
				return
			}
			for _, owner := range portOwners[port] {
				if owner.ProjectID == projID {
					return
				}
			}
			portOwners[port] = append(portOwners[port], PortSlot{
				Port:          port,
				Kind:          "reserved",
				OwnerLabel:    rp.Project.Name + "/" + svcLabel,
				ProjectID:     projID,
				ServiceName:   svcLabel,
				ContainerName: cName,
				ContainerRole: role,
				Protected:     prot,
				GroupKey:      "project:" + projID,
				GroupLabel:    root,
			})
		}
		if rp.Project.Gate.PreviewURL != "" {
			if pt, err := config.PreviewPortFromURL(rp.Project.Gate.PreviewURL); err == nil {
				addReserved(pt, "preview", "", "preview", false)
			}
		}
		for _, bc := range rp.Project.Gate.BoundContainers {
			if bc.Port > 0 {
				addReserved(bc.Port, bc.Name, bc.Name, bc.Role, bc.IsProtected())
			}
		}
	}
}

func (m *Manager) verifyPortBeforeStart(ctx context.Context, snap *config.Snapshot, rp config.ResolvedProject, svcName string, port int) error {
	if port <= 0 {
		return nil
	}
	managedViews, managedPIDs, _ := m.serviceStates(ctx, snap, time.Now().UTC(), false)
	_, portOwners, err := m.scanSystemPortsAndDevProcs(ctx, snap, managedPIDs)
	if err == nil {
		containers := m.fetchDockerContainers(ctx, true)
		m.mu.Lock()
		pm := m.projMgr
		m.mu.Unlock()
		mergeDockerPortsIntoOwnersWithIndex(snap, pm, containers, portOwners)
		for _, owner := range portOwners[port] {
			if owner.Kind == "reserved" {
				continue
			}
			if owner.ProjectID == rp.Project.ID && owner.ServiceName == svcName && owner.ContainerID == "" {
				for _, mv := range managedViews {
					if mv.ProjectID == rp.Project.ID && mv.Name == svcName && mv.PID > 0 {
						return nil
					}
				}
			}
			if owner.ProjectID == rp.Project.ID {
				return safety.NewBlockedError("same_project_port_occupied",
					fmt.Sprintf("服务 %s/%s 的固定端口 :%d 已由本项目的 %s 占用；请原地重启或先停止现有实例，禁止另开临时端口", rp.Project.Name, svcName, port, owner.OwnerLabel))
			}
			return safety.NewBlockedError("port_conflict",
				fmt.Sprintf("服务 %s/%s 的固定端口 :%d 已被其他服务 (%s) 占用，门禁已拦截启动（禁止自动切换端口）", rp.Project.Name, svcName, port, owner.OwnerLabel))
		}
	}
	if !m.probePortFree(port) {
		ranges := DetectReservedPortRanges(ctx)
		if r, ok := IsPortReserved(port, ranges); ok {
			suggested := SuggestFreePort(port, ranges, m.probePortFree)
			msg := fmt.Sprintf("服务 %s/%s 的固定端口 :%d 命中系统保留端口段 %d–%d", rp.Project.Name, svcName, port, r.Start, r.End)
			if suggested > 0 {
				msg += fmt.Sprintf("（建议临时改用空闲端口 :%d 启动）", suggested)
			}
			return safety.NewBlockedError("port_reserved", msg)
		}
		return safety.NewBlockedError("port_conflict",
			fmt.Sprintf("服务 %s/%s 的固定端口 :%d 当前已被占用，门禁已拦截启动（禁止自动切换端口）", rp.Project.Name, svcName, port))
	}
	return nil
}

func (m *Manager) collectLiveGateViolations(snap *config.Snapshot, managed []ManagedServiceView, unreg []UnregisteredService, containers []docker.ContainerView, portOwners map[int][]PortSlot) []GateViolation {
	var all []GateViolation
	ids := make([]string, 0, len(snap.Projects))
	for id := range snap.Projects {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		rp := snap.Projects[id]
		if !rp.Project.HasGateContract() {
			continue
		}
		rep := m.evaluateProjectGate(context.Background(), snap, rp, false, false, managed, unreg, containers, portOwners)
		all = append(all, rep.Violations...)
	}
	return all
}

func (m *Manager) GateCheck(ctx context.Context, target string, strict bool) (GateCheckResponse, error) {
	ctx, span := m.tel.StartFlow(ctx, "检查项目门禁")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	snap, _ := m.cfg.Snapshot()
	now := time.Now().UTC()
	managedViews, managedPIDs, _ := m.serviceStates(ctx, snap, now, false)
	unreg, portOwners, scanErr := m.scanSystemPortsAndDevProcs(ctx, snap, managedPIDs)
	if scanErr != nil {
		retErr = scanErr
		return GateCheckResponse{}, scanErr
	}
	containers := m.fetchDockerContainers(ctx, true)
	m.mu.Lock()
	pm := m.projMgr
	m.mu.Unlock()
	mergeDockerPortsIntoOwnersWithIndex(snap, pm, containers, portOwners)

	targets, resolveErr := m.resolveGateTargets(ctx, snap, target)
	if resolveErr != nil {
		retErr = resolveErr
		return GateCheckResponse{}, resolveErr
	}

	resp := GateCheckResponse{
		OK:        true,
		CheckedAt: now.Format(time.RFC3339),
		Reports:   make([]ProjectGateReport, 0, len(targets)),
	}
	for _, rp := range targets {
		rep := m.evaluateProjectGate(ctx, snap, rp, strict, true, managedViews, unreg, containers, portOwners)
		for _, v := range rep.Violations {
			if v.Severity == "blocked" {
				resp.BlockedCount++
			} else {
				resp.WarnCount++
			}
		}
		resp.Reports = append(resp.Reports, rep)
	}
	if resp.BlockedCount > 0 {
		resp.OK = false
		retErr = safety.NewBlockedError("gate_blocked", fmt.Sprintf("开发环境门禁未通过：存在 %d 项阻断级违规，请按 reports.violations 逐项修复后再继续", resp.BlockedCount))
	}
	m.tel.Audit(ctx, "检查项目门禁", "check", nonEmptyTarget(target), resultStr(retErr), map[string]string{
		"strict":  fmt.Sprintf("%t", strict),
		"blocked": fmt.Sprintf("%d", resp.BlockedCount),
	})
	return resp, retErr
}

func nonEmptyTarget(t string) string {
	if strings.TrimSpace(t) == "" {
		return "all"
	}
	return t
}

func (m *Manager) resolveGateTargets(ctx context.Context, snap *config.Snapshot, target string) ([]config.ResolvedProject, error) {
	trimmed := strings.TrimSpace(target)
	if trimmed == "" {
		ids := make([]string, 0, len(snap.Projects))
		for id := range snap.Projects {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		out := make([]config.ResolvedProject, 0, len(ids))
		for _, id := range ids {
			out = append(out, snap.Projects[id])
		}
		return out, nil
	}
	if rp, ok := snap.Projects[trimmed]; ok {
		return []config.ResolvedProject{rp}, nil
	}
	for _, rp := range snap.Projects {
		if strings.EqualFold(rp.Project.Name, trimmed) {
			return []config.ResolvedProject{rp}, nil
		}
	}
	if resolvedDir := m.resolveDirByID(ctx, trimmed); resolvedDir != "" {
		for _, rp := range snap.Projects {
			if rp.Project.LocalPath != "" && normalizePathCase(rp.Project.LocalPath) == normalizePathCase(resolvedDir) {
				return []config.ResolvedProject{rp}, nil
			}
		}
		if st, sErr := os.Stat(resolvedDir); sErr == nil && st.IsDir() {
			gitSt, _ := safety.InspectGitRepo(ctx, resolvedDir)
			return []config.ResolvedProject{{
				Project: config.ProjectFile{
					Schema:    1,
					ID:        trimmed,
					Name:      filepath.Base(resolvedDir),
					RemoteURL: gitSt.RemoteURL,
					LocalPath: resolvedDir,
				},
				SourceLayer: config.LayerProject,
			}}, nil
		}
	}
	absDir, err := filepath.Abs(trimmed)
	if err != nil {
		return nil, safety.NewInvalidError("未找到项目或有效目录: " + trimmed)
	}
	for _, rp := range snap.Projects {
		if rp.Project.LocalPath != "" && normalizePathCase(rp.Project.LocalPath) == normalizePathCase(absDir) {
			return []config.ResolvedProject{rp}, nil
		}
	}
	st, sErr := os.Stat(absDir)
	if sErr != nil || !st.IsDir() {
		return nil, safety.NewInvalidError("未找到已导入项目且目标目录不存在: " + trimmed)
	}
	gitSt, _ := safety.InspectGitRepo(ctx, absDir)
	projID := config.ProjectIDFor(gitSt.RemoteURL, absDir)
	if rp, ok := snap.Projects[projID]; ok {
		return []config.ResolvedProject{rp}, nil
	}
	return []config.ResolvedProject{{
		Project: config.ProjectFile{
			Schema:    1,
			ID:        projID,
			Name:      filepath.Base(absDir),
			RemoteURL: gitSt.RemoteURL,
			LocalPath: absDir,
		},
		SourceLayer: config.LayerProject,
	}}, nil
}

func (m *Manager) evaluateProjectGate(
	ctx context.Context,
	snap *config.Snapshot,
	rp config.ResolvedProject,
	strict bool,
	withGitAndClues bool,
	managed []ManagedServiceView,
	unreg []UnregisteredService,
	containers []docker.ContainerView,
	portOwners map[int][]PortSlot,
) ProjectGateReport {
	pf := rp.Project
	allowed := pf.AllowedFixedPorts()
	allowedSet := map[int]bool{}
	for _, pt := range allowed {
		allowedSet[pt] = true
	}
	contractOn := pf.HasGateContract()

	_, isImported := snap.Projects[pf.ID]
	if !isImported && pf.LocalPath != "" {
		for _, rpExist := range snap.Projects {
			if rpExist.Project.LocalPath != "" && normalizePathCase(rpExist.Project.LocalPath) == normalizePathCase(pf.LocalPath) {
				isImported = true
				break
			}
		}
	}

	logo := projects.ResolveProjectLogo(m.dataDir, pf.ID, pf.LocalPath, pf.Logo, pf.LogoDeclined)
	logoHint := ""
	if logo.Status == projects.LogoStatusMissing {
		logoHint = fmt.Sprintf("项目尚未配置 Logo，可提醒用户为项目添加图标（PNG/SVG/ICO 等），或执行 `berth project logo %s --decline --confirmed` 记录暂不设置", pf.ID)
	}

	rep := ProjectGateReport{
		ProjectID:          pf.ID,
		ProjectName:        pf.Name,
		LocalPath:          pf.LocalPath,
		Imported:           isImported,
		ContractConfigured: contractOn,
		StrictMode:         strict,
		Status:             "ok",
		PreviewURL:         pf.Gate.PreviewURL,
		AllowedPorts:       allowed,
		LogoStatus:         logo.Status,
		LogoSource:         logo.Source,
		LogoHint:           logoHint,
	}

	evalSnap := snap
	if _, inSnap := snap.Projects[pf.ID]; !inSnap {
		clonedProjects := make(map[string]config.ResolvedProject, len(snap.Projects)+1)
		for k, v := range snap.Projects {
			clonedProjects[k] = v
		}
		clonedProjects[pf.ID] = rp
		snapCopy := *snap
		snapCopy.Projects = clonedProjects
		evalSnap = &snapCopy
	}

	m.mu.Lock()
	evalPM := m.projMgr
	m.mu.Unlock()
	var projContainers []docker.ContainerView
	containerByName := map[string]docker.ContainerView{}
	for _, c := range containers {
		containerByName[strings.ToLower(c.Name)] = c
		cProjID, _, _ := matchContainerToProjectWithIndex(evalSnap, evalPM, c)
		if cProjID == pf.ID {
			projContainers = append(projContainers, c)
		}
	}

	boundByName := map[string]config.BoundContainerSpec{}
	hasBoundDB := false
	for _, bc := range pf.Gate.BoundContainers {
		low := strings.ToLower(bc.Name)
		boundByName[low] = bc
		if bc.Role == "database" || bc.Role == "infra" {
			hasBoundDB = true
		}
		reuseRule := "固定预览/服务容器：更新时逐步执行备份、stop、replace-file、start 与 docker logs --since-start，禁止另开临时端口"
		if bc.IsProtected() {
			reuseRule = "常驻受保护资源：方案与实现必须直接原地复用，门禁禁止停止、移除或新建平行独立实例"
		}
		bs := BoundResourceStatus{
			Name:      bc.Name,
			Role:      bc.Role,
			Port:      bc.Port,
			Protected: bc.IsProtected(),
			Status:    "missing",
			ReuseRule: reuseRule,
		}
		if c, exists := containerByName[low]; exists {
			bs.ContainerID = c.ID
			bs.Status = c.Status
			bs.Running = c.Running
			bs.StartedAt = c.StartedAt
			if bc.Port == 0 {
				for _, pb := range c.Ports {
					if pb.HostPort > 0 {
						allowedSet[pb.HostPort] = true
					}
				}
			}
		}
		rep.BoundResources = append(rep.BoundResources, bs)
	}

	var docPreviewPorts []int
	if withGitAndClues && pf.LocalPath != "" {
		m.mu.Lock()
		pm := m.projMgr
		m.mu.Unlock()
		if pm != nil {
			if facts, err := pm.InspectDirectory(ctx, pf.LocalPath); err == nil {
				for _, u := range facts.PreviewClues {
					if pt, pErr := config.PreviewPortFromURL(u); pErr == nil {
						docPreviewPorts = append(docPreviewPorts, pt)
					}
				}
				if !contractOn && (len(facts.PreviewClues) > 0 || len(facts.ComposeClues) > 0 || len(projContainers) > 0) {
					clues := &GateClues{
						PreviewClues: facts.PreviewClues,
						ComposeClues: facts.ComposeClues,
					}
					for _, c := range projContainers {
						if c.Running {
							label := c.Name
							if len(c.Ports) > 0 && c.Ports[0].HostPort > 0 {
								label = fmt.Sprintf("%s (:%d)", c.Name, c.Ports[0].HostPort)
							}
							clues.RunningContainers = append(clues.RunningContainers, label)
						}
					}
					rep.Clues = clues
				}
			}
		}
	}

	// 1. 固定端口异主冲突核查
	for _, pt := range allowed {
		for _, owner := range portOwners[pt] {
			if owner.Kind == "reserved" {
				continue
			}
			if owner.ProjectID != pf.ID {
				rep.Violations = append(rep.Violations, GateViolation{
					Code:          "port_conflict",
					Severity:      "blocked",
					ProjectID:     pf.ID,
					ProjectName:   pf.Name,
					Port:          pt,
					PID:           owner.PID,
					ContainerID:   owner.ContainerID,
					ContainerName: owner.ContainerName,
					Summary:       fmt.Sprintf("项目固定端口 :%d 被非本项目服务 (%s) 占用", pt, owner.OwnerLabel),
					Remediation:   "核实并释放冲突占用者或向用户说明冲突详情，禁止自动递增或改用临时端口",
				})
			}
		}
	}

	// 2. 宿主机同项目进程端口漂移核查
	cluePortSet := map[int]bool{}
	for _, pt := range docPreviewPorts {
		cluePortSet[pt] = true
	}
	for _, u := range unreg {
		if u.ProjectID != pf.ID {
			continue
		}
		for _, pt := range u.Ports {
			if contractOn && (pf.Gate.DisallowPortDrift || len(allowedSet) > 0) && !allowedSet[pt] {
				rep.Violations = append(rep.Violations, GateViolation{
					Code:        "port_drift",
					Severity:    "blocked",
					ProjectID:   pf.ID,
					ProjectName: pf.Name,
					Port:        pt,
					PID:         u.Identity.PID,
					Summary:     fmt.Sprintf("检测到同项目未登记进程 %s (PID %d) 在契约端口外监听 :%d", u.ShortLabel, u.Identity.PID, pt),
					Remediation: fmt.Sprintf("停止临时实例并统一复用固定端口 %v", allowed),
				})
			} else if !contractOn && len(cluePortSet) > 0 && !cluePortSet[pt] {
				sev := "warn"
				if strict {
					sev = "blocked"
				}
				rep.Violations = append(rep.Violations, GateViolation{
					Code:        "port_drift",
					Severity:    sev,
					ProjectID:   pf.ID,
					ProjectName: pf.Name,
					Port:        pt,
					PID:         u.Identity.PID,
					Summary:     fmt.Sprintf("项目文档线索约定端口 %v，但进程 %s (PID %d) 正在临时端口 :%d 监听", docPreviewPorts, u.ShortLabel, u.Identity.PID, pt),
					Remediation: "先执行 berth gate adopt 收编固定预览契约，并停止越界临时预览进程",
				})
			}
		}
	}

	// 3. 容器侧端口漂移、重复基础设施与未收口测试容器核查
	for _, c := range projContainers {
		bc, isBound := boundByName[strings.ToLower(c.Name)]
		if isBound {
			if c.Running && bc.Port > 0 && (pf.Gate.DisallowPortDrift || len(allowedSet) > 0) {
				for _, pb := range c.Ports {
					if pb.HostPort > 0 && pb.HostPort != bc.Port && !allowedSet[pb.HostPort] {
						rep.Violations = append(rep.Violations, GateViolation{
							Code:          "port_drift",
							Severity:      "blocked",
							ProjectID:     pf.ID,
							ProjectName:   pf.Name,
							Port:          pb.HostPort,
							ContainerID:   c.ID,
							ContainerName: c.Name,
							Summary:       fmt.Sprintf("绑定容器 %s 映射了未登记的越界端口 :%d", c.Name, pb.HostPort),
							Remediation:   "使容器端口回归项目固定端口契约，或更新门禁契约允许端口列表",
						})
					}
				}
			}
			continue
		}

		if !contractOn {
			continue
		}
		inferredRole := inferContainerKind(c)
		if (pf.Gate.DisallowDuplicateInfra || hasBoundDB) && (inferredRole == "database" || inferredRole == "infra") {
			rep.Violations = append(rep.Violations, GateViolation{
				Code:          "duplicate_instance",
				Severity:      "blocked",
				ProjectID:     pf.ID,
				ProjectName:   pf.Name,
				ContainerID:   c.ID,
				ContainerName: c.Name,
				Summary:       fmt.Sprintf("检测到契约外的平行基础设施容器 %s (%s)，违背常驻资源复用约束", c.Name, c.ImageName),
				Remediation:   "复用 bound_resources 中已绑定的常驻数据库/中间件实例，停止并清理多余平行容器",
			})
			continue
		}

		driftedPort := 0
		for _, pb := range c.Ports {
			if pb.HostPort > 0 && !allowedSet[pb.HostPort] {
				driftedPort = pb.HostPort
				break
			}
		}
		if c.Running && driftedPort > 0 && (pf.Gate.DisallowPortDrift || len(allowedSet) > 0) {
			rep.Violations = append(rep.Violations, GateViolation{
				Code:          "port_drift",
				Severity:      "blocked",
				ProjectID:     pf.ID,
				ProjectName:   pf.Name,
				Port:          driftedPort,
				ContainerID:   c.ID,
				ContainerName: c.Name,
				Summary:       fmt.Sprintf("未收口容器 %s 正在越界端口 :%d 上运行", c.Name, driftedPort),
				Remediation:   fmt.Sprintf("单步执行 berth docker stop --id %s --confirmed 停止该越界容器，再按需清理", c.Name),
			})
			continue
		}

		sev := "warn"
		if strict || c.Running {
			sev = "blocked"
		}
		remed := fmt.Sprintf("核实无保留数据后通过 berth docker plan --kind container --id %s --disposable-confirmed 清理残留容器", c.ID)
		if c.Running {
			remed = fmt.Sprintf("单步执行 berth docker stop --id %s --confirmed 收口未登记运行容器", c.Name)
		}
		rep.Violations = append(rep.Violations, GateViolation{
			Code:          "orphan_container",
			Severity:      sev,
			ProjectID:     pf.ID,
			ProjectName:   pf.Name,
			Port:          driftedPort,
			ContainerID:   c.ID,
			ContainerName: c.Name,
			Summary:       fmt.Sprintf("存在未登记在门禁契约内的项目衍生容器 %s (状态: %s)", c.Name, c.Status),
			Remediation:   remed,
		})
	}

	// 4. 固定入口就绪与陈旧构建 (stale_instance) 核查
	previewPort := 0
	if pf.Gate.PreviewURL != "" {
		if pt, err := config.PreviewPortFromURL(pf.Gate.PreviewURL); err == nil {
			previewPort = pt
		}
	}
	var latestInput time.Time
	var inputSource string
	if pf.LocalPath != "" && (withGitAndClues || len(pf.Gate.WatchBuildPaths) > 0) {
		if withGitAndClues {
			latestInput, inputSource = projects.LatestProjectInputTime(ctx, pf.LocalPath, pf.Gate.WatchBuildPaths)
		} else {
			latestInput, inputSource = latestWatchPathsOnly(pf.LocalPath, pf.Gate.WatchBuildPaths)
		}
		rep.LatestInputSource = inputSource
	}

	var activeStart time.Time
	var activeDesc string
	var activeCID, activeCName string
	var activePID int32
	previewListening := false

	for _, bc := range pf.Gate.BoundContainers {
		if bc.Role != "preview" {
			continue
		}
		if c, ok := containerByName[strings.ToLower(bc.Name)]; ok && c.Running {
			previewListening = true
			activeCID = c.ID
			activeCName = c.Name
			activeDesc = "容器 " + c.Name
			if ts, err := parseDockerTime(c.StartedAt); err == nil {
				activeStart = ts
			}
			break
		}
	}
	if !previewListening && previewPort > 0 {
		for _, mv := range managed {
			if mv.ProjectID == pf.ID && mv.Port == previewPort && mv.PID > 0 {
				previewListening = true
				activePID = int32(mv.PID)
				activeDesc = "受管服务 " + mv.Name
				if mv.Identity.CreateTime > 0 {
					activeStart = time.UnixMilli(mv.Identity.CreateTime)
				}
				break
			}
		}
		if !previewListening {
			for _, owner := range portOwners[previewPort] {
				if owner.Kind != "reserved" && owner.ProjectID == pf.ID {
					previewListening = true
					activePID = owner.PID
					activeCID = owner.ContainerID
					activeCName = owner.ContainerName
					activeDesc = owner.OwnerLabel
					if owner.ContainerName != "" {
						if c, ok := containerByName[strings.ToLower(owner.ContainerName)]; ok {
							if ts, err := parseDockerTime(c.StartedAt); err == nil {
								activeStart = ts
							}
						}
					}
					break
				}
			}
		}
	}

	if strict && contractOn && (previewPort > 0 || hasRole(pf.Gate.BoundContainers, "preview")) && !previewListening {
		targetLabel := pf.Gate.PreviewURL
		if targetLabel == "" {
			targetLabel = fmt.Sprintf(":%d", previewPort)
		}
		rep.Violations = append(rep.Violations, GateViolation{
			Code:        "preview_down",
			Severity:    "blocked",
			ProjectID:   pf.ID,
			ProjectName: pf.Name,
			Port:        previewPort,
			Summary:     fmt.Sprintf("固定预览入口 %s 当前未处于运行就绪状态", targetLabel),
			Remediation: "单步启动绑定预览容器或受管服务，并用日志核验加载完成后再执行收口检查",
		})
	}

	if previewListening && !latestInput.IsZero() && !activeStart.IsZero() && latestInput.After(activeStart.Add(2*time.Second)) {
		sev := "warn"
		if strict {
			sev = "blocked"
		}
		remed := "对现有固定入口实例执行单步原地重启并核对启动日志，禁止另开端口或将旧构建当作已更新"
		if activeCName != "" {
			remed = fmt.Sprintf("依次独立执行：berth docker stop --id %s --confirmed → berth gate replace-file (如需替换产物) → berth docker start --id %s --confirmed → berth docker logs %s --since-start", activeCName, activeCName, activeCName)
		}
		rep.Violations = append(rep.Violations, GateViolation{
			Code:          "stale_instance",
			Severity:      sev,
			ProjectID:     pf.ID,
			ProjectName:   pf.Name,
			Port:          previewPort,
			PID:           activePID,
			ContainerID:   activeCID,
			ContainerName: activeCName,
			Summary:       fmt.Sprintf("固定入口实例 (%s, 启动于 %s) 早于最新变更 %s，当前可能仍在返回旧构建", activeDesc, activeStart.UTC().Format(time.RFC3339), inputSource),
			Remediation:   remed,
		})
	}

	hasBlocked := false
	hasWarn := false
	for _, v := range rep.Violations {
		if v.Severity == "blocked" {
			hasBlocked = true
		} else {
			hasWarn = true
		}
	}
	switch {
	case hasBlocked:
		rep.Status = "blocked"
	case hasWarn:
		rep.Status = "warn"
	case !contractOn && rep.Clues != nil:
		rep.Status = "advise"
	default:
		rep.Status = "ok"
	}
	return rep
}

func (m *Manager) AdoptGateContract(ctx context.Context, in AdoptGateInput, tok safety.ConfirmToken) (config.ProjectFile, error) {
	ctx, span := m.tel.StartFlow(ctx, "导入项目")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "保存项目开发环境门禁契约"); err != nil {
		retErr = err
		return config.ProjectFile{}, err
	}
	snap, _ := m.cfg.Snapshot()
	var pf config.ProjectFile
	found := false

	if in.ProjectID != "" {
		if existing, ok := snap.Projects[in.ProjectID]; ok {
			pf = existing.Project
			found = true
		}
	}
	dirInput := strings.TrimSpace(in.Dir)
	if !found && dirInput == "" && strings.TrimSpace(in.ProjectID) != "" {
		dirInput = m.resolveDirByID(ctx, strings.TrimSpace(in.ProjectID))
	}
	var absDir string
	if dirInput != "" {
		var err error
		absDir, err = filepath.Abs(dirInput)
		if err != nil {
			retErr = safety.NewInvalidError(err.Error())
			return config.ProjectFile{}, retErr
		}
		if st, sErr := os.Stat(absDir); sErr != nil || !st.IsDir() {
			retErr = safety.NewInvalidError("项目目录不存在: " + absDir)
			return config.ProjectFile{}, retErr
		}
		if !found {
			for _, existing := range snap.Projects {
				if existing.Project.LocalPath != "" && normalizePathCase(existing.Project.LocalPath) == normalizePathCase(absDir) {
					pf = existing.Project
					found = true
					break
				}
			}
		}
		if !found {
			gitSt, _ := safety.InspectGitRepo(ctx, absDir)
			projID := config.ProjectIDFor(gitSt.RemoteURL, absDir)
			if existing, ok := snap.Projects[projID]; ok {
				pf = existing.Project
				found = true
			} else {
				targetID := projID
				if reqID := strings.TrimSpace(in.ProjectID); reqID != "" && config.IsValidProjectID(reqID) {
					targetID = reqID
				}
				pf = config.ProjectFile{
					Schema:    1,
					ID:        targetID,
					Name:      filepath.Base(absDir),
					RemoteURL: gitSt.RemoteURL,
					LocalPath: absDir,
				}
				found = true
			}
		}
	}
	if !found {
		retErr = safety.NewInvalidError("必须指定已导入的项目 ID 或现有项目目录")
		return config.ProjectFile{}, retErr
	}
	pf.Schema = 1
	if absDir != "" && pf.LocalPath == "" {
		pf.LocalPath = absDir
	}
	if strings.TrimSpace(in.Name) != "" {
		pf.Name = strings.TrimSpace(in.Name)
	}
	if pf.Name == "" && pf.LocalPath != "" {
		pf.Name = filepath.Base(pf.LocalPath)
	}

	if strings.TrimSpace(in.PreviewURL) != "" {
		pf.Gate.PreviewURL = strings.TrimSpace(in.PreviewURL)
	}
	if len(in.FixedPorts) > 0 {
		pf.Gate.FixedPorts = append([]int(nil), in.FixedPorts...)
	}
	if len(in.WatchBuildPaths) > 0 {
		pf.Gate.WatchBuildPaths = append([]string(nil), in.WatchBuildPaths...)
	}
	if len(in.BoundContainers) > 0 {
		byName := map[string]config.BoundContainerSpec{}
		var order []string
		for _, bc := range pf.Gate.BoundContainers {
			k := strings.ToLower(bc.Name)
			if _, ok := byName[k]; !ok {
				order = append(order, k)
			}
			byName[k] = bc
		}
		for _, bc := range in.BoundContainers {
			if bc.Role == "database" || bc.Role == "infra" {
				bc.Protected = true
			}
			k := strings.ToLower(bc.Name)
			if _, ok := byName[k]; !ok {
				order = append(order, k)
			}
			byName[k] = bc
		}
		merged := make([]config.BoundContainerSpec, 0, len(order))
		for _, k := range order {
			merged = append(merged, byName[k])
		}
		pf.Gate.BoundContainers = merged
	}
	if in.DisallowPortDrift != nil {
		pf.Gate.DisallowPortDrift = *in.DisallowPortDrift
	} else if pf.Gate.PreviewURL != "" || len(pf.Gate.FixedPorts) > 0 {
		pf.Gate.DisallowPortDrift = true
	}
	if in.DisallowDuplicateInfra != nil {
		pf.Gate.DisallowDuplicateInfra = *in.DisallowDuplicateInfra
	} else if hasRole(pf.Gate.BoundContainers, "database") || hasRole(pf.Gate.BoundContainers, "infra") {
		pf.Gate.DisallowDuplicateInfra = true
	}

	encoded, err := toml.Marshal(pf)
	if err != nil {
		retErr = err
		return config.ProjectFile{}, err
	}
	saved, _, err := m.cfg.ImportProject(ctx, config.LayerManaged, encoded, tok)
	retErr = err
	return saved, err
}

func inferContainerKind(c docker.ContainerView) string {
	combined := strings.ToLower(c.Name + " " + c.ImageName + " " + c.ComposeService)
	for _, kw := range []string{"postgres", "-pg", "_pg", "mysql", "mariadb", "mongo", "clickhouse"} {
		if strings.Contains(combined, kw) {
			return "database"
		}
	}
	for _, kw := range []string{"redis", "valkey", "nats", "kafka", "rabbitmq", "minio"} {
		if strings.Contains(combined, kw) {
			return "infra"
		}
	}
	return "service"
}

func hasRole(list []config.BoundContainerSpec, role string) bool {
	for _, bc := range list {
		if bc.Role == role {
			return true
		}
	}
	return false
}

func parseDockerTime(raw string) (time.Time, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, fmt.Errorf("empty")
	}
	if ts, err := time.Parse(time.RFC3339Nano, raw); err == nil {
		return ts, nil
	}
	return time.Parse(time.RFC3339, raw)
}

func latestWatchPathsOnly(projectDir string, watchPaths []string) (time.Time, string) {
	var latest time.Time
	var src string
	for _, rel := range watchPaths {
		clean := filepath.Clean(filepath.FromSlash(strings.TrimSpace(rel)))
		if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(os.PathSeparator)) {
			continue
		}
		if fi, err := os.Stat(filepath.Join(projectDir, clean)); err == nil && fi.ModTime().After(latest) {
			latest = fi.ModTime()
			src = "构建产物 " + rel + " (" + latest.UTC().Format(time.RFC3339) + ")"
		}
	}
	return latest, src
}
