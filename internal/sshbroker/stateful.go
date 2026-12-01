package sshbroker

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
)

type StatefulExecResult struct {
	HostID     string `json:"host_id"`
	HostLabel  string `json:"host_label"`
	Command    string `json:"command"`
	Cwd        string `json:"cwd,omitempty"`
	ExitCode   int    `json:"exit_code"`
	Output     string `json:"output"`
	DurationMS int64  `json:"duration_ms"`
}

type statefulShell struct {
	hostID      string
	pc          *pooledConn
	sess        *gossh.Session
	stdin       io.WriteCloser
	reader      *bufio.Reader
	cwd         string
	execMu      sync.Mutex
	closeOnce   sync.Once
	releaseOnce sync.Once
}

func (ss *statefulShell) close() {
	if ss == nil {
		return
	}
	ss.closeOnce.Do(func() {
		if ss.stdin != nil {
			_ = ss.stdin.Close()
		}
		if ss.sess != nil {
			_ = ss.sess.Close()
		}
	})
}

func (m *Manager) SetOnStatefulOutput(fn func(hostID, text string)) {
	m.statefulMu.Lock()
	m.onShellOut = fn
	m.statefulMu.Unlock()
}

func (m *Manager) closeStatefulShell(hostID string) {
	m.statefulMu.Lock()
	ss := m.stateful[hostID]
	delete(m.stateful, hostID)
	m.statefulMu.Unlock()
	if ss != nil {
		ss.close()
		ss.releaseOnce.Do(func() {
			m.releaseClient(ss.pc, false)
		})
	}
}

func (m *Manager) closeAllStatefulShells() {
	m.statefulMu.Lock()
	var list []*statefulShell
	for id, ss := range m.stateful {
		list = append(list, ss)
		delete(m.stateful, id)
	}
	m.statefulMu.Unlock()
	for _, ss := range list {
		ss.close()
		ss.releaseOnce.Do(func() {
			m.releaseClient(ss.pc, false)
		})
	}
}

func (m *Manager) ensureStatefulShell(ctx context.Context, h HostEntry) (*statefulShell, error) {
	m.statefulMu.Lock()
	if existing, ok := m.stateful[h.ID]; ok && existing != nil {
		m.statefulMu.Unlock()
		return existing, nil
	}
	m.statefulMu.Unlock()

	pc, _, err := m.acquireClient(ctx, h)
	if err != nil {
		return nil, err
	}
	sess, err := pc.client.NewSession()
	if err != nil {
		m.releaseClient(pc, true)
		return nil, err
	}
	stdin, err := sess.StdinPipe()
	if err != nil {
		_ = sess.Close()
		m.releaseClient(pc, false)
		return nil, err
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		_ = sess.Close()
		m.releaseClient(pc, false)
		return nil, err
	}
	sess.Stderr = nil
	if err := sess.Start("sh -s 2>&1"); err != nil {
		_ = stdin.Close()
		_ = sess.Close()
		m.releaseClient(pc, false)
		return nil, err
	}

	ss := &statefulShell{
		hostID: h.ID,
		pc:     pc,
		sess:   sess,
		stdin:  stdin,
		reader: bufio.NewReaderSize(stdout, 32*1024),
	}

	m.statefulMu.Lock()
	if m.stateful == nil {
		m.stateful = map[string]*statefulShell{}
	}
	if prev, ok := m.stateful[h.ID]; ok && prev != nil {
		m.statefulMu.Unlock()
		ss.close()
		m.releaseClient(pc, false)
		return prev, nil
	}
	m.stateful[h.ID] = ss
	m.statefulMu.Unlock()
	return ss, nil
}

