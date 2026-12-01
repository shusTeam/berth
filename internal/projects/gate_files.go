package projects

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

type ComposeClue struct {
	Service       string `json:"service"`
	ContainerName string `json:"container_name,omitempty"`
	Image         string `json:"image,omitempty"`
	Ports         []int  `json:"ports,omitempty"`
	RoleHint      string `json:"role_hint,omitempty"`
}

var (
	loopbackURLRe     = regexp.MustCompile(`https?://(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{2,5}(?:/[^\s` + "`" + `"')>\]]*)?`)
	composeHostPortRe = regexp.MustCompile(`^(?:(?:[0-9.]+|\[::1\]):)?([0-9]{2,5}):[0-9]{2,5}(?:/(?:tcp|udp))?$`)
)

func extractDocPreviewClues(absDir string) ([]string, []int) {
	docFiles := []string{"AGENTS.md", "CLAUDE.md", "README.md"}
	var urls []string
	seenURL := map[string]bool{}
	seenPort := map[int]bool{}
	for _, name := range docFiles {
		p := filepath.Join(absDir, name)
		f, err := os.Open(p)
		if err != nil {
			continue
		}
		raw, rErr := io.ReadAll(io.LimitReader(f, 128*1024))
		_ = f.Close()
		if rErr != nil {
			continue
		}
		for _, match := range loopbackURLRe.FindAllString(string(raw), -1) {
			cleaned := strings.TrimRight(match, ".,;:")
			pt, pErr := config.PreviewPortFromURL(cleaned)
			if pErr != nil {
				continue
			}
			seenPort[pt] = true
			dedupKey := strings.TrimRight(strings.ToLower(cleaned), "/")
			if !seenURL[dedupKey] {
				seenURL[dedupKey] = true
				urls = append(urls, cleaned)
			}
		}
	}
	ports := make([]int, 0, len(seenPort))
	for pt := range seenPort {
		ports = append(ports, pt)
	}
	sort.Ints(ports)
	return urls, ports
}

func extractComposeClues(absDir string) ([]ComposeClue, []int) {
	candidates := []string{"docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"}
	var clues []ComposeClue
	seenSvc := map[string]bool{}
	portSet := map[int]bool{}

	for _, name := range candidates {
		raw, err := os.ReadFile(filepath.Join(absDir, name))
		if err != nil {
			continue
		}
		parsed := parseComposeServices(string(raw))
		for _, c := range parsed {
			for _, pt := range c.Ports {
				portSet[pt] = true
			}
			if !seenSvc[c.Service] {
				seenSvc[c.Service] = true
				clues = append(clues, c)
			}
		}
	}
	ports := make([]int, 0, len(portSet))
	for pt := range portSet {
		ports = append(ports, pt)
	}
	sort.Ints(ports)
	return clues, ports
}

func parseComposeServices(content string) []ComposeClue {
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	inServices := false
	servicesIndent := -1
	svcIndent := -1
	var cur *ComposeClue
	inPorts := false
	portsIndent := -1
	var out []ComposeClue

	flush := func() {
		if cur != nil {
			cur.RoleHint = inferComposeRole(cur.Service, cur.Image)
			sort.Ints(cur.Ports)
			out = append(out, *cur)
			cur = nil
		}
		inPorts = false
	}

	for _, rawLine := range lines {
		if idx := strings.Index(rawLine, "#"); idx >= 0 {
			rawLine = rawLine[:idx]
		}
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" {
			continue
		}
		indent := countLeadingSpaces(rawLine)

		if !inServices {
			if trimmed == "services:" {
				inServices = true
				servicesIndent = indent
			}
			continue
		}
		if indent <= servicesIndent {
			flush()
			inServices = trimmed == "services:"
			if inServices {
				servicesIndent = indent
			}
			continue
		}
		if (svcIndent == -1 || indent == svcIndent) && strings.HasSuffix(trimmed, ":") && !strings.HasPrefix(trimmed, "-") {
			flush()
			svcIndent = indent
			svcName := strings.TrimSpace(strings.TrimSuffix(trimmed, ":"))
			cur = &ComposeClue{Service: strings.Trim(svcName, `"'`)}
			continue
		}
		if cur == nil || indent <= svcIndent {
			continue
		}
		if inPorts && indent > portsIndent && strings.HasPrefix(trimmed, "-") {
			val := strings.TrimSpace(strings.TrimPrefix(trimmed, "-"))
			val = strings.Trim(val, `"'`)
			if m := composeHostPortRe.FindStringSubmatch(val); len(m) == 2 {
				if pt, err := strconv.Atoi(m[1]); err == nil && pt >= 1 && pt <= 65535 && !hasInt(cur.Ports, pt) {
					cur.Ports = append(cur.Ports, pt)
				}
			}
			continue
		}
		inPorts = false
		key, val, hasColon := strings.Cut(trimmed, ":")
		if !hasColon {
			continue
		}
		key = strings.TrimSpace(key)
		val = strings.Trim(strings.TrimSpace(val), `"'`)
		switch key {
		case "container_name":
			cur.ContainerName = val
		case "image":
			cur.Image = val
		case "ports":
			inPorts = true
			portsIndent = indent
		}
	}
	flush()
	return out
}

