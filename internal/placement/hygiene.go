package placement

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

var (
	dupToolsList = []string{"go", "node", "npm", "pnpm", "python", "pip", "uv", "java", "javac", "cargo", "rustc"}
	toolchainIDs = []struct {
		id     string
		verArg []string
	}{
		{"go", []string{"version"}},
		{"node", []string{"--version"}},
		{"pnpm", []string{"--version"}},
		{"python", []string{"--version"}},
		{"uv", []string{"--version"}},
		{"git", []string{"--version"}},
		{"gh", []string{"--version"}},
		{"docker", []string{"--version"}},
		{"mise", []string{"--version"}},
		{"ghq", []string{"--version"}},
	}
	runtimeEnvVars = []string{
		"NVM_HOME", "NVM_SYMLINK", "JAVA_HOME", "CARGO_HOME", "RUSTUP_HOME",
		"UV_PYTHON_INSTALL_DIR", "UV_TOOL_DIR", "UV_TOOL_BIN_DIR", "GOROOT",
		"ANDROID_HOME", "ANDROID_SDK_ROOT", "SCOOP", "BUN_INSTALL", "DOTNET_ROOT",
		"CONDA_PREFIX", "XDG_CACHE_HOME", "HF_HOME", "PLAYWRIGHT_BROWSERS_PATH",
		"CONDA_PKGS_DIRS", "CONDA_ENVS_PATH", "SCOOP_CACHE", "ANDROID_USER_HOME",
		"ANDROID_AVD_HOME", "MAVEN_REPO_LOCAL", "DENO_DIR",
	}
	runtimeTailStrips = [][]string{
		{"resources", "app", "bin"},
		{"cmdline-tools", "latest", "bin"},
		{"mingw64", "bin"},
		{"bin"}, {"cmd"}, {"scripts"}, {"condabin"}, {"shims"}, {"platform-tools"}, {"emulator"},
	}
	wslExperimentalKeys = map[string]bool{
		"automemoryreclaim":     true,
		"sparsevhd":             true,
		"networkingmode":        true,
		"dnsTunneling":          true,
		"dnstunneling":          true,
		"firewall":              true,
		"autoproxy":             true,
		"hostaddressloopback":   true,
		"ignoredports":          true,
		"besteffortdnsParsing":  true,
		"besteffortdnsparsing":  true,
	}
)

type ToolchainItem struct {
	ID         string   `json:"id"`
	Installed  bool     `json:"installed"`
	Version    string   `json:"version,omitempty"`
	ActivePath string   `json:"active_path,omitempty"`
	Media      string   `json:"media"`
	Duplicates []string `json:"duplicates,omitempty"`
}

func (m *Manager) TaskLayout(taskID string) (map[string]any, error) {
	if err := ValidateTaskID(taskID); err != nil {
		return nil, err
	}
	pol, err := m.LoadPolicy()
	if err != nil {
		return nil, err
	}
	if pol == nil || len(pol.Environment) == 0 {
		return nil, safety.NewBlockedError("no_confirmed_policy", "尚无已确认的本机缓存布局策略，请先执行 placement audit 与 apply")
	}
	for _, p := range pol.Environment {
		if err := assertUsableParent(p); err != nil {
			return nil, err
		}
	}
	dg, _ := safety.DigestValue(pol)
	out := map[string]any{
		"task_id":       taskID,
		"environment":   pol.Environment,
		"created":       false,
		"moved":         false,
		"policy_digest": dg,
	}
	snap, _ := m.cfg.Snapshot()
	if snap.Workspace.TaskRoot != "" {
		base := expandLocation(snap.Workspace.TaskRoot, m.homeDir)
		if err := assertUsableParent(base); err != nil {
			return nil, err
		}
		out["task_directories"] = map[string]string{
			"build": filepath.Join(base, taskID, "build"),
			"temp":  filepath.Join(base, taskID, "temp"),
			"cache": filepath.Join(base, taskID, "cache"),
		}
	}
	return out, nil
}

