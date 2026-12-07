package supervisor

import (
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"berth/internal/config"
	"berth/internal/docker"
	"berth/internal/monitor"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/telemetry"

	"github.com/f1bonacc1/process-compose/src/app"
	"github.com/f1bonacc1/process-compose/src/command"
	"github.com/f1bonacc1/process-compose/src/health"
	"github.com/f1bonacc1/process-compose/src/types"
	toml "github.com/pelletier/go-toml/v2"
	"github.com/rs/zerolog"
	zlog "github.com/rs/zerolog/log"
	gopsnet "github.com/shirou/gopsutil/v4/net"
	"github.com/shirou/gopsutil/v4/process"
)

type SecretResolver func(secretName string) (string, error)

// TCPConnScanner 返回本机内核 TCP 连接表（含 LISTEN 状态），生产实现走 gopsutil，测试注入假数据。
type TCPConnScanner func(ctx context.Context) ([]gopsnet.ConnectionStat, error)

// PortFreeProbe 探测指定端口在 127.0.0.1 上是否空闲可绑定。
type PortFreeProbe func(port int) bool

// ProcessLister 枚举全系统进程列表，生产实现走 gopsutil，沙箱注入只含白名单进程的过滤视图。
type ProcessLister func(ctx context.Context) ([]*process.Process, error)

// DefaultProcessLister 枚举真实系统进程列表。
func DefaultProcessLister(ctx context.Context) ([]*process.Process, error) {
	return process.ProcessesWithContext(ctx)
}

// DefaultTCPConnScanner 读取真实系统 TCP 连接表。
func DefaultTCPConnScanner(ctx context.Context) ([]gopsnet.ConnectionStat, error) {
	return platformTCPConns(ctx)
}

// DefaultPortFreeProbe 通过尝试绑定 127.0.0.1:port 判断端口是否空闲。
func DefaultPortFreeProbe(port int) bool {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return false
	}
	_ = ln.Close()
	return true
}

type MetricSample struct {
	Timestamp int64   `json:"ts"`
	CPU       float64 `json:"cpu"`
	MemMB     float64 `json:"mem_mb"`
}

type ManagedServiceView struct {
	ProjectID        string                 `json:"project_id"`
	ProjectName      string                 `json:"project_name"`
	Name             string                 `json:"name"`
	Command          string                 `json:"command"`
	WorkingDir       string                 `json:"working_dir"`
	Port             int                    `json:"port,omitempty"`
	Status           string                 `json:"status"`
	Running          bool                   `json:"running"`
	ReadinessCheck   bool                   `json:"readiness_check"`
	ActionIssue      string                 `json:"action_issue,omitempty"`
	Health           string                 `json:"health"`
	PID              int                    `json:"pid"`
	Restarts         int                    `json:"restarts"`
	ExitCode         int                    `json:"exit_code"`
	DependsOn        []string               `json:"depends_on,omitempty"`
	ApprovalRequired bool                   `json:"approval_required"`
	ApprovalScope    string                 `json:"approval_scope,omitempty"`
	ApprovalHash     string                 `json:"approval_hash,omitempty"`
	Identity         safety.ProcessIdentity `json:"identity,omitempty"`
	Sparkline        []MetricSample         `json:"sparkline"`
}

type UnregisteredService struct {
	Identity     safety.ProcessIdentity `json:"identity"`
	ShortLabel   string                 `json:"short_label"`
	Cmdline      string                 `json:"cmdline"`
	Cwd          string                 `json:"cwd"`
	Ports        []int                  `json:"ports"`
	ProjectID    string                 `json:"project_id,omitempty"`
	ProjectName  string                 `json:"project_name,omitempty"`
	ProjectDir   string                 `json:"project_dir,omitempty"`
	WorkloadKind string                 `json:"workload_kind,omitempty"`
	CPUPercent   float64                `json:"cpu_percent"`
	MemMB        float64                `json:"mem_mb"`
}

type PortSlot struct {
	GroupKey      string   `json:"group_key,omitempty"`
	GroupLabel    string   `json:"group_label,omitempty"`
	Addresses     []string `json:"addresses,omitempty"`
	ListenerPIDs  []int32  `json:"listener_pids,omitempty"`
	Port          int      `json:"port"`
	BandID        string   `json:"band_id"`
	Kind          string   `json:"kind"` // managed | starting | unregistered | external | conflict | reserved
	OwnerLabel    string   `json:"owner_label"`
	ProjectID     string   `json:"project_id,omitempty"`
	ServiceName   string   `json:"service_name,omitempty"`
	ContainerID   string   `json:"container_id,omitempty"`
	ContainerName string   `json:"container_name,omitempty"`
	ContainerRole string   `json:"container_role,omitempty"`
	Protected     bool     `json:"protected,omitempty"`
	PID           int32    `json:"pid"`
}

type PortPulse struct {
	Port        int      `json:"port"`
	PID         int32    `json:"pid"`
	Addresses   []string `json:"addresses,omitempty"`
	ProcName    string   `json:"proc_name,omitempty"`
	ProjectID   string   `json:"project_id,omitempty"`
	ProjectName string   `json:"project_name,omitempty"`
	ProjectDir  string   `json:"project_dir,omitempty"`
}

type PortPulseEvent struct {
	SampledAt string      `json:"sampled_at"`
	Ports     []PortPulse `json:"ports"`
}

type PortBandOccupancy struct {
	Band  config.PortBand `json:"band"`
	Slots []PortSlot      `json:"slots"`
}

type RuntimeSnapshot struct {
	ActiveApps      []ActiveAppUnit       `json:"active_apps,omitempty"`
	PortListeners   []PortSlot            `json:"port_listeners"`
	ManagedServices []ManagedServiceView  `json:"managed_services"`
	Unregistered    []UnregisteredService `json:"unregistered"`
	PortBands       []PortBandOccupancy   `json:"port_bands"`
	ConflictPorts   []int                 `json:"conflict_ports"`
	GateViolations  []GateViolation       `json:"gate_violations,omitempty"`
	PortDiagnostics []PortDiagnostic      `json:"port_diagnostics,omitempty"`
	RunningCount    int                   `json:"running_count"`
	SampledAt       string                `json:"sampled_at"`
}

type activeRunner struct {
	projectID string
	runner    *app.ProjectRunner
	ports     map[string]int
	done      chan struct{}
	requested map[string]time.Time
	stopping  chan struct{}
	stopErr   error
}

type PortAllocFile struct {
	Allocations map[string]int `json:"allocations"`
}

type cachedProcMeta struct {
	createTime int64
	name       string
	exe        string
	cmdline    string
	cwd        string
}

type Manager struct {
	dataDir       string
	cfg           *config.Store
	tel           *telemetry.Manager
	secrets       SecretResolver
	scanConns     TCPConnScanner
	probePortFree PortFreeProbe
	listProcs     ProcessLister

	mu                     sync.Mutex
	dockerFetchMu          sync.Mutex
	portAllocMu            sync.Mutex
	fastPortMu             sync.Mutex
	fastPortSig            uint64
	fastPortAt             time.Time
	fastPortPulses         []PortPulse
	dockerSrc              ContainerInspector
	projMgr                *projects.Manager
	resolveProjectDir      func(context.Context, string) string
	cachedContainers       []docker.ContainerView
	containersAt           time.Time
	containersErrAt        time.Time
	containersFreshAt      time.Time
	lastUnmatchedDockerSig string
	runners          map[string]*activeRunner
	finished         map[string]map[string]types.ProcessState
	projectLocks     sync.Map
	history          *monitor.RingStore
	selfPIDs         map[int32]bool
	procMeta         map[int32]cachedProcMeta
	logFile          *os.File
}

var mcpRegex = regexp.MustCompile(`(?i)(^|[\\/@_\-\s])mcp([\\/@_\-.\s]|$)`)

func NewManager(dataDir string, cfg *config.Store, tel *telemetry.Manager, secrets SecretResolver, scan TCPConnScanner, probe PortFreeProbe, lister ProcessLister) (*Manager, error) {
	logDir := filepath.Join(dataDir, "logs")
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(logDir, "supervisor.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	if scan == nil {
		scan = DefaultTCPConnScanner
	}
	if probe == nil {
		probe = DefaultPortFreeProbe
	}
	if lister == nil {
		lister = DefaultProcessLister
	}
	zlog.Logger = zerolog.New(f).With().Timestamp().Logger()
	return &Manager{
		dataDir:       dataDir,
		cfg:           cfg,
		tel:           tel,
		secrets:       secrets,
		scanConns:     scan,
		probePortFree: probe,
		listProcs:     lister,
		runners:       map[string]*activeRunner{},
		history:       monitor.NewRingStore(),
		selfPIDs:      ancestorPIDs(),
		procMeta:      map[int32]cachedProcMeta{},
		logFile:       f,
	}, nil
}

