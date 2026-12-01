package dbview

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"berth/internal/safety"
	"berth/internal/telemetry"

	mysqlDriver "github.com/go-sql-driver/mysql"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/joho/godotenv"
	"go.opentelemetry.io/otel/attribute"
	_ "modernc.org/sqlite"
)

const (
	dbQueryTimeout   = 3 * time.Second
	maxPreviewLimit  = 100
	maxCellTextBytes = 512
)

var envCandidateFiles = []string{
	".env.local",
	".env",
	filepath.Join("prisma", ".env"),
	filepath.Join("backend", ".env"),
	filepath.Join("server", ".env"),
}

var urlPasswordRe = regexp.MustCompile(`([a-zA-Z0-9+.-]+://[^:@/\s]+):([^@/\s]+)@`)

type ColumnSchema struct {
	Name       string `json:"name"`
	Type       string `json:"type"`
	Nullable   bool   `json:"nullable"`
	PrimaryKey bool   `json:"primary_key"`
	DefaultVal string `json:"default_val,omitempty"`
}

type TableSummary struct {
	Schema     string         `json:"schema"`
	Name       string         `json:"name"`
	ApproxRows int64          `json:"approx_rows"`
	Columns    []ColumnSchema `json:"columns"`
}

type Overview struct {
	Configured    bool           `json:"configured"`
	Driver        string         `json:"driver"`
	TargetSummary string         `json:"target_summary"`
	SourceFile    string         `json:"source_file"`
	Tables        []TableSummary `json:"tables"`
	Error         string         `json:"error,omitempty"`
}

type TablePreview struct {
	Schema    string     `json:"schema"`
	Table     string     `json:"table"`
	Columns   []string   `json:"columns"`
	Rows      [][]string `json:"rows"`
	Truncated bool       `json:"truncated"`
}

type resolvedTarget struct {
	driver        string // postgres | mysql | sqlite
	dsn           string
	sqlitePath    string
	targetSummary string
	sourceFile    string
	secrets       []string
}

// Inspect 以只读方式扫描项目 .env 配置并读取表清单与列结构，绝不暴露数据库口令。
func Inspect(ctx context.Context, tel *telemetry.Manager, projectDir string) (Overview, error) {
	ctx, span := tel.StartFlow(ctx, "读取项目数据库速览")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	absDir, err := validateProjectDir(projectDir)
	if err != nil {
		retErr = err
		return Overview{}, err
	}

	target, found, err := discoverTarget(absDir)
	if err != nil {
		retErr = err
		return Overview{}, err
	}
	if !found {
		return Overview{
			Configured: false,
			Tables:     []TableSummary{},
		}, nil
	}

	span.SetAttributes(
		attribute.String("db.driver", target.driver),
		attribute.String("db.source_file", target.sourceFile),
	)

	tables, queryErr := inspectTables(ctx, target, true)
	if queryErr != nil {
		return Overview{
			Configured:    true,
			Driver:        target.driver,
			TargetSummary: target.targetSummary,
			SourceFile:    target.sourceFile,
			Tables:        []TableSummary{},
			Error:         redactSecrets(queryErr.Error(), target.secrets),
		}, nil
	}

	return Overview{
		Configured:    true,
		Driver:        target.driver,
		TargetSummary: target.targetSummary,
		SourceFile:    target.sourceFile,
		Tables:        tables,
	}, nil
}

// PreviewTable 在只读事务中预览指定表前最多 50 行，先核验表名白名单再按方言安全引用标识符。
func PreviewTable(ctx context.Context, tel *telemetry.Manager, projectDir, schemaName, tableName string, limit int) (TablePreview, error) {
	return PreviewTablePage(ctx, tel, projectDir, schemaName, tableName, limit, 0)
}

