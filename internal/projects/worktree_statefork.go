package projects

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"berth/internal/safety"
	"berth/internal/telemetry"
	"github.com/joho/godotenv"
)

const stateForkEnvFile = ".env.berth.local"

const (
	stateForkFileStep = "worktree_state_fork_files"
	stateForkPGStep   = "worktree_state_fork_postgres"
	stateForkEnvStep  = "worktree_state_fork_env"
)

type StateForkSpec struct {
	Kind        string `toml:"kind" json:"kind"`
	SourcePath  string `toml:"source_path" json:"source_path,omitempty"`
	DestRelPath string `toml:"dest_rel_path" json:"dest_rel_path,omitempty"`
	BaseDB      string `toml:"base_db" json:"base_db,omitempty"`
	TargetDB    string `toml:"target_db" json:"target_db,omitempty"`
	EnvVarName  string `toml:"env_var_name" json:"env_var_name,omitempty"`
}

func ResolveManagedStateForkTree(trees []Worktree, path, managedRoot string) (Worktree, error) {
	if !filepath.IsAbs(path) || !filepath.IsAbs(managedRoot) || !isPathUnder(path, managedRoot) || isDirLink(path) {
		return Worktree{}, safety.NewInvalidError("数据分叉目标须为受管目录中的真实工作树")
	}
	canonical, err := filepath.EvalSymlinks(path)
	if err != nil {
		return Worktree{}, err
	}
	for _, tree := range trees {
		if tree.Main || tree.Prunable || !SameWorktreePath(tree.Path, canonical) {
			continue
		}
		if !isPathUnder(tree.Path, managedRoot) || isDirLink(tree.Path) {
			break
		}
		return tree, nil
	}
	return Worktree{}, safety.NewInvalidError("数据分叉目标不是已登记的受管非主工作树")
}

type StateForkEnvEntry struct {
	Name  string `json:"name"`
	Value string `json:"-"`
}

type StateForkRequest struct {
	DataDir            string          `json:"-"`
	SourceRoot         string          `json:"-"`
	WorktreeDir        string          `json:"worktree_dir"`
	Specs              []StateForkSpec `json:"specs,omitempty"`
	Slot               int             `json:"slot"`
	Port               int             `json:"port"`
	ComposeProjectName string          `json:"compose_project_name"`
	// PostgresURL is the project connection URL. Credentials are only written
	// to the worktree env file, never to the operation journal.
	PostgresURL string     `json:"postgres_url,omitempty"`
	PG          PGExecutor `json:"-"`
}

// PGExecutor executes one statement on the project's maintenance connection
// outside an explicit SQL transaction. Exec must acknowledge committed DDL.
type PGExecutor interface {
	Exec(ctx context.Context, statement string) error
}

// PGEndpointProvider optionally identifies the host:port of the PostgreSQL
// instance used during template creation and destroy verification.
type PGEndpointProvider interface {
	Endpoint() string
}