func assertUsableParent(target string) error {
	if runtime.GOOS == "darwin" && strings.HasPrefix(target, "/Volumes/") {
		parts := strings.Split(strings.TrimPrefix(target, "/Volumes/"), "/")
		if len(parts) > 0 && parts[0] != "" {
			volRoot := filepath.Join("/Volumes", parts[0])
			if _, err := os.Stat(volRoot); err != nil {
				return safety.NewBlockedError("unmounted_volume", "目标外置卷未挂载，拒绝创建伪挂载点: "+volRoot)
			}
		}
	}
	anc := existingAncestor(target)
	fi, err := os.Stat(anc)
	if err != nil || !fi.IsDir() {
		return safety.NewBlockedError("unusable_parent", "缓存路径缺少可用父目录: "+target)
	}
	return nil
}

func scanDuplicateTools(pathValue string) []PlacementItem {
	exts := []string{""}
	if runtime.GOOS == "windows" {
		exts = []string{".exe", ".cmd", ".bat", ""}
	}
	dirs := strings.Split(pathValue, string(os.PathListSeparator))
	var out []PlacementItem
	for _, tool := range dupToolsList {
		var hits []string
		seen := map[string]bool{}
		for _, rawDir := range dirs {
			folder := strings.TrimSpace(rawDir)
			if folder == "" || strings.Contains(strings.ToLower(folder), "windowsapps") {
				continue
			}
			expFolder := expandWindowsPercent(folder)
			for _, ext := range exts {
				cand := filepath.Join(expFolder, tool+ext)
				fi, err := os.Stat(cand)
				if err == nil && !fi.IsDir() {
					realDir := resolveRealPath(filepath.Dir(cand))
					key := normPath(realDir)
					if !seen[key] {
						seen[key] = true
						hits = append(hits, cand)
					}
					break
				}
			}
		}
		if len(hits) > 1 {
			out = append(out, PlacementItem{
				ID:          "dup:" + tool,
				Label:       fmt.Sprintf("%s 在 PATH 上存在 %d 份安装", tool, len(hits)),
				Kind:        "dup",
				CurrentPath: hits[0],
				Media:       "-",
				Problem:     true,
				Details:     hits,
				Note:        fmt.Sprintf("当前生效：%s；建议移除多余 PATH 条目或统一用 mise 管理", hits[0]),
			})
		}
	}
	return out
}

func (m *Manager) scanHDDRuntimeDirs(userEnv, machEnv map[string]string, hotRoot string) []PlacementItem {
	candidates := map[string]bool{}
	lookup := mergedEnvLookup(userEnv, machEnv)
	expand := func(raw string) string {
		return expandLocationWithEnv(raw, m.homeDir, lookup)
	}
	collectFromPath := func(raw string) {
		for _, entry := range strings.Split(raw, string(os.PathListSeparator)) {
			e := strings.TrimSpace(entry)
			if e == "" || strings.Contains(strings.ToLower(e), "windowsapps") {
				continue
			}
			exp := expand(e)
			if unexpandedVarRe.MatchString(exp) {
				// 变量在注入环境表中也展开不了（未定义），保留跳过。
				continue
			}
			realP := resolveRealPath(exp)
			if fi, err := os.Stat(realP); err == nil && fi.IsDir() {
				root := stripRuntimeTail(realP)
				if m.media.MediaOf(root) == "hdd" && !isSystemProtectedDir(root) {
					candidates[root] = true
				}
			}
		}
	}
	collectFromPath(userEnv[pathVarName()])
	collectFromPath(machEnv[pathVarName()])

	mergedVars := map[string]string{}
	for k, v := range machEnv {
		mergedVars[strings.ToUpper(k)] = v
	}
	for k, v := range userEnv {
		mergedVars[strings.ToUpper(k)] = v
	}
	for _, varName := range runtimeEnvVars {
		val := strings.TrimSpace(mergedVars[varName])
		if val == "" {
			continue
		}
		exp := expand(val)
		if unexpandedVarRe.MatchString(exp) {
			continue
		}
		realP := resolveRealPath(exp)
		fi, err := os.Stat(realP)
		// 只纳管目录，指向文件的变量不算
		if err != nil || !fi.IsDir() {
			continue
		}
		root := stripRuntimeTail(realP)
		if m.media.MediaOf(root) == "hdd" && !isSystemProtectedDir(root) {
			candidates[root] = true
		}
	}

	sortedRoots := make([]string, 0, len(candidates))
	for r := range candidates {
		sortedRoots = append(sortedRoots, r)
	}
	sort.Strings(sortedRoots)

	// 只保留最外层目录
	var outermost []string
	for _, r := range sortedRoots {
		nested := false
		for _, kept := range outermost {
			if isSubPath(r, kept) {
				nested = true
				break
			}
		}
		if !nested {
			outermost = append(outermost, r)
		}
	}

	var items []PlacementItem
	for _, root := range outermost {
		items = append(items, PlacementItem{
			ID:          "dir:" + root,
			Label:       "机械盘开发目录 " + filepath.Base(root),
			Kind:        "runtime",
			CurrentPath: root,
			RealPath:    root,
			TargetPath:  filepath.Join(hotRoot, filepath.Base(root)),
			Media:       "hdd",
			Problem:     true,
		})
	}
	return items
}