func PreviewTablePage(ctx context.Context, tel *telemetry.Manager, projectDir, schemaName, tableName string, limit, offset int) (TablePreview, error) {
	ctx, span := tel.StartFlow(ctx, "预览项目数据库表")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	absDir, err := validateProjectDir(projectDir)
	if err != nil {
		retErr = err
		return TablePreview{}, err
	}
	tableName = strings.TrimSpace(tableName)
	schemaName = strings.TrimSpace(schemaName)
	if tableName == "" {
		retErr = safety.NewInvalidError("请指定要预览的数据表名称")
		return TablePreview{}, retErr
	}

	if limit < 0 {
		limit = 1
	} else if limit == 0 || limit > maxPreviewLimit {
		limit = maxPreviewLimit
	}
	if offset < 0 {
		offset = 0
	}

	target, found, err := discoverTarget(absDir)
	if err != nil {
		retErr = err
		return TablePreview{}, err
	}
	if !found {
		retErr = safety.NewInvalidError("当前项目未配置数据库连接")
		return TablePreview{}, retErr
	}

	span.SetAttributes(
		attribute.String("db.driver", target.driver),
		attribute.String("db.table", tableName),
		attribute.Int("db.limit", limit),
	)

	// 先查当前数据库真实表清单作为白名单，彻底阻断表名 SQL 注入
	tables, err := inspectTables(ctx, target, false)
	if err != nil {
		retErr = errors.New(redactSecrets(err.Error(), target.secrets))
		return TablePreview{}, retErr
	}
	matchedSchema, matchedTable, ok := matchTableWhitelist(tables, schemaName, tableName)
	if !ok {
		retErr = safety.NewInvalidError("目标数据表不存在或不在允许列表中")
		return TablePreview{}, retErr
	}

	preview, err := queryTablePreview(ctx, target, matchedSchema, matchedTable, limit, offset)
	if err != nil {
		retErr = errors.New(redactSecrets(err.Error(), target.secrets))
		return TablePreview{}, retErr
	}
	return preview, nil
}

func validateProjectDir(projectDir string) (string, error) {
	if strings.TrimSpace(projectDir) == "" {
		return "", safety.NewInvalidError("请提供项目目录")
	}
	absDir, err := filepath.Abs(projectDir)
	if err != nil {
		return "", safety.NewInvalidError(err.Error())
	}
	info, err := os.Stat(absDir)
	if err != nil || !info.IsDir() {
		return "", safety.NewInvalidError("项目目录不存在")
	}
	return absDir, nil
}

func redactSecret(errStr, secret string) string {
	out := errStr
	if secret != "" {
		out = strings.ReplaceAll(out, secret, "***")
		if escaped := url.QueryEscape(secret); escaped != "" && escaped != secret {
			out = strings.ReplaceAll(out, escaped, "***")
		}
		if escaped := url.PathEscape(secret); escaped != "" && escaped != secret {
			out = strings.ReplaceAll(out, escaped, "***")
		}
	}
	out = urlPasswordRe.ReplaceAllString(out, "$1:***@")
	return out
}

func redactSecrets(errStr string, secrets []string) string {
	out := errStr
	for _, s := range secrets {
		out = redactSecret(out, s)
	}
	return redactSecret(out, "")
}

func discoverTarget(projectDir string) (resolvedTarget, bool, error) {
	for _, rel := range envCandidateFiles {
		full := filepath.Join(projectDir, rel)
		info, err := os.Stat(full)
		if err != nil || info.IsDir() {
			continue
		}
		f, err := os.Open(full)
		if err != nil {
			continue
		}
		envMap, parseErr := godotenv.Parse(f)
		_ = f.Close()
		if parseErr != nil {
			continue
		}
		relSlash := filepath.ToSlash(rel)
		if target, ok, resolveErr := resolveEnvMap(projectDir, full, relSlash, envMap); resolveErr != nil {
			return resolvedTarget{}, true, resolveErr
		} else if ok {
			return target, true, nil
		}
	}
	return resolvedTarget{}, false, nil
}