func (m *Manager) Close() error {
	m.mu.Lock()
	ids := make([]string, 0, len(m.runners))
	for id := range m.runners {
		ids = append(ids, id)
	}
	m.mu.Unlock()
	for _, id := range ids {
		_ = m.StopProject(context.Background(), id, safety.ConfirmToken{Confirmed: true})
	}
	if m.logFile != nil {
		return m.logFile.Close()
	}
	return nil
}

func (m *Manager) StartProject(ctx context.Context, projectID string, serviceNames []string, tok safety.ConfirmToken) error {
	return m.startProjectInternal(ctx, projectID, serviceNames, nil, tok)
}

func (m *Manager) StartProjectWithOverrides(ctx context.Context, projectID string, serviceNames []string, portOverrides map[string]int, tok safety.ConfirmToken) error {
	return m.startProjectInternal(ctx, projectID, serviceNames, portOverrides, tok)
}

func (m *Manager) startProjectInternal(ctx context.Context, projectID string, serviceNames []string, portOverrides map[string]int, tok safety.ConfirmToken) error {
	ctx, span := m.tel.StartFlow(ctx, "启动服务")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "启动项目服务"); err != nil {
		retErr = err
		return err
	}

	snap, _ := m.cfg.Snapshot()
	rp, ok := snap.Projects[projectID]
	if !ok {
		retErr = safety.NewInvalidError("未找到已导入的项目: " + projectID)
		return retErr
	}
	if len(rp.Project.Services) == 0 {
		retErr = safety.NewInvalidError(fmt.Sprintf("项目 %s 尚未配置启动服务", rp.Project.Name))
		return retErr
	}

	for _, name := range serviceNames {
		if _, exists := rp.Project.Services[name]; !exists {
			retErr = safety.NewInvalidError("未登记服务 " + name)
			return retErr
		}
	}
	for name, pt := range portOverrides {
		if _, exists := rp.Project.Services[name]; !exists {
			retErr = safety.NewInvalidError("覆盖端口指向未登记服务 " + name)
			return retErr
		}
		if pt < 1 || pt > 65535 {
			retErr = safety.NewInvalidError(fmt.Sprintf("服务 %s 的覆盖端口无效: %d", name, pt))
			return retErr
		}
	}
	lock := m.projectLock(projectID)
	lock.Lock()
	defer lock.Unlock()

	for svcName, svc := range rp.Project.Services {
		if len(serviceNames) > 0 && !containsStr(serviceNames, svcName) {
			continue
		}
		wd := resolveWorkingDir(rp.Project.LocalPath, svc.WorkingSubdir)
		if wd != "" {
			if st, err := os.Stat(wd); err != nil || !st.IsDir() {
				retErr = safety.NewInvalidError(fmt.Sprintf("服务 %s/%s 的工作目录不存在: %s", rp.Project.Name, svcName, wd))
				return retErr
			}
		}
		scope := approvalScopeFor(rp, svc)
		if scope != "" {
			cmdForApproval := approvalCommandFor(svc)
			approved, _, err := safety.IsCommandApproved(m.dataDir, scope, projectID, svcName, cmdForApproval, wd)
			if err != nil {
				retErr = err
				return err
			}
			if !approved {
				if tok.CommandApproved {
					if _, err := safety.ApproveCommand(m.dataDir, scope, projectID, svcName, cmdForApproval, wd, tok); err != nil {
						retErr = err
						return err
					}
				} else {
					retErr = safety.NewBlockedError("command_approval_required",
						fmt.Sprintf("服务 %s/%s 的启动命令（来源：%s）需确认一次后才可执行", rp.Project.Name, svcName, scope))
					return retErr
				}
			}
		}
	}

	m.mu.Lock()
	existing, running := m.runners[projectID]
	m.mu.Unlock()
	if running {
		if existing.stopping != nil {
			retErr = safety.NewBlockedError("project_stopping", "项目仍在停止，请等进程退出后重试")
			return retErr
		}
		if len(serviceNames) == 0 {
			for name := range rp.Project.Services {
				serviceNames = append(serviceNames, name)
			}
			sort.Strings(serviceNames)
		}
		for _, name := range serviceNames {
			if ov, ok := portOverrides[name]; ok && ov > 0 && existing.ports[name] != ov {
				retErr = safety.NewBlockedError("project_running", "项目运行中无法应用临时端口覆盖，请先停止服务后重试")
				return retErr
			}
		}
		var failures []error
		states, _ := existing.runner.GetProcessesState()
		for _, name := range serviceNames {
			active := false
			if states != nil {
				for _, state := range states.States {
					if state.Name == name && (state.IsRunning || state.Status == types.ProcessStateLaunching || state.Status == types.ProcessStateRestarting) {
						active = true
						break
					}
				}
			}
			if active {
				continue
			}
			if svcCfg := rp.Project.Services[name]; svcCfg.Port > 0 || portOverrides[name] > 0 {
				effPort := svcCfg.Port
				if ov := portOverrides[name]; ov > 0 {
					effPort = ov
				}
				if pErr := m.verifyPortBeforeStart(ctx, snap, rp, name, effPort); pErr != nil {
					retErr = pErr
					return pErr
				}
			}
			if err := existing.runner.StartProcess(name); err != nil {
				failures = append(failures, fmt.Errorf("%s: %w", name, err))
				continue
			}
			m.mu.Lock()
			existing.requested[name] = time.Now()
			m.mu.Unlock()
		}
		retErr = errors.Join(failures...)
		return retErr
	}

	for svcName, svc := range rp.Project.Services {
		if len(serviceNames) > 0 && !containsStr(serviceNames, svcName) {
			continue
		}
		effPort := svc.Port
		if ov, ok := portOverrides[svcName]; ok && ov > 0 {
			effPort = ov
		}
		if effPort > 0 {
			if err := m.verifyPortBeforeStart(ctx, snap, rp, svcName, effPort); err != nil {
				retErr = err
				return err
			}
		}
	}

	pcProj, ports, err := m.buildPCProjectWithOverrides(snap, rp, portOverrides)
	if err != nil {
		retErr = err
		return err
	}
	procsToRun := expandProcsToRun(serviceNames, rp.Project.Services)
	opts := (&app.ProjectOpts{}).
		WithProject(pcProj).
		WithProcessesToRun(procsToRun).
		WithIsTuiOn(false).
		WithOrderedShutdown(true).
		WithDotEnvDisabled(true).
		WithNoWatch(true).
		WithSlowRefRate(2 * time.Second)

	runner, err := app.NewProjectRunner(opts)
	if err != nil {
		retErr = err
		return err
	}

	ar := &activeRunner{
		projectID: projectID,
		runner:    runner,
		ports:     ports,
		done:      make(chan struct{}),
		requested: map[string]time.Time{},
	}
	for name := range rp.Project.Services {
		if len(serviceNames) == 0 || containsStr(serviceNames, name) {
			ar.requested[name] = time.Now()
		}
	}
	m.mu.Lock()
	delete(m.finished, projectID)
	m.runners[projectID] = ar
	m.mu.Unlock()

	go func() {
		defer close(ar.done)
		result := runner.Run()
		final := map[string]types.ProcessState{}
		if ps, err := runner.GetProcessesState(); err == nil && ps != nil {
			for _, state := range ps.States {
				if !state.IsRunning && (state.Status == types.ProcessStateCompleted || state.Status == types.ProcessStateError) {
					final[state.Name] = state
				}
			}
		}
		m.mu.Lock()
		if cur, ok := m.runners[projectID]; ok && cur == ar {
			if result != nil {
				for name := range ar.requested {
					if _, exists := final[name]; !exists {
						final[name] = types.ProcessState{Status: types.ProcessStateError}
					}
				}
			}
			if m.finished == nil {
				m.finished = make(map[string]map[string]types.ProcessState)
			}
			m.finished[projectID] = final
			delete(m.runners, projectID)
		}
		m.mu.Unlock()
		m.tel.Audit(context.WithoutCancel(ctx), "启动服务", "runner_exit", projectID, resultStr(result), nil)
	}()

	m.tel.Audit(ctx, "启动服务", "start", projectID, "ok", map[string]string{
		"services": strings.Join(serviceNames, ","),
	})
	return nil
}

