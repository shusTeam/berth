package dbview

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestSQLiteInspectPreviewAndReadOnlyLock(t *testing.T) {
	ctx := context.Background()
	projDir := t.TempDir()
	prismaDir := filepath.Join(projDir, "prisma")
	if err := os.MkdirAll(prismaDir, 0o755); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(prismaDir, "dev.db")

	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite seed db: %v", err)
	}
	_, err = rawDB.Exec(`
		CREATE TABLE users (
			id INTEGER PRIMARY KEY,
			email TEXT NOT NULL DEFAULT 'unknown',
			bio TEXT,
			avatar BLOB
		);
		INSERT INTO users (id, email, bio, avatar) VALUES
			(1, 'alice@example.com', NULL, X'FF00FE01'),
			(2, 'bob@example.com', '` + strings.Repeat("字", 300) + `', NULL),
			(3, 'carol@example.com', 'hello', NULL);
	`)
	_ = rawDB.Close()
	if err != nil {
		t.Fatalf("seed sqlite db: %v", err)
	}

	envContent := "DATABASE_URL=\"file:./dev.db\"\n"
	if err := os.WriteFile(filepath.Join(prismaDir, ".env"), []byte(envContent), 0o600); err != nil {
		t.Fatal(err)
	}

	ov, err := Inspect(ctx, nil, projDir)
	if err != nil {
		t.Fatalf("Inspect failed: %v", err)
	}
	if !ov.Configured || ov.Driver != "sqlite" || ov.SourceFile != "prisma/.env" {
		t.Fatalf("unexpected overview header: %+v", ov)
	}
	if ov.Error != "" {
		t.Fatalf("unexpected overview error: %s", ov.Error)
	}
	if ov.TargetSummary != "sqlite · prisma/dev.db" {
		t.Fatalf("unexpected target_summary: %q", ov.TargetSummary)
	}
	if len(ov.Tables) != 1 {
		t.Fatalf("expected 1 table, got %d", len(ov.Tables))
	}
	tbl := ov.Tables[0]
	if tbl.Name != "users" || tbl.Schema != "main" || tbl.ApproxRows != 3 {
		t.Fatalf("unexpected table summary: %+v", tbl)
	}
	if len(tbl.Columns) != 4 {
		t.Fatalf("expected 4 columns, got %d", len(tbl.Columns))
	}
	if !tbl.Columns[0].PrimaryKey || tbl.Columns[0].Nullable {
		t.Fatalf("expected id primary key non-nullable, got %+v", tbl.Columns[0])
	}
	if tbl.Columns[1].Nullable || tbl.Columns[1].DefaultVal == "" {
		t.Fatalf("expected email NOT NULL with default, got %+v", tbl.Columns[1])
	}

	// 验证分页截断、NULL、BLOB 与长 UTF-8 文本安全截断
	preview, err := PreviewTable(ctx, nil, projDir, "main", "users", 2)
	if err != nil {
		t.Fatalf("PreviewTable failed: %v", err)
	}
	if !preview.Truncated || len(preview.Rows) != 2 {
		t.Fatalf("expected truncated=true and 2 rows, got truncated=%v rows=%d", preview.Truncated, len(preview.Rows))
	}
	if preview.Rows[0][2] != "NULL" {
		t.Fatalf("expected NULL string, got %q", preview.Rows[0][2])
	}
	if preview.Rows[0][3] != "<BLOB 4 B>" {
		t.Fatalf("expected '<BLOB 4 B>', got %q", preview.Rows[0][3])
	}
	longCell := preview.Rows[1][2]
	if !strings.HasSuffix(longCell, "…") || len(longCell) > maxCellTextBytes+len("…") || !utf8.ValidString(longCell) {
		t.Fatalf("unexpected truncated cell: len=%d valid=%v val=%q", len(longCell), utf8.ValidString(longCell), longCell)
	}

	fullPreview, err := PreviewTable(ctx, nil, projDir, "", "users", 50)
	if err != nil {
		t.Fatalf("PreviewTable full failed: %v", err)
	}
	if fullPreview.Truncated || len(fullPreview.Rows) != 3 {
		t.Fatalf("expected truncated=false and 3 rows, got truncated=%v rows=%d", fullPreview.Truncated, len(fullPreview.Rows))
	}

	// 白名单拒绝未知表名与注入载荷
	for _, badTable := range []string{"nonexistent", `users; DROP TABLE users;--`, `users" OR 1=1--`} {
		if _, err := PreviewTable(ctx, nil, projDir, "main", badTable, 10); err == nil {
			t.Fatalf("expected whitelist to reject table %q", badTable)
		}
	}

	// 验证会话级只读硬锁：通过 openReadOnlyDB 打开的连接拒绝写操作
	target, found, err := discoverTarget(projDir)
	if err != nil || !found {
		t.Fatalf("discoverTarget failed: found=%v err=%v", found, err)
	}
	roDB, err := openReadOnlyDB(ctx, target)
	if err != nil {
		t.Fatalf("openReadOnlyDB failed: %v", err)
	}
	defer roDB.Close()
	if _, err := roDB.ExecContext(ctx, "CREATE TABLE hack (id INT)"); err == nil {
		t.Fatal("expected write operation on read-only sqlite connection to fail")
	}
}

