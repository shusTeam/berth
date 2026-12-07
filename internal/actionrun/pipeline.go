package actionrun

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"berth/internal/config"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/telemetry"

	"go.opentelemetry.io/otel/trace"
)

type ApprovalRequest struct {
	ID        string    `json:"id"`
	Who       string    `json:"who"`
	ProjectID string    `json:"project_id,omitempty"`
	HostID    string    `json:"host_id"`
	EnvTag    string    `json:"env_tag"`
	Command   string    `json:"command"`
	Reason    string    `json:"reason,omitempty"`
	CreatedAt time.Time `json:"created_at"`
}

type JobSpec struct {
	Category  string
	ActionID  string
	Title     string
	ProjectID string
	Source    string
	Steps     []string
}

type JobController struct {
	m       *Manager
	runID   string
	encoder *json.Encoder
	mu      sync.Mutex
}

func (jc *JobController) Log(stream, text string) {
	line := LogLine{Stream: stream, Text: redact(text)}
	jc.mu.Lock()
	if jc.encoder != nil {
		_ = jc.encoder.Encode(line)
	}
	jc.mu.Unlock()
	jc.m.emitLog(jc.runID, line)
}

func (jc *JobController) Step(index int, status string, pct int) {
	jc.m.mu.Lock()
	r, ok := jc.m.active[jc.runID]
	if ok {
		if index >= 0 && index < len(r.Steps) {
			r.Steps[index].Status = status
			r.Stage = r.Steps[index].Title
		}
		if pct >= 0 && pct <= 100 {
			r.ProgressPct = pct
		}
		jc.m.active[jc.runID] = r
	}
	jc.m.mu.Unlock()
	if ok {
		jc.m.notify(r)
	}
}

func (m *Manager) emitLog(runID string, line LogLine) {
	m.mu.Lock()
	cb := m.onLog
	m.mu.Unlock()
	if cb != nil {
		cb(runID, line)
	}
}

// StartJob launches any daemon background task (clean, relocate, deep_scan, ssh_exec, sync, repo_op)
// under the unified task model and immediately returns its Run record.
func (m *Manager) StartJob(ctx context.Context, spec JobSpec, fn func(ctx context.Context, ctl *JobController) (result any, journalID string, undoable bool, err error)) (Run, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return Run{}, safety.NewBlockedError("daemon_closing", "守护进程正在退出")
	}
	id, err := safety.RandomHex(12)
	if err != nil {
		m.mu.Unlock()
		return Run{}, err
	}
	source := strings.TrimSpace(spec.Source)
	if source == "" {
		source = "桌面"
	}
	steps := make([]StepRun, 0, len(spec.Steps))
	for i, title := range spec.Steps {
		steps = append(steps, StepRun{ID: fmt.Sprintf("step-%d", i+1), Title: title, Status: "pending"})
	}
	spanCtx, rootSpan := m.telemetry.StartFlow(ctx, spec.Title)
	run := Run{
		ID:         id,
		ProjectID:  spec.ProjectID,
		ActionID:   spec.ActionID,
		Category:   spec.Category,
		Title:      spec.Title,
		Source:     source,
		Status:     "running",
		Steps:      steps,
		FailedStep: -1,
		StartedAt:  time.Now().UTC(),
		TraceID:    telemetry.TraceIDFromContext(spanCtx),
	}
	if err := m.save(run); err != nil {
		telemetry.EndSpan(rootSpan, err)
		m.mu.Unlock()
		return Run{}, err
	}
	jobCtx, cancelJob := context.WithCancel(telemetry.ExtractTraceparent(m.ctx, telemetry.InjectTraceparent(spanCtx)))
	m.active[id] = run
	m.cancels[id] = cancelJob
	m.wg.Add(1)
	m.mu.Unlock()
	m.notify(run)

	go func(span trace.Span) {
		var runErr error
		spanEnded := false
		defer func() {
			if !spanEnded {
				telemetry.EndSpan(span, runErr)
			}
			cancelJob()
			m.wg.Done()
		}()
		_ = os.MkdirAll(filepath.Dir(m.path(id, ".jsonl")), 0o700)
		logFile, _ := os.OpenFile(m.path(id, ".jsonl"), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
		var enc *json.Encoder
		if logFile != nil {
			defer logFile.Close()
			enc = json.NewEncoder(logFile)
		}
		ctl := &JobController{m: m, runID: id, encoder: enc}
		var res any
		var journalID string
		var undoable bool
		res, journalID, undoable, runErr = fn(jobCtx, ctl)
		telemetry.EndSpan(span, runErr)
		spanEnded = true

		m.mu.Lock()
		finalRun, exists := m.active[id]
		if !exists {
			finalRun = run
		}
		now := time.Now().UTC()
		finalRun.FinishedAt = &now
		finalRun.DurationMS = now.Sub(finalRun.StartedAt).Milliseconds()
		finalRun.JournalID = journalID
		finalRun.Undoable = undoable
		if res != nil {
			if raw, mErr := json.Marshal(res); mErr == nil {
				finalRun.Result = redactResult(raw)
			}
		}
		if errors.Is(jobCtx.Err(), context.Canceled) && runErr != nil {
			finalRun.Status = "canceled"
			finalRun.Error = "任务已取消"
			for i := range finalRun.Steps {
				switch finalRun.Steps[i].Status {
				case "running":
					finalRun.Steps[i].Status = "canceled"
				case "pending":
					finalRun.Steps[i].Status = "skipped"
				}
			}
		} else if runErr != nil {
			finalRun.Status = "failed"
			finalRun.Error = redact(runErr.Error())
			// 失败或已回滚的任务必须把步骤写回终态：正在进行的步骤记为失败，
			// 未启动的步骤记为跳过，否则界面会一直显示 running/pending。
			for i := range finalRun.Steps {
				switch finalRun.Steps[i].Status {
				case "running":
					finalRun.Steps[i].Status = "failed"
				case "pending":
					finalRun.Steps[i].Status = "skipped"
				}
			}
		} else {
			finalRun.Status = "succeeded"
			finalRun.ProgressPct = 100
			for i := range finalRun.Steps {
				if finalRun.Steps[i].Status == "pending" || finalRun.Steps[i].Status == "running" {
					finalRun.Steps[i].Status = "succeeded"
				}
			}
		}
		_ = m.save(finalRun)
		delete(m.active, id)
		delete(m.cancels, id)
		m.mu.Unlock()
		m.notify(finalRun)
	}(rootSpan)
	return publicRun(run), nil
}