func expandProcsToRun(serviceNames []string, services map[string]config.ServiceSpec) []string {
	if len(serviceNames) == 0 {
		return nil
	}
	out := make([]string, 0, len(serviceNames)*2)
	seen := map[string]bool{}
	add := func(n string) {
		if !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	for _, name := range serviceNames {
		if svc, ok := services[name]; ok && hasSetupCommands(svc.SetupCommand) {
			add(name + ":setup")
		}
		add(name)
	}
	return out
}

func (m *Manager) projectLock(projectID string) *sync.Mutex {
	entry, _ := m.projectLocks.LoadOrStore(projectID, &sync.Mutex{})
	return entry.(*sync.Mutex)
}

func (m *Manager) StopProject(ctx context.Context, projectID string, tok safety.ConfirmToken) error {
	ctx, span := m.tel.StartFlow(ctx, "停止服务")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "停止项目服务"); err != nil {
		retErr = err
		return err
	}
	lock := m.projectLock(projectID)
	lock.Lock()
	defer lock.Unlock()
	m.mu.Lock()
	ar, ok := m.runners[projectID]
	m.mu.Unlock()
	if !ok {
		return nil
	}
	if ar.stopping == nil {
		ar.stopping = make(chan struct{})
		go func() {
			defer close(ar.stopping)
			ar.stopErr = ar.runner.ShutDownProject()
			if ar.stopErr == nil {
				<-ar.done
			}
		}()
	}
	select {
	case <-ar.stopping:
		if ar.stopErr != nil {
			retErr = ar.stopErr
			ar.stopping = nil
			return retErr
		}
	case <-time.After(12 * time.Second):
		retErr = fmt.Errorf("停止超时，仍在等待进程退出")
		m.tel.Audit(ctx, "停止服务", "stop_project", projectID, "error", nil)
		return retErr
	case <-ctx.Done():
		retErr = ctx.Err()
		return retErr
	}
	m.mu.Lock()
	delete(m.finished, projectID)
	m.mu.Unlock()
	m.tel.Audit(ctx, "停止服务", "stop_project", projectID, "ok", nil)
	return nil
}

func (m *Manager) StopService(ctx context.Context, projectID, serviceName string, tok safety.ConfirmToken) error {
	ctx, span := m.tel.StartFlow(ctx, "停止服务")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "停止服务 "+serviceName); err != nil {
		retErr = err
		return err
	}
	lock := m.projectLock(projectID)
	lock.Lock()
	defer lock.Unlock()
	m.mu.Lock()
	ar, ok := m.runners[projectID]
	m.mu.Unlock()
	if !ok {
		return nil
	}
	retErr = ar.runner.StopProcess(serviceName)
	if retErr == nil {
		m.mu.Lock()
		delete(ar.requested, serviceName)
		m.mu.Unlock()
	}
	m.tel.Audit(ctx, "停止服务", "stop_service", projectID+"/"+serviceName, resultStr(retErr), nil)
	return retErr
}

func (m *Manager) RestartService(ctx context.Context, projectID, serviceName string, tok safety.ConfirmToken) error {
	ctx, span := m.tel.StartFlow(ctx, "启动服务")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "重启服务 "+serviceName); err != nil {
		retErr = err
		return err
	}
	lock := m.projectLock(projectID)
	lock.Lock()
	m.mu.Lock()
	ar, ok := m.runners[projectID]
	m.mu.Unlock()
	if !ok {
		lock.Unlock()
		return m.StartProject(ctx, projectID, []string{serviceName}, tok)
	}
	defer lock.Unlock()
	retErr = ar.runner.RestartProcess(serviceName)
	if retErr == nil {
		m.mu.Lock()
		ar.requested[serviceName] = time.Now()
		m.mu.Unlock()
	}
	return retErr
}

func (m *Manager) ServiceLogs(projectID, serviceName string, limit int) ([]string, error) {
	if limit <= 0 {
		limit = 200
	}
	m.mu.Lock()
	ar, ok := m.runners[projectID]
	m.mu.Unlock()
	if ok {
		if lines, err := ar.runner.GetProcessLog(serviceName, 0, limit); err == nil && len(lines) > 0 {
			return lines, nil
		}
	}
	logPath := filepath.Join(m.dataDir, "logs", "services", projectID, serviceName+".log")
	raw, err := os.ReadFile(logPath)
	if os.IsNotExist(err) {
		return []string{}, nil
	}
	if err != nil {
		return nil, err
	}
	lines := strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) > limit {
		lines = lines[len(lines)-limit:]
	}
	return lines, nil
}

func (m *Manager) StopUnregisteredProcess(ctx context.Context, id safety.ProcessIdentity, tok safety.ConfirmToken) error {
	ctx, span := m.tel.StartFlow(ctx, "停止服务")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	snap, _ := m.cfg.Snapshot()
	grace := snap.Workspace.GraceSeconds
	retErr = safety.StopVerifiedProcess(ctx, id, grace, tok)
	m.tel.Audit(ctx, "停止服务", "stop_unregistered", fmt.Sprintf("%s(%d)", id.Name, id.PID), resultStr(retErr), nil)
	return retErr
}

func (m *Manager) AdoptUnregisteredService(ctx context.Context, projectName, localPath, serviceName, cmdStr string, port int, tok safety.ConfirmToken) (config.ProjectFile, error) {
	ctx, span := m.tel.StartFlow(ctx, "导入项目")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "收编未登记服务"); err != nil {
		retErr = err
		return config.ProjectFile{}, err
	}
	cleanDir := strings.TrimSpace(localPath)
	if cleanDir == "" || cleanDir == "." {
		retErr = safety.NewInvalidError("无法确定未登记进程的工作目录，请在项目舰队中指定目录导入")
		return config.ProjectFile{}, retErr
	}
	absDir, absErr := filepath.Abs(cleanDir)
	if absErr != nil {
		retErr = safety.NewInvalidError(absErr.Error())
		return config.ProjectFile{}, retErr
	}
	if st, sErr := os.Stat(absDir); sErr != nil || !st.IsDir() {
		retErr = safety.NewInvalidError("收编目标目录不存在: " + absDir)
		return config.ProjectFile{}, retErr
	}
	localPath = absDir
	serviceName = sanitizeServiceSlug(serviceName)
	gitSt, _ := safety.InspectGitRepo(ctx, localPath)
	projID := config.ProjectIDFor(gitSt.RemoteURL, localPath)
	snap, _ := m.cfg.Snapshot()
	pf := config.ProjectFile{
		Schema:    1,
		ID:        projID,
		Name:      projectName,
		RemoteURL: gitSt.RemoteURL,
		LocalPath: localPath,
		Services:  map[string]config.ServiceSpec{},
	}
	if existing, ok := snap.Projects[projID]; ok {
		pf = existing.Project
		pf.Schema = 1
		if pf.Services == nil {
			pf.Services = map[string]config.ServiceSpec{}
		}
	}
	if pf.Name == "" {
		pf.Name = filepath.Base(localPath)
	}
	if serviceName == "" {
		serviceName = "dev"
	}
	pf.Services[serviceName] = config.ServiceSpec{
		Command: cmdStr,
		Port:    port,
	}
	raw, err := marshalProjectTOML(pf)
	if err != nil {
		retErr = err
		return config.ProjectFile{}, err
	}
	saved, _, err := m.cfg.ImportProject(ctx, config.LayerManaged, raw, tok)
	retErr = err
	return saved, err
}