// ExecStateful executes a command inside a persistent per-host POSIX shell, preserving working directory and exported environment variables across calls.
func (m *Manager) ExecStateful(ctx context.Context, idOrName, command string, tok safety.ConfirmToken) (StatefulExecResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "执行远程命令")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	trimmed := strings.TrimSpace(command)
	if trimmed == "" {
		retErr = safety.NewInvalidError("远程命令不能为空")
		return StatefulExecResult{}, retErr
	}
	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return StatefulExecResult{}, err
	}
	if (h.RequireConfirm || h.EnvTag == "prod") && !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, fmt.Sprintf("在生产主机 %s 执行有状态命令", h.Name)); err != nil {
			retErr = err
			return StatefulExecResult{}, err
		}
	}

	start := time.Now()
	for attempt := 0; attempt < 2; attempt++ {
		ss, sErr := m.ensureStatefulShell(ctx, h)
		if sErr != nil {
			retErr = sErr
			return StatefulExecResult{}, sErr
		}
		out, cwd, exitCode, runErr := ss.runMarked(ctx, trimmed)
		if runErr != nil {
			m.closeStatefulShell(h.ID)
			if attempt == 0 {
				continue
			}
			retErr = runErr
			return StatefulExecResult{}, runErr
		}
		m.statefulMu.Lock()
		cb := m.onShellOut
		m.statefulMu.Unlock()
		if cb != nil {
			cb(h.ID, fmt.Sprintf("\r\n$ %s\r\n%s\r\n", trimmed, strings.ReplaceAll(out, "\n", "\r\n")))
		}
		res := StatefulExecResult{
			HostID:     h.ID,
			HostLabel:  h.Name,
			Command:    trimmed,
			Cwd:        cwd,
			ExitCode:   exitCode,
			Output:     out,
			DurationMS: time.Since(start).Milliseconds(),
		}
		m.tel.Audit(ctx, "执行远程命令", "ssh_exec_stateful", h.ID, "ok", map[string]string{
			"exit": strconv.Itoa(exitCode),
			"cwd":  cwd,
		})
		return res, nil
	}
	retErr = fmt.Errorf("有状态 Shell 执行失败")
	return StatefulExecResult{}, retErr
}

func (ss *statefulShell) runMarked(ctx context.Context, command string) (string, string, int, error) {
	ss.execMu.Lock()
	defer ss.execMu.Unlock()

	markerHex, _ := safety.RandomHex(8)
	if markerHex == "" {
		markerHex = strconv.FormatInt(time.Now().UnixNano(), 16)
	}
	marker := "__BERTH_DONE_" + markerHex + "__"
	payload := fmt.Sprintf("{\n%s\n}\n__berth_ec=$?\nprintf '\\n%s:%%d:%%s\\n' \"$__berth_ec\" \"$(pwd 2>/dev/null)\"\n", command, marker)

	type readRes struct {
		out  string
		cwd  string
		code int
		err  error
	}
	resCh := make(chan readRes, 1)
	go func() {
		if _, wErr := ss.stdin.Write([]byte(payload)); wErr != nil {
			resCh <- readRes{err: wErr}
			return
		}
		var buf bytes.Buffer
		prefix := marker + ":"
		for {
			line, rErr := ss.reader.ReadString('\n')
			trimmedLine := strings.TrimRight(line, "\r\n")
			if strings.HasPrefix(trimmedLine, prefix) {
				rest := strings.TrimPrefix(trimmedLine, prefix)
				codeStr, cwdStr, _ := strings.Cut(rest, ":")
				ec, _ := strconv.Atoi(codeStr)
				outStr := strings.TrimSuffix(buf.String(), "\n")
				outStr = strings.TrimSuffix(outStr, "\r")
				ss.cwd = cwdStr
				resCh <- readRes{out: outStr, cwd: cwdStr, code: ec}
				return
			}
			if line != "" {
				buf.WriteString(line)
			}
			if rErr != nil {
				resCh <- readRes{err: rErr}
				return
			}
		}
	}()

	select {
	case <-ctx.Done():
		ss.close()
		return "", "", -1, ctx.Err()
	case r := <-resCh:
		return r.out, r.cwd, r.code, r.err
	}
}
