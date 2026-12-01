package sshbroker

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

// 主机备注必须随 SaveHost 写入 managed/ssh.toml，并能在 List 中读回，
// 否则界面保存后行内无法展示备注。
func TestSaveHostPersistsNote(t *testing.T) {
	dataDir := t.TempDir()
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(context.Background())
	m := NewManager(dataDir, tel, nil)
	defer m.Close()

	view, err := m.SaveHost(context.Background(), HostEntry{
		Name: "边缘节点", Host: "edge.example.invalid", Port: 22, User: "root",
		AuthMode: "agent", EnvTag: "dev", Note: "主力边缘节点",
	}, "", safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatal(err)
	}
	if view.Note != "主力边缘节点" {
		t.Fatalf("返回视图缺少备注: %+v", view)
	}
	raw, err := os.ReadFile(filepath.Join(dataDir, "managed", "ssh.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "主力边缘节点") {
		t.Fatalf("managed/ssh.toml 未写入备注:\n%s", raw)
	}
	hosts, err := m.List()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, h := range hosts {
		if h.ID == view.ID && h.Note == "主力边缘节点" {
			found = true
		}
	}
	if !found {
		t.Fatalf("List 读回缺少备注: %+v", hosts)
	}
}
