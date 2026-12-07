//go:build !berth_sandbox

package core

import (
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestReleaseBuildDoesNotReferenceSandboxPackage(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("go", "list", "-deps", "./cmd/berth-gui")
	cmd.Dir = root
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go list failed: %v (%s)", err, string(out))
	}
	for _, line := range strings.Split(string(out), "\n") {
		dep := strings.TrimSpace(line)
		if dep == "berth/internal/sandbox" || dep == "berth/internal/sshbroker/sshtest" {
			t.Fatalf("正式构建依赖图中出现测试/沙箱包: %s", dep)
		}
	}
}