func (m *Manager) AdoptAndRestartUnregistered(ctx context.Context, id safety.ProcessIdentity, projectName, localPath, serviceName, cmdStr string, port int, tok safety.ConfirmToken) (RuntimeSnapshot, error) {
	ctx, span := m.tel.StartFlow(ctx, "停止并接管未登记进程")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "停止并接管未登记进程"); err != nil {
		retErr = err
		return RuntimeSnapshot{}, err
	}
	if err := safety.VerifyProcessIdentity(ctx, id); err != nil {
		retErr = err
		return RuntimeSnapshot{}, err
	}
	if strings.TrimSpace(cmdStr) == "" {
		retErr = safety.NewInvalidError("接管服务必须提供启动命令")
		return RuntimeSnapshot{}, retErr
	}

	svcSlug := sanitizeServiceSlug(serviceName)
	pf, err := m.AdoptUnregisteredService(ctx, projectName, localPath, svcSlug, cmdStr, port, tok)
	if err != nil {
		retErr = err
		return RuntimeSnapshot{}, err
	}

	snap, _ := m.cfg.Snapshot()
	rp := snap.Projects[pf.ID]
	svc := pf.Services[svcSlug]
	wd := resolveWorkingDir(pf.LocalPath, svc.WorkingSubdir)
	if scope := approvalScopeFor(rp, svc); scope != "" {
		if _, err := safety.ApproveCommand(m.dataDir, scope, pf.ID, svcSlug, approvalCommandFor(svc), wd, tok); err != nil {
			retErr = err
			return RuntimeSnapshot{}, err
		}
	}

	grace := 5
	if snap != nil && snap.Workspace.GraceSeconds > 0 {
		grace = snap.Workspace.GraceSeconds
	}
	if err := safety.StopVerifiedProcess(ctx, id, grace, tok); err != nil {
		retErr = err
		return RuntimeSnapshot{}, err
	}

	if port > 0 {
		deadline := time.Now().Add(2500 * time.Millisecond)
		for !m.probePortFree(port) {
			if time.Now().After(deadline) {
				retErr = safety.NewBlockedError("port_busy", fmt.Sprintf("原进程停止后端口 :%d 在 2.5 秒内未释放", port))
				return RuntimeSnapshot{}, retErr
			}
			select {
			case <-ctx.Done():
				retErr = ctx.Err()
				return RuntimeSnapshot{}, retErr
			case <-time.After(50 * time.Millisecond):
			}
		}
	}

	startTok := tok
	startTok.CommandApproved = true
	if err := m.StartProject(ctx, pf.ID, []string{svcSlug}, startTok); err != nil {
		retErr = err
		return RuntimeSnapshot{}, err
	}
	m.tel.Audit(ctx, "停止并接管未登记进程", "adopt_and_restart", pf.ID+"/"+svcSlug, "ok", map[string]string{
		"old_pid": strconv.Itoa(int(id.PID)),
	})
	return m.RuntimeOverview(ctx)
}

func (m *Manager) RuntimeOverview(ctx context.Context) (RuntimeSnapshot, error) {
	ctx, span := m.tel.StartFlowIfActive(ctx, "查询端口")
	var retErr error
	defer func() {
		if span != nil && span.IsRecording() {
			telemetry.EndSpan(span, retErr)
		} else if retErr != nil && m.tel != nil {
			_, errSpan := m.tel.StartFlow(context.Background(), "查询端口")
			telemetry.EndSpan(errSpan, retErr)
		}
	}()

	snap, _ := m.cfg.Snapshot()
	now := time.Now().UTC()
	managedViews, managedPIDs, runningCount := m.serviceStates(ctx, snap, now, true)

	unreg, portOwners, scanErr := m.scanSystemPortsAndDevProcs(ctx, snap, managedPIDs)
	if scanErr != nil {
		retErr = scanErr
		return RuntimeSnapshot{}, scanErr
	}
	unmatchedSig := unmatchedDockerForwarderSig(portOwners, m.peekCachedContainers())
	containers := m.fetchDockerContainersWithSig(ctx, unmatchedSig)
	m.mu.Lock()
	pm := m.projMgr
	m.mu.Unlock()
	mergeDockerPortsIntoOwnersWithIndex(snap, pm, containers, portOwners)
	promoteContractListeningPorts(snap, portOwners)
	for _, service := range managedViews {
		if service.Port <= 0 {
			continue
		}
		found := false
		for _, owner := range portOwners[service.Port] {
			if owner.ProjectID == service.ProjectID && owner.ServiceName == service.Name {
				found = true
				break
			}
		}
		if !found {
			root := snap.Projects[service.ProjectID].Project.LocalPath
			portOwners[service.Port] = append(portOwners[service.Port], PortSlot{Port: service.Port, Kind: "reserved", OwnerLabel: service.ProjectName + "/" + service.Name, ProjectID: service.ProjectID, ServiceName: service.Name, GroupKey: "project:" + service.ProjectID, GroupLabel: root})
		}
	}
	appendGateReservedPorts(snap, portOwners)
	gateViolations := m.collectLiveGateViolations(snap, managedViews, unreg, containers, portOwners)
	listeners := []PortSlot{}
	for _, owners := range portOwners {
		for index, owner := range owners {
			for other, candidate := range owners {
				if index != other && listenerAddressesOverlap(owner, candidate) {
					owner.Kind = "conflict"
					break
				}
			}
			listeners = append(listeners, owner)
		}
	}
	sort.Slice(listeners, func(i, j int) bool {
		a, b := listeners[i], listeners[j]
		if a.Port != b.Port {
			return a.Port < b.Port
		}
		return a.PID < b.PID
	})

	bandViews := make([]PortBandOccupancy, 0, len(snap.PortBands))
	var conflicts []int
	seenConflict := map[int]bool{}
	for port, owners := range portOwners {
		if hasPortOverlap(owners) {
			seenConflict[port] = true
			conflicts = append(conflicts, port)
		}
	}

	for _, band := range snap.PortBands {
		occ := PortBandOccupancy{Band: band, Slots: []PortSlot{}}
		for port, owners := range portOwners {
			if port < band.Start || port > band.End {
				continue
			}
			kind := owners[0].Kind
			label := owners[0].OwnerLabel
			if seenConflict[port] {
				kind = "conflict"
			}
			slot := owners[0]
			if kind != "conflict" && slot.Kind == "reserved" {
				for _, owner := range owners {
					if owner.Kind != "reserved" {
						slot = owner
						kind = owner.Kind
						label = owner.OwnerLabel
						break
					}
				}
			}
			slot.BandID = band.ID
			slot.Kind = kind
			slot.OwnerLabel = label
			occ.Slots = append(occ.Slots, slot)
		}
		sort.Slice(occ.Slots, func(i, j int) bool { return occ.Slots[i].Port < occ.Slots[j].Port })
		bandViews = append(bandViews, occ)
	}
	if snap != nil && len(snap.Processes.IgnoredPatterns) > 0 {
		filtered := unreg[:0]
		for _, item := range unreg {
			if !MatchesIgnoredPattern(item, snap.Processes.IgnoredPatterns) {
				filtered = append(filtered, item)
			}
		}
		unreg = filtered
	}
	var allFixedPorts []int
	if snap != nil {
		for _, rp := range snap.Projects {
			if rp.Project.Archived {
				continue
			}
			allFixedPorts = append(allFixedPorts, rp.Project.AllowedFixedPorts()...)
		}
	}
	portDiags := DiagnosePorts(ctx, listeners, allFixedPorts)
	sort.Ints(conflicts)
	activeApps := m.buildActiveAppUnits(snap, managedViews, unreg, listeners, gateViolations)

	return RuntimeSnapshot{
		ActiveApps:      activeApps,
		ManagedServices: managedViews,
		Unregistered:    unreg,
		PortBands:       bandViews,
		ConflictPorts:   conflicts,
		GateViolations:  gateViolations,
		PortDiagnostics: portDiags,
		RunningCount:    runningCount,
		PortListeners:   listeners,
		SampledAt:       now.Format(time.RFC3339),
	}, nil
}

// ManagedRunningKey 是受管服务运行态的轻量指纹：只读 process-compose 内存状态，不扫描系统进程/端口。
// 守护进程用它发现启动成功、停止、崩溃等迁移并推送视图失效；前端不需要轮询。
func (m *Manager) ManagedRunningKey() string {
	m.mu.Lock()
	runners := make(map[string]*activeRunner, len(m.runners))
	for id, ar := range m.runners {
		runners[id] = ar
	}
	m.mu.Unlock()
	var keys []string
	for projectID, ar := range runners {
		if ar == nil || ar.runner == nil {
			continue
		}
		ps, err := ar.runner.GetProcessesState()
		if err != nil || ps == nil {
			continue
		}
		for _, st := range ps.States {
			if st.IsRunning && st.Pid > 0 {
				keys = append(keys, fmt.Sprintf("%s/%s/%d", projectID, st.Name, st.Pid))
			}
		}
	}
	sort.Strings(keys)
	return strings.Join(keys, ";")
}