func stripRuntimeTail(dir string) string {
	clean := filepath.Clean(dir)
	parts := strings.Split(clean, string(os.PathSeparator))
	for _, tail := range runtimeTailStrips {
		if len(parts) > len(tail)+1 {
			match := true
			for i := 0; i < len(tail); i++ {
				if !strings.EqualFold(parts[len(parts)-len(tail)+i], tail[i]) {
					match = false
					break
				}
			}
			if match {
				return strings.Join(parts[:len(parts)-len(tail)], string(os.PathSeparator))
			}
		}
	}
	return clean
}

func isSystemProtectedDir(dir string) bool {
	low := strings.ToLower(filepath.Clean(dir))
	if runtime.GOOS == "windows" {
		return strings.HasPrefix(low, `c:\windows`) ||
			strings.Contains(low, `\program files`) ||
			len(low) <= 3
	}
	return low == "/" || strings.HasPrefix(low, "/system") || strings.HasPrefix(low, "/usr")
}

func (m *Manager) scanWSLConfigIssue() *PlacementItem {
	if runtime.GOOS != "windows" {
		return nil
	}
	cfgPath := filepath.Join(m.homeDir, ".wslconfig")
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		return nil
	}
	_, misplaced := rewriteWSLConfigToExperimental(string(raw))
	if len(misplaced) == 0 {
		return nil
	}
	return &PlacementItem{
		ID:          "wslconfig",
		Label:       fmt.Sprintf(".wslconfig 有 %d 项实验设置写错段落", len(misplaced)),
		Kind:        "wslconfig",
		CurrentPath: cfgPath,
		RealPath:    cfgPath,
		Media:       "-",
		Problem:     true,
		Details:     misplaced,
		Note:        "autoMemoryReclaim / sparseVhd 需放入 [experimental] 段落才会生效",
	}
}

