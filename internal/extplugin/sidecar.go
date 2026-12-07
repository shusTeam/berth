package extplugin

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
)

const defaultSidecarTimeout = 300 * time.Second

var sidecarReqCounter atomic.Uint64

type sidecarInflightKey struct {
	pluginID  string
	requestID string
}

type sidecarInflight struct {
	pluginID string
	request  string
	cancel   context.CancelFunc
	daemon   *sidecarDaemon
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      string          `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcNotification struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type rpcError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

type rpcLine struct {
	JSONRPC string          `json:"jsonrpc,omitempty"`
	ID      any             `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type daemonWrite struct {
	payload []byte
	errCh   chan error
}

type sidecarDaemon struct {
	pluginID      string
	cmd           *exec.Cmd
	stdin         io.WriteCloser
	writeCh       chan daemonWrite
	stopCh        chan struct{}
	stopWriteOnce sync.Once
	pendingMu     sync.Mutex
	pending       map[string]chan rpcLine
	done          chan struct{}
	closeOnce     sync.Once
	exitErr       error
}

func (d *sidecarDaemon) closeWrite() {
	d.stopWriteOnce.Do(func() {
		close(d.stopCh)
	})
}

func newSidecarDaemon(pluginID string, cmd *exec.Cmd, stdin io.WriteCloser) *sidecarDaemon {
	d := &sidecarDaemon{
		pluginID: pluginID,
		cmd:      cmd,
		stdin:    stdin,
		writeCh:  make(chan daemonWrite, 16),
		stopCh:   make(chan struct{}),
		pending:  map[string]chan rpcLine{},
		done:     make(chan struct{}),
	}
	go d.writeLoop()
	return d
}

func (d *sidecarDaemon) writeLoop() {
	defer func() {
		_ = d.stdin.Close()
	}()
	for {
		select {
		case <-d.stopCh:
			return
		case req := <-d.writeCh:
			_, err := d.stdin.Write(append(req.payload, '\n'))
			if req.errCh != nil {
				req.errCh <- err
			}
			if err != nil {
				return
			}
		}
	}
}

func (d *sidecarDaemon) writeJSON(ctx context.Context, v any) (bool, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return false, err
	}
	// A pre-canceled ctx must never enqueue: select picks randomly among ready cases,
	// so without this check a canceled request could still be written and then trigger
	// eviction of a daemon shared with other in-flight requests.
	if err := ctx.Err(); err != nil {
		return false, err
	}
	errCh := make(chan error, 1)
	req := daemonWrite{payload: raw, errCh: errCh}
	select {
	case <-d.stopCh:
		return false, safety.NewInvalidError("Sidecar 常驻进程已关闭")
	case <-d.done:
		return false, safety.NewInvalidError("Sidecar 常驻进程已退出")
	case <-ctx.Done():
		return false, ctx.Err()
	case d.writeCh <- req:
	}

	select {
	case err := <-errCh:
		return true, err
	case <-d.done:
		return true, safety.NewInvalidError("Sidecar 常驻进程已退出")
	case <-ctx.Done():
		return true, ctx.Err()
	}
}

func (d *sidecarDaemon) tryWriteJSON(v any) bool {
	raw, err := json.Marshal(v)
	if err != nil {
		return false
	}
	select {
	case <-d.stopCh:
		return false
	case <-d.done:
		return false
	case d.writeCh <- daemonWrite{payload: raw}:
		return true
	default:
		return false
	}
}