func (m *Manager) ServiceStates(ctx context.Context) []ManagedServiceView {
	snap, _ := m.cfg.Snapshot()
	views, _, _ := m.serviceStates(ctx, snap, time.Now().UTC(), false)
	return views
}

// FastListeningPorts 仅读取内核 TCP LISTEN 表（无子进程、无跨进程内存读取），用于亚秒级感知端口开闭。
func (m *Manager) FastListeningPorts(ctx context.Context) ([]PortPulse, uint64, error) {
	conns, err := m.scanConns(ctx)
	if err != nil {
		return nil, 0, err
	}
	byPort := map[int]*PortPulse{}
	for _, c := range conns {
		if c.Status != "LISTEN" || c.Laddr.Port == 0 {
			continue
		}
		pt := int(c.Laddr.Port)
		entry, ok := byPort[pt]
		if !ok {
			entry = &PortPulse{Port: pt, PID: c.Pid}
			byPort[pt] = entry
		} else if entry.PID == 0 && c.Pid > 0 {
			entry.PID = c.Pid
		}
		if c.Laddr.IP != "" && !containsStr(entry.Addresses, c.Laddr.IP) {
			entry.Addresses = append(entry.Addresses, c.Laddr.IP)
		}
	}
	rawPulses := make([]*PortPulse, 0, len(byPort))
	for _, p := range byPort {
		sort.Strings(p.Addresses)
		rawPulses = append(rawPulses, p)
	}
	sort.Slice(rawPulses, func(i, j int) bool { return rawPulses[i].Port < rawPulses[j].Port })

	h := fnv.New64a()
	fullHash := fnv.New64a()
	for _, p := range rawPulses {
		_, _ = fmt.Fprintf(h, "%d:%d;", p.Port, p.PID)
		_, _ = fmt.Fprintf(fullHash, "%d:%d[%s];", p.Port, p.PID, strings.Join(p.Addresses, ","))
	}
	sig := h.Sum64()
	fullSig := fullHash.Sum64()

	m.fastPortMu.Lock()
	if m.fastPortSig == fullSig && !m.fastPortAt.IsZero() && time.Since(m.fastPortAt) < 10*time.Second {
		cached := make([]PortPulse, len(m.fastPortPulses))
		copy(cached, m.fastPortPulses)
		m.fastPortMu.Unlock()
		return cached, sig, nil
	}
	m.fastPortMu.Unlock()

	snap, _ := m.cfg.Snapshot()
	pulses := make([]PortPulse, 0, len(rawPulses))
	for _, p := range rawPulses {
		m.enrichPulseAttribution(ctx, snap, p)
		pulses = append(pulses, *p)
	}

	m.fastPortMu.Lock()
	m.fastPortSig = fullSig
	m.fastPortAt = time.Now()
	m.fastPortPulses = append([]PortPulse(nil), pulses...)
	m.fastPortMu.Unlock()

	return pulses, sig, nil
}

func (m *Manager) serviceStates(ctx context.Context, snap *config.Snapshot, now time.Time, sampleMetrics bool) ([]ManagedServiceView, map[int32]ManagedServiceView, int) {
	m.mu.Lock()
	runnerCopy := make(map[string]*activeRunner, len(m.runners))
	for k, v := range m.runners {
		runnerCopy[k] = v
	}
	m.mu.Unlock()

	managedPIDs := map[int32]ManagedServiceView{}
	var managedViews []ManagedServiceView
	runningCount := 0

	projectIDs := make([]string, 0, len(snap.Projects))
	for id := range snap.Projects {
		projectIDs = append(projectIDs, id)
	}
	sort.Strings(projectIDs)

	for _, projID := range projectIDs {
		rp := snap.Projects[projID]
		ar := runnerCopy[projID]
		m.mu.Lock()
		stateByName := m.finished[projID]
		requested := map[string]time.Time{}
		if ar != nil {
			for name, at := range ar.requested {
				requested[name] = at
			}
		}
		m.mu.Unlock()
		if ar != nil || stateByName == nil {
			stateByName = map[string]types.ProcessState{}
		}
		if ar != nil {
			if ps, err := ar.runner.GetProcessesState(); err == nil && ps != nil {
				for _, st := range ps.States {
					stateByName[st.Name] = st
				}
			}
		}
		svcNames := make([]string, 0, len(rp.Project.Services))
		for n := range rp.Project.Services {
			svcNames = append(svcNames, n)
		}
		sort.Strings(svcNames)

		for _, svcName := range svcNames {
			svc := rp.Project.Services[svcName]
			wd := resolveWorkingDir(rp.Project.LocalPath, svc.WorkingSubdir)
			scope := approvalScopeFor(rp, svc)
			approved := true
			hash := ""
			if scope != "" {
				approved, hash, _ = safety.IsCommandApproved(m.dataDir, scope, projID, svcName, approvalCommandFor(svc), wd)
			}
			port := svc.Port
			if ar != nil && ar.ports[svcName] > 0 {
				port = ar.ports[svcName]
			}
			view := ManagedServiceView{
				ProjectID:        projID,
				ProjectName:      rp.Project.Name,
				Name:             svcName,
				Command:          svc.Command,
				WorkingDir:       wd,
				Port:             port,
				Status:           "Stopped",
				Health:           "-",
				ReadinessCheck:   svc.ReadyHTTP != "" || (svc.ReadyTCP && port > 0),
				DependsOn:        svc.DependsOn,
				ApprovalRequired: !approved,
				ApprovalScope:    scope,
				ApprovalHash:     hash,
			}
			if st, ok := stateByName[svcName]; ok {
				view.Status = types.DisplayProcessStatus(st)
				view.Health = st.Health
				view.PID = st.Pid
				view.Restarts = st.Restarts
				view.ExitCode = st.ExitCode
				view.Running = st.IsRunning && st.Pid > 0
				if view.Running {
					runningCount++
					if sampleMetrics {
						if id, err := safety.CaptureProcessIdentity(ctx, int32(st.Pid)); err == nil {
							view.Identity = id
						}
						memMB := float64(st.Mem) / (1024.0 * 1024.0)
						m.recordSpark(projID, svcName, now, st.CPU, memMB)
					}
					managedPIDs[int32(st.Pid)] = view
				}
			}
			if at, pending := requested[svcName]; pending {
				if view.Status == "Stopped" {
					view.Status = types.ProcessStateLaunching
				}
				if now.Sub(at) >= 25*time.Second {
					if view.ReadinessCheck && view.PID > 0 && view.Health != types.ProcessHealthReady {
						view.ActionIssue = "等待就绪超时"
					} else if view.Status == types.ProcessStateLaunching || view.Status == types.ProcessStatePending {
						view.ActionIssue = "等待进程启动超时"
					}
				}
			}
			view.Sparkline = m.getSpark(projID, svcName)
			managedViews = append(managedViews, view)
		}
	}

	return managedViews, managedPIDs, runningCount
}

