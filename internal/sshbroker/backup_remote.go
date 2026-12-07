package sshbroker

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"

	toml "github.com/pelletier/go-toml/v2"
)

type BackupPolicy struct {
	ID             string   `toml:"id" json:"id"`
	Title          string   `toml:"title" json:"title"`
	SourceHostID   string   `toml:"source_host_id" json:"source_host_id"`
	TargetKind     string   `toml:"target_kind" json:"target_kind"` // remote_host | local_vault
	TargetHostID   string   `toml:"target_host_id,omitempty" json:"target_host_id,omitempty"`
	TargetDir      string   `toml:"target_dir" json:"target_dir"`
	Schedule       string   `toml:"schedule" json:"schedule"`
	IntervalHours  int      `toml:"interval_hours,omitempty" json:"interval_hours,omitempty"`
	KeepCount      int      `toml:"keep_count" json:"keep_count"`
	IncludeStacks  []string `toml:"include_stacks,omitempty" json:"include_stacks,omitempty"`
	IncludeSites   []string `toml:"include_sites,omitempty" json:"include_sites,omitempty"`
	ExtraPaths     []string `toml:"extra_paths,omitempty" json:"extra_paths,omitempty"`
	DumpDatabases  bool     `toml:"dump_databases" json:"dump_databases"`
	Enabled        bool     `toml:"enabled" json:"enabled"`
	LastRunAt      string   `toml:"last_run_at,omitempty" json:"last_run_at,omitempty"`
	LastStatus     string   `toml:"last_status,omitempty" json:"last_status,omitempty"`
	LastSummary    string   `toml:"last_summary,omitempty" json:"last_summary,omitempty"`
	LastBytes      int64    `toml:"last_bytes,omitempty" json:"last_bytes,omitempty"`
	LastDeltaBytes int64    `toml:"last_delta_bytes,omitempty" json:"last_delta_bytes,omitempty"`
}

type sshBackupsFile struct {
	Schema   int            `toml:"schema"`
	Policies []BackupPolicy `toml:"policies,omitempty"`
}

type BackupSnapshot struct {
	ID         string `json:"id"`
	PolicyID   string `json:"policy_id"`
	CreatedAt  string `json:"created_at"`
	TotalBytes int64  `json:"total_bytes"`
	DeltaBytes int64  `json:"delta_bytes,omitempty"`
	FileCount  int    `json:"file_count,omitempty"`
	HasDBDump  bool   `json:"has_db_dump"`
	IsLatest   bool   `json:"is_latest,omitempty"`
	Path       string `json:"path"`
}

type BackupRunResult struct {
	PolicyID   string `json:"policy_id"`
	SnapshotID string `json:"snapshot_id"`
	TargetKind string `json:"target_kind"`
	TotalBytes int64  `json:"total_bytes"`
	DeltaBytes int64  `json:"delta_bytes"`
	DurationMS int64  `json:"duration_ms"`
	Summary    string `json:"summary"`
}

var (
	backupIDPattern   = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)
	cronSchedSafeRe   = regexp.MustCompile(`^(@(hourly|daily|weekly|monthly)|([0-9*,/-]+\s+){4}[0-9*,/-]+)$`)
	snapshotDirNameRe = regexp.MustCompile(`^[0-9]{8}-[0-9]{6}$`)
)

func init() {
	safety.RegisterReplayer("ssh_backups_file", func(_ context.Context, raw json.RawMessage) error {
		return restoreSSHFileBackup(raw)
	})
}

func (m *Manager) backupsFilePath() string {
	return filepath.Join(m.dataDir, "managed", "ssh-backups.toml")
}

func (m *Manager) loadBackupsFile() (sshBackupsFile, error) {
	raw, err := os.ReadFile(m.backupsFilePath())
	if os.IsNotExist(err) {
		return sshBackupsFile{Schema: 1, Policies: []BackupPolicy{}}, nil
	}
	if err != nil {
		return sshBackupsFile{}, err
	}
	var doc sshBackupsFile
	dec := toml.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&doc); err != nil {
		return sshBackupsFile{}, err
	}
	if doc.Schema == 0 {
		doc.Schema = 1
	}
	if doc.Policies == nil {
		doc.Policies = []BackupPolicy{}
	}
	return doc, nil
}

func (m *Manager) ListBackupPolicies() ([]BackupPolicy, error) {
	m.backupMu.Lock()
	defer m.backupMu.Unlock()
	doc, err := m.loadBackupsFile()
	if err != nil {
		return nil, err
	}
	out := make([]BackupPolicy, len(doc.Policies))
	copy(out, doc.Policies)
	return out, nil
}

func (m *Manager) effectiveDBHooks() []config.DBDumpHookSpec {
	if snap := m.configSnapshot(); snap != nil && len(snap.DBDumpHooks) > 0 {
		return snap.DBDumpHooks
	}
	return []config.DBDumpHookSpec{
		{ID: "postgres", Engine: "postgres", ImageMatch: "postgres", DumpCmd: "docker exec {{container}} sh -c 'pg_dumpall -U \"${POSTGRES_USER:-postgres}\" --clean --if-exists' | gzip -1 > {{out_file}}", Ext: ".sql.gz"},
		{ID: "mysql", Engine: "mysql", ImageMatch: "mysql|mariadb", DumpCmd: "docker exec {{container}} sh -c 'mysqldump --single-transaction --quick --all-databases -uroot -p\"${MYSQL_ROOT_PASSWORD:-$MARIADB_ROOT_PASSWORD}\"' | gzip -1 > {{out_file}}", Ext: ".sql.gz"},
		{ID: "sqlite", Engine: "sqlite", DetectPath: "*.db,*.sqlite,*.sqlite3", DumpCmd: "sqlite3 {{db_file}} \".backup '{{out_file}}'\"", Ext: ".sqlite.bak"},
	}
}