func (d *sidecarDaemon) stop() {
	d.closeOnce.Do(func() {
		select {
		case <-d.done:
			d.closeWrite()
			return
		default:
		}
		// 仅在常驻进程仍存活时启用强杀上限计时器，不依赖 stdin 写锁。
		killTimer := time.AfterFunc(250*time.Millisecond, func() {
			_ = terminateSidecarCmd(d.cmd)
		})
		_ = d.tryWriteJSON(rpcNotification{JSONRPC: "2.0", Method: "shutdown"})
		// 短暂留出礼貌通知冲刷窗口后关闭 stopCh，由 writeLoop 独占关闭 stdin，若 250ms 未退出则 killTimer 强杀进程树。
		time.Sleep(30 * time.Millisecond)
		d.closeWrite()

		select {
		case <-d.done:
		case <-time.After(750 * time.Millisecond):
			_ = terminateSidecarCmd(d.cmd)
			select {
			case <-d.done:
			case <-time.After(500 * time.Millisecond):
			}
		}
		killTimer.Stop()
	})
}

func (m *Manager) Close() error {
	m.sidecarMu.Lock()
	m.closed = true
	inflights := make([]sidecarInflight, 0, len(m.inflight))
	for _, inf := range m.inflight {
		inflights = append(inflights, inf)
	}
	m.inflight = map[sidecarInflightKey]sidecarInflight{}
	daemons := make([]*sidecarDaemon, 0, len(m.daemons))
	for id, d := range m.daemons {
		daemons = append(daemons, d)
		delete(m.daemons, id)
	}
	m.sidecarMu.Unlock()

	for _, inf := range inflights {
		if inf.cancel != nil {
			inf.cancel()
		}
	}
	for _, d := range daemons {
		d.stop()
	}
	return nil
}

func (m *Manager) StopSidecar(pluginID string) error {
	trimmed := strings.TrimSpace(pluginID)
	if trimmed == "" {
		return nil
	}
	m.sidecarMu.Lock()
	daemon := m.daemons[trimmed]
	delete(m.daemons, trimmed)
	var inflights []sidecarInflight
	for _, inf := range m.inflight {
		if inf.pluginID == trimmed {
			inflights = append(inflights, inf)
		}
	}
	m.sidecarMu.Unlock()

	for _, inf := range inflights {
		if inf.cancel != nil {
			inf.cancel()
		}
	}
	if daemon != nil {
		daemon.stop()
	}
	return nil
}

func (m *Manager) CancelSidecar(pluginID, requestID string) error {
	trimmedPlugin := strings.TrimSpace(pluginID)
	if trimmedPlugin == "" {
		return safety.NewBlockedError("permission_denied", "取消 Sidecar 请求必须提供插件身份")
	}
	trimmedReq := strings.TrimSpace(requestID)
	if trimmedReq == "" {
		return safety.NewInvalidError("缺少 Sidecar 请求 ID")
	}
	key := sidecarInflightKey{pluginID: trimmedPlugin, requestID: trimmedReq}
	m.sidecarMu.Lock()
	inf, ok := m.inflight[key]
	m.sidecarMu.Unlock()
	if !ok {
		return nil
	}
	if inf.daemon != nil {
		_ = inf.daemon.tryWriteJSON(rpcNotification{
			JSONRPC: "2.0",
			Method:  "cancel",
			Params:  map[string]string{"request_id": trimmedReq},
		})
	}
	if inf.cancel != nil {
		inf.cancel()
	}
	return nil
}

func (m *Manager) evictDaemon(pluginID string, target *sidecarDaemon) {
	if target == nil {
		return
	}
	m.sidecarMu.Lock()
	if m.daemons[pluginID] == target {
		delete(m.daemons, pluginID)
	}
	m.sidecarMu.Unlock()
	target.stop()
}

func (m *Manager) emitSidecarEvent(ev SidecarEvent) {
	m.sidecarMu.Lock()
	fn := m.onEvent
	m.sidecarMu.Unlock()
	if fn != nil {
		fn(ev)
	}
}

