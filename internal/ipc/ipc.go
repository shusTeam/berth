package ipc

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

const ProtocolVersion = 1

type HandlerFunc func(ctx context.Context, method string, params json.RawMessage) (any, error)

type Request struct {
	JSONRPC         string          `json:"jsonrpc"`
	Protocol        int             `json:"protocol"`
	Token           string          `json:"token"`
	RequireSandbox  bool            `json:"require_sandbox,omitempty"`
	ExpectedDataDir string          `json:"expected_data_dir,omitempty"`
	Traceparent     string          `json:"traceparent,omitempty"`
	Method          string          `json:"method"`
	Params          json.RawMessage `json:"params,omitempty"`
	ID              uint64          `json:"id"`
}

type RPCError struct {
	Code     int    `json:"code"`
	Message  string `json:"message"`
	ExitCode int    `json:"exit_code"`
}

type Response struct {
	JSONRPC  string          `json:"jsonrpc"`
	Protocol int             `json:"protocol"`
	TraceID  string          `json:"trace_id,omitempty"`
	Result   json.RawMessage `json:"result,omitempty"`
	Error    *RPCError       `json:"error,omitempty"`
	ID       uint64          `json:"id"`
}

type Server struct {
	dataDir   string
	token     string
	isSandbox bool
	tel       *telemetry.Manager
	handler   HandlerFunc
	ln        platformListener
	closed    atomic.Bool
	wg        sync.WaitGroup
}

type platformListener interface {
	Accept() (io.ReadWriteCloser, error)
	Close() error
	Endpoint() string
}

func TokenPath(dataDir string) string {
	return filepath.Join(dataDir, "state", "ipc.token")
}

func EnsureToken(dataDir string) (string, error) {
	p := TokenPath(dataDir)
	if raw, err := os.ReadFile(p); err == nil {
		tok := strings.TrimSpace(string(raw))
		if len(tok) >= 32 {
			return tok, nil
		}
	}
	tok, err := safety.RandomHex(32)
	if err != nil {
		return "", err
	}
	if err := safety.WriteFileAtomic(p, []byte(tok+"\n"), 0o600); err != nil {
		return "", err
	}
	return tok, nil
}

func ReadToken(dataDir string) (string, error) {
	raw, err := os.ReadFile(TokenPath(dataDir))
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(raw)), nil
}

func StartServer(dataDir string, tel *telemetry.Manager, handler HandlerFunc) (*Server, error) {
	tok, err := EnsureToken(dataDir)
	if err != nil {
		return nil, err
	}
	ln, err := listenPlatform(dataDir)
	if err != nil {
		return nil, err
	}
	s := &Server{
		dataDir:   dataDir,
		token:     tok,
		isSandbox: defaultSandboxMode,
		tel:       tel,
		handler:   handler,
		ln:        ln,
	}
	s.wg.Add(1)
	go s.acceptLoop()
	return s, nil
}

// SetSandboxModeForTest 允许测试显式切换服务端的沙箱构建身份标记。
func (s *Server) SetSandboxModeForTest(enabled bool) {
	if s != nil {
		s.isSandbox = enabled
	}
}

func sameIPCDataDir(a, b string) bool {
	ca := strings.TrimSpace(a)
	cb := strings.TrimSpace(b)
	if ca == "" || cb == "" {
		return false
	}
	if absA, err := filepath.Abs(ca); err == nil {
		ca = absA
	}
	if absB, err := filepath.Abs(cb); err == nil {
		cb = absB
	}
	ca = filepath.Clean(ca)
	cb = filepath.Clean(cb)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

func (s *Server) Endpoint() string {
	if s == nil || s.ln == nil {
		return ""
	}
	return s.ln.Endpoint()
}

func (s *Server) Close() error {
	if s == nil {
		return nil
	}
	s.closed.Store(true)
	var err error
	if s.ln != nil {
		err = s.ln.Close()
	}
	s.wg.Wait()
	return err
}

func (s *Server) acceptLoop() {
	defer s.wg.Done()
	for !s.closed.Load() {
		conn, err := s.ln.Accept()
		if err != nil {
			if s.closed.Load() {
				return
			}
			continue
		}
		s.wg.Add(1)
		go func(c io.ReadWriteCloser) {
			defer s.wg.Done()
			defer c.Close()
			s.serveConn(c)
		}(conn)
	}
}

func (s *Server) serveConn(conn io.ReadWriteCloser) {
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(strings.TrimSpace(string(line))) == 0 {
			continue
		}
		resp := s.dispatchLine(line)
		out, err := json.Marshal(resp)
		if err != nil {
			continue
		}
		_, _ = conn.Write(append(out, '\n'))
	}
}