func rewriteWSLConfigToExperimental(text string) (rewritten string, movedKeys []string) {
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	type secBlock struct {
		header string
		lines  []string
	}
	var blocks []secBlock
	cur := secBlock{header: ""}
	for _, l := range lines {
		trimmed := strings.TrimSpace(l)
		if strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]") {
			blocks = append(blocks, cur)
			cur = secBlock{header: trimmed}
		} else {
			cur.lines = append(cur.lines, l)
		}
	}
	blocks = append(blocks, cur)

	var movedLines []string
	for bIdx := range blocks {
		secLow := strings.ToLower(blocks[bIdx].header)
		if secLow == "[experimental]" {
			continue
		}
		var kept []string
		var pendingComments []string
		for _, l := range blocks[bIdx].lines {
			t := strings.TrimSpace(l)
			if strings.HasPrefix(t, "#") || strings.HasPrefix(t, ";") {
				pendingComments = append(pendingComments, l)
				continue
			}
			if eq := strings.IndexByte(t, '='); eq > 0 {
				k := strings.TrimSpace(t[:eq])
				if wslExperimentalKeys[strings.ToLower(k)] {
					movedKeys = append(movedKeys, k)
					movedLines = append(movedLines, pendingComments...)
					pendingComments = nil
					if strings.EqualFold(k, "autoMemoryReclaim") {
						movedLines = append(movedLines, "autoMemoryReclaim=dropCache")
					} else {
						movedLines = append(movedLines, l)
					}
					continue
				}
			}
			kept = append(kept, pendingComments...)
			pendingComments = nil
			kept = append(kept, l)
		}
		kept = append(kept, pendingComments...)
		blocks[bIdx].lines = kept
	}

	if len(movedKeys) == 0 {
		return text, nil
	}

	expIdx := -1
	for i := range blocks {
		if strings.EqualFold(blocks[i].header, "[experimental]") {
			expIdx = i
			break
		}
	}
	hasReclaim := false
	for _, ml := range movedLines {
		if strings.HasPrefix(strings.ToLower(strings.TrimSpace(ml)), "automemoryreclaim=") {
			hasReclaim = true
		}
	}
	if expIdx >= 0 {
		for len(blocks[expIdx].lines) > 0 && strings.TrimSpace(blocks[expIdx].lines[len(blocks[expIdx].lines)-1]) == "" {
			blocks[expIdx].lines = blocks[expIdx].lines[:len(blocks[expIdx].lines)-1]
		}
		for idx, el := range blocks[expIdx].lines {
			if strings.HasPrefix(strings.ToLower(strings.TrimSpace(el)), "automemoryreclaim") {
				blocks[expIdx].lines[idx] = "autoMemoryReclaim=dropCache"
				hasReclaim = true
			}
		}
		blocks[expIdx].lines = append(blocks[expIdx].lines, movedLines...)
		if !hasReclaim {
			blocks[expIdx].lines = append(blocks[expIdx].lines, "autoMemoryReclaim=dropCache")
		}
	} else {
		if !hasReclaim {
			movedLines = append(movedLines, "autoMemoryReclaim=dropCache")
		}
		blocks = append(blocks, secBlock{header: "[experimental]", lines: movedLines})
	}

	var out []string
	for _, b := range blocks {
		if b.header != "" {
			out = append(out, b.header)
		}
		out = append(out, b.lines...)
	}
	res := strings.TrimRight(strings.Join(out, "\n"), "\n") + "\n"
	return res, movedKeys
}

func (m *Manager) FixWSLConfig(ctx context.Context, tok safety.ConfirmToken) (map[string]any, error) {
	ctx, span := m.tel.StartFlow(ctx, "修改环境变量")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "修复 .wslconfig 实验段落配置"); err != nil {
		retErr = err
		return nil, err
	}
	cfgPath := filepath.Join(m.homeDir, ".wslconfig")
	prevRaw, existed := readOptionalFile(cfgPath)
	if !existed {
		return map[string]any{"changed": false}, nil
	}
	nextStr, moved := rewriteWSLConfigToExperimental(string(prevRaw))
	if len(moved) == 0 {
		return map[string]any{"changed": false, "moved": []string{}}, nil
	}
	steps := []safety.TxStep{
		{
			Kind:    "repair_file_paths",
			Target:  cfgPath,
			Summary: "将 .wslconfig 实验配置移入 [experimental] 并启用 dropCache",
			Payload: fileBackupPayload{Path: cfgPath, Existed: true, Before: string(prevRaw)},
			Apply: func(context.Context) error {
				return safety.WriteFileAtomic(cfgPath, []byte(nextStr), 0o600)
			},
			Rollback: func(context.Context) error {
				return safety.WriteFileAtomic(cfgPath, prevRaw, 0o600)
			},
		},
	}
	if _, err := safety.RunJournaled(ctx, m.dataDir, "修复 .wslconfig", telemetry.TraceIDFromContext(ctx), tok, steps); err != nil {
		retErr = err
		return nil, err
	}
	_ = os.Remove(m.auditCachePath())
	return map[string]any{"changed": true, "moved": moved, "path": cfgPath}, nil
}