// NormalizePGEndpoint returns lowercase host:port (default port 5432) without credentials.
func NormalizePGEndpoint(rawURL string) (string, error) {
	dsn := strings.TrimSpace(rawURL)
	parsed, err := url.Parse(dsn)
	if err != nil || (parsed.Scheme != "postgres" && parsed.Scheme != "postgresql") || parsed.Host == "" || parsed.Fragment != "" {
		return "", safety.NewInvalidError("项目 PostgreSQL 连接串无效")
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host == "" {
		return "", safety.NewInvalidError("项目 PostgreSQL 连接串无效")
	}
	port := parsed.Port()
	if port == "" {
		port = "5432"
	}
	return net.JoinHostPort(host, port), nil
}

type StateForkResult struct {
	OperationID string              `json:"operation_id"`
	Forks       []StateForkItem     `json:"forks"`
	Env         []StateForkEnvEntry `json:"env"`
}

type StateForkItem struct {
	Kind        string `json:"kind"`
	Destination string `json:"destination"`
	Strategy    string `json:"strategy"`
}

var (
	pgForkIdentifier = regexp.MustCompile("^[A-Za-z0-9_]{1,63}$")
	forkEnvName      = regexp.MustCompile("^[A-Za-z_][A-Za-z0-9_]*$")
	forkComposeName  = regexp.MustCompile("^[a-z0-9][a-z0-9_-]*$")
	forkOperationID  = regexp.MustCompile("^[0-9a-f]{24}$")
)

func BuildPGTemplateStatements(baseDB, targetDB string) (create, drop string, err error) {
	if !pgForkIdentifier.MatchString(baseDB) || !pgForkIdentifier.MatchString(targetDB) || baseDB == targetDB {
		return "", "", safety.NewInvalidError("PostgreSQL 模板库和派生库须为不同的合法标识符")
	}
	return fmt.Sprintf("CREATE DATABASE %q TEMPLATE %q", targetDB, baseDB), fmt.Sprintf("DROP DATABASE IF EXISTS %q", targetDB), nil
}

type forkFilePayload struct {
	Root           string   `json:"root"`
	Destination    string   `json:"destination"`
	Stage          string   `json:"stage"`
	CreatedParents []string `json:"created_parents,omitempty"`
	Strategy       string   `json:"strategy,omitempty"`
}

type forkPGPayload struct {
	Base           string `json:"base"`
	Target         string `json:"target"`
	ServerEndpoint string `json:"server_endpoint,omitempty"`
}

type forkEnvPayload struct {
	Path       string      `json:"path"`
	Backup     string      `json:"backup,omitempty"`
	BeforeHash [32]byte    `json:"before_hash"`
	AfterHash  [32]byte    `json:"after_hash"`
	Mode       fs.FileMode `json:"mode,omitempty"`
}

// ApplyWorktreeStateForks builds and executes a confirmed write-ahead journal.
// Failures remove newly provisioned files and databases in reverse order.
func ApplyWorktreeStateForks(ctx context.Context, req StateForkRequest, tok safety.ConfirmToken) (StateForkResult, error) {
	const operation = "分叉 Worktree 数据"
	if err := safety.RequireConfirmed(tok, operation); err != nil {
		return StateForkResult{}, err
	}
	if !filepath.IsAbs(req.DataDir) || !filepath.IsAbs(req.WorktreeDir) || req.Slot <= 0 || req.Port <= 0 || req.Port > 65535 || !forkComposeName.MatchString(req.ComposeProjectName) {
		return StateForkResult{}, safety.NewInvalidError("数据目录、工作树路径、槽位、端口或 Compose 项目名无效")
	}
	root, err := filepath.EvalSymlinks(req.WorktreeDir)
	if err != nil {
		return StateForkResult{}, err
	}
	if info, err := os.Stat(root); err != nil || !info.IsDir() {
		return StateForkResult{}, safety.NewInvalidError("工作树目录不存在")
	}
	unlock := lockWorktreeDataDir(req.DataDir)
	defer unlock()
	lock, err := safety.AcquireLock(req.DataDir)
	if err != nil {
		return StateForkResult{}, err
	}
	defer lock.Release()

	result := StateForkResult{Forks: make([]StateForkItem, 0, len(req.Specs))}
	entries := map[string]string{"BERTH_SLOT": strconv.Itoa(req.Slot), "PORT": strconv.Itoa(req.Port), "COMPOSE_PROJECT_NAME": req.ComposeProjectName}
	var steps []safety.TxStep
	for _, spec := range req.Specs {
		var step safety.TxStep
		var entry StateForkEnvEntry
		var item StateForkItem
		switch spec.Kind {
		case "files":
			step, item, entry, err = prepareForkFiles(root, req.SourceRoot, spec, &result)
		case "postgres_template":
			step, item, entry, err = prepareForkPG(req, spec)
		default:
			err = safety.NewInvalidError("未知数据分叉类型: " + spec.Kind)
		}
		if err != nil {
			return StateForkResult{}, err
		}
		for _, prior := range result.Forks {
			if prior.Kind == item.Kind && (prior.Destination == item.Destination || (item.Kind == "files" &&
				(isPathUnder(prior.Destination, item.Destination) || isPathUnder(item.Destination, prior.Destination) || normalizeKey(prior.Destination) == normalizeKey(item.Destination)))) {
				return StateForkResult{}, safety.NewInvalidError("数据分叉目标重叠")
			}
		}
		if entry.Name != "" {
			if _, exists := entries[entry.Name]; exists || !forkEnvName.MatchString(entry.Name) {
				return StateForkResult{}, safety.NewInvalidError("环境变量名无效或重复: " + entry.Name)
			}
			entries[entry.Name] = entry.Value
		}
		result.Forks = append(result.Forks, item)
		steps = append(steps, step)
	}
	envStep, err := prepareForkEnv(req.DataDir, root, entries)
	if err != nil {
		return StateForkResult{}, err
	}
	for name, value := range entries {
		result.Env = append(result.Env, StateForkEnvEntry{Name: name, Value: value})
	}
	slices.SortFunc(result.Env, func(a, b StateForkEnvEntry) int { return strings.Compare(a.Name, b.Name) })
	journal, err := safety.RunJournaledLocked(ctx, req.DataDir, operation, telemetry.TraceIDFromContext(ctx), append(steps, envStep))
	if journal != nil {
		result.OperationID = journal.OperationID
	}
	return result, err
}

// DestroyWorktreeStateForks uses the recorded provisioning journal as its
// authority. Replaying stops on an error and can be retried by operation ID.
func DestroyWorktreeStateForks(ctx context.Context, dataDir, operationID string, pg PGExecutor, tok safety.ConfirmToken) (*safety.JournalEntry, error) {
	if err := safety.RequireConfirmed(tok, "销毁 Worktree 分叉数据"); err != nil {
		return nil, err
	}
	if !filepath.IsAbs(dataDir) || !forkOperationID.MatchString(operationID) {
		return nil, safety.NewInvalidError("分叉日志目录或操作 ID 无效")
	}
	var entry safety.JournalEntry
	if err := safety.ReadJSON(filepath.Join(dataDir, "state", "journal", operationID+".json"), &entry); err != nil {
		return nil, err
	}
	if entry.OperationID != operationID || entry.Operation != "分叉 Worktree 数据" {
		return nil, safety.NewInvalidError("指定操作不是 Worktree 数据分叉")
	}
	for _, step := range entry.Steps {
		if step.Kind == stateForkPGStep && step.RollbackStatus != "rolled_back" {
			if pg == nil {
				return nil, safety.NewInvalidError("销毁派生数据库需要项目维护连接")
			}
			if provider, ok := pg.(PGEndpointProvider); ok {
				var p forkPGPayload
				if err := json.Unmarshal(step.Payload, &p); err == nil && p.ServerEndpoint != "" && !strings.EqualFold(provider.Endpoint(), p.ServerEndpoint) {
					return nil, safety.NewBlockedError("state_fork_pg_endpoint_mismatch", "PostgreSQL 维护连接与原分叉实例主机端口不一致，已拒绝销毁")
				}
			}
		}
	}
	unlock := lockWorktreeDataDir(dataDir)
	defer unlock()
	if pg != nil {
		ctx = context.WithValue(ctx, forkPGReplayerKey{}, pg)
	}
	return safety.RollbackJournal(ctx, dataDir, operationID, tok)
}

func prepareForkFiles(root, sourceRoot string, spec StateForkSpec, result *StateForkResult) (safety.TxStep, StateForkItem, StateForkEnvEntry, error) {
	fail := func(err error) (safety.TxStep, StateForkItem, StateForkEnvEntry, error) {
		return safety.TxStep{}, StateForkItem{}, StateForkEnvEntry{}, err
	}
	if spec.BaseDB != "" || spec.TargetDB != "" || spec.SourcePath == "" {
		return fail(safety.NewInvalidError("文件分叉配置无效"))
	}
	dest, err := secureForkDestination(root, spec.DestRelPath)
	if err != nil {
		return fail(err)
	}
	if _, err := os.Lstat(dest); !os.IsNotExist(err) {
		return fail(safety.NewBlockedError("state_fork_destination_exists", "分叉目标已存在或无法访问: "+dest))
	}
	source := spec.SourcePath
	if !filepath.IsAbs(source) {
		if !filepath.IsAbs(sourceRoot) || !filepath.IsLocal(source) {
			return fail(safety.NewInvalidError("文件分叉来源路径无效"))
		}
		source = filepath.Join(sourceRoot, source)
	}
	info, err := os.Lstat(source)
	if err != nil {
		return fail(err)
	}
	if isDirLink(source) {
		return fail(safety.NewInvalidError("文件分叉来源不能是联接或符号链接"))
	}
	source, err = filepath.EvalSymlinks(source)
	if err != nil {
		return fail(err)
	}
	if (!info.Mode().IsRegular() && !info.IsDir()) || normalizeKey(source) == normalizeKey(dest) || isPathUnder(dest, source) || isPathUnder(source, dest) {
		return fail(safety.NewInvalidError("文件分叉来源须为不与目标重叠的普通文件或目录"))
	}
	id, err := safety.RandomHex(12)
	if err != nil {
		return fail(err)
	}
	p := forkFilePayload{Root: root, Destination: dest, Stage: filepath.Join(filepath.Dir(dest), ".berth-fork-"+id)}
	for dir := filepath.Dir(dest); dir != root; dir = filepath.Dir(dir) {
		if _, err := os.Lstat(dir); err == nil {
			break
		} else if !os.IsNotExist(err) {
			return fail(err)
		}
		p.CreatedParents = append(p.CreatedParents, dir)
	}
	index := len(result.Forks)
	var stageOwned, published, parentCreationStarted bool
	step := safety.TxStep{
		Kind: stateForkFileStep, Target: dest, Summary: "分叉文件数据", Payload: p,
		UpdatePayload: func() any { return p }, RollbackOnApplyErr: true,
		Apply: func(ctx context.Context) error {
			if _, err := secureForkDestination(root, spec.DestRelPath); err != nil {
				return err
			}
			if _, err := os.Lstat(dest); !os.IsNotExist(err) {
				return safety.NewBlockedError("state_fork_destination_exists", "分叉目标已存在或无法访问")
			}
			parentCreationStarted = true
			if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
				return err
			}
			if err := os.Mkdir(p.Stage, 0o700); err != nil {
				return err
			}
			stageOwned = true
			staged := filepath.Join(p.Stage, "data")
			strategy, err := copyForkTree(ctx, source, staged)
			if err != nil {
				return err
			}
			if _, err := os.Lstat(dest); !os.IsNotExist(err) {
				return safety.NewBlockedError("state_fork_destination_exists", "分叉目标在复制期间已被占用")
			}
			if err := os.Rename(staged, dest); err != nil {
				return err
			}
			published = true
			p.Strategy = strategy
			result.Forks[index].Strategy = strategy
			return os.Remove(p.Stage)
		},
		Rollback: func(context.Context) error {
			if !published {
				p.Destination = ""
			}
			if !stageOwned {
				p.Stage = ""
			}
			if !parentCreationStarted {
				p.CreatedParents = nil
			}
			return undoForkFiles(p)
		},
	}
	entry := StateForkEnvEntry{Name: spec.EnvVarName, Value: dest}
	return step, StateForkItem{Kind: spec.Kind, Destination: dest}, entry, nil
}