func normalizeBackupPolicy(p BackupPolicy, dataDir string) (BackupPolicy, error) {
	p.ID = strings.TrimSpace(p.ID)
	if p.ID == "" {
		rawSlug := hostIDSanitizer.ReplaceAllString(strings.ToLower(strings.TrimSpace(p.Title)), "-")
		rawSlug = strings.Trim(rawSlug, "-.")
		if rawSlug == "" {
			rawSlug = "backup"
		}
		randTail, _ := safety.RandomHex(3)
		p.ID = rawSlug + "-" + randTail
	}
	if !backupIDPattern.MatchString(p.ID) {
		return BackupPolicy{}, safety.NewInvalidError("备份策略 ID 格式无效: " + p.ID)
	}
	p.Title = strings.TrimSpace(p.Title)
	if p.Title == "" {
		return BackupPolicy{}, safety.NewInvalidError("请填写备份任务名称")
	}
	p.SourceHostID = strings.TrimSpace(p.SourceHostID)
	if p.SourceHostID == "" {
		return BackupPolicy{}, safety.NewInvalidError("请选择源主机")
	}
	switch p.TargetKind {
	case "remote_host":
		p.TargetHostID = strings.TrimSpace(p.TargetHostID)
		if p.TargetHostID == "" {
			return BackupPolicy{}, safety.NewInvalidError("远端备份机模式必须选择目标备份主机")
		}
		if p.TargetHostID == p.SourceHostID {
			return BackupPolicy{}, safety.NewInvalidError("源主机与异地备份主机不能为同一台机器")
		}
		p.TargetDir = strings.TrimSpace(p.TargetDir)
		if p.TargetDir == "" {
			p.TargetDir = "/var/backups/berth/" + p.ID
		}
		if !strings.HasPrefix(p.TargetDir, "/") || p.TargetDir == "/" || strings.Contains(p.TargetDir, "..") {
			return BackupPolicy{}, safety.NewInvalidError("远端备份目录必须为安全的绝对路径（如 /var/backups/berth/prod）")
		}
	case "local_vault":
		p.TargetHostID = ""
		p.TargetDir = strings.TrimSpace(p.TargetDir)
		if p.TargetDir == "" || p.TargetDir == "@vault" {
			p.TargetDir = filepath.Join(dataDir, "vault", p.ID)
		} else if !filepath.IsAbs(p.TargetDir) {
			p.TargetDir = filepath.Join(dataDir, "vault", p.TargetDir)
		}
	default:
		return BackupPolicy{}, safety.NewInvalidError("备份目标类型必须为 remote_host 或 local_vault")
	}
	p.Schedule = strings.TrimSpace(p.Schedule)
	if p.Schedule == "" {
		p.Schedule = "20 3 * * *"
	}
	if p.TargetKind == "remote_host" && !cronSchedSafeRe.MatchString(p.Schedule) {
		return BackupPolicy{}, safety.NewInvalidError("Cron 表达式无效（示例：20 3 * * * 或 @daily）")
	}
	if p.IntervalHours <= 0 {
		p.IntervalHours = estimateIntervalHours(p.Schedule)
	}
	if p.KeepCount <= 0 {
		p.KeepCount = 14
	}
	if p.KeepCount > 365 {
		p.KeepCount = 365
	}
	cleanSlice := func(items []string) []string {
		var out []string
		seen := map[string]bool{}
		for _, raw := range items {
			v := strings.TrimSpace(raw)
			if v != "" && !seen[v] && !strings.ContainsAny(v, "\r\n\x00") {
				seen[v] = true
				out = append(out, v)
			}
		}
		return out
	}
	p.IncludeStacks = cleanSlice(p.IncludeStacks)
	p.IncludeSites = cleanSlice(p.IncludeSites)
	p.ExtraPaths = cleanSlice(p.ExtraPaths)
	return p, nil
}

func estimateIntervalHours(schedule string) int {
	s := strings.TrimSpace(schedule)
	switch s {
	case "@hourly":
		return 1
	case "@daily":
		return 24
	case "@weekly":
		return 168
	case "@monthly":
		return 720
	}
	fields := strings.Fields(s)
	if len(fields) == 5 {
		if strings.HasPrefix(fields[1], "*/") {
			if hrs, err := strconv.Atoi(strings.TrimPrefix(fields[1], "*/")); err == nil && hrs > 0 {
				return hrs
			}
		}
		if fields[1] == "*" {
			return 1
		}
	}
	return 24
}

func (m *Manager) updatePolicyRunMeta(policyID, status, summary string, totalBytes, deltaBytes int64) {
	m.backupMu.Lock()
	defer m.backupMu.Unlock()
	doc, err := m.loadBackupsFile()
	if err != nil {
		return
	}
	changed := false
	nowStr := time.Now().UTC().Format(time.RFC3339)
	for i := range doc.Policies {
		if doc.Policies[i].ID == policyID {
			doc.Policies[i].LastRunAt = nowStr
			doc.Policies[i].LastStatus = status
			doc.Policies[i].LastSummary = summary
			if totalBytes > 0 {
				doc.Policies[i].LastBytes = totalBytes
			}
			if deltaBytes >= 0 {
				doc.Policies[i].LastDeltaBytes = deltaBytes
			}
			changed = true
			break
		}
	}
	if !changed {
		return
	}
	if raw, mErr := toml.Marshal(doc); mErr == nil {
		_ = os.MkdirAll(filepath.Dir(m.backupsFilePath()), 0o700)
		_ = safety.WriteFileAtomic(m.backupsFilePath(), raw, 0o600)
	}
}

