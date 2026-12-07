package actionrun

import (
	"bufio"
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"berth/internal/config"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/telemetry"

	"go.opentelemetry.io/otel/trace"
)

type Request struct {
	ProjectID  string              `json:"project_id"`
	WorktreeID string              `json:"worktree_id,omitempty"`
	ActionID   string              `json:"action_id"`
	Parameters map[string]string   `json:"parameters,omitempty"`
	Source     string              `json:"source,omitempty"`
	RequestID  string              `json:"request_id,omitempty"`
	ResumeFrom string              `json:"resume_from,omitempty"`
	Confirm    safety.ConfirmToken `json:"confirm"`
}

type StepRun struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Status      string `json:"status"` // pending | running | succeeded | failed | skipped
	DurationMS  int64  `json:"duration_ms,omitempty"`
	InputDigest string `json:"input_digest,omitempty"`
}

type Run struct {
	ID           string            `json:"run_id"`
	ProjectID    string            `json:"project_id"`
	ActionID     string            `json:"action_id"`
	Worktree     projects.Worktree `json:"worktree"`
	Category     string            `json:"category"`
	Title        string            `json:"title"`
	Source       string            `json:"source"`
	Status       string            `json:"status"`
	Stage        string            `json:"stage,omitempty"`
	ProgressPct  int               `json:"progress_pct"`
	Steps        []StepRun         `json:"steps,omitempty"`
	FailedStep   int               `json:"failed_step"`
	CompactError []string          `json:"compact_error,omitempty"`
	JournalID    string            `json:"journal_id,omitempty"`
	Undoable     bool              `json:"undoable,omitempty"`
	StartedAt    time.Time         `json:"started_at"`
	FinishedAt   *time.Time        `json:"finished_at,omitempty"`
	DurationMS   int64             `json:"duration_ms,omitempty"`
	TraceID      string            `json:"trace_id,omitempty"`
	Result       json.RawMessage   `json:"result,omitempty"`
	Error        string            `json:"error,omitempty"`
	RequestKey   string            `json:"request_key,omitempty"`
}

type LogLine struct {
	Stream string `json:"stream"`
	Text   string `json:"text"`
}
type LogPage struct {
	Lines []LogLine `json:"lines"`
	Next  int64     `json:"next_cursor"`
}

type Manager struct {
	dataDir   string
	config    *config.Store
	telemetry *telemetry.Manager
	ctx       context.Context
	cancel    context.CancelFunc
	mu        sync.Mutex
	wg        sync.WaitGroup
	closed    bool
	active    map[string]Run
	cancels   map[string]context.CancelFunc
	approvals []ApprovalRequest
	onChange     func(Run)
	onLog        func(runID string, line LogLine)
	remoteRunner RemoteStepRunner
}

func New(dataDir string, cfg *config.Store, tel *telemetry.Manager) *Manager {
	ctx, cancel := context.WithCancel(context.Background())
	m := &Manager{dataDir: dataDir, config: cfg, telemetry: tel, ctx: ctx, cancel: cancel, active: map[string]Run{}, cancels: map[string]context.CancelFunc{}}
	for _, r := range m.history("", 0) {
		if r.Status == "running" {
			now := time.Now().UTC()
			r.Status = "interrupted"
			r.FinishedAt = &now
			r.DurationMS = now.Sub(r.StartedAt).Milliseconds()
			r.Error = "守护进程中断，外部操作状态需要核对"
			_ = m.save(r)
		}
	}
	return m
}

func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	m.cancel()
	m.mu.Unlock()
	m.wg.Wait()
}

func (m *Manager) SetOnChange(fn func(Run))                  { m.mu.Lock(); defer m.mu.Unlock(); m.onChange = fn }
func (m *Manager) SetOnLog(fn func(runID string, l LogLine)) { m.mu.Lock(); defer m.mu.Unlock(); m.onLog = fn }