func secureForkDestination(root, rel string) (string, error) {
	rel = filepath.FromSlash(rel)
	if !filepath.IsLocal(rel) || (filepath.Separator != '\\' && strings.ContainsRune(rel, '\\')) {
		return "", safety.NewInvalidError("分叉目标须位于工作树内")
	}
	// Keep every existing component on the worktree's own filesystem path.
	clean := filepath.Clean(rel)
	if clean == "." {
		return "", safety.NewInvalidError("分叉目标不能为工作树根目录")
	}
	resolvedRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", err
	}
	if filepath.Clean(resolvedRoot) != filepath.Clean(root) {
		return "", safety.NewBlockedError("state_fork_root_changed", "工作树目录已变更为链接")
	}
	path := root
	parts := strings.Split(clean, string(filepath.Separator))
	for i, part := range parts {
		if part == ".." || strings.ContainsAny(part, ":\x00") || strings.TrimRight(part, " .") != part || strings.EqualFold(part, ".git") || strings.EqualFold(part, stateForkEnvFile) {
			return "", safety.NewInvalidError("分叉目标路径包含保留名称")
		}
		path = filepath.Join(path, part)
		info, err := os.Lstat(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return "", err
		}
		if isDirLink(path) || (i < len(parts)-1 && !info.IsDir()) {
			return "", safety.NewInvalidError("分叉目标路径经过联接、符号链接或非目录对象")
		}
	}
	return path, nil
}