func (m *Manager) scanSystemPortsAndDevProcs(ctx context.Context, snap *config.Snapshot, managed map[int32]ManagedServiceView) ([]UnregisteredService, map[int][]PortSlot, error) {
	selfChain := m.selfPIDs
	if len(selfChain) == 0 {
		selfChain = ancestorPIDs()
	}
	devSet := map[string]bool{}
	for _, n := range snap.Processes.DevNames {
		devSet[strings.ToLower(n)] = true
	}
	protSet := map[string]bool{}
	for _, n := range snap.Processes.ProtectedNames {
		protSet[strings.ToLower(n)] = true
	}
	for _, sw := range snap.Software {
		for _, n := range sw.Names {
			protSet[strings.TrimSuffix(strings.ToLower(n), ".exe")] = true
		}
	}

	conns, err := m.scanConns(ctx)
	if err != nil {
		return nil, nil, err
	}
	pidPorts := map[int32][]int{}
	addresses := map[int32]map[int][]string{}
	for _, c := range conns {
		if c.Status != "LISTEN" || c.Laddr.Port == 0 {
			continue
		}
		if addresses[c.Pid] == nil {
			addresses[c.Pid] = map[int][]string{}
		}
		port := int(c.Laddr.Port)
		if len(addresses[c.Pid][port]) == 0 {
			pidPorts[c.Pid] = append(pidPorts[c.Pid], port)
		}
		if !containsStr(addresses[c.Pid][port], c.Laddr.IP) {
			addresses[c.Pid][port] = append(addresses[c.Pid][port], c.Laddr.IP)
		}
	}
	portOwners := map[int][]PortSlot{}
	add := func(slot PortSlot, pid int32) {
		slot.Addresses = addresses[pid][slot.Port]
		if len(slot.Addresses) > 0 {
			slot.ListenerPIDs = []int32{pid}
		}
		if slot.ProjectID != "" {
			if project, ok := snap.Projects[slot.ProjectID]; ok {
				slot.GroupKey = "project:" + slot.ProjectID
				slot.GroupLabel = project.Project.LocalPath
			}
		}
		portOwners[slot.Port] = append(portOwners[slot.Port], slot)
	}
	addExternal := func(pid int32, ports []int, name, exe string) {
		label := nonEmptyName(name, "归属不明")
		key := "unknown"
		if exe != "" {
			key = "app:" + normalizePathCase(exe)
		} else if name != "" {
			key = "app:" + strings.ToLower(name)
		}
		for _, port := range ports {
			add(PortSlot{Port: port, Kind: "external", OwnerLabel: label, GroupKey: key, GroupLabel: label, PID: pid}, pid)
		}
	}
	for pid, mv := range managed {
		for _, port := range pidPorts[pid] {
			add(PortSlot{Port: port, Kind: "managed", OwnerLabel: mv.ProjectName + "/" + mv.Name, ProjectID: mv.ProjectID, ServiceName: mv.Name, PID: pid}, pid)
		}
	}

	var unreg []UnregisteredService
	alivePIDs := map[int32]bool{}
	folders := map[string]string{}
	for pid, ports := range pidPorts {
		alivePIDs[pid] = true
		if _, isManaged := managed[pid]; isManaged {
			continue
		}
		if pid <= 4 || selfChain[pid] {
			addExternal(pid, ports, "", "")
			continue
		}
		proc, err := process.NewProcessWithContext(ctx, pid)
		if err != nil {
			addExternal(pid, ports, "", "")
			continue
		}
		ct, _ := proc.CreateTimeWithContext(ctx)

		m.mu.Lock()
		meta, hasMeta := m.procMeta[pid]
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
			m.procMeta[pid] = meta
			m.mu.Unlock()
		}

		name, exe, cwd := meta.name, meta.exe, meta.cwd
		baseName := strings.TrimSuffix(strings.ToLower(name), ".exe")
		cmdline := meta.cmdline
		projID, projName, projRoot, _ := m.resolveProjectByPath(snap, cwd, exe, cmdline)
		if protSet[baseName] || isBundledNonDevApp(exe) || mcpRegex.MatchString(cmdline) || !devSet[baseName] && projID == "" {
			addExternal(pid, ports, name, exe)
			continue
		}
		// Only a live, matching ancestor is proof that a listener belongs to a supervised service.
		if owner, ok := supervisedAncestor(ctx, proc, ct, managed); ok {
			for _, port := range ports {
				add(PortSlot{Port: port, Kind: "managed", OwnerLabel: owner.ProjectName + "/" + owner.Name, ProjectID: owner.ProjectID, ServiceName: owner.Name, PID: int32(owner.PID)}, pid)
			}
			continue
		}
		sort.Ints(ports)
		var memMB float64
		if mi, err := proc.MemoryInfoWithContext(ctx); err == nil && mi != nil {
			memMB = float64(mi.RSS) / (1024.0 * 1024.0)
		}
		cpuPct, _ := proc.CPUPercentWithContext(ctx)
		short := summarizeCmdline(cmdline, name)
		u := UnregisteredService{
			Identity: safety.ProcessIdentity{
				PID:        pid,
				CreateTime: ct,
				Exe:        exe,
				Name:       name,
			},
			ShortLabel:   short,
			Cmdline:      cmdline,
			Cwd:          cwd,
			Ports:        ports,
			ProjectID:    projID,
			ProjectName:  projName,
			ProjectDir:   projRoot,
			WorkloadKind: "listener",
			CPUPercent:   cpuPct,
			MemMB:        memMB,
		}
		unreg = append(unreg, u)
		for _, pt := range ports {
			owner := short
			if projName != "" {
				owner = projName + " · " + short
			}
			key := "unknown"
			label := "归属不明"
			folder := projRoot
			if folder == "" {
				var known bool
				folder, known = folders[cwd]
				if !known {
					folder = developmentFolder(snap, cwd)
					folders[cwd] = folder
				}
			}
			if projID != "" {
				key, label = "project:"+projID, folder
				if label == "" {
					label = projName
				}
			} else if folder != "" {
				key, label = "project-folder:"+normalizePathCase(folder), folder
			} else if exe != "" {
				key, label = "app:"+normalizePathCase(exe), nonEmptyName(name, filepath.Base(exe))
			}
			add(PortSlot{Port: pt, Kind: "unregistered", OwnerLabel: owner, ProjectID: projID, PID: pid, GroupKey: key, GroupLabel: label}, pid)
		}
	}
	portlessWorkloads := m.scanPortlessProjectWorkloads(ctx, snap, managed, pidPorts, devSet, protSet, selfChain)
	unreg = append(unreg, portlessWorkloads...)
	sort.Slice(unreg, func(i, j int) bool {
		if len(unreg[i].Ports) > 0 && len(unreg[j].Ports) > 0 {
			return unreg[i].Ports[0] < unreg[j].Ports[0]
		}
		return unreg[i].Identity.PID < unreg[j].Identity.PID
	})
	m.mu.Lock()
	for pid := range m.procMeta {
		if !alivePIDs[pid] {
			delete(m.procMeta, pid)
		}
	}
	m.mu.Unlock()
	return unreg, collapsePortListeners(portOwners), nil
}

func (m *Manager) buildPCProject(snap *config.Snapshot, rp config.ResolvedProject) (*types.Project, map[string]int, error) {
	return m.buildPCProjectWithOverrides(snap, rp, nil)
}