func inferComposeRole(svcName, image string) string {
	combined := strings.ToLower(svcName + " " + image)
	for _, kw := range []string{"postgres", "pg", "mysql", "mariadb", "mongo", "clickhouse", "db"} {
		if strings.Contains(combined, kw) {
			return "database"
		}
	}
	for _, kw := range []string{"redis", "valkey", "nats", "kafka", "rabbitmq", "minio"} {
		if strings.Contains(combined, kw) {
			return "infra"
		}
	}
	if strings.Contains(combined, "preview") || strings.Contains(combined, "web") || strings.Contains(combined, "panel") {
		return "preview"
	}
	return "service"
}

func countLeadingSpaces(s string) int {
	n := 0
	for _, ch := range s {
		if ch == ' ' {
			n++
		} else if ch == '\t' {
			n += 2
		} else {
			break
		}
	}
	return n
}

func hasInt(list []int, v int) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

type replaceFilePayload struct {
	DstPath    string      `json:"dst_path"`
	BackupPath string      `json:"backup_path,omitempty"`
	Existed    bool        `json:"existed"`
	OrigMode   os.FileMode `json:"orig_mode"`
}

func init() {
	safety.RegisterReplayer("gate_replace_file", func(_ context.Context, raw json.RawMessage) error {
		var p replaceFilePayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		return restoreReplacedFile(p)
	})
}

func restoreReplacedFile(p replaceFilePayload) error {
	if !p.Existed {
		if _, err := os.Lstat(p.DstPath); os.IsNotExist(err) {
			return nil
		}
		return safety.MoveToTrash(p.DstPath, safety.ConfirmToken{Confirmed: true})
	}
	mode := p.OrigMode
	if mode == 0 {
		mode = 0o644
	}
	return copyFileAtomically(p.BackupPath, p.DstPath, mode)
}

func (m *Manager) ReplaceBuildFile(ctx context.Context, projectDir, srcPath, dstPath string, tok safety.ConfirmToken) (map[string]any, error) {
	ctx, span := m.tel.StartFlow(ctx, "更新预览实例")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "备份并替换项目预览构建文件"); err != nil {
		retErr = err
		return nil, err
	}
	if strings.TrimSpace(projectDir) == "" || strings.TrimSpace(srcPath) == "" || strings.TrimSpace(dstPath) == "" {
		retErr = safety.NewInvalidError("必须同时指定项目目录 (--dir)、源构建文件 (--src) 与目标路径 (--dst)")
		return nil, retErr
	}
	projAbs, err := filepath.Abs(projectDir)
	if err != nil {
		retErr = safety.NewInvalidError(err.Error())
		return nil, retErr
	}
	projStat, err := os.Stat(projAbs)
	if err != nil || !projStat.IsDir() {
		retErr = safety.NewInvalidError("项目目录不存在: " + projAbs)
		return nil, retErr
	}
	projReal, err := filepath.EvalSymlinks(projAbs)
	if err != nil {
		retErr = safety.NewInvalidError("无法解析项目目录真实路径: " + err.Error())
		return nil, retErr
	}

	srcAbs := srcPath
	if !filepath.IsAbs(srcAbs) {
		srcAbs = filepath.Join(projAbs, srcAbs)
	}
	srcAbs, err = filepath.Abs(srcAbs)
	if err != nil {
		retErr = safety.NewInvalidError(err.Error())
		return nil, retErr
	}
	srcInfo, err := os.Stat(srcAbs)
	if err != nil || !srcInfo.Mode().IsRegular() {
		retErr = safety.NewInvalidError("源构建文件不存在或不是普通文件: " + srcAbs)
		return nil, retErr
	}

	dstAbs := dstPath
	if !filepath.IsAbs(dstAbs) {
		dstAbs = filepath.Join(projAbs, dstAbs)
	}
	dstAbs, err = filepath.Abs(dstAbs)
	if err != nil {
		retErr = safety.NewInvalidError(err.Error())
		return nil, retErr
	}
	if normalizeKey(srcAbs) == normalizeKey(dstAbs) {
		retErr = safety.NewInvalidError("源构建文件与目标路径不能相同")
		return nil, retErr
	}
	if err := assertPathInsideRoot(projReal, dstAbs); err != nil {
		retErr = err
		return nil, err
	}

	var existed bool
	var origMode os.FileMode = srcInfo.Mode().Perm()
	if origMode == 0 {
		origMode = 0o755
	}
	var beforeSHA string
	var backupPath string
	if dstInfo, lErr := os.Lstat(dstAbs); lErr == nil {
		if !dstInfo.Mode().IsRegular() {
			retErr = safety.NewBlockedError("non_regular_target", "拒绝覆盖目录或符号链接: "+dstAbs)
			return nil, retErr
		}
		existed = true
		origMode = dstInfo.Mode().Perm()
		rnd, rErr := safety.RandomHex(8)
		if rErr != nil {
			retErr = rErr
			return nil, rErr
		}
		backupPath = filepath.Join(m.dataDir, "state", "backups", rnd, filepath.Base(dstAbs))
		if err := copyFileAtomically(dstAbs, backupPath, 0o600); err != nil {
			retErr = fmt.Errorf("备份原构建文件失败: %w", err)
			return nil, retErr
		}
		beforeSHA, _ = sha256File(dstAbs)
	} else if !os.IsNotExist(lErr) {
		retErr = lErr
		return nil, lErr
	}

	afterExpectedSHA, err := sha256File(srcAbs)
	if err != nil {
		retErr = err
		return nil, err
	}
	payload := replaceFilePayload{
		DstPath:    dstAbs,
		BackupPath: backupPath,
		Existed:    existed,
		OrigMode:   origMode,
	}
	steps := []safety.TxStep{
		{
			Kind:               "gate_replace_file",
			Target:             dstAbs,
			Summary:            "备份并替换预览构建文件 " + filepath.Base(dstAbs),
			Payload:            payload,
			RollbackOnApplyErr: true,
			Apply: func(context.Context) error {
				if err := copyFileAtomically(srcAbs, dstAbs, origMode); err != nil {
					return err
				}
				gotSHA, hErr := sha256File(dstAbs)
				if hErr != nil || gotSHA != afterExpectedSHA {
					return fmt.Errorf("替换后文件 SHA256 校验不一致")
				}
				return nil
			},
			Rollback: func(context.Context) error {
				return restoreReplacedFile(payload)
			},
		},
	}
	je, err := safety.RunJournaled(ctx, m.dataDir, "替换预览构建文件", telemetry.TraceIDFromContext(ctx), tok, steps)
	if err != nil {
		retErr = err
		return nil, err
	}
	m.tel.Audit(ctx, "更新预览实例", "replace_file", dstAbs, "ok", map[string]string{
		"before_sha256": beforeSHA,
		"after_sha256":  afterExpectedSHA,
	})
	return map[string]any{
		"operation_id":  je.OperationID,
		"project_dir":   projAbs,
		"src_path":      srcAbs,
		"dst_path":      dstAbs,
		"backup_path":   backupPath,
		"existed":       existed,
		"bytes":         srcInfo.Size(),
		"before_sha256": beforeSHA,
		"after_sha256":  afterExpectedSHA,
	}, nil
}