func resolveEnvMap(projectDir, envFilePath, sourceFile string, envMap map[string]string) (resolvedTarget, bool, error) {
	envDir := filepath.Dir(envFilePath)

	if rawURL := strings.TrimSpace(envMap["DATABASE_URL"]); rawURL != "" {
		return parseDatabaseURL(rawURL, projectDir, envDir, sourceFile)
	}

	if conn := strings.ToLower(strings.TrimSpace(firstNonEmpty(envMap["DB_CONNECTION"], envMap["DB_DRIVER"]))); conn != "" {
		switch conn {
		case "sqlite", "sqlite3":
			dbPath := strings.TrimSpace(firstNonEmpty(envMap["DB_DATABASE"], envMap["SQLITE_PATH"]))
			if dbPath != "" {
				return buildSQLiteTarget(dbPath, projectDir, envDir, sourceFile), true, nil
			}
		case "postgres", "postgresql", "pgsql":
			host := firstNonEmpty(envMap["DB_HOST"], "127.0.0.1")
			port := firstNonEmpty(envMap["DB_PORT"], "5432")
			dbName := envMap["DB_DATABASE"]
			user := firstNonEmpty(envMap["DB_USERNAME"], "postgres")
			pass := envMap["DB_PASSWORD"]
			return buildPostgresTarget(host, port, dbName, user, pass, sourceFile), true, nil
		case "mysql", "mariadb":
			host := firstNonEmpty(envMap["DB_HOST"], "127.0.0.1")
			port := firstNonEmpty(envMap["DB_PORT"], "3306")
			dbName := envMap["DB_DATABASE"]
			user := firstNonEmpty(envMap["DB_USERNAME"], "root")
			pass := envMap["DB_PASSWORD"]
			return buildMySQLTarget(host, port, dbName, user, pass, sourceFile), true, nil
		}
	}

	if strings.TrimSpace(envMap["POSTGRES_HOST"]) != "" || strings.TrimSpace(envMap["POSTGRES_DB"]) != "" {
		host := firstNonEmpty(envMap["POSTGRES_HOST"], "127.0.0.1")
		port := firstNonEmpty(envMap["POSTGRES_PORT"], "5432")
		dbName := envMap["POSTGRES_DB"]
		user := firstNonEmpty(envMap["POSTGRES_USER"], "postgres")
		pass := envMap["POSTGRES_PASSWORD"]
		return buildPostgresTarget(host, port, dbName, user, pass, sourceFile), true, nil
	}

	if strings.TrimSpace(envMap["MYSQL_HOST"]) != "" || strings.TrimSpace(envMap["MYSQL_DATABASE"]) != "" {
		host := firstNonEmpty(envMap["MYSQL_HOST"], "127.0.0.1")
		port := firstNonEmpty(envMap["MYSQL_PORT"], "3306")
		dbName := envMap["MYSQL_DATABASE"]
		user := firstNonEmpty(envMap["MYSQL_USER"], "root")
		pass := envMap["MYSQL_PASSWORD"]
		return buildMySQLTarget(host, port, dbName, user, pass, sourceFile), true, nil
	}

	if sqlitePath := strings.TrimSpace(envMap["SQLITE_PATH"]); sqlitePath != "" {
		return buildSQLiteTarget(sqlitePath, projectDir, envDir, sourceFile), true, nil
	}

	return resolvedTarget{}, false, nil
}

func parseDatabaseURL(rawURL, projectDir, envDir, sourceFile string) (resolvedTarget, bool, error) {
	low := strings.ToLower(rawURL)
	switch {
	case strings.HasPrefix(low, "postgres://") || strings.HasPrefix(low, "postgresql://"):
		u, err := url.Parse(rawURL)
		if err != nil {
			return resolvedTarget{}, true, safety.NewInvalidError("PostgreSQL DATABASE_URL 格式无效")
		}
		host := firstNonEmpty(u.Hostname(), "127.0.0.1")
		port := firstNonEmpty(u.Port(), "5432")
		dbName := strings.TrimPrefix(u.Path, "/")
		var secrets []string
		if u.User != nil {
			if pw, hasPW := u.User.Password(); hasPW && pw != "" {
				secrets = append(secrets, pw)
			}
		}
		summary := fmt.Sprintf("postgres · %s:%s", host, port)
		if dbName != "" {
			summary += "/" + dbName
		}
		return resolvedTarget{
			driver:        "postgres",
			dsn:           rawURL,
			targetSummary: summary,
			sourceFile:    sourceFile,
			secrets:       secrets,
		}, true, nil

	case strings.HasPrefix(low, "mysql://"):
		u, err := url.Parse(rawURL)
		if err != nil {
			return resolvedTarget{}, true, safety.NewInvalidError("MySQL DATABASE_URL 格式无效")
		}
		host := firstNonEmpty(u.Hostname(), "127.0.0.1")
		port := firstNonEmpty(u.Port(), "3306")
		dbName := strings.TrimPrefix(u.Path, "/")
		user := "root"
		pass := ""
		if u.User != nil {
			if u.User.Username() != "" {
				user = u.User.Username()
			}
			pass, _ = u.User.Password()
		}
		target := buildMySQLTarget(host, port, dbName, user, pass, sourceFile)
		return target, true, nil

	case strings.HasPrefix(low, "sqlite://") || strings.HasPrefix(low, "sqlite3://") || strings.HasPrefix(low, "sqlite:") || strings.HasPrefix(low, "sqlite3:") || strings.HasPrefix(low, "file:"):
		rawPath := extractSQLitePath(rawURL)
		if rawPath == "" {
			return resolvedTarget{}, true, safety.NewInvalidError("SQLite DATABASE_URL 缺少文件路径")
		}
		return buildSQLiteTarget(rawPath, projectDir, envDir, sourceFile), true, nil
	}

	return resolvedTarget{}, false, nil
}