// Approvals queue for pending Agent / production host operations
func (m *Manager) ListApprovals() []ApprovalRequest {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]ApprovalRequest, len(m.approvals))
	copy(out, m.approvals)
	return out
}

func (m *Manager) EnqueueApproval(req ApprovalRequest) ApprovalRequest {
	m.mu.Lock()
	if req.ID == "" {
		req.ID, _ = safety.RandomHex(8)
	}
	if req.CreatedAt.IsZero() {
		req.CreatedAt = time.Now().UTC()
	}
	m.approvals = append(m.approvals, req)
	m.mu.Unlock()
	return req
}

func (m *Manager) ResolveApproval(id string) (ApprovalRequest, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, item := range m.approvals {
		if item.ID == id {
			m.approvals = append(m.approvals[:i], m.approvals[i+1:]...)
			return item, true
		}
	}
	return ApprovalRequest{}, false
}

// Release pipeline preflight, execution, compact error extraction, and resume
type PipelinePreviewStep struct {
	ID      string   `json:"id"`
	Title   string   `json:"title"`
	Command string   `json:"command"`
	Args    []string `json:"args"`
}

type PipelinePreviewReport struct {
	Head        string                `json:"head"`
	Branch      string                `json:"branch"`
	GatesPassed []string              `json:"gates_passed"`
	Steps       []PipelinePreviewStep `json:"steps"`
}

func checkReleaseGates(ctx context.Context, tree projects.Worktree, gates []string) ([]string, error) {
	gw, err := safety.InspectGitRepo(ctx, tree.Path)
	if err != nil {
		return nil, err
	}
	passed := []string{}
	effective := gates
	if len(effective) == 0 {
		effective = []string{"clean_worktree", "pushed"}
	}
	for _, g := range effective {
		switch {
		case g == "clean_worktree":
			if gw.DirtyCount+gw.UntrackedCount > 0 {
				return nil, safety.NewBlockedError("dirty_worktree", fmt.Sprintf("工作区有 %d 个未提交改动，前置检查未通过", gw.DirtyCount+gw.UntrackedCount))
			}
			passed = append(passed, "工作区干净")
		case g == "pushed":
			if gw.AheadCount > 0 {
				return nil, safety.NewBlockedError("unpushed_commits", fmt.Sprintf("当前分支有 %d 个提交未推送，前置检查未通过", gw.AheadCount))
			}
			passed = append(passed, "改动已推送")
		case strings.HasPrefix(g, "branch:"):
			want := strings.TrimPrefix(g, "branch:")
			if gw.Branch != want {
				return nil, safety.NewBlockedError("wrong_branch", fmt.Sprintf("当前分支为 %s，要求在 %s 分支发布", gw.Branch, want))
			}
			passed = append(passed, "分支 "+want)
		}
	}
	return passed, nil
}