// copyForkTree copies only regular files and directories. It records fallback
// if even one file uses copying, including empty directories.
func copyForkTree(ctx context.Context, source, dest string) (string, error) {
	strategy := ""
	fallback := false
	err := filepath.WalkDir(source, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		rel, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dest, rel)
		if isDirLink(path) {
			return safety.NewInvalidError("无法分叉链接: " + path)
		}
		if entry.IsDir() {
			return os.Mkdir(target, 0o700)
		}
		if !entry.Type().IsRegular() {
			return safety.NewInvalidError("无法分叉非普通文件: " + path)
		}
		actual, err := copyForkFile(ctx, path, target)
		if err != nil {
			return err
		}
		fallback = fallback || actual == "copy_fallback"
		strategy = actual
		return nil
	})
	if fallback || strategy == "" {
		strategy = "copy_fallback"
	}
	return strategy, err
}

func copyForkFile(ctx context.Context, source, dest string) (string, error) {
	original, err := os.Lstat(source)
	if err != nil {
		return "", err
	}
	if !original.Mode().IsRegular() || isDirLink(source) {
		return "", safety.NewInvalidError("分叉来源不是普通文件")
	}
	file, err := os.Open(source)
	if err != nil {
		return "", err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	if !os.SameFile(original, info) {
		return "", safety.NewBlockedError("state_fork_source_changed", "分叉来源在打开时发生变化")
	}
	strategy, err := cloneForkFile(file, dest, info)
	if err != nil {
		return "", err
	}
	if strategy == "" {
		output, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, info.Mode().Perm())
		if err != nil {
			return "", err
		}
		_, copyErr := io.Copy(output, forkCopyReader{ctx: ctx, source: file})
		var syncErr error
		if copyErr == nil {
			syncErr = output.Sync()
		}
		if err := errors.Join(copyErr, syncErr, output.Close()); err != nil {
			return "", err
		}
		strategy = "copy_fallback"
	}
	after, err := os.Lstat(source)
	if err != nil {
		return "", err
	}
	if !os.SameFile(info, after) || info.Size() != after.Size() || !info.ModTime().Equal(after.ModTime()) {
		return "", safety.NewBlockedError("state_fork_source_changed", "复制期间来源文件发生变化")
	}
	return strategy, nil
}

