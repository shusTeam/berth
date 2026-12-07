package ipc

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"berth/internal/safety"
)

func TestDispatchLineEnforcesPerRequestSandboxAndDataDirConstraint(t *testing.T) {
	ctx := context.Background()
	prodDir := t.TempDir()
	otherDir := t.TempDir()

	var dispatchedMethods []string
	srv, err := StartServer(prodDir, nil, func(_ context.Context, method string, _ json.RawMessage) (any, error) {
		dispatchedMethods = append(dispatchedMethods, method)
		return map[string]any{"ok": true}, nil
	})
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	defer srv.Close()

	// 1. 同一数据目录且同一持久 token 下，若服务端处于正式模式 (isSandbox=false)，
	//    带有 RequireSandbox=true 的客户端写请求必须在服务端 dispatchLine 分发前被 ExitBlocked 拦截，且 handler 零调用。
	srv.SetSandboxModeForTest(false)
	sandboxClient, err := NewClient(prodDir)
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	sandboxClient.SetRequireSandbox(true)

	if _, _, callErr := sandboxClient.Call(ctx, "project.up", map[string]any{"id": "demo", "confirmed": true}); safety.ExitCodeOf(callErr) != safety.ExitBlocked {
		t.Fatalf("expected ExitBlocked when sandbox client hits release daemon dispatchLine, got %v", callErr)
	}
	if len(dispatchedMethods) != 0 {
		t.Fatalf("expected handler NOT called when sandbox requirement fails, got %v", dispatchedMethods)
	}

	// 2. 服务端切换为沙箱模式后，若请求中的 ExpectedDataDir 与服务端目录不一致，也必须在分发前阻断。
	srv.SetSandboxModeForTest(true)
	tok, err := ReadToken(prodDir)
	if err != nil {
		t.Fatalf("ReadToken: %v", err)
	}
	rawMismatchReq, err := json.Marshal(Request{
		JSONRPC:         "2.0",
		Protocol:        ProtocolVersion,
		Token:           tok,
		RequireSandbox:  true,
		ExpectedDataDir: otherDir,
		Method:          "project.up",
		ID:              2,
	})
	if err != nil {
		t.Fatal(err)
	}
	resp := srv.dispatchLine(rawMismatchReq)
	if resp.Error == nil || resp.Error.ExitCode != safety.ExitBlocked || !strings.Contains(resp.Error.Message, "数据目录不匹配") {
		t.Fatalf("expected ExitBlocked data_dir mismatch from dispatchLine, got %+v", resp.Error)
	}
	if len(dispatchedMethods) != 0 {
		t.Fatalf("expected handler NOT called when ExpectedDataDir mismatches, got %v", dispatchedMethods)
	}

	// 3. 路径等价但带分隔符/大小写差异的沙箱客户端请求可正常送达 handler。
	variantDir := prodDir + string(os.PathSeparator) + "."
	rawValidReq, err := json.Marshal(Request{
		JSONRPC:         "2.0",
		Protocol:        ProtocolVersion,
		Token:           tok,
		RequireSandbox:  true,
		ExpectedDataDir: filepath.Clean(variantDir),
		Method:          "ping",
		ID:              3,
	})
	if err != nil {
		t.Fatal(err)
	}
	respOK := srv.dispatchLine(rawValidReq)
	if respOK.Error != nil {
		t.Fatalf("expected valid sandbox request to pass dispatchLine, got %+v", respOK.Error)
	}
	if len(dispatchedMethods) != 1 || dispatchedMethods[0] != "ping" {
		t.Fatalf("expected ping dispatched once, got %v", dispatchedMethods)
	}
}