func containsChoice(choices []string, val string) bool {
	for _, c := range choices {
		if c == val {
			return true
		}
	}
	return false
}

func validatePipelineStep(worktreePath, defaultDir string, st config.ActionStep) (string, string, error) {
	program, err := exec.LookPath(st.Program)
	if err != nil {
		return "", "", fmt.Errorf("步骤 %s 找不到程序 %s: %w", st.Title, st.Program, err)
	}
	switch strings.ToLower(filepath.Ext(program)) {
	case ".cmd", ".bat":
		return "", "", safety.NewInvalidError("请配置原生可执行程序及入口文件参数")
	}
	root, err := filepath.EvalSymlinks(worktreePath)
	if err != nil {
		return "", "", fmt.Errorf("解析工作树目录: %w", err)
	}
	stepDir := defaultDir
	if stepDir == "" {
		stepDir = root
	}
	if strings.TrimSpace(st.WorkingSubdir) != "" {
		if filepath.IsAbs(st.WorkingSubdir) {
			return "", "", safety.NewInvalidError("动作步骤工作目录必须为项目内相对路径")
		}
		resolved, err := filepath.EvalSymlinks(filepath.Join(root, st.WorkingSubdir))
		if err != nil {
			return "", "", fmt.Errorf("解析步骤工作目录: %w", err)
		}
		rel, err := filepath.Rel(root, resolved)
		if err != nil || !filepath.IsLocal(rel) {
			return "", "", safety.NewInvalidError("动作步骤工作目录超出工作树")
		}
		stepDir = resolved
	}
	return program, stepDir, nil
}

func expandStepArgs(action config.ProjectAction, rawArgs []string, values map[string]string) ([]string, error) {
	for k, v := range values {
		param, ok := action.Parameters[k]
		if !ok {
			return nil, fmt.Errorf("未知动作参数 %s", k)
		}
		if len(param.Choices) > 0 && v != "" && !containsChoice(param.Choices, v) {
			return nil, fmt.Errorf("参数 %s 的值 %q 不在允许列表内", k, v)
		}
	}
	out := append([]string(nil), rawArgs...)
	for i, arg := range out {
		if !strings.Contains(arg, "{{") {
			continue
		}
		for name, param := range action.Parameters {
			token := "{{" + name + "}}"
			if arg == token {
				val := values[name]
				if val == "" {
					val = param.Default
				}
				if val == "" {
					return nil, fmt.Errorf("缺少参数 %s", name)
				}
				if len(param.Choices) > 0 && !containsChoice(param.Choices, val) {
					return nil, fmt.Errorf("参数 %s 的值 %q 不在允许列表内", name, val)
				}
				out[i] = val
			} else if strings.Contains(arg, token) {
				val := values[name]
				if val == "" {
					val = param.Default
				}
				if val == "" {
					return nil, fmt.Errorf("缺少参数 %s", name)
				}
				if len(param.Choices) > 0 && !containsChoice(param.Choices, val) {
					return nil, fmt.Errorf("参数 %s 的值 %q 不在允许列表内", name, val)
				}
				out[i] = strings.ReplaceAll(out[i], token, val)
			}
		}
		if strings.Contains(out[i], "{{") && strings.Contains(out[i], "}}") {
			return nil, fmt.Errorf("动作参数模板包含未声明占位符: %s", out[i])
		}
	}
	return out, nil
}

func (m *Manager) validateResume(ctx context.Context, req Request, c command) (Run, error) {
	if err := safety.RequireConfirmed(req.Confirm, "续跑项目流水线"); err != nil {
		return Run{}, err
	}
	prev, err := m.read(req.ResumeFrom)
	if err != nil {
		return Run{}, safety.NewBlockedError("invalid_resume_source", "找不到可续跑的历史运行记录: "+req.ResumeFrom)
	}
	if prev.ProjectID != req.ProjectID || prev.ActionID != req.ActionID {
		return Run{}, safety.NewBlockedError("resume_mismatch", "续跑记录与当前项目或动作不匹配")
	}
	if c.worktree.Head == "" || prev.Worktree.Head != c.worktree.Head {
		return Run{}, safety.NewBlockedError("resume_head_changed", "工作树提交已变化，禁止续跑旧流水线，请重新预检并执行")
	}
	if c.action.Category == "release" {
		if _, err := checkReleaseGates(ctx, c.worktree, c.action.Gates); err != nil {
			return Run{}, err
		}
	}
	return prev, nil
}