type forkCopyReader struct {
	ctx    context.Context
	source io.Reader
}

func (r forkCopyReader) Read(buffer []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.source.Read(buffer)
}

func prepareForkPG(req StateForkRequest, spec StateForkSpec) (safety.TxStep, StateForkItem, StateForkEnvEntry, error) {
	fail := func(err error) (safety.TxStep, StateForkItem, StateForkEnvEntry, error) {
		return safety.TxStep{}, StateForkItem{}, StateForkEnvEntry{}, err
	}
	if req.PG == nil || !forkEnvName.MatchString(spec.EnvVarName) || spec.DestRelPath != "" || spec.SourcePath != "" {
		return fail(safety.NewInvalidError("数据库分叉需要项目维护连接及有效的环境变量名"))
	}
	create, drop, err := BuildPGTemplateStatements(spec.BaseDB, spec.TargetDB)
	if err != nil {
		return fail(err)
	}
	ep, err := NormalizePGEndpoint(req.PostgresURL)
	if err != nil {
		return fail(err)
	}
	dsn, _ := url.Parse(strings.TrimSpace(req.PostgresURL))
	query, err := url.ParseQuery(dsn.RawQuery)
	if err != nil {
		return fail(safety.NewInvalidError("项目 PostgreSQL 连接参数无效"))
	}
	query.Del("dbname")
	query.Del("database")
	query.Del("service")
	dsn.RawQuery = query.Encode()
	dsn.Path, dsn.RawPath = "/"+spec.TargetDB, ""
	step := safety.TxStep{
		Kind: stateForkPGStep, Target: spec.TargetDB, Summary: "从 PostgreSQL 模板派生数据库",
		Payload:  forkPGPayload{Base: spec.BaseDB, Target: spec.TargetDB, ServerEndpoint: ep},
		Apply:    func(ctx context.Context) error { return execForkDDL(ctx, req.PG, create, spec.TargetDB) },
		Rollback: func(ctx context.Context) error { return execForkDDL(ctx, req.PG, drop, spec.TargetDB) },
	}
	return step, StateForkItem{Kind: spec.Kind, Destination: spec.TargetDB, Strategy: "postgres_template"}, StateForkEnvEntry{Name: spec.EnvVarName, Value: dsn.String()}, nil
}