func (m *Manager) ActiveSummary() (runningCount int, avgPct int, primaryTitle string, pendingApprovals int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	pendingApprovals = len(m.approvals)
	totalPct := 0
	var earliest time.Time
	for _, r := range m.active {
		runningCount++
		pct := r.ProgressPct
		if pct <= 0 {
			pct = 15
		}
		totalPct += pct
		if primaryTitle == "" || r.StartedAt.Before(earliest) {
			earliest = r.StartedAt
			primaryTitle = r.Title
		}
	}
	if runningCount > 0 {
		avgPct = totalPct / runningCount
	}
	return
}

func (m *Manager) Cancel(id string) error {
	m.mu.Lock()
	fn, ok := m.cancels[id]
	m.mu.Unlock()
	if !ok {
		return safety.NewInvalidError("该任务未在运行中或已完成")
	}
	fn()
	return nil
}

func (m *Manager) RecordOperation(ctx context.Context, category, method, title, project string, execute func() (any, error)) (any, error) {
	id, err := safety.RandomHex(12)
	if err != nil {
		return nil, err
	}
	entry := Run{ID: id, ProjectID: project, ActionID: method, Category: category, Title: title, Source: "IPC 调用", Status: "running", StartedAt: time.Now().UTC(), TraceID: telemetry.TraceIDFromContext(ctx)}
	if err := m.save(entry); err != nil {
		return nil, err
	}
	m.notify(entry)
	result, runErr := execute()
	now := time.Now().UTC()
	entry.FinishedAt = &now
	entry.DurationMS = now.Sub(entry.StartedAt).Milliseconds()
	entry.Status = "succeeded"
	if runErr != nil {
		entry.Status = "failed"
		entry.Error = redact(runErr.Error())
	}
	if err := m.save(entry); err != nil {
		entry.Status = "failed"
		entry.Error = "操作记录保存失败"
		if runErr == nil {
			runErr = safety.NewPartialError(entry.Error)
		}
	}
	m.notify(entry)
	return result, runErr
}

func (m *Manager) notify(run Run) {
	m.mu.Lock()
	callback := m.onChange
	m.mu.Unlock()
	if callback != nil {
		callback(publicRun(run))
	}
}

func (m *Manager) path(id, ext string) string {
	return filepath.Join(m.dataDir, "state", "action-runs", id+ext)
}
func validID(id string) bool {
	raw, err := hex.DecodeString(id)
	return err == nil && len(raw) == 12 && strings.ToLower(id) == id
}
func publicRun(r Run) Run           { r.RequestKey = ""; return r }
func (m *Manager) save(r Run) error { return safety.WriteJSONAtomic(m.path(r.ID, ".json"), r) }
func (m *Manager) read(id string) (Run, error) {
	var run Run
	if !validID(id) {
		return run, safety.NewInvalidError("运行 ID 无效")
	}
	if err := safety.ReadJSON(m.path(id, ".json"), &run); err != nil {
		return run, safety.NewInvalidError("找不到运行记录")
	}
	return run, nil
}

func (m *Manager) Get(id string) (Run, error) {
	m.mu.Lock()
	active, ok := m.active[id]
	m.mu.Unlock()
	if ok {
		return publicRun(active), nil
	}
	run, err := m.read(id)
	return publicRun(run), err
}
func (m *Manager) List(project string) []Run {
	runs := m.history(project, 100)
	for i := range runs {
		runs[i] = publicRun(runs[i])
	}
	return runs
}

func (m *Manager) history(project string, limit int) []Run {
	entries, _ := os.ReadDir(filepath.Dir(m.path("", ".json")))
	runs := []Run{}
	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" {
			continue
		}
		run, err := m.read(strings.TrimSuffix(entry.Name(), ".json"))
		if err == nil && (project == "" || run.ProjectID == project) {
			runs = append(runs, run)
		}
	}
	sort.Slice(runs, func(i, j int) bool { return runs[i].StartedAt.After(runs[j].StartedAt) })
	if limit > 0 && limit < len(runs) {
		runs = runs[:limit]
	}
	return runs
}