func TestMissingSQLiteFileDoesNotCreateEmptyFile(t *testing.T) {
	ctx := context.Background()
	projDir := t.TempDir()
	missingPath := filepath.Join(projDir, "missing.db")
	if err := os.WriteFile(filepath.Join(projDir, ".env"), []byte("SQLITE_PATH=./missing.db\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	ov, err := Inspect(ctx, nil, projDir)
	if err != nil {
		t.Fatalf("Inspect returned error instead of overview.Error: %v", err)
	}
	if !ov.Configured || ov.Error == "" {
		t.Fatalf("expected Configured=true and Error set for missing sqlite file, got %+v", ov)
	}
	if _, statErr := os.Stat(missingPath); !os.IsNotExist(statErr) {
		t.Fatalf("missing.db must NOT be created on disk, stat err=%v", statErr)
	}
}

func TestPostgresMySQLParsingAndRedaction(t *testing.T) {
	ctx := context.Background()

	pgDir := t.TempDir()
	pgSecret := "S3cr3t!Pass#99"
	pgEnv := "DATABASE_URL=postgres://berth_admin:S3cr3t%21Pass%2399@127.0.0.1:5432/app_dev?sslmode=disable\n"
	if err := os.WriteFile(filepath.Join(pgDir, ".env"), []byte(pgEnv), 0o600); err != nil {
		t.Fatal(err)
	}
	pgTarget, found, err := discoverTarget(pgDir)
	if err != nil || !found {
		t.Fatalf("discoverTarget pg failed: found=%v err=%v", found, err)
	}
	if pgTarget.driver != "postgres" || pgTarget.targetSummary != "postgres · 127.0.0.1:5432/app_dev" {
		t.Fatalf("unexpected pg target: %+v", pgTarget)
	}
	if strings.Contains(pgTarget.targetSummary, "berth_admin") || strings.Contains(pgTarget.targetSummary, "S3cr3t") {
		t.Fatalf("targetSummary leaked credentials: %q", pgTarget.targetSummary)
	}

	mysqlDir := t.TempDir()
	mysqlEnv := "DB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_PORT=3306\nDB_DATABASE=shop\nDB_USERNAME=shop_user\nDB_PASSWORD=TopSecretPwd!\n"
	if err := os.WriteFile(filepath.Join(mysqlDir, ".env.local"), []byte(mysqlEnv), 0o600); err != nil {
		t.Fatal(err)
	}
	mysqlTarget, found, err := discoverTarget(mysqlDir)
	if err != nil || !found {
		t.Fatalf("discoverTarget mysql failed: found=%v err=%v", found, err)
	}
	if mysqlTarget.driver != "mysql" || mysqlTarget.targetSummary != "mysql · 127.0.0.1:3306/shop" {
		t.Fatalf("unexpected mysql target: %+v", mysqlTarget)
	}
	if strings.Contains(mysqlTarget.targetSummary, "TopSecretPwd") || !strings.Contains(mysqlTarget.dsn, "readTimeout=3s") {
		t.Fatalf("unexpected mysql dsn/summary: summary=%q dsn=%q", mysqlTarget.targetSummary, mysqlTarget.dsn)
	}

	// 验证 redactSecret 剥离明文口令、URL 编码口令以及 URL 中的 user:pass@
	rawErr := "dial tcp: connect failed for postgres://berth_admin:S3cr3t%21Pass%2399@db.local:5432/app using password S3cr3t!Pass#99"
	redacted := redactSecret(rawErr, pgSecret)
	if strings.Contains(redacted, pgSecret) || strings.Contains(redacted, "S3cr3t%21Pass%2399") {
		t.Fatalf("redactSecret leaked secret: %q", redacted)
	}

	// 单冒号 sqlite:./app.db 语法识别
	sqliteShortDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(sqliteShortDir, ".env"), []byte("DATABASE_URL=sqlite:./app.db\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sqTarget, found, err := discoverTarget(sqliteShortDir)
	if err != nil || !found || sqTarget.driver != "sqlite" || sqTarget.targetSummary != "sqlite · app.db" {
		t.Fatalf("expected sqlite:./app.db to resolve cleanly, got found=%v target=%+v err=%v", found, sqTarget, err)
	}

	// 未配置 .env 返回 Configured=false
	emptyDir := t.TempDir()
	emptyOv, err := Inspect(ctx, nil, emptyDir)
	if err != nil || emptyOv.Configured || len(emptyOv.Tables) != 0 {
		t.Fatalf("expected unconfigured overview, got %+v err=%v", emptyOv, err)
	}
}