func extractSQLitePath(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	low := strings.ToLower(trimmed)
	switch {
	case strings.HasPrefix(low, "sqlite3://"):
		trimmed = trimmed[len("sqlite3://"):]
	case strings.HasPrefix(low, "sqlite://"):
		trimmed = trimmed[len("sqlite://"):]
	case strings.HasPrefix(low, "sqlite3:"):
		trimmed = trimmed[len("sqlite3:"):]
	case strings.HasPrefix(low, "sqlite:"):
		trimmed = trimmed[len("sqlite:"):]
	case strings.HasPrefix(low, "file://"):
		trimmed = trimmed[len("file://"):]
	case strings.HasPrefix(low, "file:"):
		trimmed = trimmed[len("file:"):]
	}
	if idx := strings.IndexByte(trimmed, '?'); idx >= 0 {
		trimmed = trimmed[:idx]
	}
	// Windows 下 file:///C:/... 去掉额外前导斜杠
	if len(trimmed) >= 3 && trimmed[0] == '/' && trimmed[2] == ':' {
		trimmed = trimmed[1:]
	}
	return trimmed
}

func buildSQLiteTarget(rawPath, projectDir, envDir, sourceFile string) resolvedTarget {
	absPath := rawPath
	if !filepath.IsAbs(absPath) {
		candEnv := filepath.Join(envDir, rawPath)
		candProj := filepath.Join(projectDir, rawPath)
		if _, err := os.Stat(candEnv); err == nil {
			absPath = candEnv
		} else if _, err := os.Stat(candProj); err == nil {
			absPath = candProj
		} else {
			absPath = candEnv
		}
	}
	absPath = filepath.Clean(absPath)
	display := filepath.ToSlash(absPath)
	if rel, err := filepath.Rel(projectDir, absPath); err == nil && !strings.HasPrefix(rel, "..") {
		display = filepath.ToSlash(rel)
	}
	u := url.URL{
		Scheme:   "file",
		Path:     "/" + strings.TrimPrefix(filepath.ToSlash(absPath), "/"),
		RawQuery: "_pragma=query_only(1)&mode=ro",
	}
	return resolvedTarget{
		driver:        "sqlite",
		dsn:           u.String(),
		sqlitePath:    absPath,
		targetSummary: "sqlite · " + display,
		sourceFile:    sourceFile,
	}
}

func buildPostgresTarget(host, port, dbName, user, pass, sourceFile string) resolvedTarget {
	u := &url.URL{
		Scheme:   "postgres",
		Host:     net.JoinHostPort(host, port),
		Path:     "/" + strings.TrimPrefix(dbName, "/"),
		RawQuery: "connect_timeout=3",
	}
	if pass != "" {
		u.User = url.UserPassword(user, pass)
	} else if user != "" {
		u.User = url.User(user)
	}
	summary := fmt.Sprintf("postgres · %s:%s", host, port)
	if dbName != "" {
		summary += "/" + strings.TrimPrefix(dbName, "/")
	}
	var secrets []string
	if pass != "" {
		secrets = append(secrets, pass)
	}
	return resolvedTarget{
		driver:        "postgres",
		dsn:           u.String(),
		targetSummary: summary,
		sourceFile:    sourceFile,
		secrets:       secrets,
	}
}