func isWindowsAppsStub(p string) bool {
	if runtime.GOOS != "windows" {
		return false
	}
	return strings.Contains(strings.ToLower(filepath.Clean(p)), `\microsoft\windowsapps\`)
}

func resolveContainedRealPath(pluginDir, relPath string) (string, os.FileInfo, error) {
	if pluginDir == "" {
		return "", nil, safety.NewInvalidError("缺少插件工作目录")
	}
	absBase, err := filepath.Abs(pluginDir)
	if err != nil {
		return "", nil, err
	}
	realBase, err := resolveRealPath(absBase)
	if err != nil {
		return "", nil, safety.NewInvalidError("插件目录不可访问: " + err.Error())
	}

	target := absBase
	if strings.TrimSpace(relPath) != "" {
		if filepath.IsAbs(relPath) {
			return "", nil, safety.NewBlockedError("sidecar_path_escape", "Sidecar 路径不得使用绝对路径")
		}
		target = filepath.Clean(filepath.Join(absBase, relPath))
		if !isWithinDir(absBase, target) {
			return "", nil, safety.NewBlockedError("sidecar_path_escape", "Sidecar 路径越出插件目录范围")
		}
	}
	realTarget, err := resolveRealPath(target)
	if err != nil {
		return "", nil, safety.NewInvalidError("Sidecar 目标不存在: " + err.Error())
	}
	if !isWithinDir(realBase, realTarget) {
		return "", nil, safety.NewBlockedError("sidecar_path_escape", "Sidecar 目标通过符号链接或挂载点越出插件目录范围")
	}
	info, err := os.Stat(realTarget)
	if err != nil {
		return "", nil, safety.NewInvalidError("Sidecar 目标不可访问: " + realTarget)
	}
	return realTarget, info, nil
}

func resolveSidecarCommand(command, pluginDir string) (string, error) {
	cmdStr := strings.TrimSpace(command)
	if cmdStr == "" {
		return "", safety.NewInvalidError("Sidecar 缺少 command 配置")
	}
	// 带路径分隔符的命令必须解析真实路径并收敛在插件目录内部，不允许跳出插件目录。
	if strings.ContainsAny(cmdStr, `/\`) {
		resolved, info, err := resolveContainedRealPath(pluginDir, cmdStr)
		if err != nil {
			return "", err
		}
		if info.IsDir() {
			return "", safety.NewInvalidError("Sidecar 可执行文件不得为目录: " + cmdStr)
		}
		return resolved, nil
	}

	candidates := []string{cmdStr}
	switch strings.ToLower(cmdStr) {
	case "python3":
		candidates = []string{"python3", "python"}
	case "python":
		candidates = []string{"python", "python3"}
	}
	var stubFallback string
	for _, cand := range candidates {
		hit, err := exec.LookPath(cand)
		if err != nil || hit == "" {
			continue
		}
		if isWindowsAppsStub(hit) {
			if stubFallback == "" {
				stubFallback = hit
			}
			continue
		}
		return hit, nil
	}
	if stubFallback != "" && runtime.GOOS == "windows" {
		// WindowsApps python.exe/python3.exe 在未装 Python 时只是商店跳转占位符。
		return "", safety.NewBlockedError("sidecar_runtime_missing", fmt.Sprintf("未检测到可用的 %s 运行时（检测到商店占位符）", cmdStr))
	}
	return "", safety.NewBlockedError("sidecar_runtime_missing", "未检测到可用的 Sidecar 运行时: "+cmdStr)
}

func resolveSidecarWorkDir(pluginDir, relWorkDir string) (string, error) {
	resolved, info, err := resolveContainedRealPath(pluginDir, relWorkDir)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", safety.NewInvalidError("Sidecar 工作目录不是有效目录: " + resolved)
	}
	return resolved, nil
}

func isWithinDir(baseDir, candidate string) bool {
	rel, err := filepath.Rel(baseDir, candidate)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func (m *Manager) resolveSidecarTarget(pluginID, method string) (CatalogEntry, string, error) {
	trimmedID := strings.TrimSpace(pluginID)
	trimmedMethod := strings.TrimSpace(method)
	if trimmedID == "" {
		return CatalogEntry{}, "", safety.NewInvalidError("缺少插件 ID")
	}
	if trimmedMethod == "" {
		return CatalogEntry{}, "", safety.NewInvalidError("缺少 Sidecar 调用方法名")
	}
	st := m.loadState()
	rec, ok := st.Installed[trimmedID]
	if !ok || !rec.Enabled {
		return CatalogEntry{}, "", safety.NewBlockedError("plugin_disabled", "插件未安装或未启用: "+trimmedID)
	}
	var entry CatalogEntry
	if rec.LocalDir != "" {
		loaded, err := loadFolderManifest(rec.LocalDir)
		if err != nil {
			return CatalogEntry{}, "", err
		}
		if loaded.ID != trimmedID {
			return CatalogEntry{}, "", safety.NewBlockedError("plugin_id_mismatch", fmt.Sprintf("本地插件清单 ID (%s) 与已启用插件 (%s) 不一致", loaded.ID, trimmedID))
		}
		entry = loaded
	} else {
		ov := m.Overview()
		found := false
		for _, p := range ov.Plugins {
			if p.ID == trimmedID {
				entry = p.CatalogEntry
				found = true
				break
			}
		}
		if !found {
			return CatalogEntry{}, "", safety.NewInvalidError("未找到外部插件: " + trimmedID)
		}
	}
	if entry.Sidecar == nil {
		return CatalogEntry{}, "", safety.NewInvalidError("该插件未声明 sidecar 能力: " + trimmedID)
	}
	if !containsString(entry.Permissions, "sidecar:invoke") {
		return CatalogEntry{}, "", safety.NewBlockedError("permission_denied", "插件缺少 sidecar:invoke 权限声明")
	}
	// 默认拒绝：缺少或声明空 methods 白名单的 Sidecar 不允许调用任何方法。
	if len(entry.Sidecar.Methods) == 0 || !containsString(entry.Sidecar.Methods, trimmedMethod) {
		return CatalogEntry{}, "", safety.NewBlockedError("sidecar_method_forbidden", fmt.Sprintf("插件不允许调用 Sidecar 方法: %s", trimmedMethod))
	}
	pluginDir := rec.LocalDir
	if pluginDir == "" {
		pluginDir = filepath.Join(m.pluginsRoot(), trimmedID)
	}
	return entry, pluginDir, nil
}

func (m *Manager) InvokeSidecar(ctx context.Context, pluginID, requestID, method string, params json.RawMessage) (SidecarInvokeResult, error) {
	reqID := strings.TrimSpace(requestID)
	if reqID == "" {
		reqID = fmt.Sprintf("sc-%d-%d", time.Now().UnixMilli(), sidecarReqCounter.Add(1))
	}
	entry, pluginDir, err := m.resolveSidecarTarget(pluginID, method)
	if err != nil {
		return SidecarInvokeResult{RequestID: reqID}, err
	}
	mode := strings.ToLower(strings.TrimSpace(entry.Sidecar.Mode))
	if mode == "" {
		mode = "oneshot"
	}
	if mode != "oneshot" && mode != "daemon" {
		return SidecarInvokeResult{RequestID: reqID}, safety.NewInvalidError("不支持的 Sidecar 运行模式: " + entry.Sidecar.Mode)
	}

	var span trace.Span
	if m.tel != nil {
		ctx, span = m.tel.StartFlow(
			ctx,
			"调用插件Sidecar",
			attribute.String("plugin.id", entry.ID),
			attribute.String("sidecar.method", method),
			attribute.String("sidecar.mode", mode),
		)
	}
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	timeout := time.Duration(entry.Sidecar.TimeoutSec) * time.Second
	if timeout <= 0 {
		timeout = defaultSidecarTimeout
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmdPath, err := resolveSidecarCommand(entry.Sidecar.Command, pluginDir)
	if err != nil {
		retErr = err
		return SidecarInvokeResult{RequestID: reqID}, err
	}
	workDir, err := resolveSidecarWorkDir(pluginDir, entry.Sidecar.WorkDir)
	if err != nil {
		retErr = err
		return SidecarInvokeResult{RequestID: reqID}, err
	}

	if len(params) == 0 {
		params = json.RawMessage(`{}`)
	}

	if mode == "daemon" {
		daemon, dErr := m.getOrStartDaemon(entry.ID, cmdPath, entry.Sidecar.Args, pluginDir, workDir)
		if dErr != nil {
			retErr = dErr
			return SidecarInvokeResult{RequestID: reqID}, dErr
		}
		if regErr := m.registerInflight(entry.ID, reqID, sidecarInflight{
			pluginID: entry.ID,
			request:  reqID,
			cancel:   cancel,
			daemon:   daemon,
		}); regErr != nil {
			retErr = regErr
			return SidecarInvokeResult{RequestID: reqID}, regErr
		}
		defer m.unregisterInflight(entry.ID, reqID)

		res, rErr := m.callDaemon(callCtx, daemon, reqID, method, params)
		retErr = rErr
		return SidecarInvokeResult{RequestID: reqID, Result: res}, rErr
	}

	if regErr := m.registerInflight(entry.ID, reqID, sidecarInflight{
		pluginID: entry.ID,
		request:  reqID,
		cancel:   cancel,
	}); regErr != nil {
		retErr = regErr
		return SidecarInvokeResult{RequestID: reqID}, regErr
	}
	defer m.unregisterInflight(entry.ID, reqID)

	res, rErr := m.runOneshotSidecar(callCtx, entry.ID, reqID, cmdPath, entry.Sidecar.Args, pluginDir, workDir, method, params)
	retErr = rErr
	return SidecarInvokeResult{RequestID: reqID, Result: res}, rErr
}

func (m *Manager) registerInflight(pluginID, reqID string, inf sidecarInflight) error {
	key := sidecarInflightKey{pluginID: pluginID, requestID: reqID}
	m.sidecarMu.Lock()
	defer m.sidecarMu.Unlock()
	if m.closed {
		return safety.NewBlockedError("sidecar_closed", "插件管理器已关闭，拒绝发起新的 Sidecar 调用")
	}
	if _, exists := m.inflight[key]; exists {
		return safety.NewInvalidError("存在重复的在途 Sidecar 请求 ID: " + reqID)
	}
	m.inflight[key] = inf
	return nil
}

func (m *Manager) unregisterInflight(pluginID, reqID string) {
	m.sidecarMu.Lock()
	delete(m.inflight, sidecarInflightKey{pluginID: pluginID, requestID: reqID})
	m.sidecarMu.Unlock()
}

func (m *Manager) buildSidecarEnv(pluginID, pluginDir string) []string {
	env := append([]string{}, os.Environ()...)
	env = append(env,
		"BERTH_PLUGIN_ID="+pluginID,
		"BERTH_PLUGIN_DIR="+pluginDir,
		"BERTH_DATA_DIR="+m.dataDir,
		"PYTHONUNBUFFERED=1",
		"PYTHONUTF8=1",
	)
	return env
}

func (m *Manager) runOneshotSidecar(
	ctx context.Context,
	pluginID, reqID, cmdPath string,
	args []string,
	pluginDir, workDir, method string,
	params json.RawMessage,
) (json.RawMessage, error) {
	reqBytes, err := json.Marshal(rpcRequest{
		JSONRPC: "2.0",
		ID:      reqID,
		Method:  method,
		Params:  params,
	})
	if err != nil {
		return nil, err
	}

	cmd := exec.Command(cmdPath, args...)
	cmd.Dir = workDir
	cmd.Env = m.buildSidecarEnv(pluginID, pluginDir)
	prepareSidecarCmd(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("启动 Sidecar 失败: %w", err)
	}

	// 进程启动后立即接管取消/超时监听，覆盖异步 stdin 写入及 stdout 提前 EOF 后的进程回收。
	stopCancelWatch := make(chan struct{})
	cancelWatchDone := make(chan struct{})
	go func() {
		defer close(cancelWatchDone)
		select {
		case <-ctx.Done():
			_ = stdin.Close()
			_ = terminateSidecarCmd(cmd)
		case <-stopCancelWatch:
		}
	}()

	writeErrCh := make(chan error, 1)
	go func() {
		_, wErr := stdin.Write(append(reqBytes, '\n'))
		_ = stdin.Close()
		writeErrCh <- wErr
	}()

	var stderrMu sync.Mutex
	var stderrTail []string
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		m.drainStderrLines(stderr, pluginID, reqID, &stderrMu, &stderrTail)
	}()

	var finalResp *rpcLine
	var readLoopErr error
	reader := bufio.NewReaderSize(stdout, 64*1024)
	for {
		lineBytes, readErr := reader.ReadBytes('\n')
		line := strings.TrimSpace(string(lineBytes))
		if line != "" {
			var parsed rpcLine
			if json.Unmarshal([]byte(line), &parsed) == nil {
				if parsed.ID == nil {
					m.forwardRPCNotification(pluginID, reqID, parsed)
				} else if rpcIDMatches(parsed.ID, reqID) {
					respCopy := parsed
					finalResp = &respCopy
				}
			}
		}
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) {
				readLoopErr = readErr
			}
			break
		}
	}

	writeErr := <-writeErrCh
	wg.Wait()
	waitErr := cmd.Wait()
	close(stopCancelWatch)
	<-cancelWatchDone

	if ctx.Err() != nil {
		return nil, fmt.Errorf("Sidecar 调用已取消或超时: %w", ctx.Err())
	}
	if finalResp != nil {
		if finalResp.Error != nil {
			return nil, fmt.Errorf("Sidecar 错误 (%d): %s", finalResp.Error.Code, finalResp.Error.Message)
		}
		if len(finalResp.Result) == 0 {
			return json.RawMessage(`null`), nil
		}
		return finalResp.Result, nil
	}
	if readLoopErr != nil && waitErr == nil {
		return nil, fmt.Errorf("读取 Sidecar 输出失败: %w", readLoopErr)
	}
	if writeErr != nil && waitErr == nil {
		return nil, fmt.Errorf("写入 Sidecar 请求失败: %w", writeErr)
	}
	if waitErr != nil {
		stderrMu.Lock()
		tail := strings.Join(stderrTail, " | ")
		stderrMu.Unlock()
		if tail != "" {
			return nil, fmt.Errorf("Sidecar 异常退出: %w (%s)", waitErr, tail)
		}
		return nil, fmt.Errorf("Sidecar 异常退出: %w", waitErr)
	}
	return nil, safety.NewInvalidError("Sidecar 未返回有效 JSON-RPC 响应")
}

func (m *Manager) getOrStartDaemon(pluginID, cmdPath string, args []string, pluginDir, workDir string) (*sidecarDaemon, error) {
	m.sidecarMu.Lock()
	if m.closed {
		m.sidecarMu.Unlock()
		return nil, safety.NewBlockedError("sidecar_closed", "插件管理器已关闭，拒绝启动常驻 Sidecar")
	}
	existing := m.daemons[pluginID]
	if existing != nil {
		select {
		case <-existing.done:
			delete(m.daemons, pluginID)
			existing = nil
		default:
			m.sidecarMu.Unlock()
			return existing, nil
		}
	}
	m.sidecarMu.Unlock()

	cmd := exec.Command(cmdPath, args...)
	cmd.Dir = workDir
	cmd.Env = m.buildSidecarEnv(pluginID, pluginDir)
	prepareSidecarCmd(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("启动常驻 Sidecar 失败: %w", err)
	}

	daemon := newSidecarDaemon(pluginID, cmd, stdin)

	m.sidecarMu.Lock()
	if m.closed {
		m.sidecarMu.Unlock()
		daemon.closeWrite()
		_ = stdout.Close()
		_ = stderr.Close()
		_ = terminateSidecarCmd(cmd)
		_ = cmd.Wait()
		close(daemon.done)
		return nil, safety.NewBlockedError("sidecar_closed", "插件管理器已关闭，已回收新建的常驻 Sidecar")
	}
	// 并发竞态下若已有其他调用方启动成功，关掉自己，复用前者（未启动读循环，不能调用会等待 done 的 stop()）。
	if race := m.daemons[pluginID]; race != nil {
		select {
		case <-race.done:
		default:
			m.sidecarMu.Unlock()
			daemon.closeWrite()
			_ = stdout.Close()
			_ = stderr.Close()
			_ = terminateSidecarCmd(cmd)
			_ = cmd.Wait()
			close(daemon.done)
			return race, nil
		}
	}
	m.daemons[pluginID] = daemon
	m.sidecarMu.Unlock()

	go func() {
		m.drainStderrLines(stderr, pluginID, "", nil, nil)
	}()

	go func() {
		defer close(daemon.done)
		reader := bufio.NewReaderSize(stdout, 64*1024)
		for {
			lineBytes, readErr := reader.ReadBytes('\n')
			line := strings.TrimSpace(string(lineBytes))
			if line != "" {
				var parsed rpcLine
				if json.Unmarshal([]byte(line), &parsed) == nil {
					if parsed.ID == nil {
						// 并发 daemon 未显式附带 request_id 时仅作为插件级事件投递，不猜测归属。
						m.forwardRPCNotification(pluginID, "", parsed)
					} else {
						respID := rpcIDString(parsed.ID)
						daemon.pendingMu.Lock()
						ch := daemon.pending[respID]
						delete(daemon.pending, respID)
						daemon.pendingMu.Unlock()
						if ch != nil {
							ch <- parsed
						}
					}
				}
			}
			if readErr != nil {
				break
			}
		}
		waitErr := cmd.Wait()
		daemon.exitErr = waitErr
		// 进程已自然退出时只关闭 writeLoop，不调用会等待 `<-daemon.done` 的 stop()。
		daemon.closeWrite()

		daemon.pendingMu.Lock()
		for id, ch := range daemon.pending {
			ch <- rpcLine{
				ID: id,
				Error: &rpcError{
					Code:    -32000,
					Message: "Sidecar 常驻进程已退出",
				},
			}
			delete(daemon.pending, id)
		}
		daemon.pendingMu.Unlock()

		m.sidecarMu.Lock()
		if m.daemons[pluginID] == daemon {
			delete(m.daemons, pluginID)
		}
		m.sidecarMu.Unlock()
	}()

	return daemon, nil
}

func (m *Manager) callDaemon(ctx context.Context, d *sidecarDaemon, reqID, method string, params json.RawMessage) (json.RawMessage, error) {
	ch := make(chan rpcLine, 1)
	d.pendingMu.Lock()
	select {
	case <-d.done:
		d.pendingMu.Unlock()
		return nil, safety.NewInvalidError("Sidecar 常驻进程已关闭")
	default:
	}
	d.pending[reqID] = ch
	d.pendingMu.Unlock()

	defer func() {
		d.pendingMu.Lock()
		delete(d.pending, reqID)
		d.pendingMu.Unlock()
	}()

	if enqueued, err := d.writeJSON(ctx, rpcRequest{
		JSONRPC: "2.0",
		ID:      reqID,
		Method:  method,
		Params:  params,
	}); err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			if enqueued {
				writeOK := d.tryWriteJSON(rpcNotification{
					JSONRPC: "2.0",
					Method:  "cancel",
					Params:  map[string]string{"request_id": reqID},
				})
				d.pendingMu.Lock()
				otherActive := len(d.pending) > 1
				d.pendingMu.Unlock()
				if !writeOK || !otherActive {
					m.evictDaemon(d.pluginID, d)
				}
			}
			return nil, fmt.Errorf("Sidecar 调用已取消或超时: %w", err)
		}
		return nil, fmt.Errorf("发送常驻 Sidecar 请求失败: %w", err)
	}

	select {
	case <-ctx.Done():
		writeOK := d.tryWriteJSON(rpcNotification{
			JSONRPC: "2.0",
			Method:  "cancel",
			Params:  map[string]string{"request_id": reqID},
		})
		// 若写管道失败或无其他活跃请求共享同一常驻进程且未在宽限内结束，则清理进程；
		// 有其他并发请求时保留 daemon，避免取消单个排队请求误杀同进程任务。
		select {
		case <-ch:
		case <-time.After(150 * time.Millisecond):
			d.pendingMu.Lock()
			otherActive := len(d.pending) > 1
			d.pendingMu.Unlock()
			if !writeOK || !otherActive {
				m.evictDaemon(d.pluginID, d)
			}
		}
		return nil, fmt.Errorf("Sidecar 调用已取消或超时: %w", ctx.Err())
	case resp := <-ch:
		if resp.Error != nil {
			return nil, fmt.Errorf("Sidecar 错误 (%d): %s", resp.Error.Code, resp.Error.Message)
		}
		if len(resp.Result) == 0 {
			return json.RawMessage(`null`), nil
		}
		return resp.Result, nil
	}
}

func (m *Manager) drainStderrLines(r io.Reader, pluginID, fallbackReqID string, mu *sync.Mutex, tail *[]string) {
	reader := bufio.NewReaderSize(r, 16*1024)
	for {
		lineBytes, err := reader.ReadBytes('\n')
		line := strings.TrimSpace(string(lineBytes))
		if line != "" {
			if len(line) > 4096 {
				line = line[:4096] + "..."
			}
			if tail != nil && mu != nil {
				mu.Lock()
				*tail = append(*tail, line)
				if len(*tail) > 6 {
					*tail = (*tail)[len(*tail)-6:]
				}
				mu.Unlock()
			}
			m.emitSidecarEvent(SidecarEvent{
				PluginID:  pluginID,
				RequestID: fallbackReqID,
				Topic:     "stderr",
				Data:      map[string]string{"line": line},
			})
		}
		if err != nil {
			return
		}
	}
}

func (m *Manager) forwardRPCNotification(pluginID, fallbackReqID string, parsed rpcLine) {
	topic := strings.TrimSpace(parsed.Method)
	if topic == "" {
		topic = "event"
	}
	reqID := fallbackReqID
	var data any
	if len(parsed.Params) > 0 {
		var obj map[string]any
		if json.Unmarshal(parsed.Params, &obj) == nil && obj != nil {
			if rid, ok := obj["request_id"].(string); ok && strings.TrimSpace(rid) != "" {
				reqID = strings.TrimSpace(rid)
			}
			if topic == "event" {
				if t, ok := obj["topic"].(string); ok && strings.TrimSpace(t) != "" {
					topic = strings.TrimSpace(t)
					if d, hasData := obj["data"]; hasData {
						data = d
					} else {
						data = obj
					}
				} else {
					data = obj
				}
			} else {
				data = obj
			}
		} else {
			var anyVal any
			if json.Unmarshal(parsed.Params, &anyVal) == nil {
				data = anyVal
			}
		}
	}
	m.emitSidecarEvent(SidecarEvent{
		PluginID:  pluginID,
		RequestID: reqID,
		Topic:     topic,
		Data:      data,
	})
}

func rpcIDString(id any) string {
	switch v := id.(type) {
	case string:
		return v
	case float64:
		if v == float64(int64(v)) {
			return fmt.Sprintf("%d", int64(v))
		}
		return fmt.Sprintf("%g", v)
	default:
		return fmt.Sprint(v)
	}
}

func rpcIDMatches(id any, want string) bool {
	return rpcIDString(id) == want
}