func (m *Manager) buildPCProjectWithOverrides(snap *config.Snapshot, rp config.ResolvedProject, portOverrides map[string]int) (*types.Project, map[string]int, error) {
	shellConf := defaultShell()
	procs := make(types.Processes, len(rp.Project.Services))
	allocatedPorts := map[string]int{}
	logRoot := filepath.Join(m.dataDir, "logs", "services", rp.Project.ID)
	_ = os.MkdirAll(logRoot, 0o700)

	for svcName, svc := range rp.Project.Services {
		wd := resolveWorkingDir(rp.Project.LocalPath, svc.WorkingSubdir)
		port := svc.Port
		overridden := false
		if ov, ok := portOverrides[svcName]; ok && ov > 0 {
			port = ov
			overridden = true
		} else if port == 0 && svc.PortBand != "" {
			alloc, err := m.allocatePort(snap.PortBands, rp.Project.ID, svcName, svc.PortBand)
			if err != nil {
				return nil, nil, err
			}
			port = alloc
		}
		if port > 0 {
			allocatedPorts[svcName] = port
		}
		var envSlice types.Environment
		envKey := svc.PortEnv
		if envKey == "" {
			envKey = "PORT"
		}
		if port > 0 && !overridden {
			envSlice = append(envSlice, fmt.Sprintf("%s=%d", envKey, port))
		}
		for k, v := range svc.Env {
			if overridden && k == envKey {
				continue
			}
			envSlice = append(envSlice, fmt.Sprintf("%s=%s", k, v))
		}
		if port > 0 && overridden {
			envSlice = append(envSlice, fmt.Sprintf("%s=%d", envKey, port))
		}
		for envKey, secretName := range svc.SecretRefs {
			if m.secrets == nil {
				return nil, nil, safety.NewBlockedError("secret_unavailable", "未启用系统钥匙串解析器，无法读取密钥 "+secretName)
			}
			val, err := m.secrets(secretName)
			if err != nil {
				return nil, nil, safety.NewBlockedError("secret_missing", fmt.Sprintf("系统钥匙串中缺少密钥 %s: %v", secretName, err))
			}
			envSlice = append(envSlice, fmt.Sprintf("%s=%s", envKey, val))
		}

		shutdownTimeout := svc.ShutdownTimeout
		if shutdownTimeout <= 0 {
			shutdownTimeout = snap.Workspace.GraceSeconds
		}

		deps := types.DependsOnConfig{}
		for _, dep := range svc.DependsOn {
			deps[dep] = types.ProcessDependency{Condition: types.ProcessConditionStarted}
		}
		if setupCmds := nonEmptySetupCommands(svc.SetupCommand); len(setupCmds) > 0 {
			setupName := svcName + ":setup"
			setupCmd := joinSetupCommands(setupCmds)
			setupPC := types.ProcessConfig{
				Name:                    setupName,
				ReplicaName:             setupName,
				Replicas:                1,
				Namespace:               types.Namespaces{types.DefaultNamespace},
				Command:                 setupCmd,
				WorkingDir:              wd,
				Environment:             append(types.Environment(nil), envSlice...),
				LaunchTimeout:           types.DefaultLaunchTimeout,
				DisableDotEnv:           true,
				DisableCommandRendering: true,
				NoActivate:              svc.NoActivate,
				LogLocation:             filepath.Join(logRoot, svcName+".setup.log"),
				RestartPolicy: types.RestartPolicyConfig{
					Restart: types.RestartPolicyNo,
				},
				ShutDownParams: types.ShutDownParams{
					ShutDownTimeout: shutdownTimeout,
					Signal:          int(syscall.SIGTERM),
				},
			}
			setupPC.AssignProcessExecutableAndArgs(shellConf, "")
			if runtime.GOOS == "windows" {
				setupPC.Executable = "powershell.exe"
				setupPC.Args = []string{"-NoProfile", "-NonInteractive", "-Command", setupCmd}
			}
			procs[setupName] = setupPC
			deps[setupName] = types.ProcessDependency{Condition: types.ProcessConditionCompletedSuccessfully}
		}

		restartPol := types.RestartPolicyNo
		if svc.AutoRestart {
			restartPol = types.RestartPolicyOnFailure
		}
		var readyProbe *health.Probe
		if svc.ReadyHTTP != "" {
			if parsed, err := url.Parse(svc.ReadyHTTP); err == nil {
				numPort, _ := strconv.Atoi(parsed.Port())
				// process-compose 的默认值逻辑以字符串 Port 为准；只填 NumPort 会被清零。
				probePort := ""
				if numPort > 0 {
					probePort = strconv.Itoa(numPort)
				}
				path := parsed.RequestURI()
				if path == "" {
					path = "/"
				}
				readyProbe = &health.Probe{
					HttpGet: &health.HttpProbe{
						Scheme:     parsed.Scheme,
						Host:       parsed.Hostname(),
						Port:       probePort,
						NumPort:    numPort,
						Path:       path,
						StatusCode: 200,
					},
					InitialDelay:     1,
					PeriodSeconds:    2,
					TimeoutSeconds:   2,
					SuccessThreshold: 1,
					FailureThreshold: 3,
				}
			}
		} else if svc.ReadyTCP && port > 0 {
			readyProbe = &health.Probe{
				Tcp: &health.TcpProbe{
					Host: "127.0.0.1",
					Port: port,
				},
				InitialDelay:     1,
				PeriodSeconds:    2,
				TimeoutSeconds:   2,
				SuccessThreshold: 1,
				FailureThreshold: 3,
			}
		}

		pc := types.ProcessConfig{
			Name:                    svcName,
			ReplicaName:             svcName,
			Replicas:                1,
			Namespace:               types.Namespaces{types.DefaultNamespace},
			Command:                 svc.Command,
			WorkingDir:              wd,
			Environment:             envSlice,
			DependsOn:               deps,
			ReadinessProbe:          readyProbe,
			LaunchTimeout:           types.DefaultLaunchTimeout,
			DisableDotEnv:           true,
			DisableCommandRendering: true,
			NoActivate:              svc.NoActivate,
			LogLocation:             filepath.Join(logRoot, svcName+".log"),
			RestartPolicy: types.RestartPolicyConfig{
				Restart:        restartPol,
				BackoffSeconds: 2,
				MaxRestarts:    3,
			},
			ShutDownParams: types.ShutDownParams{
				ShutDownCommand: svc.ShutdownCommand,
				ShutDownTimeout: shutdownTimeout,
				Signal:          int(syscall.SIGTERM),
			},
		}
		pc.AssignProcessExecutableAndArgs(shellConf, "")
		if runtime.GOOS == "windows" {
			pc.Executable = "powershell.exe"
			pc.Args = []string{"-NoProfile", "-NonInteractive", "-Command", svc.Command}
		}
		procs[svcName] = pc
	}

	return &types.Project{
		Version:             "0.5",
		Name:                rp.Project.Name,
		Processes:           procs,
		ShellConfig:         shellConf,
		LogLength:           1000,
		IsTuiDisabled:       true,
		IsOrderedShutdown:   true,
		DisableEnvExpansion: true,
	}, allocatedPorts, nil
}

func (m *Manager) allocatePort(bands []config.PortBand, projID, svcName, bandID string) (int, error) {
	m.portAllocMu.Lock()
	defer m.portAllocMu.Unlock()
	path := filepath.Join(m.dataDir, "state", "ports.json")
	var pf PortAllocFile
	_ = safety.ReadJSON(path, &pf)
	if pf.Allocations == nil {
		pf.Allocations = map[string]int{}
	}
	key := projID + ":" + svcName
	if existing := pf.Allocations[key]; existing > 0 {
		if m.probePortFree(existing) {
			return existing, nil
		}
		return 0, safety.NewBlockedError("port_occupied",
			fmt.Sprintf("服务 %s/%s 的历史分配端口 :%d 当前已被占用，门禁禁止自动递增改用新端口；请先执行 berth status 或 berth gate check 核实占用者", projID, svcName, existing))
	}
	var target *config.PortBand
	for i := range bands {
		if bands[i].ID == bandID {
			target = &bands[i]
			break
		}
	}
	if target == nil {
		return 0, safety.NewInvalidError("未找到端口段策略: " + bandID)
	}
	used := map[int]bool{}
	for _, p := range pf.Allocations {
		used[p] = true
	}
	for port := target.Start; port <= target.End; port++ {
		if used[port] || !m.probePortFree(port) {
			continue
		}
		pf.Allocations[key] = port
		_ = safety.WriteJSONAtomic(path, &pf)
		return port, nil
	}
	return 0, fmt.Errorf("端口段 %s (%d-%d) 已无可用空闲端口", bandID, target.Start, target.End)
}

func defaultShell() *command.ShellConfig {
	if runtime.GOOS == "windows" {
		return &command.ShellConfig{
			ShellCommand:  "powershell.exe",
			ShellArgument: "-Command",
		}
	}
	return &command.ShellConfig{
		ShellCommand:  "/bin/sh",
		ShellArgument: "-c",
	}
}

func approvalScopeFor(rp config.ResolvedProject, svc config.ServiceSpec) string {
	if rp.FromSync {
		return "sync"
	}
	if svc.Autostart {
		return "autostart"
	}
	if svc.AutoRestart {
		return "autorestart"
	}
	if hasSetupCommands(svc.SetupCommand) {
		return "setup"
	}
	return ""
}