func (m *Manager) Logs(id string, cursor int64, limit int) (LogPage, error) {
	page := LogPage{Lines: []LogLine{}, Next: cursor}
	if _, err := m.read(id); err != nil {
		return page, err
	}
	if cursor < 0 {
		return page, safety.NewInvalidError("日志游标无效")
	}
	if limit <= 0 || limit > 200 {
		limit = 100
	}
	f, err := os.Open(m.path(id, ".jsonl"))
	if errors.Is(err, os.ErrNotExist) {
		return page, nil
	}
	if err != nil {
		return page, err
	}
	defer f.Close()
	if _, err = f.Seek(cursor, io.SeekStart); err != nil {
		return page, err
	}
	reader := bufio.NewReader(f)
	for len(page.Lines) < limit {
		raw, err := reader.ReadBytes('\n')
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return page, err
		}
		var line LogLine
		if json.Unmarshal(raw, &line) != nil {
			return page, safety.NewInvalidError("日志游标未指向记录边界")
		}
		page.Lines = append(page.Lines, line)
		page.Next += int64(len(raw))
	}
	return page, nil
}

func (m *Manager) LogPath(id string) (string, error) {
	if _, err := m.read(id); err != nil {
		return "", err
	}
	return m.path(id, ".jsonl"), nil
}

type command struct {
	action   config.ProjectAction
	worktree projects.Worktree
	dir      string
	program  string
	args     []string
}

func (m *Manager) resolve(ctx context.Context, r Request, preview bool) (command, error) {
	snapshot, _ := m.config.Snapshot()
	project, ok := snapshot.Projects[r.ProjectID]
	action, found := snapshot.ProjectExtensions[r.ProjectID].Actions[r.ActionID]
	if !ok || !found {
		return command{}, safety.NewInvalidError("项目动作未配置")
	}
	if preview && len(action.PreviewArgs) == 0 && len(action.Steps) == 0 {
		return command{}, safety.NewInvalidError("此动作没有配置预检")
	}
	args, err := action.Arguments(r.Parameters, preview)
	if err != nil {
		return command{}, safety.NewInvalidError(err.Error())
	}
	tree, err := projects.ResolveWorktree(ctx, project.Project.LocalPath, r.WorktreeID)
	if err != nil {
		return command{}, err
	}
	root, err := filepath.EvalSymlinks(tree.Path)
	if err != nil {
		return command{}, fmt.Errorf("解析工作树目录: %w", err)
	}
	dir, err := filepath.EvalSymlinks(filepath.Join(root, action.WorkingSubdir))
	if err != nil {
		return command{}, fmt.Errorf("解析动作工作目录: %w", err)
	}
	rel, err := filepath.Rel(root, dir)
	if err != nil || !filepath.IsLocal(rel) {
		return command{}, safety.NewInvalidError("动作工作目录超出工作树")
	}
	if strings.TrimSpace(action.Program) == "" && len(action.Steps) > 0 {
		if action.Category == "release" && tree.Head == "" {
			return command{}, safety.NewInvalidError("发布需要可核对提交的 Git 工作树")
		}
		return command{action: action, worktree: tree, dir: dir}, nil
	}
	program, err := exec.LookPath(action.Program)
	if err != nil {
		return command{}, fmt.Errorf("找不到动作程序: %w", err)
	}
	switch strings.ToLower(filepath.Ext(program)) {
	case ".cmd", ".bat":
		return command{}, safety.NewInvalidError("请配置原生可执行程序及入口文件参数")
	}
	if action.Category == "release" && tree.Head == "" {
		return command{}, safety.NewInvalidError("发布需要可核对提交的 Git 工作树")
	}
	return command{action: action, worktree: tree, dir: dir, program: program, args: args}, nil
}

func (c command) timeout() time.Duration {
	if c.action.TimeoutSeconds == 0 {
		return 30 * time.Minute
	}
	return time.Duration(c.action.TimeoutSeconds) * time.Second
}

func (c command) digest(r Request, result json.RawMessage) (string, error) {
	var stable map[string]json.RawMessage
	if len(result) > 0 {
		if err := json.Unmarshal(result, &stable); err != nil {
			return "", err
		}
	}
	delete(stable, "durationMs")
	delete(stable, "duration_ms")
	return safety.DigestValue([]any{r.ProjectID, r.ActionID, c.worktree, c.action, c.program, c.args, stable})
}

type Preview struct {
	Plan   *safety.StoredPlan `json:"plan"`
	Result json.RawMessage    `json:"result,omitempty"`
}