// resolvePolicyPaths expands stacks, sites, extra_paths, and managed ssh-assets into deduplicated remote paths.
func (m *Manager) resolvePolicyPaths(ctx context.Context, srcHost HostEntry, p BackupPolicy) ([]string, error) {
	seen := map[string]bool{}
	var paths []string
	addPath := func(raw string) {
		v := path.Clean(strings.TrimSpace(raw))
		if v == "" || v == "." || v == "/" || !strings.HasPrefix(v, "/") || strings.ContainsAny(v, "\r\n\x00;|`$") {
			return
		}
		if !seen[v] {
			seen[v] = true
			paths = append(paths, v)
		}
	}

	if len(p.IncludeStacks) > 0 {
		if stacksView, sErr := m.ListComposeStacks(ctx, srcHost.ID); sErr == nil {
			wantAll := len(p.IncludeStacks) == 1 && p.IncludeStacks[0] == "*"
			wantSet := map[string]bool{}
			for _, item := range p.IncludeStacks {
				wantSet[item] = true
			}
			for _, st := range stacksView.Stacks {
				if wantAll || wantSet[st.Name] || wantSet[st.Dir] {
					addPath(st.Dir)
				}
			}
		}
		for _, item := range p.IncludeStacks {
			if strings.HasPrefix(item, "/") {
				addPath(item)
			}
		}
	}

	if len(p.IncludeSites) > 0 {
		if sitesView, sErr := m.ListRemoteSites(ctx, srcHost.ID); sErr == nil {
			wantAll := len(p.IncludeSites) == 1 && p.IncludeSites[0] == "*"
			wantSet := map[string]bool{}
			for _, item := range p.IncludeSites {
				wantSet[item] = true
			}
			for _, site := range sitesView.Sites {
				if wantAll || wantSet[site.Domain] || wantSet[site.ConfigPath] {
					addPath(site.ConfigPath)
					if site.Kind == "static" && strings.HasPrefix(site.Target, "/") {
						addPath(site.Target)
					}
					if strings.HasPrefix(site.CertPath, "/") {
						addPath(site.CertPath)
					}
					if strings.HasPrefix(site.KeyPath, "/") {
						addPath(site.KeyPath)
					}
				}
			}
		}
	}

	for _, ep := range p.ExtraPaths {
		addPath(ep)
	}
	if assets, aErr := m.GetHostAssets(srcHost.ID); aErr == nil {
		for _, bp := range assets.ExtraBackupPaths {
			addPath(bp)
		}
	}
	if len(paths) == 0 {
		// Default sensible server state paths if user didn't pick individual items
		addPath("/etc/caddy")
		addPath("/etc/nginx")
		addPath("/opt/stacks")
	}
	sort.Strings(paths)
	return paths, nil
}

// buildRemoteDBDumpScript produces a POSIX shell snippet that performs lock-free hot database dumps into /var/backups/berth-dumps/<policyID>.
func (m *Manager) buildRemoteDBDumpScript(hostID, dumpSubdir string, stackDirs []string) string {
	assets, _ := m.GetHostAssets(hostID)
	var b strings.Builder
	qDumpDir := shellQuotePOSIX(dumpSubdir)
	b.WriteString("export PATH=\"/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/www/server/mysql/bin:$PATH\"\n")
	b.WriteString(fmt.Sprintf("mkdir -p %s && chmod 700 %s\n", qDumpDir, qDumpDir))
	b.WriteString(fmt.Sprintf("rm -f %s/*.sql.gz %s/*.sqlite.bak %s/*.rdb 2>/dev/null || true\n", qDumpDir, qDumpDir, qDumpDir))

	// Running Docker DB containers (Postgres / MySQL / MariaDB / Redis)
	b.WriteString(`if command -v docker >/dev/null 2>&1; then
  docker ps --format '{{.Names}}|{{.Image}}' 2>/dev/null | while IFS='|' read -r cname cimg; do
    [ -z "$cname" ] && continue
    case "$cimg" in
      *postgres*|*pgvector*|*timescale*)
        docker exec "$cname" sh -c 'pg_dumpall -U "${POSTGRES_USER:-postgres}" --clean --if-exists' 2>/dev/null | gzip -1 > ` + qDumpDir + `/"pg-${cname}.sql.gz" || true
        ;;
      *mysql*|*mariadb*)
        docker exec "$cname" sh -c 'mysqldump --single-transaction --quick --all-databases -uroot -p"${MYSQL_ROOT_PASSWORD:-$MARIADB_ROOT_PASSWORD}"' 2>/dev/null | gzip -1 > ` + qDumpDir + `/"mysql-${cname}.sql.gz" || true
        ;;
      *redis*|*valkey*)
        docker exec "$cname" redis-cli SAVE >/dev/null 2>&1 || true
        ;;
    esac
  done
fi
`)
	// SQLite online .backup in stack directories (prevents WAL corruption)
	if len(stackDirs) > 0 {
		var quotedDirs []string
		for _, d := range stackDirs {
			quotedDirs = append(quotedDirs, shellQuotePOSIX(d))
		}
		b.WriteString("if command -v sqlite3 >/dev/null 2>&1; then\n")
		b.WriteString("  for sdir in " + strings.Join(quotedDirs, " ") + "; do\n")
		b.WriteString("    [ -d \"$sdir\" ] || continue\n")
		b.WriteString("    find \"$sdir\" -maxdepth 3 \\( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' \\) -type f 2>/dev/null | head -n 25 | while IFS= read -r dbf; do\n")
		b.WriteString("      safe_name=$(echo \"$dbf\" | tr '/' '_' | sed 's/^_//')\n")
		b.WriteString("      sqlite3 \"$dbf\" \".backup '\"`echo " + qDumpDir + "`\"/${safe_name}.sqlite.bak'\" 2>/dev/null || cp -p \"$dbf\" " + qDumpDir + "/\"${safe_name}.sqlite.bak\" 2>/dev/null || true\n")
		b.WriteString("    done\n")
		b.WriteString("  done\n")
		b.WriteString("fi\n")
	}

	// Custom TOML DB hooks from managed/ssh-assets.toml
	for i, hook := range assets.CustomDBHooks {
		ext := strings.TrimSpace(hook.Ext)
		if ext == "" {
			ext = ".dump"
		}
		outFile := path.Join(dumpSubdir, fmt.Sprintf("custom-%d-%s%s", i+1, hostIDSanitizer.ReplaceAllString(hook.Name, "_"), ext))
		cmd := strings.ReplaceAll(hook.DumpCmd, "{{out_file}}", shellQuotePOSIX(outFile))
		if strings.TrimSpace(cmd) != "" {
			b.WriteString("(" + cmd + ") >/dev/null 2>&1 || true\n")
		}
	}
	return b.String()
}