func assertPathInsideRoot(rootReal, targetAbs string) error {
	ancestor := targetAbs
	var tail []string
	for {
		if _, err := os.Lstat(ancestor); err == nil {
			break
		}
		parent := filepath.Dir(ancestor)
		if parent == ancestor {
			return safety.NewInvalidError("无法定位目标父目录: " + targetAbs)
		}
		tail = append([]string{filepath.Base(ancestor)}, tail...)
		ancestor = parent
	}
	realAnc, err := filepath.EvalSymlinks(ancestor)
	if err != nil {
		return safety.NewBlockedError("symlink_escape", "无法核验目标路径软链归属: "+err.Error())
	}
	resolved := filepath.Join(append([]string{realAnc}, tail...)...)
	rel, err := filepath.Rel(normalizeKey(rootReal), normalizeKey(resolved))
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return safety.NewBlockedError("outside_project_root", "目标构建文件路径必须位于项目目录内部: "+targetAbs)
	}
	return nil
}

func copyFileAtomically(src, dst string, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	rnd, err := safety.RandomHex(8)
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%s.tmp", dst, rnd)
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func LatestProjectInputTime(ctx context.Context, projectDir string, watchBuildPaths []string) (time.Time, string) {
	var latest time.Time
	var source string

	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	cmd := exec.CommandContext(cctx, "git", "-C", projectDir, "log", "-1", "--format=%cI")
	cmd.Env = safety.CleanGitEnv()
	safety.HideChildWindow(cmd)
	if out, err := cmd.Output(); err == nil {
		if ts, tErr := time.Parse(time.RFC3339, strings.TrimSpace(string(out))); tErr == nil {
			latest = ts
			source = "git HEAD 提交 (" + ts.UTC().Format(time.RFC3339) + ")"
		}
	}
	cancel()

	for _, rel := range watchBuildPaths {
		cleanRel := filepath.Clean(filepath.FromSlash(strings.TrimSpace(rel)))
		if cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(os.PathSeparator)) {
			continue
		}
		full := filepath.Join(projectDir, cleanRel)
		info, err := os.Stat(full)
		if err != nil {
			continue
		}
		if !info.IsDir() {
			if info.ModTime().After(latest) {
				latest = info.ModTime()
				source = "构建产物 " + rel + " (" + latest.UTC().Format(time.RFC3339) + ")"
			}
			continue
		}
		entries := 0
		_ = filepath.WalkDir(full, func(_ string, d fs.DirEntry, wErr error) error {
			if wErr != nil {
				return nil
			}
			entries++
			if entries > 2000 {
				return fs.SkipAll
			}
			if !d.IsDir() {
				if fi, iErr := d.Info(); iErr == nil && fi.ModTime().After(latest) {
					latest = fi.ModTime()
					source = "构建目录 " + rel + " (" + latest.UTC().Format(time.RFC3339) + ")"
				}
			}
			return nil
		})
	}
	return latest, source
}