func (m *Manager) Preview(ctx context.Context, r Request) (preview Preview, returnErr error) {
	ctx, span := m.telemetry.StartFlow(ctx, "预检项目动作")
	defer func() { telemetry.EndSpan(span, returnErr) }()
	c, err := m.resolve(ctx, r, true)
	if err != nil {
		return preview, err
	}
	if len(c.action.Steps) > 0 {
		return m.PreviewPipeline(ctx, r, c)
	}
	result, err := execute(ctx, c, func(LogLine) {})
	if err != nil {
		return preview, err
	}
	digest, err := c.digest(r, result)
	if err != nil {
		return preview, err
	}
	plan, err := safety.SavePlan(m.dataDir, "project_action", digest, map[string]string{"project_id": r.ProjectID, "action_id": r.ActionID})
	return Preview{Plan: plan, Result: result}, err
}

func (m *Manager) Start(ctx context.Context, r Request) (Run, error) {
	if err := safety.RequireConfirmed(r.Confirm, "执行项目动作"); err != nil {
		return Run{}, err
	}
	if r.Confirm.PlanID != "" && !validID(r.Confirm.PlanID) {
		return Run{}, safety.NewInvalidError("计划 ID 无效")
	}
	c, err := m.resolve(ctx, r, false)
	if err != nil {
		return Run{}, err
	}
	if r.ResumeFrom != "" {
		if _, err := m.validateResume(ctx, r, c); err != nil {
			return Run{}, err
		}
	}
	if len(c.action.Steps) > 0 {
		for _, st := range c.action.Steps {
			if st.IsRemoteSSH() {
				if _, _, err := expandRemoteStep(c.worktree.Path, c.action, st, r.Parameters); err != nil {
					return Run{}, safety.NewInvalidError(err.Error())
				}
				continue
			}
			if _, err := expandStepArgs(c.action, st.Args, r.Parameters); err != nil {
				return Run{}, safety.NewInvalidError(err.Error())
			}
			if _, _, err := validatePipelineStep(c.worktree.Path, c.dir, st); err != nil {
				return Run{}, err
			}
		}
	}
	var requestKey string
	if r.RequestID != "" {
		requestKey, err = safety.DigestValue([]any{r.ProjectID, r.ActionID, c.worktree.ID, c.args, r.RequestID})
		if err != nil {
			return Run{}, err
		}
	}
	m.mu.Lock()
	for _, prior := range m.active {
		if requestKey != "" && prior.RequestKey == requestKey {
			m.mu.Unlock()
			return publicRun(prior), nil
		}
	}
	if requestKey != "" {
		for _, prior := range m.history(r.ProjectID, 0) {
			if prior.RequestKey == requestKey {
				m.mu.Unlock()
				return publicRun(prior), nil
			}
		}
	}
	for _, prior := range m.active {
		if prior.ProjectID == r.ProjectID && prior.ActionID == r.ActionID && prior.Worktree.Path == c.worktree.Path {
			m.mu.Unlock()
			return Run{}, safety.NewBlockedError("action_running", "此工作树的同一动作正在运行")
		}
	}
	if m.closed {
		m.mu.Unlock()
		return Run{}, safety.NewBlockedError("daemon_closing", "守护进程正在退出")
	}
	if c.action.Category == "release" && r.ResumeFrom == "" && (r.Confirm.PlanID == "" || r.Confirm.PlanDigest == "") {
		m.mu.Unlock()
		return Run{}, safety.NewBlockedError("preview_required", "发布前请先执行预检")
	}
	id, err := safety.RandomHex(12)
	if err != nil {
		m.mu.Unlock()
		return Run{}, err
	}
	source := strings.TrimSpace(r.Source)
	if source == "" {
		source = "IPC 调用"
	}
	spanCtx, rootSpan := m.telemetry.StartFlow(ctx, "项目动作: "+c.action.Title)
	run := Run{ID: id, ProjectID: r.ProjectID, ActionID: r.ActionID, Worktree: c.worktree, Category: c.action.Category, Title: c.action.Title, Source: source, Status: "running", FailedStep: -1, StartedAt: time.Now().UTC(), TraceID: telemetry.TraceIDFromContext(spanCtx), RequestKey: requestKey}
	if len(c.action.Steps) > 0 {
		for _, st := range c.action.Steps {
			run.Steps = append(run.Steps, StepRun{ID: st.ID, Title: st.Title, Status: "pending"})
		}
	}
	if err = m.save(run); err != nil {
		telemetry.EndSpan(rootSpan, err)
		m.mu.Unlock()
		return Run{}, err
	}
	runCtx, cancelRun := context.WithCancel(telemetry.ExtractTraceparent(m.ctx, telemetry.InjectTraceparent(spanCtx)))
	m.active[id] = run
	m.cancels[id] = cancelRun
	m.wg.Add(1)
	m.mu.Unlock()
	m.notify(run)
	go m.run(runCtx, cancelRun, rootSpan, run, r, c)
	return publicRun(run), nil
}