// CheckBackupPolicyConfirm 核验保存或删除备份策略所需的所有涉及主机授权。
func (m *Manager) CheckBackupPolicyConfirm(policy BackupPolicy, tok safety.ConfirmToken) error {
	srcID := strings.TrimSpace(policy.SourceHostID)
	if srcID == "" {
		return safety.NewInvalidError("请选择源主机")
	}
	srcHost, err := m.findHost(srcID)
	if err != nil {
		return fmt.Errorf("源主机不存在: %w", err)
	}
	if err := m.requireHostConfirm(srcHost, tok, "保存远程主机定时增量备份策略"); err != nil {
		return err
	}
	if policy.TargetKind != "local_vault" {
		dstID := strings.TrimSpace(policy.TargetHostID)
		if dstID == "" {
			if policy.TargetKind == "remote_host" {
				return safety.NewInvalidError("远端备份机模式必须选择目标备份主机")
			}
			return nil
		}
		dstHost, err := m.findHost(dstID)
		if err != nil {
			return fmt.Errorf("备份目标主机不存在: %w", err)
		}
		if err := m.requireHostConfirm(dstHost, tok, "保存远程主机定时增量备份策略"); err != nil {
			return err
		}
	}
	return nil
}

// CheckBackupRunConfirm 核验立即执行指定备份策略所需的所有涉及主机授权。
func (m *Manager) CheckBackupRunConfirm(policyID string, tok safety.ConfirmToken) error {
	p, err := m.findBackupPolicy(policyID)
	if err != nil {
		return err
	}
	srcHost, err := m.findHost(p.SourceHostID)
	if err != nil {
		return err
	}
	if err := m.requireHostConfirm(srcHost, tok, "立即执行远程主机备份"); err != nil {
		return err
	}
	if p.TargetKind != "local_vault" && strings.TrimSpace(p.TargetHostID) != "" {
		dstHost, err := m.findHost(p.TargetHostID)
		if err != nil {
			return err
		}
		if err := m.requireHostConfirm(dstHost, tok, "立即执行远程主机备份"); err != nil {
			return err
		}
	}
	return nil
}

// CheckBackupRestoreConfirm 核验从快照恢复数据所需的所有涉及主机授权（来源备份主机与写入目标主机均须放行）。
func (m *Manager) CheckBackupRestoreConfirm(policyID, targetHostID string, tok safety.ConfirmToken) error {
	p, err := m.findBackupPolicy(policyID)
	if err != nil {
		return err
	}
	restoreTo := strings.TrimSpace(targetHostID)
	if restoreTo == "" {
		restoreTo = p.SourceHostID
	}
	targetHost, err := m.findHost(restoreTo)
	if err != nil {
		return err
	}
	if err := m.requireHostConfirm(targetHost, tok, "从快照恢复远程主机数据"); err != nil {
		return err
	}
	if p.TargetKind == "local_vault" {
		if srcHost, sErr := m.findHost(p.SourceHostID); sErr != nil {
			return sErr
		} else if srcHost.ID != targetHost.ID {
			if err := m.requireHostConfirm(srcHost, tok, "从快照恢复远程主机数据"); err != nil {
				return err
			}
		}
		return nil
	}
	if strings.TrimSpace(p.TargetHostID) != "" {
		backupHost, err := m.findHost(p.TargetHostID)
		if err != nil {
			return err
		}
		if err := m.requireHostConfirm(backupHost, tok, "从快照恢复远程主机数据"); err != nil {
			return err
		}
	}
	return nil
}

// CheckMigrationConfirm 核验跨主机迁移所需的源主机与目标主机双端授权。
func (m *Manager) CheckMigrationConfirm(spec MigrationSpec, tok safety.ConfirmToken) error {
	srcHost, err := m.findHost(spec.SourceHostID)
	if err != nil {
		return fmt.Errorf("源主机无效: %w", err)
	}
	dstHost, err := m.findHost(spec.TargetHostID)
	if err != nil {
		return fmt.Errorf("目标主机无效: %w", err)
	}
	if err := m.requireHostConfirm(srcHost, tok, "执行跨主机零停机迁移"); err != nil {
		return err
	}
	if err := m.requireHostConfirm(dstHost, tok, "执行跨主机零停机迁移"); err != nil {
		return err
	}
	return nil
}

