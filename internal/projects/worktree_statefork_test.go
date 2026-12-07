package projects

import (
	"context"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"berth/internal/safety"
)

type stateForkPGMock struct {
	statements []string
}

func (m *stateForkPGMock) Exec(_ context.Context, statement string) error {
	m.statements = append(m.statements, statement)
	return nil
}

func TestStateForkBuildPGTemplateStatements(t *testing.T) {
	create, drop, err := BuildPGTemplateStatements("base_1", "target_2")
	if err != nil {
		t.Fatal(err)
	}
	if create != `CREATE DATABASE "target_2" TEMPLATE "base_1"` || drop != `DROP DATABASE IF EXISTS "target_2"` {
		t.Fatalf("statements %q %q", create, drop)
	}
	for _, pair := range [][2]string{{`base"; DROP DATABASE x --`, "target"}, {"same", "same"}, {"", "target"}, {strings.Repeat("x", 64), "target"}} {
		if _, _, err := BuildPGTemplateStatements(pair[0], pair[1]); err == nil {
			t.Fatalf("accepted database identifiers %#v", pair)
		}
	}
}

func TestApplyWorktreeStateForkFilesAndPostgresAndRollback(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "data")
	t.Setenv("BERTH_DATA_DIR", data)
	safety.SetTestTrashSink(filepath.Join(root, "trash"))
	t.Cleanup(func() { safety.SetTestTrashSink("") })
	worktree := filepath.Join(root, "worktree")
	source := filepath.Join(root, "source")
	for _, dir := range []string{data, worktree, source} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(source, "state.json"), []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	req := StateForkRequest{DataDir: data, WorktreeDir: worktree, Slot: 2, Port: 4301, ComposeProjectName: "berth-test", Specs: []StateForkSpec{{Kind: "files", SourcePath: "source", DestRelPath: "state-clone", EnvVarName: "APP_STATE"}}}
	req.SourceRoot = root
	result, err := ApplyWorktreeStateForks(context.Background(), req, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatal(err)
	}
	copied, err := os.ReadFile(filepath.Join(worktree, "state-clone", "state.json"))
	if err != nil || string(copied) != "original" {
		t.Fatalf("file fork: %q %v", copied, err)
	}
	if result.OperationID == "" || (result.Forks[0].Strategy != "copy_fallback" && !(runtime.GOOS == "darwin" && result.Forks[0].Strategy == "apfs_clone")) {
		t.Fatalf("fork result: %#v", result)
	}
	if err := os.WriteFile(filepath.Join(worktree, "state-clone", "state.json"), []byte("fork change"), 0o600); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(source, "state.json")); err != nil || string(b) != "original" {
		t.Fatalf("source changed: %q (%v)", b, err)
	}
	if _, err := DestroyWorktreeStateForks(context.Background(), data, result.OperationID, nil, safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(worktree, "state-clone")); !os.IsNotExist(err) {
		t.Fatalf("rollback left file fork: %v", err)
	}

	pg := &stateForkPGMock{}
	dsn := (&url.URL{Scheme: "postgres", Host: "localhost:5432", User: url.User("test"), Path: "/base", RawQuery: "sslmode=disable"}).String()
	req.Specs = []StateForkSpec{{Kind: "postgres_template", BaseDB: "base", TargetDB: "feature_db", EnvVarName: "DATABASE_URL"}}
	req.PG = pg
	req.PostgresURL = dsn
	result, err = ApplyWorktreeStateForks(context.Background(), req, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatal(err)
	}

	var targetURL string
	for _, entry := range result.Env {
		if entry.Name == "DATABASE_URL" {
			targetURL = entry.Value
		}
	}
	target, err := url.Parse(targetURL)
	if err != nil || target.Path != "/feature_db" || target.User.Username() != "test" {
		t.Fatalf("database URL %#v %v", target, err)
	}
	_, drop, _ := BuildPGTemplateStatements("base", "feature_db")
	pg.statements = nil
	if _, err := DestroyWorktreeStateForks(context.Background(), data, result.OperationID, pg, safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatal(err)
	}
	if len(pg.statements) != 1 || pg.statements[0] != drop {
		t.Fatalf("destroy statements %#v", pg.statements)
	}
}

