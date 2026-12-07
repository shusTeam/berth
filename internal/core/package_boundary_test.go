package core

import (
	"bytes"
	"encoding/json"
	"io"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestPackageBoundaries(t *testing.T) {
	const prefix = "berth/internal/"
	adapters := map[string]bool{"cli": true, "desktop": true}
	domains := map[string]bool{"projects": true, "placement": true, "sshbroker": true, "supervisor": true}
	// Existing edges at the RC baseline. Removing them needs a coordinated change
	// in the domain packages and their callers.
	baseline := map[[2]string]bool{{"placement", "projects"}: true, {"supervisor", "projects"}: true}
	actual := map[[2]string]bool{}
	for _, platform := range []struct{ goos, goarch string }{{"windows", "amd64"}, {"darwin", "arm64"}} {
		cmd := exec.CommandContext(t.Context(), "go", "list", "-json", "./internal/...")
		cmd.Dir = filepath.Join("..", "..")
		cmd.Env = append(cmd.Environ(), "GOOS="+platform.goos, "GOARCH="+platform.goarch, "CGO_ENABLED=1")
		out, err := cmd.Output()
		if err != nil {
			if failure, ok := err.(*exec.ExitError); ok {
				t.Fatalf("go list %s: %v\n%s", platform.goos, err, failure.Stderr)
			}
			t.Fatalf("go list %s: %v", platform.goos, err)
		}
		decoder := json.NewDecoder(bytes.NewReader(out))
		for {
			var pkg struct {
				ImportPath string
				Imports    []string
			}
			if err := decoder.Decode(&pkg); err == io.EOF {
				break
			} else if err != nil {
				t.Fatal(err)
			}
			from := strings.TrimPrefix(pkg.ImportPath, prefix)
			for _, imp := range pkg.Imports {
				if !strings.HasPrefix(imp, prefix) {
					continue
				}
				to, _, _ := strings.Cut(strings.TrimPrefix(imp, prefix), "/")
				owner, _, _ := strings.Cut(from, "/")
				if owner == to {
					continue
				}
				if adapters[to] || (owner == "cli" && to == "core") {
					t.Errorf("%s: %s imports adapter dependency %s", platform.goos, pkg.ImportPath, imp)
				}
				if domains[owner] && (domains[to] || to == "core") {
					edge := [2]string{owner, to}
					actual[edge] = true
					if !baseline[edge] {
						t.Errorf("%s: %s imports %s across domain boundaries", platform.goos, pkg.ImportPath, imp)
					}
				}
			}
		}
	}
	for edge := range baseline {
		if !actual[edge] {
			t.Errorf("remove obsolete baseline dependency %s -> %s", edge[0], edge[1])
		}
	}
}