func (m *Manager) SaveBackupPolicy(ctx context.Context, policy BackupPolicy, tok safety.ConfirmToken) (BackupPolicy, error) {
	ctx, span := m.tel.StartFlow(ctx, "保存主机备份策略")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	norm, err := normalizeBackupPolicy(policy, m.dataDir)
	if err != nil {
		retErr = err
		return BackupPolicy{}, err
	}
	srcHost, err := m.findHost(norm.SourceHostID)
	if err != nil {
		retErr = err
		return BackupPolicy{}, fmt.Errorf("源主机不存在: %w", err)
	}
	norm.SourceHostID = srcHost.ID

	var dstHost HostEntry
	if norm.TargetKind == "remote_host" {
		dstHost, err = m.findHost(norm.TargetHostID)
		if err != nil {
			retErr = err
			return BackupPolicy{}, fmt.Errorf("备份目标主机不存在: %w", err)
		}
		norm.TargetHostID = dstHost.ID
	}
	if err := m.CheckBackupPolicyConfirm(norm, tok); err != nil {
		retErr = err
		return BackupPolicy{}, err
	}

	m.backupMu.Lock()
	doc, err := m.loadBackupsFile()
	if err != nil {
		m.backupMu.Unlock()
		retErr = err
		return BackupPolicy{}, err
	}
	replaced := false
	for i, existing := range doc.Policies {
		if existing.ID == norm.ID {
			if norm.LastRunAt == "" {
				norm.LastRunAt = existing.LastRunAt
				norm.LastStatus = existing.LastStatus
				norm.LastSummary = existing.LastSummary
				norm.LastBytes = existing.LastBytes
				norm.LastDeltaBytes = existing.LastDeltaBytes
			}
			doc.Policies[i] = norm
			replaced = true
			break
		}
	}
	if !replaced {
		doc.Policies = append(doc.Policies, norm)
	}
	doc.Schema = 1
	raw, err := toml.Marshal(doc)
	if err != nil {
		m.backupMu.Unlock()
		retErr = err
		return BackupPolicy{}, err
	}
	filePath := m.backupsFilePath()
	prev, prevErr := os.ReadFile(filePath)
	backupPayload := sshFileBackupPayload{Path: filePath, Existed: prevErr == nil}
	if prevErr == nil {
		backupPayload.BeforeBase64 = base64.StdEncoding.EncodeToString(prev)
	}
	_, err = safety.RunJournaled(ctx, m.dataDir, "保存主机备份策略 "+norm.Title, telemetry.TraceIDFromContext(ctx), safety.ConfirmToken{Confirmed: true}, []safety.TxStep{{
		Kind:    "ssh_backups_file",
		Target:  filePath,
		Summary: "写入 managed/ssh-backups.toml 策略 " + norm.ID,
		Payload: backupPayload,
		Apply: func(context.Context) error {
			if mkErr := os.MkdirAll(filepath.Dir(filePath), 0o700); mkErr != nil {
				return mkErr
			}
			return safety.WriteFileAtomic(filePath, raw, 0o600)
		},
		Rollback: func(context.Context) error {
			if prevErr != nil {
				if rmErr := os.Remove(filePath); rmErr != nil && !os.IsNotExist(rmErr) {
					return rmErr
				}
				return nil
			}
			return safety.WriteFileAtomic(filePath, prev, 0o600)
		},
	}})
	m.backupMu.Unlock()
	if err != nil {
		retErr = err
		return BackupPolicy{}, err
	}

	if norm.TargetKind == "remote_host" {
		if pErr := m.provisionRemotePullBackup(ctx, srcHost, dstHost, norm); pErr != nil {
			// Policy is saved in TOML; surface provisioning warning if hosts aren't currently reachable
			norm.LastStatus = "pending_provision"
			norm.LastSummary = "策略已保存，待连接双端主机下发拉取脚本: " + pErr.Error()
			m.updatePolicyRunMeta(norm.ID, norm.LastStatus, norm.LastSummary, norm.LastBytes, norm.LastDeltaBytes)
		}
	} else if norm.TargetKind == "local_vault" {
		_ = os.MkdirAll(filepath.Join(norm.TargetDir, "_blobs"), 0o700)
		_ = os.MkdirAll(filepath.Join(norm.TargetDir, "snapshots"), 0o700)
	}
	return norm, nil
}