func (s *Server) dispatchLine(line []byte) Response {
	var req Request
	if err := json.Unmarshal(line, &req); err != nil {
		return Response{
			JSONRPC:  "2.0",
			Protocol: ProtocolVersion,
			Error:    &RPCError{Code: -32700, Message: "JSON 解析失败", ExitCode: safety.ExitInvalid},
		}
	}
	if req.JSONRPC != "2.0" || req.Protocol != ProtocolVersion {
		return Response{
			JSONRPC:  "2.0",
			Protocol: ProtocolVersion,
			ID:       req.ID,
			Error:    &RPCError{Code: -32600, Message: "IPC 协议版本不兼容，请升级或重启常驻进程", ExitCode: safety.ExitInvalid},
		}
	}
	if subtle.ConstantTimeCompare([]byte(req.Token), []byte(s.token)) != 1 {
		return Response{
			JSONRPC:  "2.0",
			Protocol: ProtocolVersion,
			ID:       req.ID,
			Error:    &RPCError{Code: -32001, Message: "IPC 令牌校验失败，拒绝访问", ExitCode: safety.ExitBlocked},
		}
	}
	if req.RequireSandbox && !s.isSandbox {
		return Response{
			JSONRPC:  "2.0",
			Protocol: ProtocolVersion,
			ID:       req.ID,
			Error:    &RPCError{Code: -32002, Message: "正式守护进程拒绝执行来自沙箱客户端的请求", ExitCode: safety.ExitBlocked},
		}
	}
	if req.ExpectedDataDir != "" && !sameIPCDataDir(s.dataDir, req.ExpectedDataDir) {
		return Response{
			JSONRPC:  "2.0",
			Protocol: ProtocolVersion,
			ID:       req.ID,
			Error:    &RPCError{Code: -32003, Message: fmt.Sprintf("IPC 守护进程数据目录不匹配: 期望 %s，实际 %s", req.ExpectedDataDir, s.dataDir), ExitCode: safety.ExitBlocked},
		}
	}

	ctx := telemetry.ExtractTraceparent(context.Background(), req.Traceparent)
	ctx, span := s.tel.StartFlow(ctx, "执行 CLI 命令")
	resVal, err := s.handler(ctx, req.Method, req.Params)
	telemetry.EndSpan(span, err)
	traceID := telemetry.TraceIDFromContext(ctx)

	var rawRes json.RawMessage
	if resVal != nil {
		b, mErr := json.Marshal(resVal)
		if mErr != nil && err == nil {
			return Response{
				JSONRPC:  "2.0",
				Protocol: ProtocolVersion,
				TraceID:  traceID,
				ID:       req.ID,
				Error:    &RPCError{Code: -32603, Message: mErr.Error(), ExitCode: safety.ExitInvalid},
			}
		}
		if mErr == nil {
			rawRes = b
		}
	}
	if err != nil {
		return Response{
			JSONRPC:  "2.0",
			Protocol: ProtocolVersion,
			TraceID:  traceID,
			Result:   rawRes,
			ID:       req.ID,
			Error: &RPCError{
				Code:     -32000,
				Message:  err.Error(),
				ExitCode: safety.ExitCodeOf(err),
			},
		}
	}
	return Response{
		JSONRPC:  "2.0",
		Protocol: ProtocolVersion,
		TraceID:  traceID,
		Result:   rawRes,
		ID:       req.ID,
	}
}

type Client struct {
	dataDir        string
	token          string
	requireSandbox bool
	nextID         atomic.Uint64
}

func NewClient(dataDir string) (*Client, error) {
	tok, err := ReadToken(dataDir)
	if err != nil {
		return nil, err
	}
	return &Client{dataDir: dataDir, token: tok, requireSandbox: defaultSandboxMode}, nil
}

func NewClientWithToken(dataDir, token string) *Client {
	return &Client{dataDir: dataDir, token: token, requireSandbox: defaultSandboxMode}
}

// SetRequireSandbox 设置客户端是否在每笔请求中强制要求服务端为匹配数据目录的沙箱守护进程。
func (c *Client) SetRequireSandbox(enabled bool) {
	if c != nil {
		c.requireSandbox = enabled
	}
}

const maxIPCResponseBytes = 32 * 1024 * 1024

func (c *Client) Call(ctx context.Context, method string, params any) (json.RawMessage, string, error) {
	conn, err := dialPlatform(ctx, c.dataDir)
	if err != nil {
		return nil, "", err
	}
	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = conn.Close()
		case <-done:
		}
	}()
	defer func() {
		close(done)
		_ = conn.Close()
	}()

	var rawParams json.RawMessage
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			return nil, "", err
		}
		rawParams = b
	}
	id := c.nextID.Add(1)
	req := Request{
		JSONRPC:     "2.0",
		Protocol:    ProtocolVersion,
		Token:       c.token,
		Traceparent: telemetry.InjectTraceparent(ctx),
		Method:      method,
		Params:      rawParams,
		ID:          id,
	}
	if c.requireSandbox {
		req.RequireSandbox = true
		req.ExpectedDataDir = c.dataDir
	}
	reqBytes, err := json.Marshal(req)
	if err != nil {
		return nil, "", err
	}
	if _, err := conn.Write(append(reqBytes, '\n')); err != nil {
		if ctx.Err() != nil {
			return nil, "", ctx.Err()
		}
		return nil, "", err
	}
	reader := bufio.NewReaderSize(io.LimitReader(conn, maxIPCResponseBytes+1), 64*1024)
	line, err := reader.ReadBytes('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		if ctx.Err() != nil {
			return nil, "", ctx.Err()
		}
		return nil, "", err
	}
	if ctx.Err() != nil {
		return nil, "", ctx.Err()
	}
	if len(line) > maxIPCResponseBytes {
		return nil, "", safety.NewInvalidError("守护进程响应超过 32 MiB 上限")
	}
	var resp Response
	if err := json.Unmarshal(line, &resp); err != nil {
		return nil, "", fmt.Errorf("解析守护进程响应失败: %w", err)
	}
	if resp.Error != nil {
		return resp.Result, resp.TraceID, &safety.CodedError{
			Code:    resp.Error.ExitCode,
			Reason:  "rpc_error",
			Message: resp.Error.Message,
		}
	}
	return resp.Result, resp.TraceID, nil
}