func (m *Manager) run(ctx context.Context, cancelRun context.CancelFunc, rootSpan trace.Span, run Run, req Request, c command) {
	defer m.wg.Done()
	defer cancelRun()
	if len(c.action.Steps) > 0 {
		run.Result, run.Error = m.executePipeline(ctx, &run, req, c)
	} else {
		run.Result, run.Error = m.executeRun(ctx, &run, req, c)
	}
	now := time.Now().UTC()
	run.FinishedAt = &now
	run.DurationMS = now.Sub(run.StartedAt).Milliseconds()
	if errors.Is(ctx.Err(), context.Canceled) && run.Error != "" {
		run.Status = "canceled"
	} else if run.Error != "" {
		run.Status = "failed"
	} else {
		run.Status = "succeeded"
		run.ProgressPct = 100
	}
	m.mu.Lock()
	if err := m.save(run); err != nil {
		run.Status = "failed"
		run.Error = "运行记录保存失败: " + err.Error()
	}
	delete(m.active, run.ID)
	delete(m.cancels, run.ID)
	m.mu.Unlock()
	m.telemetry.Audit(ctx, "执行项目动作", req.ActionID, req.ProjectID, run.Status, map[string]string{"run_id": run.ID})
	telemetry.EndSpan(rootSpan, errorFromRun(run))
	m.notify(run)
}

func errorFromRun(r Run) error {
	if r.Error != "" {
		return errors.New(r.Error)
	}
	return nil
}