// provisionRemotePullBackup configures Ransomware-safe Pull Backup:
// Backup Host B generates an isolated Ed25519 keypair, Source Host A trusts its public key,
// and Host B runs cron + rsync --link-dest hardlink incremental pulls.
func (m *Manager) provisionRemotePullBackup(ctx context.Context, srcHost, dstHost HostEntry, p BackupPolicy) error {
	cctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()

	cronFile := "/etc/cron.d/berth-backup-" + p.ID
	if !p.Enabled {
		_, _, _ = m.execWithAutoSudo(cctx, dstHost, "sudo rm -f "+shellQuotePOSIX(cronFile))
		return nil
	}

	paths, err := m.resolvePolicyPaths(cctx, srcHost, p)
	if err != nil {
		return err
	}
	dumpDir := "/var/backups/berth-dumps/" + p.ID
	if p.DumpDatabases {
		paths = append(paths, dumpDir)
	}

	ensurePkgCmd := `sudo sh -c 'command -v rsync >/dev/null 2>&1 || (if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq rsync; elif command -v dnf >/dev/null 2>&1; then dnf install -y -q rsync; elif command -v yum >/dev/null 2>&1; then yum install -y -q rsync; elif command -v apk >/dev/null 2>&1; then apk add --no-cache rsync; fi)'`
	if out, code, eErr := m.execWithAutoSudo(cctx, srcHost, ensurePkgCmd); eErr != nil || code != 0 {
		return fmt.Errorf("源主机检查/安装 rsync 失败: %v %s", eErr, strings.TrimSpace(string(out)))
	}

	keyPath := "/etc/berth-backup/keys/" + p.ID + ".key"
	genKeyCmd := fmt.Sprintf(`sudo sh -c '
set -e
command -v rsync >/dev/null 2>&1 || (if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq rsync openssh-client; elif command -v dnf >/dev/null 2>&1; then dnf install -y -q rsync openssh-clients; elif command -v yum >/dev/null 2>&1; then yum install -y -q rsync openssh-clients; fi)
mkdir -p /etc/berth-backup/keys /etc/berth-backup/jobs %s
chmod 700 /etc/berth-backup /etc/berth-backup/keys /etc/berth-backup/jobs
if [ ! -f %s ]; then
  ssh-keygen -t ed25519 -N "" -C %s -f %s >/dev/null
fi
chmod 600 %s
cat %s.pub
'`, shellQuotePOSIX(p.TargetDir), shellQuotePOSIX(keyPath), shellQuotePOSIX("berth-pull@"+p.ID), shellQuotePOSIX(keyPath), shellQuotePOSIX(keyPath), shellQuotePOSIX(keyPath))

	pubOut, pubCode, pubErr := m.execWithAutoSudo(cctx, dstHost, genKeyCmd)
	if pubErr != nil || pubCode != 0 {
		return fmt.Errorf("备份主机生成专用拉取密钥失败: %v %s", pubErr, strings.TrimSpace(string(pubOut)))
	}
	var pubLine string
	for _, ln := range strings.Split(string(pubOut), "\n") {
		ln = strings.TrimSpace(ln)
		if strings.HasPrefix(ln, "ssh-") {
			pubLine = ln
		}
	}
	if pubLine == "" {
		return fmt.Errorf("未能读取备份机公钥输出")
	}

	qPub := shellQuotePOSIX(pubLine)
	authCmd := fmt.Sprintf("mkdir -p ~/.ssh && chmod 700 ~/.ssh && (grep -qxF %s ~/.ssh/authorized_keys 2>/dev/null || printf '%%s\\n' %s >> ~/.ssh/authorized_keys) && chmod 600 ~/.ssh/authorized_keys", qPub, qPub)
	if aOut, aCode, aErr := m.execViaPool(cctx, srcHost, authCmd); aErr != nil || aCode != 0 {
		return fmt.Errorf("向源主机写入备份公钥失败: %v %s", aErr, strings.TrimSpace(string(aOut)))
	}

	srcPort := srcHost.Port
	if srcPort <= 0 {
		srcPort = 22
	}
	srcUser := srcHost.User
	if srcUser == "" {
		srcUser = "root"
	}
	sshTarget := srcUser + "@" + srcHost.Host
	sshOpts := fmt.Sprintf("-p %d -i %s -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15", srcPort, shellQuotePOSIX(keyPath))

	var script strings.Builder
	script.WriteString("#!/bin/sh\nset -eu\n")
	script.WriteString("export PATH=\"/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH\"\n")
	script.WriteString(fmt.Sprintf("DEST_ROOT=%s\n", shellQuotePOSIX(p.TargetDir)))
	script.WriteString("TS=$(date -u +%Y%m%d-%H%M%S)\n")
	script.WriteString("SNAP_DIR=\"$DEST_ROOT/$TS\"\n")
	script.WriteString("mkdir -p \"$SNAP_DIR/files\"\n")

	if p.DumpDatabases {
		dumpScriptB64 := base64.StdEncoding.EncodeToString([]byte(m.buildRemoteDBDumpScript(srcHost.ID, dumpDir, p.IncludeStacks)))
		script.WriteString(fmt.Sprintf("ssh %s %s \"echo %s | base64 -d | sh\" || true\n", sshOpts, shellQuotePOSIX(sshTarget), dumpScriptB64))
	}

	script.WriteString("LINK_ARG=\"\"\n")
	script.WriteString("if [ -L \"$DEST_ROOT/latest\" ] && [ -d \"$DEST_ROOT/latest/files\" ]; then\n")
	script.WriteString("  LINK_ARG=\"--link-dest=$DEST_ROOT/latest/files\"\n")
	script.WriteString("fi\n")
	for _, rp := range paths {
		script.WriteString(fmt.Sprintf("ssh %s %s \"test -e %s\" && rsync -azR --delete $LINK_ARG -e \"ssh %s\" %s \"$SNAP_DIR/files/\" || true\n",
			sshOpts, shellQuotePOSIX(sshTarget), shellQuotePOSIX(rp),
			sshOpts, shellQuotePOSIX(sshTarget+":"+rp)))
	}
	script.WriteString("TOTAL_BYTES=$(du -sb \"$SNAP_DIR/files\" 2>/dev/null | awk '{print $1}' || echo 0)\n")
	script.WriteString("printf '{\"snapshot_id\":\"%s\",\"created_at\":\"%s\",\"total_bytes\":%s}\\n' \"$TS\" \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\" \"$TOTAL_BYTES\" > \"$SNAP_DIR/meta.json\"\n")
	script.WriteString("ln -sfn \"$SNAP_DIR\" \"$DEST_ROOT/latest\"\n")
	script.WriteString(fmt.Sprintf("ls -1dt \"$DEST_ROOT\"/[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9] 2>/dev/null | tail -n +%d | xargs -r rm -rf\n", p.KeepCount+1))
	script.WriteString("echo \"BERTH_SNAP_DONE|$TS|$TOTAL_BYTES\"\n")

	jobScriptPath := "/etc/berth-backup/jobs/" + p.ID + ".sh"
	scriptB64 := base64.StdEncoding.EncodeToString([]byte(script.String()))
	cronLine := fmt.Sprintf("%s root %s >> /var/log/berth-backup-%s.log 2>&1\n", p.Schedule, jobScriptPath, p.ID)
	cronB64 := base64.StdEncoding.EncodeToString([]byte(cronLine))

	installCmd := fmt.Sprintf("sudo sh -c 'echo %s | base64 -d > %s && chmod 700 %s && echo %s | base64 -d > %s && chmod 644 %s'",
		scriptB64, shellQuotePOSIX(jobScriptPath), shellQuotePOSIX(jobScriptPath),
		cronB64, shellQuotePOSIX(cronFile), shellQuotePOSIX(cronFile))
	if iOut, iCode, iErr := m.execWithAutoSudo(cctx, dstHost, installCmd); iErr != nil || iCode != 0 {
		return fmt.Errorf("写入备份脚本与 Cron 失败: %v %s", iErr, strings.TrimSpace(string(iOut)))
	}
	return nil
}

// SyncHostBackupPorts refreshes remote pull scripts if a source host's SSH port changed (e.g. after HardenSSH).
func (m *Manager) SyncHostBackupPorts(ctx context.Context, hostID string) {
	policies, err := m.ListBackupPolicies()
	if err != nil {
		return
	}
	srcHost, err := m.findHost(hostID)
	if err != nil {
		return
	}
	for _, p := range policies {
		if p.Enabled && p.TargetKind == "remote_host" && p.SourceHostID == srcHost.ID {
			if dstHost, dErr := m.findHost(p.TargetHostID); dErr == nil {
				_ = m.provisionRemotePullBackup(ctx, srcHost, dstHost, p)
			}
		}
	}
}