func execForkDDL(ctx context.Context, pg PGExecutor, sql, database string) error {
	if err := pg.Exec(ctx, sql); err != nil {
		// Driver errors can include a connection string. The journal records the
		// operation outcome and database name without serializing the driver error.
		return fmt.Errorf("数据库 %q 的分叉操作失败", database)
	}
	return nil
}

func prepareForkEnv(dataDir, root string, entries map[string]string) (safety.TxStep, error) {
	p := forkEnvPayload{Path: filepath.Join(root, stateForkEnvFile)}
	before, mode, err := readForkEnv(p.Path)
	if err != nil {
		return safety.TxStep{}, err
	}
	current, err := godotenv.Parse(bytes.NewReader(before))
	if err != nil {
		return safety.TxStep{}, safety.NewInvalidError("现有工作树环境文件格式无效")
	}
	if mode != 0 {
		id, err := safety.RandomHex(12)
		if err != nil {
			return safety.TxStep{}, err
		}
		p.Backup = filepath.Join(dataDir, "state", "worktree-fork-env", id)
		p.Mode = mode
		p.BeforeHash = sha256.Sum256(before)
	}
	for name, value := range entries {
		current[name] = value
	}
	var lines []string
	escape := strings.NewReplacer("\\", "\\\\", "\"", "\\\"", "$", "\\$", "\r", "\\r", "\n", "\\n")
	for key, value := range current {
		lines = append(lines, key+"=\""+escape.Replace(value)+"\"")
	}
	slices.Sort(lines)
	after := []byte(strings.Join(lines, "\n") + "\n")
	parsed, err := godotenv.Parse(bytes.NewReader(after))
	if err != nil {
		return safety.TxStep{}, safety.NewInvalidError("无法序列化工作树环境文件")
	}
	for key, value := range current {
		if parsed[key] != value {
			return safety.TxStep{}, safety.NewInvalidError("无法无损序列化工作树环境变量: " + key)
		}
	}
	p.AfterHash = sha256.Sum256(after)
	return safety.TxStep{
		Kind: stateForkEnvStep, Target: p.Path, Summary: "写入工作树环境文件", Payload: p,
		Apply: func(context.Context) error {
			current, nowMode, err := readForkEnv(p.Path)
			if err != nil {
				return err
			}
			if nowMode != mode || !bytes.Equal(before, current) {
				return safety.NewBlockedError("state_fork_env_changed", "工作树环境文件在分叉期间发生变化")
			}
			if p.Backup != "" {
				if err := safety.WriteFileAtomic(p.Backup, before, 0o600); err != nil {
					return err
				}
			}
			if err := safety.WriteFileAtomic(p.Path, after, 0o600); err != nil {
				if p.Backup != "" {
					_ = os.Remove(p.Backup)
				}
				return err
			}
			return nil
		},
		Rollback: func(context.Context) error { return undoForkEnv(p) },
	}, nil
}