func (m *Manager) PreviewPipeline(ctx context.Context, r Request, c command) (Preview, error) {
	passed, err := checkReleaseGates(ctx, c.worktree, c.action.Gates)
	if err != nil {
		return Preview{}, err
	}
	steps := make([]PipelinePreviewStep, 0, len(c.action.Steps))
	for _, st := range c.action.Steps {
		if st.IsRemoteSSH() {
			_, pStep, rErr := expandRemoteStep(c.worktree.Path, c.action, st, r.Parameters)
			if rErr != nil {
				return Preview{}, safety.NewInvalidError(rErr.Error())
			}
			steps = append(steps, pStep)
			continue
		}
		if _, _, sErr := validatePipelineStep(c.worktree.Path, c.dir, st); sErr != nil {
			return Preview{}, sErr
		}
		args, aErr := expandStepArgs(c.action, st.Args, r.Parameters)
		if aErr != nil {
			return Preview{}, safety.NewInvalidError(aErr.Error())
		}
		steps = append(steps, PipelinePreviewStep{ID: st.ID, Title: st.Title, Command: st.Program, Args: args})
	}
	report := PipelinePreviewReport{
		Head:        c.worktree.Head,
		Branch:      c.worktree.Branch,
		GatesPassed: passed,
		Steps:       steps,
	}
	raw, _ := json.Marshal(report)
	digest, err := safety.DigestValue([]any{r.ProjectID, r.ActionID, c.worktree.Head, steps})
	if err != nil {
		return Preview{}, err
	}
	plan, err := safety.SavePlan(m.dataDir, "project_action", digest, map[string]string{"project_id": r.ProjectID, "action_id": r.ActionID})
	return Preview{Plan: plan, Result: raw}, err
}

var errorLinePattern = regexp.MustCompile(`(?i)(fail|error|panic|exception|fatal|trace|expected|actual|status\s*5\d\d|\.[a-z]+:\d+)`)

func extractCompactError(stepTitle string, head string, recentLines []string, runErr error) []string {
	var out []string
	out = append(out, fmt.Sprintf("FAIL %s · 固定提交 %s", stepTitle, shortSHA(head)))
	for _, line := range recentLines {
		if errorLinePattern.MatchString(line) && len(out) < 8 {
			out = append(out, "  "+strings.TrimSpace(line))
		}
	}
	if len(out) == 1 && len(recentLines) > 0 {
		start := max(0, len(recentLines)-5)
		for _, line := range recentLines[start:] {
			out = append(out, "  "+strings.TrimSpace(line))
		}
	}
	if runErr != nil && len(out) < 9 {
		out = append(out, "  错误: "+runErr.Error())
	}
	return out
}

func shortSHA(s string) string {
	if len(s) > 8 {
		return s[:8]
	}
	return s
}