func (m *Manager) DeleteBackupPolicy(ctx context.Context, policyID string, tok safety.ConfirmToken) error {
	ctx, span := m.tel.StartFlow(ctx, "删除主机备份策略")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	existingPolicy, pErr := m.findBackupPolicy(policyID)
	if pErr != nil {
		retErr = safety.NewInvalidError("找不到备份策略: " + policyID)
		return retErr
	}
	if srcHost, sErr := m.findHost(existingPolicy.SourceHostID); sErr == nil {
		if err := m.requireHostConfirm(srcHost, tok, "删除远程主机定时备份策略"); err != nil {
			retErr = err
			return err
		}
	} else if err := safety.RequireConfirmed(tok, "删除远程主机定时备份策略"); err != nil {
		retErr = err
		return err
	}
	if existingPolicy.TargetKind != "local_vault" && strings.TrimSpace(existingPolicy.TargetHostID) != "" {
		if dstHost, dErr := m.findHost(existingPolicy.TargetHostID); dErr == nil {
			if err := m.requireHostConfirm(dstHost, tok, "删除远程主机定时备份策略"); err != nil {
				retErr = err
				return err
			}
		} else if err := safety.RequireConfirmed(tok, "删除远程主机定时备份策略"); err != nil {
			retErr = err
			return err
		}
	}
	m.backupMu.Lock()
	doc, err := m.loadBackupsFile()
	if err != nil {
		m.backupMu.Unlock()
		retErr = err
		return err
	}
	var removed *BackupPolicy
	next := make([]BackupPolicy, 0, len(doc.Policies))
	for _, item := range doc.Policies {
		if item.ID == policyID {
			cp := item
			removed = &cp
			continue
		}
		next = append(next, item)
	}
	if removed == nil {
		m.backupMu.Unlock()
		retErr = safety.NewInvalidError("找不到备份策略: " + policyID)
		return retErr
	}
	doc.Policies = next
	doc.Schema = 1
	raw, err := toml.Marshal(doc)
	if err != nil {
		m.backupMu.Unlock()
		retErr = err
		return err
	}
	filePath := m.backupsFilePath()
	prev, prevErr := os.ReadFile(filePath)
	payload := sshFileBackupPayload{Path: filePath, Existed: prevErr == nil}
	if prevErr == nil {
		payload.BeforeBase64 = base64.StdEncoding.EncodeToString(prev)
	}
	_, err = safety.RunJournaled(ctx, m.dataDir, "删除主机备份策略 "+removed.Title, telemetry.TraceIDFromContext(ctx), safety.ConfirmToken{Confirmed: true}, []safety.TxStep{{
		Kind:    "ssh_backups_file",
		Target:  filePath,
		Summary: "移除 managed/ssh-backups.toml 策略 " + removed.ID,
		Payload: payload,
		Apply: func(context.Context) error {
			return safety.WriteFileAtomic(filePath, raw, 0o600)
		},
		Rollback: func(context.Context) error {
			if prevErr != nil {
				return os.Remove(filePath)
			}
			return safety.WriteFileAtomic(filePath, prev, 0o600)
		},
	}})
	m.backupMu.Unlock()
	if err != nil {
		retErr = err
		return err
	}
	if removed.TargetKind == "remote_host" && removed.TargetHostID != "" {
		if dstHost, dErr := m.findHost(removed.TargetHostID); dErr == nil {
			cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
			defer cancel()
			_, _, _ = m.execWithAutoSudo(cctx, dstHost, "sudo rm -f "+shellQuotePOSIX("/etc/cron.d/berth-backup-"+removed.ID))
		}
	}
	return nil
}

func (m *Manager) findBackupPolicy(policyID string) (BackupPolicy, error) {
	policies, err := m.ListBackupPolicies()
	if err != nil {
		return BackupPolicy{}, err
	}
	for _, p := range policies {
		if p.ID == policyID {
			return p, nil
		}
	}
	return BackupPolicy{}, safety.NewInvalidError("未找到备份策略: " + policyID)
}

func (m *Manager) ListBackupSnapshots(ctx context.Context, policyID string) ([]BackupSnapshot, error) {
	p, err := m.findBackupPolicy(policyID)
	if err != nil {
		return nil, err
	}
	if p.TargetKind == "local_vault" {
		return m.listLocalVaultSnapshots(p)
	}
	dstHost, err := m.findHost(p.TargetHostID)
	if err != nil {
		return nil, err
	}
	cctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	cmd := fmt.Sprintf(`sudo sh -c '
ROOT=%s
[ -d "$ROOT" ] || exit 0
LATEST=$(readlink "$ROOT/latest" 2>/dev/null | xargs basename 2>/dev/null || true)
for d in $(ls -1dt "$ROOT"/[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9] 2>/dev/null); do
  bn=$(basename "$d")
  bytes=$(du -sb "$d/files" 2>/dev/null | awk "{print \$1}" || echo 0)
  hasdb=0
  [ -d "$d/files/var/backups/berth-dumps" ] && hasdb=1
  islatest=0
  [ "$bn" = "$LATEST" ] && islatest=1
  echo "SNAP|$bn|$bytes|$hasdb|$islatest|$d"
done
'`, shellQuotePOSIX(p.TargetDir))
	out, _, err := m.execWithAutoSudo(cctx, dstHost, cmd)
	if err != nil {
		return nil, err
	}
	var snaps []BackupSnapshot
	for _, ln := range strings.Split(string(out), "\n") {
		ln = strings.TrimSpace(ln)
		if !strings.HasPrefix(ln, "SNAP|") {
			continue
		}
		parts := strings.SplitN(ln, "|", 6)
		if len(parts) < 6 {
			continue
		}
		id := parts[1]
		sz, _ := strconv.ParseInt(parts[2], 10, 64)
		createdAt := id
		if t, tErr := time.Parse("20060102-150405", id); tErr == nil {
			createdAt = t.UTC().Format(time.RFC3339)
		}
		snaps = append(snaps, BackupSnapshot{
			ID:         id,
			PolicyID:   p.ID,
			CreatedAt:  createdAt,
			TotalBytes: sz,
			HasDBDump:  parts[3] == "1",
			IsLatest:   parts[4] == "1",
			Path:       parts[5],
		})
	}
	return snaps, nil
}

