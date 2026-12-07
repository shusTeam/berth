//go:build darwin

package core

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// HydratePlatformEnv supplements PATH on macOS when launched from Finder/Dock/launchd
// where LaunchServices provides only a minimal /usr/bin:/bin:/usr/sbin:/sbin PATH.
func HydratePlatformEnv() {
	curPath := os.Getenv("PATH")
	var merged []string
	seen := map[string]bool{}
	add := func(dir string) {
		d := strings.TrimSpace(dir)
		if d == "" || seen[d] {
			return
		}
		seen[d] = true
		merged = append(merged, d)
	}
	for _, part := range strings.Split(curPath, string(os.PathListSeparator)) {
		add(part)
	}

	// Read user's non-interactive login shell PATH when not running inside test sandbox.
	if os.Getenv("BERTH_SANDBOX") == "" {
		shell := strings.TrimSpace(os.Getenv("SHELL"))
		if shell == "" || !filepath.IsAbs(shell) {
			shell = "/bin/zsh"
		}
		if fi, err := os.Stat(shell); err == nil && !fi.IsDir() {
			ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			cmd := exec.CommandContext(ctx, shell, "-l", "-c", `printf '%s' "$PATH"`)
			var out bytes.Buffer
			cmd.Stdout = &out
			if err := cmd.Run(); err == nil {
				for _, part := range strings.Split(out.String(), string(os.PathListSeparator)) {
					add(part)
				}
			}
			cancel()
		}
	}

	home, _ := os.UserHomeDir()
	candidates := []string{
		"/opt/homebrew/bin",
		"/opt/homebrew/sbin",
		"/usr/local/bin",
		"/usr/local/sbin",
		"/Applications/Docker.app/Contents/Resources/bin",
	}
	if home != "" {
		candidates = append(candidates,
			filepath.Join(home, ".orbstack", "bin"),
			filepath.Join(home, ".docker", "bin"),
			filepath.Join(home, ".local", "bin"),
			filepath.Join(home, ".local", "share", "mise", "shims"),
			filepath.Join(home, ".cargo", "bin"),
			filepath.Join(home, "go", "bin"),
			filepath.Join(home, "Library", "pnpm"),
		)
	}
	for _, dir := range candidates {
		if seen[dir] {
			continue
		}
		if fi, err := os.Stat(dir); err == nil && fi.IsDir() {
			add(dir)
		}
	}
	if len(merged) > 0 {
		_ = os.Setenv("PATH", strings.Join(merged, string(os.PathListSeparator)))
	}
}