func (m *Manager) executePipeline(ctx context.Context, run *Run, req Request, c command) (json.RawMessage, string) {
	if c.action.Category == "release" && req.ResumeFrom == "" {
		if _, err := checkReleaseGates(ctx, c.worktree, c.action.Gates); err != nil {
			return nil, err.Error()
		}
		var steps []PipelinePreviewStep
		for _, st := range c.action.Steps {
			if st.IsRemoteSSH() {
				_, pStep, rErr := expandRemoteStep(c.worktree.Path, c.action, st, req.Parameters)
				if rErr != nil {
					return nil, rErr.Error()
				}
				steps = append(steps, pStep)
				continue
			}
			args, aErr := expandStepArgs(c.action, st.Args, req.Parameters)
			if aErr != nil {
				return nil, aErr.Error()
			}
			steps = append(steps, PipelinePreviewStep{ID: st.ID, Title: st.Title, Command: st.Program, Args: args})
		}
		digest, err := safety.DigestValue([]any{req.ProjectID, req.ActionID, c.worktree.Head, steps})
		if err != nil {
			return nil, err.Error()
		}
		lock, err := safety.AcquireLock(m.dataDir)
		if err != nil {
			return nil, err.Error()
		}
		err = safety.VerifyAndConsumePlan(m.dataDir, "project_action", digest, req.Confirm, nil)
		_ = lock.Release()
		if err != nil {
			return nil, err.Error()
		}
	}

	var priorSteps map[string]StepRun
	if req.ResumeFrom != "" {
		prev, rErr := m.validateResume(ctx, req, c)
		if rErr != nil {
			return nil, rErr.Error()
		}
		priorSteps = map[string]StepRun{}
		for _, ps := range prev.Steps {
			if ps.Status == "succeeded" {
				priorSteps[ps.ID] = ps
			}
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
	var mu sync.Mutex
	appendLine := func(stream, text string) {
		line := LogLine{Stream: stream, Text: redact(text)}
		mu.Lock()
		_ = encoder.Encode(line)
		mu.Unlock()
		m.emitLog(run.ID, line)
	}

	total := len(c.action.Steps)
	lastUploadedRemotePath := ""
	for i, st := range c.action.Steps {
		var args []string
		var remoteExp ExpandedRemoteStep
		var stepDigest string
		if st.IsRemoteSSH() {
			var pStep PipelinePreviewStep
			var rErr error
			remoteExp, pStep, rErr = expandRemoteStep(c.worktree.Path, c.action, st, req.Parameters)
			if rErr != nil {
				run.FailedStep = i
				run.Steps[i].Status = "failed"
				return nil, rErr.Error()
			}
			stepDigest, _ = safety.DigestValue([]any{c.worktree.Head, st.ID, pStep.Command, pStep.Args})
		} else {
			var aErr error
			args, aErr = expandStepArgs(c.action, st.Args, req.Parameters)
			if aErr != nil {
				run.FailedStep = i
				run.Steps[i].Status = "failed"
				return nil, aErr.Error()
			}
			stepDigest, _ = safety.DigestValue([]any{c.worktree.Head, st.ID, st.Program, args})
		}
		run.Steps[i].InputDigest = stepDigest

		if prior, ok := priorSteps[st.ID]; ok && st.SkipIfUnchanged && prior.InputDigest == stepDigest {
			run.Steps[i].Status = "skipped"
			run.ProgressPct = (i + 1) * 100 / total
			appendLine("stdout", fmt.Sprintf("[skip] 步骤 %d/%d %s 输入与提交未变，沿用上次通过结果", i+1, total, st.Title))
			m.mu.Lock()
			m.active[run.ID] = *run
			m.mu.Unlock()
			m.notify(*run)
			continue
		}

		run.Steps[i].Status = "running"
		run.Stage = st.Title
		run.ProgressPct = i * 100 / total
		m.mu.Lock()
		m.active[run.ID] = *run
		m.mu.Unlock()
		m.notify(*run)

		startAt := time.Now()
		var stepLines []string
		var execErr error
		if st.IsRemoteSSH() {
			if remoteExp.Kind == "ssh_upload" && remoteExp.KeepPrevious && remoteExp.RemotePath != "" {
				lastUploadedRemotePath = remoteExp.RemotePath
			}
			execErr = m.executeRemotePipelineStep(ctx, remoteExp, lastUploadedRemotePath, func(l LogLine) {
				mu.Lock()
				if len(stepLines) < 200 {
					stepLines = append(stepLines, l.Text)
				}
				_ = encoder.Encode(l)
				mu.Unlock()
				m.emitLog(run.ID, l)
			})
		} else {
			program, stepDir, lErr := validatePipelineStep(c.worktree.Path, c.dir, st)
			if lErr != nil {
				run.FailedStep = i
				run.Steps[i].Status = "failed"
				run.CompactError = extractCompactError(st.Title, c.worktree.Head, nil, lErr)
				return nil, lErr.Error()
			}
			stepCmd := command{action: c.action, worktree: c.worktree, dir: stepDir, program: program, args: args}
			stepCmd.action.ResultPrefix = ""
			_, execErr = execute(ctx, stepCmd, func(l LogLine) {
				mu.Lock()
				if len(stepLines) < 200 {
					stepLines = append(stepLines, l.Text)
				}
				_ = encoder.Encode(l)
				mu.Unlock()
				m.emitLog(run.ID, l)
			})
		}
		run.Steps[i].DurationMS = time.Since(startAt).Milliseconds()
		if execErr != nil {
			run.FailedStep = i
			run.Steps[i].Status = "failed"
			run.CompactError = extractCompactError(st.Title, c.worktree.Head, stepLines, execErr)
			m.mu.Lock()
			m.active[run.ID] = *run
			m.mu.Unlock()
			return nil, fmt.Sprintf("第 %d 步「%s」失败，已停止后续步骤: %v", i+1, st.Title, execErr)
		}
		run.Steps[i].Status = "succeeded"
		run.ProgressPct = (i + 1) * 100 / total
		m.mu.Lock()
		m.active[run.ID] = *run
		m.mu.Unlock()
		m.notify(*run)
	}
	res, _ := json.Marshal(map[string]any{"ok": true, "revision": c.worktree.Head, "steps": total})
	return res, ""
}