func (m *Manager) CleanUserEnvDuplicates(ctx context.Context, tok safety.ConfirmToken) (map[string]any, error) {
	ctx, span := m.tel.StartFlow(ctx, "修改环境变量")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "删除与机器级完全相同的重复用户环境变量"); err != nil {
		retErr = err
		return nil, err
	}
	userEnv, err := m.env.ListUser()
	if err != nil {
		retErr = err
		return nil, err
	}
	machEnv, _ := m.env.ListMachine()
	conflicts := scanEnvConflicts(userEnv, machEnv)
	if len(conflicts) == 0 {
		return map[string]any{"removed": []string{}}, nil
	}
	var steps []safety.TxStep
	var removed []string
	for _, c := range conflicts {
		varName := strings.TrimPrefix(c.ID, "env:")
		prevVal := userEnv[varName]
		removed = append(removed, varName)
		steps = append(steps, safety.TxStep{
			Kind:    "user_env_set",
			Target:  varName,
			Summary: "移除与机器级重复的用户级变量 " + varName,
			Payload: envStepPayload{Name: varName, Existed: true, PrevValue: prevVal, NextValue: ""},
			Apply: func(context.Context) error {
				return m.env.DeleteUser(varName)
			},
			Rollback: func(context.Context) error {
				return m.env.SetUser(varName, prevVal)
			},
		})
	}
	if _, err := safety.RunJournaled(ctx, m.dataDir, "修改环境变量", telemetry.TraceIDFromContext(ctx), tok, steps); err != nil {
		retErr = err
		return nil, err
	}
	m.env.Broadcast()
	_ = os.Remove(m.auditCachePath())
	return map[string]any{"removed": removed}, nil
}

func (m *Manager) RemoveUserPathEntry(ctx context.Context, targetEntry string, tok safety.ConfirmToken) (map[string]any, error) {
	ctx, span := m.tel.StartFlow(ctx, "修改环境变量")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "从用户 PATH 移除指定目录"); err != nil {
		retErr = err
		return nil, err
	}
	if strings.TrimSpace(targetEntry) == "" {
		retErr = safety.NewInvalidError("请提供要从用户 PATH 移除的目录路径")
		return nil, retErr
	}
	prevRaw, ok, err := m.env.GetUser(pathVarName())
	if err != nil || !ok {
		return map[string]any{"changed": false}, err
	}
	want := normPath(expandWindowsPercent(targetEntry))
	var kept []string
	removed := false
	for _, e := range strings.Split(prevRaw, string(os.PathListSeparator)) {
		trimmed := strings.TrimSpace(e)
		if trimmed == "" {
			continue
		}
		if normPath(expandWindowsPercent(trimmed)) == want {
			removed = true
			continue
		}
		kept = append(kept, trimmed)
	}
	if !removed {
		return map[string]any{"changed": false}, nil
	}
	nextRaw := strings.Join(kept, string(os.PathListSeparator))
	steps := []safety.TxStep{
		{
			Kind:    "user_env_set",
			Target:  pathVarName(),
			Summary: "从用户 PATH 移除条目 " + targetEntry,
			Payload: envStepPayload{Name: pathVarName(), Existed: true, PrevValue: prevRaw, NextValue: nextRaw},
			Apply: func(context.Context) error {
				return m.env.SetUser(pathVarName(), nextRaw)
			},
			Rollback: func(context.Context) error {
				return m.env.SetUser(pathVarName(), prevRaw)
			},
		},
	}
	if _, err := safety.RunJournaled(ctx, m.dataDir, "修改环境变量", telemetry.TraceIDFromContext(ctx), tok, steps); err != nil {
		retErr = err
		return nil, err
	}
	m.env.Broadcast()
	_ = os.Remove(m.auditCachePath())
	return map[string]any{"changed": true, "removed": targetEntry}, nil
}