func (m *Manager) RunBackupNow(ctx context.Context, policyID string, tok safety.ConfirmToken, logFn func(string)) (BackupRunResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "立即执行主机增量备份")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := m.CheckBackupRunConfirm(policyID, tok); err != nil {
		retErr = err
		return BackupRunResult{}, err
	}
	p, err := m.findBackupPolicy(policyID)
	if err != nil {
		retErr = err
		return BackupRunResult{}, err
	}
	emit := func(msg string) {
		if logFn != nil {
			logFn(msg)
		}
	}
	start := time.Now()
	if p.TargetKind == "local_vault" {
		res, lErr := m.runLocalVaultBackup(ctx, p, emit)
		if lErr != nil {
			retErr = lErr
			m.updatePolicyRunMeta(p.ID, "failed", lErr.Error(), 0, -1)
			return BackupRunResult{}, lErr
		}
		m.updatePolicyRunMeta(p.ID, "succeeded", res.Summary, res.TotalBytes, res.DeltaBytes)
		return res, nil
	}

	srcHost, err := m.findHost(p.SourceHostID)
	if err != nil {
		retErr = err
		return BackupRunResult{}, err
	}
	dstHost, err := m.findHost(p.TargetHostID)
	if err != nil {
		retErr = err
		return BackupRunResult{}, err
	}
	emit(fmt.Sprintf("正在同步 %s -> 异地备份机 %s 的拉取式脚本与专属密钥...", srcHost.Name, dstHost.Name))
	pSync := p
	pSync.Enabled = true
	if err := m.provisionRemotePullBackup(ctx, srcHost, dstHost, pSync); err != nil {
		retErr = err
		m.updatePolicyRunMeta(p.ID, "failed", err.Error(), 0, -1)
		return BackupRunResult{}, err
	}
	if !p.Enabled {
		_, _, _ = m.execWithAutoSudo(ctx, dstHost, "sudo rm -f "+shellQuotePOSIX("/etc/cron.d/berth-backup-"+p.ID))
	}

	emit("正在由备份机发起 rsync --link-dest 增量硬链拉取...")
	jobScriptPath := "/etc/berth-backup/jobs/" + p.ID + ".sh"
	out, code, runErr := m.execWithAutoSudo(ctx, dstHost, "sudo "+shellQuotePOSIX(jobScriptPath)+" 2>&1")
	outStr := strings.TrimSpace(string(out))
	if runErr != nil || code != 0 {
		if runErr == nil {
			runErr = fmt.Errorf("远端备份脚本退出码 %d: %s", code, outStr)
		}
		retErr = runErr
		m.updatePolicyRunMeta(p.ID, "failed", runErr.Error(), 0, -1)
		return BackupRunResult{}, runErr
	}

	snapID := time.Now().UTC().Format("20060102-150405")
	var totalBytes int64
	for _, ln := range strings.Split(outStr, "\n") {
		if strings.HasPrefix(ln, "BERTH_SNAP_DONE|") {
			parts := strings.Split(ln, "|")
			if len(parts) >= 3 {
				snapID = parts[1]
				totalBytes, _ = strconv.ParseInt(parts[2], 10, 64)
			}
		} else if strings.TrimSpace(ln) != "" {
			emit(ln)
		}
	}
	summary := fmt.Sprintf("异地快照 %s 完成 (%s)", snapID, humanBytesShort(totalBytes))
	m.updatePolicyRunMeta(p.ID, "succeeded", summary, totalBytes, 0)
	return BackupRunResult{
		PolicyID:   p.ID,
		SnapshotID: snapID,
		TargetKind: p.TargetKind,
		TotalBytes: totalBytes,
		DurationMS: time.Since(start).Milliseconds(),
		Summary:    summary,
	}, nil
}

// RestoreBackupSnapshot restores a snapshot back to SourceHostID or fails over to any targetHostID.
func (m *Manager) RestoreBackupSnapshot(ctx context.Context, policyID, snapshotID, targetHostID string, tok safety.ConfirmToken, logFn func(string)) error {
	ctx, span := m.tel.StartFlow(ctx, "恢复主机备份快照")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := m.CheckBackupRestoreConfirm(policyID, targetHostID, tok); err != nil {
		retErr = err
		return err
	}
	p, err := m.findBackupPolicy(policyID)
	if err != nil {
		retErr = err
		return err
	}
	snapshotID = strings.TrimSpace(snapshotID)
	if !snapshotDirNameRe.MatchString(snapshotID) {
		retErr = safety.NewInvalidError("无效的快照编号: " + snapshotID)
		return retErr
	}
	restoreTo := strings.TrimSpace(targetHostID)
	if restoreTo == "" {
		restoreTo = p.SourceHostID
	}
	targetHost, err := m.findHost(restoreTo)
	if err != nil {
		retErr = err
		return err
	}
	emit := func(msg string) {
		if logFn != nil {
			logFn(msg)
		}
	}

	if p.TargetKind == "local_vault" {
		if err := m.restoreLocalVaultSnapshot(ctx, p, snapshotID, targetHost, emit); err != nil {
			retErr = err
			return err
		}
		return nil
	}

	backupHost, err := m.findHost(p.TargetHostID)
	if err != nil {
		retErr = err
		return err
	}
	snapFilesRoot := path.Join(p.TargetDir, snapshotID, "files")
	emit(fmt.Sprintf("准备将异地快照 %s 流式恢复至主机 %s...", snapshotID, targetHost.Name))
	if err := m.streamRemoteTarTree(ctx, backupHost, snapFilesRoot, ".", targetHost, "/", emit); err != nil {
		retErr = err
		return err
	}
	emit("快照文件已恢复，正在尝试重载网关与容器编排...")
	_, _, _ = m.execWithAutoSudo(ctx, targetHost, `sudo sh -c 'systemctl reload caddy 2>/dev/null || systemctl reload nginx 2>/dev/null || /www/server/nginx/sbin/nginx -s reload 2>/dev/null || true'`)
	return nil
}

func humanBytesShort(b int64) string {
	const unit = 1024
	if b < unit {
		return fmt.Sprintf("%d B", b)
	}
	div, exp := int64(unit), 0
	for n := b / unit; n >= unit; n /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %ciB", float64(b)/float64(div), "KMGTPE"[exp])
}
