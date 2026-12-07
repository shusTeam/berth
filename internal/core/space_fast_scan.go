package core

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"

	"berth/internal/placement"
	"berth/internal/safety"
)

const (
	FastScanProgressEvent = "space:fast_scan:progress"
	FastScanDoneEvent     = "space:fast_scan:done"

	maxRetainedFastScans = 8
	fastScanSessionTTL   = 10 * time.Minute
)

type FastScanOptionsInput struct {
	Root      string `json:"root"`
	MaxDepth  int    `json:"max_depth"`
	TopN      int    `json:"top_n"`
	SkipCloud *bool  `json:"skip_cloud,omitempty"`
}

type FastScanStartResult struct {
	ScanID    string    `json:"scan_id"`
	Root      string    `json:"root"`
	StartedAt time.Time `json:"started_at"`
}

type FastScanSnapshot struct {
	FastScanStartResult
	Status   string                     `json:"status"`
	Progress placement.FastScanProgress `json:"progress"`
	Result   *placement.FastScanResult  `json:"result,omitempty"`
	Error    string                     `json:"error,omitempty"`
}

type FastScanEvent struct {
	Name     string                     `json:"-"`
	ScanID   string                     `json:"scan_id"`
	Progress placement.FastScanProgress `json:"progress"`
	Result   *placement.FastScanResult  `json:"result,omitempty"`
	Error    string                     `json:"error,omitempty"`
}

type fastScanSession struct {
	snapshot   FastScanSnapshot
	cancel     context.CancelFunc
	finishedAt time.Time
}

func (e *Engine) StartFastScan(ctx context.Context, opts placement.FastScanOptions, onEvent func(FastScanEvent)) (FastScanStartResult, error) {
	if err := ctx.Err(); err != nil {
		return FastScanStartResult{}, err
	}
	if opts.MaxDepth < 0 || opts.TopN < 0 {
		return FastScanStartResult{}, safety.NewInvalidError("扫描深度和子项数量不能为负数")
	}
	root, err := e.operationPath(opts.Root, "sandbox-fast-scan")
	if err != nil {
		return FastScanStartResult{}, err
	}
	id, err := safety.RandomHex(12)
	if err != nil {
		return FastScanStartResult{}, err
	}
	started := FastScanStartResult{ScanID: id, Root: root, StartedAt: time.Now().UTC()}
	e.fastScanMu.Lock()
	if e.fastScanClosed {
		e.fastScanMu.Unlock()
		return FastScanStartResult{}, safety.NewBlockedError("engine_closed", "引擎已关闭")
	}
	scanCtx, cancel := context.WithCancel(context.Background())
	session := &fastScanSession{cancel: cancel, snapshot: FastScanSnapshot{
		FastScanStartResult: started,
		Status:              "scanning",
		Progress:            placement.FastScanProgress{Phase: "scanning", CurrentPath: root},
	}}
	if e.fastScans == nil {
		e.fastScans = make(map[string]*fastScanSession)
	}
	e.fastScans[id] = session
	e.pruneFinishedFastScansLocked(time.Now(), id)
	e.fastScanMu.Unlock()
	opts.Root = root
	go e.runFastScan(scanCtx, session, opts, onEvent)
	return started, nil
}

func (e *Engine) runFastScan(ctx context.Context, session *fastScanSession, opts placement.FastScanOptions, onEvent func(FastScanEvent)) {
	defer session.cancel()
	id := session.snapshot.ScanID
	onProgress := opts.OnProgress
	opts.OnProgress = func(progress placement.FastScanProgress) {
		e.fastScanMu.Lock()
		session.snapshot.Progress = progress
		closed := e.fastScanClosed
		e.fastScanMu.Unlock()
		// placement already throttles scanning updates. The terminal update is
		// published with the result so callers can immediately query it.
		if closed || progress.Phase != "scanning" {
			return
		}
		if onProgress != nil {
			onProgress(progress)
		}
		if onEvent != nil {
			onEvent(FastScanEvent{Name: FastScanProgressEvent, ScanID: id, Progress: progress})
		}
	}
	result, err := placement.FastScan(ctx, opts)
	e.fastScanMu.Lock()
	session.snapshot.Status = session.snapshot.Progress.Phase
	session.snapshot.Result = &result
	if err != nil {
		session.snapshot.Error = err.Error()
	}
	now := time.Now()
	session.finishedAt = now
	e.pruneFinishedFastScansLocked(now, id)
	snapshot, closed := session.snapshot, e.fastScanClosed
	e.fastScanMu.Unlock()
	if onProgress != nil && !closed {
		onProgress(snapshot.Progress)
	}
	if onEvent != nil && !closed {
		onEvent(FastScanEvent{Name: FastScanDoneEvent, ScanID: id, Progress: snapshot.Progress, Result: cloneFastScanResult(snapshot.Result), Error: snapshot.Error})
	}
}