func nonEmptySetupCommands(cmds []string) []string {
	var out []string
	for _, c := range cmds {
		if trimmed := strings.TrimSpace(c); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func hasSetupCommands(cmds []string) bool {
	return len(nonEmptySetupCommands(cmds)) > 0
}

func approvalCommandFor(svc config.ServiceSpec) string {
	setup := nonEmptySetupCommands(svc.SetupCommand)
	if len(setup) == 0 {
		return svc.Command
	}
	return svc.Command + "\nsetup:" + strings.Join(setup, " && ")
}

func joinSetupCommands(cmds []string) string {
	if len(cmds) == 1 {
		return cmds[0]
	}
	if runtime.GOOS == "windows" {
		return strings.Join(cmds, "; if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }; ")
	}
	return strings.Join(cmds, " && ")
}

func resolveWorkingDir(base, sub string) string {
	if sub == "" {
		return base
	}
	if filepath.IsAbs(sub) {
		return sub
	}
	return filepath.Join(base, sub)
}

// SetHistoryStore points service metrics at the engine-wide RingStore.
func (m *Manager) SetHistoryStore(store *monitor.RingStore) {
	m.mu.Lock()
	m.history = store
	m.mu.Unlock()
}

func (m *Manager) historyStore() *monitor.RingStore {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.history
}

func (m *Manager) recordSpark(projectID, service string, at time.Time, cpu, memMB float64) {
	m.historyStore().Record(monitor.ServiceHistoryKey(projectID, service), monitor.ServiceMetricSpec, at, cpu, memMB)
}

// getSpark projects the RingStore points onto the embedded sparkline.
func (m *Manager) getSpark(projectID, service string) []MetricSample {
	points := m.historyStore().Recent(monitor.ServiceHistoryKey(projectID, service), monitor.RecentHistoryPoints)
	out := make([]MetricSample, 0, len(points))
	for _, p := range points {
		out = append(out, MetricSample{Timestamp: p.TS, CPU: p.Value(monitor.ServiceCPUPct), MemMB: p.Value(monitor.ServiceMemMB)})
	}
	return out
}

func ancestorPIDs() map[int32]bool {
	out := map[int32]bool{}
	cur := int32(os.Getpid())
	for i := 0; i < 16 && cur > 0; i++ {
		out[cur] = true
		p, err := process.NewProcess(cur)
		if err != nil {
			break
		}
		ppid, err := p.Ppid()
		if err != nil || ppid <= 0 || out[ppid] {
			break
		}
		cur = ppid
	}
	return out
}

func isBundledNonDevApp(exe string) bool {
	if exe == "" {
		return false
	}
	low := strings.ToLower(filepath.Clean(exe))
	if runtime.GOOS == "windows" {
		if strings.Contains(low, `\windows\`) {
			return true
		}
		inPF := strings.Contains(low, `\program files\`) || strings.Contains(low, `\program files (x86)\`)
		if inPF && !strings.Contains(low, `\nodejs\`) && !strings.Contains(low, `\python`) && !strings.Contains(low, `\go\`) {
			return true
		}
		return false
	}
	return strings.Contains(low, ".app/") || strings.HasPrefix(low, "/system/")
}

func nonEmptyName(name, fallback string) string {
	if strings.TrimSpace(name) != "" {
		return name
	}
	return fallback
}

var svcSlugRe = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)

func sanitizeServiceSlug(raw string) string {
	s := strings.Trim(svcSlugRe.ReplaceAllString(strings.ToLower(strings.TrimSpace(raw)), "-"), "-")
	if s == "" {
		return "dev"
	}
	if len(s) > 32 {
		return strings.Trim(s[:32], "-")
	}
	return s
}

func matchProjectByPath(snap *config.Snapshot, cwd string) (string, string) {
	if cwd == "" {
		return "", ""
	}
	cwd = normalizePathCase(cwd)
	var bestID, bestName string
	bestLength := 0
	for id, rp := range snap.Projects {
		if rp.Project.LocalPath == "" {
			continue
		}
		root := normalizePathCase(rp.Project.LocalPath)
		relative, err := filepath.Rel(root, cwd)
		if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) {
			continue
		}
		if len(root) > bestLength || len(root) == bestLength && id < bestID {
			bestID, bestName, bestLength = id, rp.Project.Name, len(root)
		}
	}
	return bestID, bestName
}

func developmentFolder(snap *config.Snapshot, cwd string) string {
	if !filepath.IsAbs(cwd) {
		return ""
	}
	roots := snap.Workspace.ScanRootsDarwin
	if runtime.GOOS == "windows" {
		roots = snap.Workspace.ScanRootsWindows
	}
	normalized := normalizePathCase(cwd)
	for _, raw := range roots {
		exp := raw
		if strings.HasPrefix(exp, "~/") || exp == "~" {
			if home, err := os.UserHomeDir(); err == nil && home != "" {
				exp = filepath.Join(home, strings.TrimPrefix(exp, "~"))
			}
		}
		root := os.ExpandEnv(exp)
		if !filepath.IsAbs(root) {
			continue
		}
		relative, err := filepath.Rel(normalizePathCase(root), normalized)
		if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) {
			continue
		}
		for depth, current := 0, filepath.Clean(cwd); depth < 8; depth, current = depth+1, filepath.Dir(current) {
			if normalizePathCase(current) == normalizePathCase(root) {
				break
			}
			for _, marker := range []string{".git", "package.json", "go.mod", "pyproject.toml", "Cargo.toml"} {
				if _, err := os.Stat(filepath.Join(current, marker)); err == nil {
					return current
				}
			}
		}
		// A CWD within a configured workspace is itself sufficient evidence of a development folder.
		return filepath.Clean(cwd)
	}
	return ""
}

func supervisedAncestor(ctx context.Context, child *process.Process, childTime int64, managed map[int32]ManagedServiceView) (ManagedServiceView, bool) {
	for depth := 0; len(managed) > 0 && childTime > 0 && depth < 24; depth++ {
		p, err := child.ParentWithContext(ctx)
		if err != nil || p == nil || p.Pid <= 4 || p.Pid == child.Pid {
			break
		}
		parentTime, err := p.CreateTimeWithContext(ctx)
		if err != nil || parentTime <= 0 || parentTime > childTime {
			break
		}
		if owner, ok := managed[p.Pid]; ok {
			return owner, true
		}
		child, childTime = p, parentTime
	}
	return ManagedServiceView{}, false
}

func collapsePortListeners(ports map[int][]PortSlot) map[int][]PortSlot {
	for port, slots := range ports {
		sort.Slice(slots, func(i, j int) bool { return slots[i].PID < slots[j].PID })
		kept := []PortSlot{}
		services := map[string]int{}
		for _, slot := range slots {
			key := slot.ProjectID + "/" + slot.ServiceName
			if slot.Kind == "managed" {
				if index, ok := services[key]; ok {
					owner := &kept[index]
					for _, address := range slot.Addresses {
						if !containsStr(owner.Addresses, address) {
							owner.Addresses = append(owner.Addresses, address)
						}
					}
					owner.ListenerPIDs = append(owner.ListenerPIDs, slot.ListenerPIDs...)
					continue
				}
				services[key] = len(kept)
			}
			kept = append(kept, slot)
		}
		for i := range kept {
			sort.Strings(kept[i].Addresses)
			sort.Slice(kept[i].ListenerPIDs, func(a, b int) bool { return kept[i].ListenerPIDs[a] < kept[i].ListenerPIDs[b] })
		}
		ports[port] = kept
	}
	return ports
}

func hasPortOverlap(owners []PortSlot) bool {
	for i, owner := range owners {
		for _, other := range owners[i+1:] {
			if listenerAddressesOverlap(owner, other) {
				return true
			}
		}
	}
	return false
}

func parseListenerIP(raw string) (ip net.IP, wildcardAll bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "*" {
		return nil, true
	}
	ip = net.ParseIP(trimmed)
	return ip, false
}

func listenerAddressesOverlap(owner, other PortSlot) bool {
	for _, left := range owner.Addresses {
		a, aAll := parseListenerIP(left)
		if a == nil && !aAll {
			continue
		}
		for _, right := range other.Addresses {
			b, bAll := parseListenerIP(right)
			if b == nil && !bAll {
				continue
			}
			if aAll || bAll {
				return true
			}
			if (a.To4() != nil) == (b.To4() != nil) && (a.Equal(b) || a.IsUnspecified() || b.IsUnspecified()) {
				return true
			}
		}
	}
	return false
}

func normalizePathCase(p string) string {
	c := filepath.Clean(p)
	if runtime.GOOS == "windows" {
		return strings.ToLower(c)
	}
	return c
}

func inConfiguredBands(bands []config.PortBand, ports []int) bool {
	for _, p := range ports {
		for _, b := range bands {
			if p >= b.Start && p <= b.End {
				return true
			}
		}
	}
	return false
}

func summarizeCmdline(cmdline, fallback string) string {
	fields := strings.Fields(cmdline)
	if len(fields) <= 1 {
		return fallback
	}
	var words []string
	for _, f := range fields[1:] {
		if strings.HasPrefix(f, "-") {
			continue
		}
		base := filepath.Base(strings.Trim(f, `"'`))
		words = append(words, base)
		if len(words) >= 3 {
			break
		}
	}
	if len(words) == 0 {
		return fallback
	}
	return strings.Join(words, " ")
}

func containsStr(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}

func containsInt(list []int, target int) bool {
	for _, v := range list {
		if v == target {
			return true
		}
	}
	return false
}

func resultStr(err error) string {
	if err != nil {
		return "error"
	}
	return "ok"
}

func marshalProjectTOML(pf config.ProjectFile) ([]byte, error) {
	return toml.Marshal(pf)
}