func readForkEnv(path string) ([]byte, fs.FileMode, error) {
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return nil, 0, nil
	}
	if err != nil {
		return nil, 0, err
	}
	if !info.Mode().IsRegular() || isDirLink(path) {
		return nil, 0, safety.NewInvalidError("工作树环境文件须为普通文件")
	}
	b, err := os.ReadFile(path)
	return b, info.Mode().Perm() | fs.ModeType, err
}

func undoForkEnv(p forkEnvPayload) error {
	b, mode, err := readForkEnv(p.Path)
	if err != nil {
		return err
	}
	if (p.Backup == "" && mode == 0) || (p.Backup != "" && mode == p.Mode && sha256.Sum256(b) == p.BeforeHash) {
		return nil
	}
	if mode == 0 || sha256.Sum256(b) != p.AfterHash {
		return safety.NewBlockedError("state_fork_env_changed", "工作树环境文件发生变化，无法自动恢复")
	}
	if p.Backup == "" {
		return safety.MoveToTrash(p.Path, safety.ConfirmToken{Confirmed: true})
	}
	old, err := os.ReadFile(p.Backup)
	if err != nil {
		return err
	}
	if sha256.Sum256(old) != p.BeforeHash {
		return safety.NewBlockedError("state_fork_backup_changed", "工作树环境备份与日志不一致")
	}
	return safety.WriteFileAtomic(p.Path, old, p.Mode.Perm())
}

func undoForkFiles(p forkFilePayload) error {
	if p.Destination != "" {
		rel, err := filepath.Rel(p.Root, p.Destination)
		if err != nil {
			return err
		}
		if _, err := secureForkDestination(p.Root, rel); err != nil {
			return err
		}
		if _, err := os.Lstat(p.Destination); err == nil {
			if err := safety.MoveToTrash(p.Destination, safety.ConfirmToken{Confirmed: true}); err != nil {
				return err
			}
		} else if !os.IsNotExist(err) {
			return err
		}
	}
	if p.Stage != "" {
		if err := os.RemoveAll(p.Stage); err != nil {
			return err
		}
	}
	for _, dir := range p.CreatedParents {
		entries, err := os.ReadDir(dir)
		if err == nil && len(entries) == 0 {
			_ = os.Remove(dir)
		}
	}
	return nil
}

type forkPGReplayerKey struct{}

func init() {
	safety.RegisterReplayer(stateForkFileStep, func(_ context.Context, raw json.RawMessage) error {
		var p forkFilePayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		return undoForkFiles(p)
	})
	safety.RegisterReplayer(stateForkEnvStep, func(_ context.Context, raw json.RawMessage) error {
		var p forkEnvPayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		return undoForkEnv(p)
	})
	safety.RegisterReplayer(stateForkPGStep, func(ctx context.Context, raw json.RawMessage) error {
		var p forkPGPayload
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		pg, _ := ctx.Value(forkPGReplayerKey{}).(PGExecutor)
		if pg == nil {
			return safety.NewInvalidError("回滚派生库需要项目维护连接")
		}
		if provider, ok := pg.(PGEndpointProvider); ok && p.ServerEndpoint != "" && !strings.EqualFold(provider.Endpoint(), p.ServerEndpoint) {
			return safety.NewBlockedError("state_fork_pg_endpoint_mismatch", "PostgreSQL 维护连接与原分叉实例主机端口不一致，已拒绝销毁")
		}
		_, drop, err := BuildPGTemplateStatements(p.Base, p.Target)
		if err != nil {
			return err
		}
		return execForkDDL(ctx, pg, drop, p.Target)
	})
}