func buildMySQLTarget(host, port, dbName, user, pass, sourceFile string) resolvedTarget {
	cfg := mysqlDriver.NewConfig()
	cfg.User = user
	cfg.Passwd = pass
	cfg.Net = "tcp"
	cfg.Addr = net.JoinHostPort(host, port)
	cfg.DBName = strings.TrimPrefix(dbName, "/")
	cfg.Timeout = dbQueryTimeout
	cfg.ReadTimeout = dbQueryTimeout
	cfg.ParseTime = true

	summary := fmt.Sprintf("mysql · %s:%s", host, port)
	if cfg.DBName != "" {
		summary += "/" + cfg.DBName
	}
	var secrets []string
	if pass != "" {
		secrets = append(secrets, pass)
	}
	return resolvedTarget{
		driver:        "mysql",
		dsn:           cfg.FormatDSN(),
		targetSummary: summary,
		sourceFile:    sourceFile,
		secrets:       secrets,
	}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func openReadOnlyDB(ctx context.Context, target resolvedTarget) (*sql.DB, error) {
	switch target.driver {
	case "sqlite":
		// 严格先核验文件存在且非目录，绝不让 SQLite 自动创建空库文件
		st, err := os.Stat(target.sqlitePath)
		if err != nil {
			if os.IsNotExist(err) {
				return nil, fmt.Errorf("SQLite 数据库文件不存在: %s", target.targetSummary)
			}
			return nil, err
		}
		if st.IsDir() {
			return nil, fmt.Errorf("SQLite 目标路径是目录而非文件")
		}
		db, err := sql.Open("sqlite", target.dsn)
		if err != nil {
			return nil, err
		}
		db.SetMaxOpenConns(1)
		if _, err := db.ExecContext(ctx, "PRAGMA query_only = ON;"); err != nil {
			_ = db.Close()
			return nil, err
		}
		return db, nil

	case "postgres":
		db, err := sql.Open("pgx", target.dsn)
		if err != nil {
			return nil, err
		}
		db.SetMaxOpenConns(1)
		return db, nil

	case "mysql":
		db, err := sql.Open("mysql", target.dsn)
		if err != nil {
			return nil, err
		}
		db.SetMaxOpenConns(1)
		return db, nil

	default:
		return nil, safety.NewInvalidError("不支持的数据库驱动")
	}
}

func beginReadOnlyTx(ctx context.Context, db *sql.DB, driver string) (*sql.Tx, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	if driver == "postgres" {
		if _, err := tx.ExecContext(ctx, "SET LOCAL statement_timeout = '3000ms'"); err != nil {
			_ = tx.Rollback()
			return nil, err
		}
	}
	return tx, nil
}

func inspectTables(ctx context.Context, target resolvedTarget, withColumns bool) ([]TableSummary, error) {
	qctx, cancel := context.WithTimeout(ctx, dbQueryTimeout)
	defer cancel()

	db, err := openReadOnlyDB(qctx, target)
	if err != nil {
		return nil, err
	}
	defer db.Close()

	tx, err := beginReadOnlyTx(qctx, db, target.driver)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	switch target.driver {
	case "sqlite":
		return inspectSQLiteTables(qctx, tx, withColumns)
	case "postgres":
		return inspectPostgresTables(qctx, tx, withColumns)
	case "mysql":
		return inspectMySQLTables(qctx, tx, withColumns)
	default:
		return nil, safety.NewInvalidError("不支持的数据库驱动")
	}
}

func inspectSQLiteTables(ctx context.Context, tx *sql.Tx, withColumns bool) ([]TableSummary, error) {
	rows, err := tx.QueryContext(ctx, `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
	if err != nil {
		return nil, err
	}
	var names []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			_ = rows.Close()
			return nil, err
		}
		names = append(names, name)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()

	tables := make([]TableSummary, 0, len(names))
	for _, name := range names {
		tbl := TableSummary{
			Schema:  "main",
			Name:    name,
			Columns: []ColumnSchema{},
		}
		if withColumns {
			quoted := quoteDoubleIdent(name)
			var cnt int64
			if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+quoted).Scan(&cnt); err == nil {
				tbl.ApproxRows = cnt
			}
			colRows, err := tx.QueryContext(ctx, "PRAGMA table_info("+quoted+")")
			if err != nil {
				return nil, err
			}
			for colRows.Next() {
				var (
					cid     int
					colName string
					colType string
					notNull int
					dflt    sql.NullString
					pk      int
				)
				if err := colRows.Scan(&cid, &colName, &colType, &notNull, &dflt, &pk); err != nil {
					_ = colRows.Close()
					return nil, err
				}
				tbl.Columns = append(tbl.Columns, ColumnSchema{
					Name:       colName,
					Type:       colType,
					Nullable:   notNull == 0 && pk == 0,
					PrimaryKey: pk > 0,
					DefaultVal: dflt.String,
				})
			}
			if err := colRows.Err(); err != nil {
				_ = colRows.Close()
				return nil, err
			}
			_ = colRows.Close()
		}
		tables = append(tables, tbl)
	}
	return tables, nil
}

func inspectPostgresTables(ctx context.Context, tx *sql.Tx, withColumns bool) ([]TableSummary, error) {
	rows, err := tx.QueryContext(ctx, `
		SELECT schemaname, relname, COALESCE(n_live_tup, 0)::bigint
		FROM pg_stat_user_tables
		ORDER BY schemaname, relname
	`)
	if err != nil {
		return nil, err
	}
	tables := make([]TableSummary, 0)
	indexByKey := map[string]int{}
	for rows.Next() {
		var schemaName, tableName string
		var approx int64
		if err := rows.Scan(&schemaName, &tableName, &approx); err != nil {
			_ = rows.Close()
			return nil, err
		}
		indexByKey[schemaName+"."+tableName] = len(tables)
		tables = append(tables, TableSummary{
			Schema:     schemaName,
			Name:       tableName,
			ApproxRows: approx,
			Columns:    []ColumnSchema{},
		})
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()

	if !withColumns || len(tables) == 0 {
		return tables, nil
	}

	colRows, err := tx.QueryContext(ctx, `
		SELECT
			c.table_schema,
			c.table_name,
			c.column_name,
			c.data_type,
			(c.is_nullable = 'YES') AS nullable,
			COALESCE(c.column_default, '') AS default_val,
			EXISTS (
				SELECT 1
				FROM information_schema.table_constraints tc
				JOIN information_schema.key_column_usage kcu
					ON tc.constraint_name = kcu.constraint_name
					AND tc.table_schema = kcu.table_schema
					AND tc.table_name = kcu.table_name
				WHERE tc.constraint_type = 'PRIMARY KEY'
					AND tc.table_schema = c.table_schema
					AND tc.table_name = c.table_name
					AND kcu.column_name = c.column_name
			) AS is_pk
		FROM information_schema.columns c
		WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema')
		ORDER BY c.table_schema, c.table_name, c.ordinal_position
	`)
	if err != nil {
		return nil, err
	}
	defer colRows.Close()

	for colRows.Next() {
		var schemaName, tableName, colName, dataType, defaultVal string
		var nullable, isPK bool
		if err := colRows.Scan(&schemaName, &tableName, &colName, &dataType, &nullable, &defaultVal, &isPK); err != nil {
			return nil, err
		}
		if idx, ok := indexByKey[schemaName+"."+tableName]; ok {
			tables[idx].Columns = append(tables[idx].Columns, ColumnSchema{
				Name:       colName,
				Type:       dataType,
				Nullable:   nullable,
				PrimaryKey: isPK,
				DefaultVal: defaultVal,
			})
		}
	}
	if err := colRows.Err(); err != nil {
		return nil, err
	}
	return tables, nil
}

func inspectMySQLTables(ctx context.Context, tx *sql.Tx, withColumns bool) ([]TableSummary, error) {
	rows, err := tx.QueryContext(ctx, `
		SELECT TABLE_SCHEMA, TABLE_NAME, COALESCE(TABLE_ROWS, 0)
		FROM information_schema.tables
		WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
		ORDER BY TABLE_NAME
	`)
	if err != nil {
		return nil, err
	}
	tables := make([]TableSummary, 0)
	indexByKey := map[string]int{}
	for rows.Next() {
		var schemaName, tableName string
		var approx int64
		if err := rows.Scan(&schemaName, &tableName, &approx); err != nil {
			_ = rows.Close()
			return nil, err
		}
		indexByKey[schemaName+"."+tableName] = len(tables)
		tables = append(tables, TableSummary{
			Schema:     schemaName,
			Name:       tableName,
			ApproxRows: approx,
			Columns:    []ColumnSchema{},
		})
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()

	if !withColumns || len(tables) == 0 {
		return tables, nil
	}

	colRows, err := tx.QueryContext(ctx, `
		SELECT
			TABLE_SCHEMA,
			TABLE_NAME,
			COLUMN_NAME,
			COLUMN_TYPE,
			(IS_NULLABLE = 'YES') AS nullable,
			(COLUMN_KEY = 'PRI') AS is_pk,
			COALESCE(COLUMN_DEFAULT, '') AS default_val
		FROM information_schema.columns
		WHERE TABLE_SCHEMA = DATABASE()
		ORDER BY TABLE_NAME, ORDINAL_POSITION
	`)
	if err != nil {
		return nil, err
	}
	defer colRows.Close()

	for colRows.Next() {
		var schemaName, tableName, colName, colType, defaultVal string
		var nullable, isPK bool
		if err := colRows.Scan(&schemaName, &tableName, &colName, &colType, &nullable, &isPK, &defaultVal); err != nil {
			return nil, err
		}
		if idx, ok := indexByKey[schemaName+"."+tableName]; ok {
			tables[idx].Columns = append(tables[idx].Columns, ColumnSchema{
				Name:       colName,
				Type:       colType,
				Nullable:   nullable,
				PrimaryKey: isPK,
				DefaultVal: defaultVal,
			})
		}
	}
	if err := colRows.Err(); err != nil {
		return nil, err
	}
	return tables, nil
}

func matchTableWhitelist(tables []TableSummary, schemaName, tableName string) (string, string, bool) {
	for _, t := range tables {
		if t.Name != tableName {
			continue
		}
		if schemaName == "" || t.Schema == schemaName {
			return t.Schema, t.Name, true
		}
	}
	return "", "", false
}

func quoteDoubleIdent(ident string) string {
	return `"` + strings.ReplaceAll(ident, `"`, `""`) + `"`
}

func quoteBacktickIdent(ident string) string {
	return "`" + strings.ReplaceAll(ident, "`", "``") + "`"
}

func formatQualifiedTable(driver, schemaName, tableName string) string {
	if driver == "mysql" {
		if schemaName != "" {
			return quoteBacktickIdent(schemaName) + "." + quoteBacktickIdent(tableName)
		}
		return quoteBacktickIdent(tableName)
	}
	if schemaName != "" {
		return quoteDoubleIdent(schemaName) + "." + quoteDoubleIdent(tableName)
	}
	return quoteDoubleIdent(tableName)
}

func queryTablePreview(ctx context.Context, target resolvedTarget, schemaName, tableName string, limit, offset int) (TablePreview, error) {
	qctx, cancel := context.WithTimeout(ctx, dbQueryTimeout)
	defer cancel()

	db, err := openReadOnlyDB(qctx, target)
	if err != nil {
		return TablePreview{}, err
	}
	defer db.Close()

	tx, err := beginReadOnlyTx(qctx, db, target.driver)
	if err != nil {
		return TablePreview{}, err
	}
	defer func() { _ = tx.Rollback() }()

	quoted := formatQualifiedTable(target.driver, schemaName, tableName)
	query := fmt.Sprintf("SELECT * FROM %s LIMIT %d OFFSET %d", quoted, limit+1, offset)
	rows, err := tx.QueryContext(qctx, query)
	if err != nil {
		return TablePreview{}, err
	}
	defer rows.Close()

	cols, err := rows.Columns()
	if err != nil {
		return TablePreview{}, err
	}
	if cols == nil {
		cols = []string{}
	}

	outRows := make([][]string, 0)
	truncated := false
	rawValues := make([]any, len(cols))
	scanDest := make([]any, len(cols))
	for i := range rawValues {
		scanDest[i] = &rawValues[i]
	}

	for rows.Next() {
		if len(outRows) >= limit {
			truncated = true
			break
		}
		if err := rows.Scan(scanDest...); err != nil {
			return TablePreview{}, err
		}
		formatted := make([]string, len(cols))
		for i, v := range rawValues {
			formatted[i] = formatCellValue(v)
		}
		outRows = append(outRows, formatted)
	}
	if err := rows.Err(); err != nil {
		return TablePreview{}, err
	}

	return TablePreview{
		Schema:    schemaName,
		Table:     tableName,
		Columns:   cols,
		Rows:      outRows,
		Truncated: truncated,
	}, nil
}

func formatCellValue(v any) string {
	if v == nil {
		return "NULL"
	}
	switch val := v.(type) {
	case []byte:
		if !utf8.Valid(val) {
			return fmt.Sprintf("<BLOB %d B>", len(val))
		}
		return truncateUTF8Text(string(val), maxCellTextBytes)
	case string:
		if !utf8.ValidString(val) {
			return fmt.Sprintf("<BLOB %d B>", len(val))
		}
		return truncateUTF8Text(val, maxCellTextBytes)
	case time.Time:
		return val.Format(time.RFC3339)
	default:
		return truncateUTF8Text(fmt.Sprint(val), maxCellTextBytes)
	}
}

func truncateUTF8Text(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && cut > maxBytes-4 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "…"
}