func TestStateForkEnvPreservesPriorValuesAndRejectsCollision(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "data")
	worktree := filepath.Join(root, "worktree")
	if err := os.Mkdir(worktree, 0o700); err != nil {
		t.Fatal(err)
	}
	envPath := filepath.Join(worktree, stateForkEnvFile)
	if err := os.WriteFile(envPath, []byte("EXISTING=keep\nBERTH_SLOT=old\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	req := StateForkRequest{DataDir: data, WorktreeDir: worktree, Slot: 4, Port: 4500, ComposeProjectName: "project-feature", Specs: []StateForkSpec{}}
	t.Setenv("BERTH_DATA_DIR", data)
	result, err := ApplyWorktreeStateForks(context.Background(), req, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(envPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "EXISTING=\"keep\"") || !strings.Contains(string(b), "BERTH_SLOT=\"4\"") {
		t.Fatalf("environment file %q", b)
	}
	if _, err := DestroyWorktreeStateForks(context.Background(), data, result.OperationID, nil, safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(envPath); err != nil || string(b) != "EXISTING=keep\nBERTH_SLOT=old\n" {
		t.Fatalf("restore env: %q (%v)", b, err)
	}
	req.Specs = []StateForkSpec{{Kind: "files", SourcePath: "source", DestRelPath: stateForkEnvFile}}
	req.SourceRoot = root
	if _, err := ApplyWorktreeStateForks(context.Background(), req, safety.ConfirmToken{Confirmed: true}); err == nil {
		t.Fatal("fork accepted reserved env destination")
	}
}

func TestStateForkCopyDoesNotFollowSymlink(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, "source")
	if err := os.Mkdir(source, 0o700); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(root, "outside")
	if err := os.WriteFile(outside, []byte("private"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(source, "link")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	dest := filepath.Join(root, "dest")
	if err := os.Mkdir(dest, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := copyForkTree(context.Background(), source, filepath.Join(dest, "copy")); err == nil {
		t.Fatal("copied symlink target")
	}
	if _, err := os.Stat(outside); err != nil {
		t.Fatal(err)
	}

}

func TestStateForkFailureReversesEarlierFileAndDatabase(t *testing.T) {
	root := t.TempDir()
	data, worktree := filepath.Join(root, "data"), filepath.Join(root, "worktree")
	t.Setenv("BERTH_DATA_DIR", data)
	safety.SetTestTrashSink(filepath.Join(root, "trash"))
	t.Cleanup(func() { safety.SetTestTrashSink(""); safety.SetTxStepFailHook(nil) })
	if err := os.Mkdir(worktree, 0o700); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(root, "source")
	if err := os.WriteFile(source, []byte("seed"), 0o600); err != nil {
		t.Fatal(err)
	}
	pg := &stateForkPGMock{}
	req := StateForkRequest{DataDir: data, WorktreeDir: worktree, Slot: 1, Port: 3801, ComposeProjectName: "project-branch",
		PostgresURL: "postgres://test@localhost/template", PG: pg,
		Specs: []StateForkSpec{{Kind: "files", SourcePath: source, DestRelPath: "seed"}, {Kind: "postgres_template", BaseDB: "template", TargetDB: "branch", EnvVarName: "DATABASE_URL"}},
	}
	safety.SetTxStepFailHook(func(kind, _ string) error {
		if kind == stateForkEnvStep {
			return errors.New("injected env write failure")
		}
		return nil
	})
	result, err := ApplyWorktreeStateForks(context.Background(), req, safety.ConfirmToken{Confirmed: true})
	if err == nil || result.OperationID == "" {
		t.Fatalf("fault not surfaced: %#v %v", result, err)
	}
	create, drop, _ := BuildPGTemplateStatements("template", "branch")
	if len(pg.statements) != 2 || pg.statements[0] != create || pg.statements[1] != drop {
		t.Fatalf("expected reverse SQL: %#v", pg.statements)
	}
	for _, path := range []string{"seed", stateForkEnvFile} {
		if _, err := os.Lstat(filepath.Join(worktree, path)); !os.IsNotExist(err) {
			t.Fatalf("rollback left %s: %v", path, err)
		}
	}
}

type stateForkEndpointPGMock struct {
	stateForkPGMock
	endpoint string
}

func (m *stateForkEndpointPGMock) Endpoint() string {
	return m.endpoint
}

func TestDestroyWorktreeStateForksRejectsPGEndpointMismatch(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "data")
	worktree := filepath.Join(root, "worktree")
	if err := os.MkdirAll(data, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(worktree, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BERTH_DATA_DIR", data)

	originPG := &stateForkEndpointPGMock{endpoint: "db-primary.internal:5432"}
	req := StateForkRequest{
		DataDir:            data,
		WorktreeDir:        worktree,
		Slot:               2,
		Port:               3200,
		ComposeProjectName: "pg-bind",
		PostgresURL:        "postgres://postgres@db-primary.internal/template_db",
		PG:                 originPG,
		Specs:              []StateForkSpec{{Kind: "postgres_template", BaseDB: "template_db", TargetDB: "wt_feature", EnvVarName: "DATABASE_URL"}},
	}
	res, err := ApplyWorktreeStateForks(context.Background(), req, safety.ConfirmToken{Confirmed: true})
	if err != nil {
		t.Fatalf("ApplyWorktreeStateForks: %v", err)
	}

	otherPG := &stateForkEndpointPGMock{endpoint: "db-other.internal:5432"}
	if _, err := DestroyWorktreeStateForks(context.Background(), data, res.OperationID, otherPG, safety.ConfirmToken{Confirmed: true}); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("mismatched PG endpoint must be blocked, got %v", err)
	}
	if len(otherPG.statements) != 0 {
		t.Fatalf("DROP DATABASE must not execute on wrong instance, got %v", otherPG.statements)
	}

	originPG.statements = nil
	if _, err := DestroyWorktreeStateForks(context.Background(), data, res.OperationID, originPG, safety.ConfirmToken{Confirmed: true}); err != nil {
		t.Fatalf("matching PG endpoint destroy failed: %v", err)
	}
	if len(originPG.statements) != 1 || originPG.statements[0] != `DROP DATABASE IF EXISTS "wt_feature"` {
		t.Fatalf("expected DROP DATABASE on origin instance, got %v", originPG.statements)
	}
}