func (m *Manager) executeRun(ctx context.Context, run *Run, request Request, c command) (json.RawMessage, string) {
	if c.action.Category == "release" || request.Confirm.PlanID != "" {
		preview, err := m.resolve(ctx, request, true)
		if err != nil {
			return nil, err.Error()
		}
		result, err := execute(ctx, preview, func(LogLine) {})
		if err != nil {
			return result, err.Error()
		}
		digest, err := preview.digest(request, result)
		if err != nil {
			return result, err.Error()
		}
		lock, err := safety.AcquireLock(m.dataDir)
		if err != nil {
			return result, err.Error()
		}
		err = safety.VerifyAndConsumePlan(m.dataDir, "project_action", digest, request.Confirm, nil)
		_ = lock.Release()
		if err != nil {
			return result, err.Error()
		}
		current, err := m.resolve(ctx, request, false)
		if err != nil {
			return result, err.Error()
		}
		before, _ := c.digest(request, nil)
		after, _ := current.digest(request, nil)
		if before != after {
			return result, "动作配置或工作树已变更"
		}
	}
	if err := os.MkdirAll(filepath.Dir(m.path(run.ID, ".jsonl")), 0o700); err != nil {
		return nil, err.Error()
	}
	f, err := os.OpenFile(m.path(run.ID, ".jsonl"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err.Error()
	}
	defer f.Close()
	encoder := json.NewEncoder(f)
	var writeErr error
	var mu sync.Mutex
	lastNotification := time.Time{}
	result, err := execute(ctx, c, func(line LogLine) {
		mu.Lock()
		defer mu.Unlock()
		if writeErr == nil {
			writeErr = encoder.Encode(line)
		}
		m.emitLog(run.ID, line)
		if line.Stream == "stdout" && c.action.ProgressPrefix != "" && strings.HasPrefix(line.Text, c.action.ProgressPrefix) {
			stage := strings.TrimSpace(strings.TrimPrefix(line.Text, c.action.ProgressPrefix))
			if stage != "" && len(stage) <= 512 {
				run.Stage = stage
				m.mu.Lock()
				m.active[run.ID] = *run
				m.mu.Unlock()
			}
		}
		if time.Since(lastNotification) > 200*time.Millisecond {
			lastNotification = time.Now()
			m.notify(*run)
		}
	})
	if err == nil {
		err = writeErr
	}
	if err != nil {
		return result, redact(err.Error())
	}
	return result, ""
}

var secretLine = regexp.MustCompile(`(?i)(token|password|secret|api[_-]?key|authorization|凭据|密码)\s*[:=]`)

func execute(ctx context.Context, c command, emit func(LogLine)) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, c.timeout())
	defer cancel()
	cmd := exec.CommandContext(ctx, c.program, c.args...)
	cmd.Dir = c.dir
	cmd.WaitDelay = 2 * time.Second
	safety.HideChildWindow(cmd)
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return safety.KillProcessTree(cmd.Process.Pid)
	}
	var result json.RawMessage
	var parseErr error
	cmd.Stdout = &lineWriter{emit: func(line string) {
		if c.action.ResultPrefix != "" && strings.HasPrefix(line, c.action.ResultPrefix) {
			body := []byte(strings.TrimSpace(strings.TrimPrefix(line, c.action.ResultPrefix)))
			var data struct {
				Ok *bool `json:"ok"`
			}
			if len(body) > 128*1024 || json.Unmarshal(body, &data) != nil || data.Ok == nil {
				parseErr = errors.New("动作结果格式无效")
				return
			}
			result = redactResult(body)
			parseErr = nil
			if !*data.Ok {
				parseErr = errors.New("动作报告失败")
			}
			return
		}
		emit(LogLine{Stream: "stdout", Text: redact(line)})
	}}
	cmd.Stderr = &lineWriter{emit: func(line string) { emit(LogLine{Stream: "stderr", Text: redact(line)}) }}
	err := cmd.Run()
	cmd.Stdout.(*lineWriter).flush()
	cmd.Stderr.(*lineWriter).flush()
	if err != nil {
		return result, err
	}
	if parseErr != nil {
		return result, parseErr
	}
	if c.action.ResultPrefix != "" && len(result) == 0 {
		return nil, errors.New("动作未返回约定的结果")
	}
	return result, nil
}

func redact(line string) string {
	if secretLine.MatchString(line) {
		return "[已隐藏凭据相关输出]"
	}
	return line
}

func redactResult(raw []byte) json.RawMessage {
	var value any
	if json.Unmarshal(raw, &value) != nil {
		return nil
	}
	var clean func(any) any
	clean = func(value any) any {
		switch v := value.(type) {
		case map[string]any:
			for key, item := range v {
				if secretLine.MatchString(key + ":") {
					delete(v, key)
				} else {
					v[key] = clean(item)
				}
			}
		case []any:
			for i, item := range v {
				v[i] = clean(item)
			}
		case string:
			return redact(v)
		}
		return value
	}
	encoded, _ := json.Marshal(clean(value))
	return encoded
}

type lineWriter struct {
	buffer    []byte
	truncated bool
	emit      func(string)
}

func (w *lineWriter) Write(data []byte) (int, error) {
	size := len(data)
	for len(data) > 0 {
		i := bytes.IndexByte(data, '\n')
		part := data
		if i >= 0 {
			part = data[:i]
		}
		remaining := 256*1024 - len(w.buffer)
		if len(part) > remaining {
			w.truncated = true
			part = part[:remaining]
		}
		w.buffer = append(w.buffer, part...)
		if i < 0 {
			break
		}
		w.flush()
		data = data[i+1:]
	}
	return size, nil
}

func (w *lineWriter) flush() {
	if w.truncated {
		w.emit("[日志行超过长度限制]")
	} else if len(w.buffer) > 0 {
		w.emit(strings.TrimSuffix(string(w.buffer), "\r"))
	}
	w.buffer = w.buffer[:0]
	w.truncated = false
}