func (e *Engine) CancelFastScan(scanID string) error {
	e.fastScanMu.Lock()
	defer e.fastScanMu.Unlock()
	session := e.fastScans[scanID]
	if session == nil {
		return safety.NewInvalidError("未找到快速扫描会话")
	}
	session.cancel()
	return nil
}

func (e *Engine) GetFastScan(scanID string) (FastScanSnapshot, error) {
	e.fastScanMu.Lock()
	session := e.fastScans[scanID]
	if session == nil {
		e.fastScanMu.Unlock()
		return FastScanSnapshot{}, safety.NewInvalidError("未找到快速扫描会话")
	}
	snapshot := session.snapshot
	e.fastScanMu.Unlock()
	snapshot.Result = cloneFastScanResult(snapshot.Result)
	return snapshot, nil
}

func cloneFastScanResult(result *placement.FastScanResult) *placement.FastScanResult {
	if result == nil {
		return nil
	}
	copyResult := *result
	copyResult.Tree = cloneFastScanNode(result.Tree)
	return &copyResult
}

func cloneFastScanNode(node *placement.FastScanNode) *placement.FastScanNode {
	if node == nil {
		return nil
	}
	copyNode := *node
	if node.Children != nil {
		copyNode.Children = make([]*placement.FastScanNode, len(node.Children))
		for i, child := range node.Children {
			copyNode.Children[i] = cloneFastScanNode(child)
		}
	}
	return &copyNode
}

func (e *Engine) pruneFinishedFastScansLocked(now time.Time, keepID string) {
	if len(e.fastScans) == 0 {
		return
	}
	for sid, sess := range e.fastScans {
		if sid == keepID || sess.finishedAt.IsZero() {
			continue
		}
		if now.Sub(sess.finishedAt) > fastScanSessionTTL {
			delete(e.fastScans, sid)
		}
	}
	type finishedEntry struct {
		id         string
		finishedAt time.Time
	}
	var finished []finishedEntry
	keepIsFinished := false
	for sid, sess := range e.fastScans {
		if sess.finishedAt.IsZero() {
			continue
		}
		if sid == keepID {
			keepIsFinished = true
			continue
		}
		finished = append(finished, finishedEntry{id: sid, finishedAt: sess.finishedAt})
	}
	limit := maxRetainedFastScans
	if keepIsFinished && limit > 0 {
		limit--
	}
	if len(finished) <= limit {
		return
	}
	for len(finished) > limit {
		oldestIdx := 0
		for i := 1; i < len(finished); i++ {
			if finished[i].finishedAt.Before(finished[oldestIdx].finishedAt) {
				oldestIdx = i
			}
		}
		delete(e.fastScans, finished[oldestIdx].id)
		finished = append(finished[:oldestIdx], finished[oldestIdx+1:]...)
	}
}

func (e *Engine) closeFastScans() {
	e.fastScanMu.Lock()
	defer e.fastScanMu.Unlock()
	e.fastScanClosed = true
	for _, session := range e.fastScans {
		session.cancel()
	}
	e.fastScans = nil
}

func (e *Engine) operationPath(path, sandboxDefault string) (string, error) {
	if path == "" && sandboxBuild && sandboxDefault != "" {
		path = filepath.Join(e.DataDir, sandboxDefault)
	}
	if strings.TrimSpace(path) == "" || strings.ContainsRune(path, 0) {
		return "", safety.NewInvalidError("路径为空或包含无效字符")
	}
	abs, err := filepath.Abs(path)
	if err != nil || !sandboxBuild {
		return abs, err
	}
	if !operationPathWithin(e.DataDir, abs) {
		return "", safety.NewBlockedError("sandbox_path_blocked", "路径必须位于沙箱数据目录内")
	}
	root, err := filepath.EvalSymlinks(e.DataDir)
	if err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", err
	}
	if !operationPathWithin(root, real) {
		return "", safety.NewBlockedError("sandbox_path_blocked", "路径指向沙箱数据目录之外")
	}
	return real, nil
}

func operationPathWithin(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}