func (m *Manager) GenerateMachinePathScript() (map[string]any, error) {
	if runtime.GOOS != "windows" {
		return nil, safety.NewInvalidError("机器级 PATH 脚本仅适用于 Windows")
	}
	machEnv, err := m.env.ListMachine()
	if err != nil {
		return nil, err
	}
	cleaned, dups, missing := analyzePathHygiene(machEnv["Path"], "")
	scriptPath := filepath.Join(m.dataDir, "state", "fix-machine-path.ps1")
	script := fmt.Sprintf(`# 由 Berth 生成：以管理员身份在 PowerShell 运行，仅去除机器 PATH 中的精确重复项（保留未展开变量与不存在目录）
$ErrorActionPreference = "Stop"
$prev = [Environment]::GetEnvironmentVariable("Path", "Machine")
$backup = Join-Path %q ("machine-path-backup-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".txt")
Set-Content -Encoding utf8 -Path $backup -Value $prev
[Environment]::SetEnvironmentVariable("Path", %q, "Machine")
Write-Output ("已更新机器 PATH，原值已备份至: " + $backup)
`, filepath.Join(m.dataDir, "state"), cleaned)
	if err := safety.WriteFileAtomic(scriptPath, []byte(script), 0o600); err != nil {
		return nil, err
	}
	return map[string]any{
		"script_path":      scriptPath,
		"duplicate_count":  len(dups),
		"missing_advisory": missing,
	}, nil
}

var (
	tcCacheMu sync.Mutex
	tcCached  []ToolchainItem
	tcCacheAt time.Time
)

func InvalidateToolchainCache() {
	tcCacheMu.Lock()
	tcCacheAt = time.Time{}
	tcCacheMu.Unlock()
}

func (m *Manager) InspectToolchains(ctx context.Context) ([]ToolchainItem, error) {
	tcCacheMu.Lock()
	if tcCached != nil && time.Since(tcCacheAt) < 5*time.Minute {
		cp := append([]ToolchainItem(nil), tcCached...)
		tcCacheMu.Unlock()
		return cp, nil
	}
	tcCacheMu.Unlock()

	pathVal := os.Getenv("PATH")
	dupMap := map[string][]string{}
	for _, d := range scanDuplicateTools(pathVal) {
		dupMap[strings.TrimPrefix(d.ID, "dup:")] = d.Details
	}

	out := make([]ToolchainItem, len(toolchainIDs))
	var wg sync.WaitGroup
	for idx, spec := range toolchainIDs {
		wg.Add(1)
		go func(i int, sp struct {
			id     string
			verArg []string
		}) {
			defer wg.Done()
			exe, err := exec.LookPath(sp.id)
			if err != nil || exe == "" {
				out[i] = ToolchainItem{ID: sp.id, Installed: false, Media: "-"}
				return
			}
			realExe := resolveRealPath(exe)
			media := m.media.MediaOf(realExe)
			cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
			cmd := exec.CommandContext(cctx, exe, sp.verArg...)
			hidePlacementWindow(cmd)
			var buf bytes.Buffer
			cmd.Stdout = &buf
			cmd.Stderr = &buf
			_ = cmd.Run()
			cancel()
			verLine := strings.TrimSpace(strings.Split(strings.ReplaceAll(buf.String(), "\r\n", "\n"), "\n")[0])
			out[i] = ToolchainItem{
				ID:         sp.id,
				Installed:  true,
				Version:    verLine,
				ActivePath: realExe,
				Media:      media,
				Duplicates: dupMap[sp.id],
			}
		}(idx, spec)
	}
	wg.Wait()
	tcCacheMu.Lock()
	tcCached = append([]ToolchainItem(nil), out...)
	tcCacheAt = time.Now()
	tcCacheMu.Unlock()
	return out, nil
}
