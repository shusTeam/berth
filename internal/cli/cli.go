package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"berth/internal/buildinfo"
	"berth/internal/config"
	"berth/internal/ipc"
	"berth/internal/placement"
	"berth/internal/safety"
	"berth/internal/skills"
	"berth/internal/supervisor"
	"berth/internal/telemetry"
)

type Envelope struct {
	Schema   int    `json:"schema"`
	OK       bool   `json:"ok"`
	ExitCode int    `json:"exit_code"`
	TraceID  string `json:"trace_id,omitempty"`
	Result   any    `json:"result,omitempty"`
	Error    string `json:"error,omitempty"`
}

func Run(args []string) int {
	return RunWithIO(args, os.Stdout, os.Stderr)
}

func RunWithIO(args []string, stdout, stderr io.Writer) int {
	if handled, code := sandboxCLIIntercept(args, stdout, stderr); handled {
		return code
	}
	_ = stderr
	if len(args) == 0 {
		return writeOut(stdout, safety.ExitInvalid, "", nil, "请指定子命令（如 gate、status、up、down、logs、project、worktree、lease、ssh、placement、cache、clean、docker、config、sync、restore、skill、journal、rollback）")
	}

	sub := args[0]
	rest := args[1:]

	if sub == "schema" {
		return writeSchema(stdout, stripGlobalJSONFlag(rest))
	}

	if sub == "skill" && (len(rest) == 0 || rest[0] == "--json") {
		guide := skills.RenderSkillGuide()
		if len(rest) > 0 && rest[0] == "--json" {
			return writeOut(stdout, safety.ExitOK, "", map[string]any{"guide": guide}, "")
		}
		_, _ = io.WriteString(stdout, guide)
		return safety.ExitOK
	}
	if sub == "version" {
		return writeOut(stdout, safety.ExitOK, "", map[string]any{
			"version":  buildinfo.Version,
			"commit":   buildinfo.Commit,
			"platform": runtime.GOOS,
		}, "")
	}

	dataDir, err := buildinfo.DataDir()
	if err != nil {
		return writeOut(stdout, safety.ExitInvalid, "", nil, err.Error())
	}

	tel, _ := telemetry.NewManager(dataDir)
	if tel != nil {
		defer tel.Shutdown(context.Background())
	}
	ctx, span := tel.StartFlow(context.Background(), "执行 CLI 命令")
	traceID := telemetry.TraceIDFromContext(ctx)

	method, params, parseErr := buildRPCRequest(sub, rest)
	if parseErr != nil {
		telemetry.EndSpan(span, parseErr)
		return writeOut(stdout, safety.ExitCodeOf(parseErr), traceID, nil, parseErr.Error())
	}

	client, connErr := ensureConnectedDaemon(ctx, dataDir)
	if connErr != nil {
		telemetry.EndSpan(span, connErr)
		return writeOut(stdout, safety.ExitCodeOf(connErr), traceID, nil, connErr.Error())
	}

	rawRes, rpcTraceID, callErr := client.Call(ctx, method, params)
	telemetry.EndSpan(span, callErr)
	if rpcTraceID != "" {
		traceID = rpcTraceID
	}
	var decoded any
	if len(rawRes) > 0 {
		_ = json.Unmarshal(rawRes, &decoded)
	}
	if callErr != nil {
		return writeOut(stdout, safety.ExitCodeOf(callErr), traceID, decoded, callErr.Error())
	}
	return writeOut(stdout, safety.ExitOK, traceID, decoded, "")
}

func ensureConnectedDaemon(ctx context.Context, dataDir string) (*ipc.Client, error) {
	if c, err := ipc.NewClient(dataDir); err == nil {
		pctx, cancel := context.WithTimeout(ctx, 800*time.Millisecond)
		_, _, pingErr := c.Call(pctx, "ping", nil)
		cancel()
		if pingErr == nil {
			if vErr := verifyDaemonIdentity(ctx, c, dataDir); vErr != nil {
				return nil, vErr
			}
			return c, nil
		}
		if safety.ExitCodeOf(pingErr) == safety.ExitBlocked {
			return nil, pingErr
		}
	}

	if err := spawnTrayDaemon(); err != nil {
		return nil, fmt.Errorf("未检测到常驻进程，且自动拉起失败: %w", err)
	}

	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		if c, err := ipc.NewClient(dataDir); err == nil {
			pctx, cancel := context.WithTimeout(ctx, 800*time.Millisecond)
			_, _, pingErr := c.Call(pctx, "ping", nil)
			cancel()
			if pingErr == nil {
				if vErr := verifyDaemonIdentity(ctx, c, dataDir); vErr != nil {
					return nil, vErr
				}
				return c, nil
			}
			if safety.ExitCodeOf(pingErr) == safety.ExitBlocked {
				return nil, pingErr
			}
		}
		time.Sleep(150 * time.Millisecond)
	}
	return nil, fmt.Errorf("已尝试拉起 berth 常驻进程，但等待 IPC 就绪超时")
}

func stripGlobalJSONFlag(args []string) []string {
	out := make([]string, 0, len(args))
	payload := false
	for _, a := range args {
		if a == "--" {
			payload = true
			out = append(out, a)
			continue
		}
		if !payload && a == "--json" {
			continue
		}
		out = append(out, a)
	}
	return out
}

func buildRPCRequest(sub string, args []string) (string, any, error) {
	args = stripGlobalJSONFlag(args)
	switch sub {
	case "inspect":
		return buildInspectRPC(args)
	case "task-manager":
		return "runtime.tasks", nil, nil
	case "action", "project-config":
		return projectExtensionRPC(sub, args)
	case "status", "ps", "ports":
		return "runtime.overview", nil, nil

	case "plugin":
		if len(args) == 0 || args[0] == "list" {
			return "plugins.list", nil, nil
		}
		switch args[0] {
		case "market":
			fs := newFlagSet("plugin market")
			u := fs.String("url", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			_ = parsePermissive(fs, args[1:])
			if fs.NArg() > 0 && *u == "" {
				*u = fs.Arg(0)
			}
			return "extplugins.market", map[string]any{"url": *u, "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		case "add":
			fs := newFlagSet("plugin add")
			binPath := fs.String("bin", "", "")
			dl := fs.Bool("download", false, "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, args[1:]); err != nil || fs.NArg() < 1 {
				return "", nil, safety.NewInvalidError("用法: berth plugin add <id|文件夹> [--bin 路径] [--download] --confirmed")
			}
			t := true
			return "extplugins.set", map[string]any{"source": fs.Arg(0), "enabled": &t, "bin": *binPath, "download": *dl, "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		case "rm", "remove":
			fs := newFlagSet("plugin rm")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, args[1:]); err != nil || fs.NArg() < 1 {
				return "", nil, safety.NewInvalidError("用法: berth plugin rm <id> --confirmed")
			}
			return "extplugins.remove", map[string]any{"id": fs.Arg(0), "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		}
		fs := newFlagSet("plugin " + args[0])
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, args[1:]); err != nil {
			return "", nil, err
		}
		if (args[0] != "enable" && args[0] != "disable") || fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth plugin <list|market|add|rm|enable|disable> <id> --confirmed")
		}
		return "plugins.set", map[string]any{"id": fs.Arg(0), "enabled": args[0] == "enable", "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil

	case "tool":
		if len(args) < 1 {
			return "", nil, safety.NewInvalidError("用法: berth tool <plugin>.<action> [目标路径]")
		}
		parts := strings.SplitN(args[0], ".", 2)
		plugID := parts[0]
		actID := "open"
		if len(parts) == 2 {
			actID = parts[1]
		}
		target := ""
		if len(args) > 1 {
			target = args[1]
		}
		return "extplugins.invoke", map[string]any{
			"plugin_id": plugID,
			"action_id": actID,
			"params":    map[string]string{"path": target, "target": target},
		}, nil

	case "ssh":
		return buildSSHRPC(args)

	case "monitor":
		if len(args) > 0 && args[0] == "history" {
			fs := newFlagSet("monitor history")
			window := fs.String("window", "10m", "")
			series := fs.String("series", "", "")
			if err := parsePermissive(fs, args[1:]); err != nil {
				return "", nil, err
			}
			keys := []string{}
			if *series != "" {
				keys = splitCSV(*series)
			}
			return "monitor.history", map[string]any{"window": *window, "keys": keys}, nil
		}
		fs := newFlagSet("monitor")
		top := fs.Int("top", 0, "")
		if err := parsePermissive(fs, args); err != nil {
			return "", nil, err
		}
		return "monitor.snapshot", map[string]any{"top": *top}, nil

	case "up":
		fs := newFlagSet("up")
		svc := fs.String("service", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		approveCommand := fs.Bool("approve-command", false, "")
		if err := parsePermissive(fs, args); err != nil {
			return "", nil, err
		}
		if fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth up <project-id> [--service name] --confirmed [--approve-command]")
		}
		var svcs []string
		if *svc != "" {
			svcs = splitCSV(*svc)
		}
		return "service.start", map[string]any{
			"project_id": fs.Arg(0),
			"services":   svcs,
			"confirm":    safety.ConfirmToken{Confirmed: *confirmed, CommandApproved: *approveCommand},
		}, nil

	case "down":
		fs := newFlagSet("down")
		svc := fs.String("service", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, args); err != nil {
			return "", nil, err
		}
		if fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth down <project-id> [--service name] --confirmed")
		}
		if *svc != "" {
			return "service.stop", map[string]any{
				"project_id": fs.Arg(0),
				"service":    *svc,
				"confirm":    safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		}
		return "service.stop_project", map[string]any{
			"project_id": fs.Arg(0),
			"confirm":    safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "logs":
		fs := newFlagSet("logs")
		tail := fs.Int("tail", 200, "")
		if err := parsePermissive(fs, args); err != nil {
			return "", nil, err
		}
		if fs.NArg() < 2 {
			return "", nil, safety.NewInvalidError("用法: berth logs <project-id> <service> [--tail 200]")
		}
		return "service.logs", map[string]any{
			"project_id": fs.Arg(0),
			"service":    fs.Arg(1),
			"limit":      *tail,
		}, nil

	case "placement":
		if len(args) == 0 {
			return "", nil, safety.NewInvalidError("用法: berth placement <audit|apply|fix-path|relocate|preflight|memory>")
		}
		act := args[0]
		subArgs := args[1:]
		switch act {
		case "audit":
			fs := newFlagSet("placement audit")
			fresh := fs.Bool("fresh", false, "")
			_ = parsePermissive(fs, subArgs)
			return "placement.audit", map[string]any{"fresh": *fresh}, nil
		case "apply":
			fs := newFlagSet("placement apply")
			acc := fs.String("accept", "", "")
			dec := fs.String("decline", "", "")
			hot := fs.String("hot-root", "", "")
			minFree := fs.Float64("min-free-gb", 0, "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, subArgs); err != nil {
				return "", nil, err
			}
			return "placement.apply", map[string]any{
				"accept":      splitCSV(*acc),
				"decline":     splitCSV(*dec),
				"hot_root":    *hot,
				"min_free_gb": *minFree,
				"confirm":     safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "fix-path":
			fs := newFlagSet("placement fix-path")
			confirmed := fs.Bool("confirmed", false, "")
			_ = parsePermissive(fs, subArgs)
			return "placement.clean_path", map[string]any{"confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		case "fix-env":
			fs := newFlagSet("placement fix-env")
			confirmed := fs.Bool("confirmed", false, "")
			_ = parsePermissive(fs, subArgs)
			return "placement.clean_env", map[string]any{"confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		case "fix-wslconfig":
			fs := newFlagSet("placement fix-wslconfig")
			confirmed := fs.Bool("confirmed", false, "")
			_ = parsePermissive(fs, subArgs)
			return "placement.fix_wslconfig", map[string]any{"confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		case "path-remove":
			fs := newFlagSet("placement path-remove")
			entry := fs.String("entry", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			_ = parsePermissive(fs, subArgs)
			return "placement.path_remove", map[string]any{"entry": *entry, "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		case "machine-path-script":
			return "placement.machine_path_script", nil, nil
		case "toolchains":
			return "placement.toolchains", nil, nil
		case "relocate":
			fs := newFlagSet("placement relocate")
			src := fs.String("src", "", "")
			dst := fs.String("dst", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, subArgs); err != nil {
				return "", nil, err
			}
			return "placement.relocate", map[string]any{"src": *src, "dst": *dst, "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		case "plan-relocation", "apply-relocation", "trash-backup", "mise-install", "mise-use":
			fs := newFlagSet("placement " + act)
			source := fs.String("src", "", "")
			dest := fs.String("dst", "", "")
			id := fs.String("id", "", "")
			digest := fs.String("digest", "", "")
			spec := fs.String("spec", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, args[1:]); err != nil {
				return "", nil, err
			}
			params := map[string]any{"confirm": safety.ConfirmToken{Confirmed: *confirmed}}
			switch act {
			case "plan-relocation":
				params["source"], params["destination"] = *source, *dest
			case "apply-relocation":
				params["plan"] = placement.RelocationPlan{Source: *source, Destination: *dest, ID: *id, Digest: *digest}
			case "trash-backup":
				params["operation"] = *id
			case "mise-install", "mise-use":
				params["spec"] = *spec
			}
			return "placement." + strings.ReplaceAll(act, "-", "_"), params, nil
		case "preflight":
			return "placement.preflight", nil, nil
		case "memory":
			return "placement.memory", nil, nil
		default:
			return "", nil, safety.NewInvalidError("未知 placement 子命令: " + act)
		}

	case "migrate-legacy":
		fs := newFlagSet("migrate-legacy")
		dir := fs.String("from", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, args); err != nil {
			return "", nil, err
		}
		return "placement.migrate_legacy", map[string]any{
			"legacy_dir": *dir,
			"confirm":    safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "task":
		if len(args) == 0 {
			return "task.list", nil, nil
		}
		switch args[0] {
		case "list":
			return "task.list", nil, nil
		case "layout":
			fs := newFlagSet("task layout")
			tid := fs.String("task", "", "")
			_ = parsePermissive(fs, args[1:])
			return "task.layout", map[string]any{"task_id": *tid}, nil
		case "register":
			fs := newFlagSet("task register")
			file := fs.String("file", "", "")
			if err := parsePermissive(fs, args[1:]); err != nil {
				return "", nil, err
			}
			var reg placement.TaskRegistration
			if err := safety.ReadJSON(*file, &reg); err != nil {
				return "", nil, safety.NewInvalidError("读取任务登记 JSON 失败: " + err.Error())
			}
			return "task.register", reg, nil
		case "release":
			fs := newFlagSet("task release")
			tid := fs.String("task", "", "")
			_ = parsePermissive(fs, args[1:])
			return "task.release", map[string]any{"task_id": *tid}, nil
		default:
			return "", nil, safety.NewInvalidError("未知 task 子命令: " + args[0])
		}

	case "cache":
		if len(args) == 0 {
			return "", nil, safety.NewInvalidError("用法: berth inspect cache [--measure] 或 berth cache <plan|apply>")
		}
		switch args[0] {
		case "plan":
			fs := newFlagSet("cache plan")
			tool := fs.String("tool", "", "")
			_ = parsePermissive(fs, args[1:])
			return "cache.plan", map[string]any{"tool": *tool}, nil
		case "apply":
			fs := newFlagSet("cache apply")
			planID := fs.String("plan", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			idle := fs.Bool("idle-confirmed", false, "")
			_ = parsePermissive(fs, args[1:])
			return "cache.apply", map[string]any{
				"confirm": safety.ConfirmToken{PlanID: *planID, Confirmed: *confirmed, IdleConfirmed: *idle},
			}, nil
		default:
			return "", nil, safety.NewInvalidError("未知 cache 子命令: " + args[0])
		}

	case "project":
		if len(args) == 0 {
			return "projects.fleet", nil, nil
		}
		switch args[0] {
		case "list":
			return "projects.fleet", nil, nil
		case "logo":
			fs := newFlagSet("project logo")
			decline := fs.Bool("decline", false, "")
			clearFlag := fs.Bool("clear", false, "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, args[1:]); err != nil || fs.NArg() < 1 {
				return "", nil, safety.NewInvalidError("用法: berth project logo <项目ID> [<图片路径> | --decline | --clear] --confirmed")
			}
			projID := strings.TrimSpace(fs.Arg(0))
			logoPath := ""
			if fs.NArg() >= 2 {
				logoPath = strings.TrimSpace(fs.Arg(1))
			}
			if !*decline && !*clearFlag && logoPath == "" {
				return "", nil, safety.NewInvalidError("请提供图片路径，或指定 --decline / --clear")
			}
			if *clearFlag {
				logoPath = ""
				*decline = false
			}
			return "projects.set_logo", map[string]any{
				"project_id": projID,
				"logo":       logoPath,
				"declined":   *decline,
				"confirm":    safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "scan":
			fs := newFlagSet("project scan")
			depth := fs.Int("depth", 3, "")
			impAll := fs.Bool("import", false, "")
			addRoot := fs.Bool("add-root", false, "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, args[1:]); err != nil || fs.NArg() < 1 {
				return "", nil, safety.NewInvalidError("用法: berth project scan <目录> [--depth 3] [--import] [--add-root] [--confirmed]")
			}
			return "projects.scan", map[string]any{
				"dir":        fs.Arg(0),
				"depth":      *depth,
				"import_all": *impAll,
				"add_root":   *addRoot,
				"confirm":    safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "roots":
			fs := newFlagSet("project roots")
			addDir := fs.String("add", "", "")
			rmDir := fs.String("remove", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, args[1:]); err != nil {
				return "", nil, err
			}
			return "projects.scan_roots", map[string]any{
				"add":     *addDir,
				"remove":  *rmDir,
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "import":
			fs := newFlagSet("project import")
			file := fs.String("file", "", "")
			dir := fs.String("dir", "", "")
			name := fs.String("name", "", "")
			kind := fs.String("kind", "", "")
			svcName := fs.String("service", "", "")
			cmdStr := fs.String("cmd", "", "")
			port := fs.Int("port", 0, "")
			previewURL := fs.String("preview-url", "", "")
			layer := fs.String("layer", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, args[1:]); err != nil {
				return "", nil, err
			}
			if strings.TrimSpace(*file) != "" {
				raw, err := os.ReadFile(*file)
				if err != nil {
					return "", nil, safety.NewInvalidError("读取项目 TOML 失败: " + err.Error())
				}
				effLayer := *layer
				if effLayer == "" {
					effLayer = "project"
				}
				return "projects.import", map[string]any{
					"layer":    effLayer,
					"raw_toml": string(raw),
					"confirm":  safety.ConfirmToken{Confirmed: *confirmed},
				}, nil
			}
			targetDir := strings.TrimSpace(*dir)
			if targetDir == "" && fs.NArg() > 0 {
				targetDir = fs.Arg(0)
			}
			if targetDir == "" {
				return "", nil, safety.NewInvalidError("用法: berth project import <项目目录> [--service dev --cmd \"...\" --port 3000] [--preview-url ...] --confirmed（或 --file <project.toml>）")
			}
			effLayer := *layer
			if effLayer == "" {
				effLayer = "managed"
			}
			return "projects.import", map[string]any{
				"layer":        effLayer,
				"dir":          targetDir,
				"name":         *name,
				"kind":         *kind,
				"service_name": *svcName,
				"command":      *cmdStr,
				"port":         *port,
				"preview_url":  *previewURL,
				"confirm":      safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "delete", "trash":
			fs := newFlagSet("project trash")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, args[1:]); err != nil || fs.NArg() < 1 {
				return "", nil, safety.NewInvalidError("用法: berth project trash <dir> --confirmed")
			}
			return "projects.trash", map[string]any{
				"dir":     fs.Arg(0),
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		default:
			return "", nil, safety.NewInvalidError("未知 project 子命令: " + args[0])
		}

	case "rules":
		if len(args) < 1 || args[0] != "import" {
			return "", nil, safety.NewInvalidError("用法: berth rules import --file <rules.toml> [--layer user] --confirmed")
		}
		fs := newFlagSet("rules import")
		file := fs.String("file", "", "")
		layer := fs.String("layer", "user", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, args[1:]); err != nil {
			return "", nil, err
		}
		raw, err := os.ReadFile(*file)
		if err != nil {
			return "", nil, safety.NewInvalidError("读取规则 TOML 失败: " + err.Error())
		}
		return "config.import_rules", map[string]any{
			"layer":    *layer,
			"filename": filepath.Base(*file),
			"raw_toml": string(raw),
			"confirm":  safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "clean":
		if len(args) < 1 || args[0] != "artifacts" {
			return "", nil, safety.NewInvalidError("用法: berth clean artifacts --path <dir1,dir2> --confirmed")
		}
		fs := newFlagSet("clean artifacts")
		paths := fs.String("path", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, args[1:]); err != nil {
			return "", nil, err
		}
		return "projects.clean_artifacts", map[string]any{
			"paths":   splitCSV(*paths),
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "config":
		if len(args) == 0 {
			return "config.explain", nil, nil
		}
		switch args[0] {
		case "check":
			return "config.check", nil, nil
		case "explain":
			return "config.explain", nil, nil
		case "schema":
			fs := newFlagSet("config schema")
			kind := fs.String("kind", "rules", "")
			_ = parsePermissive(fs, args[1:])
			return "config.schema", map[string]any{"kind": *kind}, nil
		default:
			return "", nil, safety.NewInvalidError("未知 config 子命令: " + args[0])
		}

	case "docker":
		if len(args) == 0 {
			return "", nil, safety.NewInvalidError("用法: berth inspect docker [--context 名称] 或 berth docker <plan|apply|control|logs>")
		}
		switch args[0] {
		case "plan":
			fs := newFlagSet("docker plan")
			dctx := fs.String("context", "", "")
			kind := fs.String("kind", "", "")
			ids := fs.String("id", "", "")
			keep := fs.Int("keep-hours", 168, "")
			disp := fs.Bool("disposable-confirmed", false, "")
			_ = parsePermissive(fs, args[1:])
			return "docker.plan", map[string]any{
				"context":              *dctx,
				"kind":                 *kind,
				"ids":                  splitCSV(*ids),
				"keep_hours":           *keep,
				"disposable_confirmed": *disp,
			}, nil
		case "apply":
			fs := newFlagSet("docker apply")
			dctx := fs.String("context", "", "")
			planID := fs.String("plan", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			idle := fs.Bool("idle-confirmed", false, "")
			_ = parsePermissive(fs, args[1:])
			return "docker.apply", map[string]any{
				"context": *dctx,
				"confirm": safety.ConfirmToken{PlanID: *planID, Confirmed: *confirmed, IdleConfirmed: *idle},
			}, nil
		case "stop", "start", "restart":
			fs := newFlagSet("docker " + args[0])
			dctx := fs.String("context", "", "")
			ref := fs.String("id", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, args[1:]); err != nil {
				return "", nil, err
			}
			target := strings.TrimSpace(*ref)
			if target == "" && fs.NArg() > 0 {
				target = fs.Arg(0)
			}
			if target == "" {
				return "", nil, safety.NewInvalidError("用法: berth docker <stop|start|restart> --id <容器ID或名称> --confirmed")
			}
			return "docker.control", map[string]any{
				"context": *dctx,
				"ref":     target,
				"action":  args[0],
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "logs":
			fs := newFlagSet("docker logs")
			dctx := fs.String("context", "", "")
			ref := fs.String("id", "", "")
			tail := fs.Int("tail", 200, "")
			sinceStart := fs.Bool("since-start", false, "")
			if err := parsePermissive(fs, args[1:]); err != nil {
				return "", nil, err
			}
			target := strings.TrimSpace(*ref)
			if target == "" && fs.NArg() > 0 {
				target = fs.Arg(0)
			}
			if target == "" {
				return "", nil, safety.NewInvalidError("用法: berth docker logs <容器ID或名称> [--tail 200] [--since-start]")
			}
			return "docker.logs", map[string]any{
				"context":     *dctx,
				"ref":         target,
				"tail":        *tail,
				"since_start": *sinceStart,
			}, nil
		default:
			return "", nil, safety.NewInvalidError("未知 docker 子命令: " + args[0])
		}

	case "worktree":
		if method, payload, err := buildWorktreeCarbonRPC(args); method != "" || err != nil {
			return method, payload, err
		}
		if len(args) == 0 {
			return "", nil, safety.NewInvalidError("用法: berth worktree <list|create|remove|detach|prune> <项目ID或目录> [参数]")
		}
		sub := args[0]
		rest := args[1:]
		switch sub {
		case "list":
			if len(rest) == 0 {
				return "", nil, safety.NewInvalidError("用法: berth worktree list <项目ID或目录>")
			}
			return "worktree.list", map[string]any{"target": rest[0]}, nil
		case "create":
			fs := flag.NewFlagSet("worktree create", flag.ContinueOnError)
			slug := fs.String("slug", "", "")
			branch := fs.String("branch", "", "")
			base := fs.String("base", "", "")
			createBranch := fs.Bool("b", false, "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, rest); err != nil {
				return "", nil, safety.NewInvalidError(err.Error())
			}
			target := fs.Args()
			if len(target) == 0 || strings.TrimSpace(*branch) == "" {
				return "", nil, safety.NewInvalidError("用法: berth worktree create <项目ID或目录> --branch <分支> [--slug <名>] [-b] [--base <起点>] --confirmed")
			}
			return "worktree.create", map[string]any{
				"target":        target[0],
				"slug":          *slug,
				"branch":        *branch,
				"base_ref":      *base,
				"create_branch": *createBranch,
				"confirm":       safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "remove":
			fs := flag.NewFlagSet("worktree remove", flag.ContinueOnError)
			wtPath := fs.String("path", "", "")
			delBranch := fs.Bool("delete-branch", false, "")
			force := fs.Bool("force", false, "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, rest); err != nil {
				return "", nil, safety.NewInvalidError(err.Error())
			}
			target := fs.Args()
			if len(target) == 0 || strings.TrimSpace(*wtPath) == "" {
				return "", nil, safety.NewInvalidError("用法: berth worktree remove <项目ID或目录> --path <工作树路径> [--delete-branch] [--force] --confirmed")
			}
			return "worktree.remove", map[string]any{
				"target":        target[0],
				"path":          *wtPath,
				"delete_branch": *delBranch,
				"force":         *force,
				"confirm":       safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "detach":
			fs := flag.NewFlagSet("worktree detach", flag.ContinueOnError)
			dir := fs.String("dir", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, rest); err != nil {
				return "", nil, safety.NewInvalidError(err.Error())
			}
			target := fs.Args()
			if len(target) == 0 || strings.TrimSpace(*dir) == "" {
				return "", nil, safety.NewInvalidError("用法: berth worktree detach <工作树路径> --dir <共享目录相对路径> --confirmed")
			}
			return "worktree.detach", map[string]any{
				"path":    target[0],
				"dir":     *dir,
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "prune":
			fs := flag.NewFlagSet("worktree prune", flag.ContinueOnError)
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, rest); err != nil {
				return "", nil, safety.NewInvalidError(err.Error())
			}
			target := fs.Args()
			if len(target) == 0 {
				return "", nil, safety.NewInvalidError("用法: berth worktree prune <项目ID或目录> --confirmed")
			}
			return "worktree.prune", map[string]any{
				"target":  target[0],
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		default:
			return "", nil, safety.NewInvalidError("未知 worktree 子命令: " + sub)
		}
	case "lease":
		return buildLeaseCarbonRPC(args)
	case "gate":
		if len(args) == 0 {
			return "gate.check", map[string]any{"target": "", "strict": false}, nil
		}
		subAct := args[0]
		subArgs := args[1:]
		if subAct != "check" && subAct != "adopt" && subAct != "replace-file" {
			subAct = "check"
			subArgs = args
		}
		switch subAct {
		case "check":
			fs := newFlagSet("gate check")
			strict := fs.Bool("strict", false, "")
			dir := fs.String("dir", "", "")
			if err := parsePermissive(fs, subArgs); err != nil {
				return "", nil, err
			}
			target := strings.TrimSpace(*dir)
			if target == "" && fs.NArg() > 0 {
				target = fs.Arg(0)
			}
			return "gate.check", map[string]any{
				"target": target,
				"strict": *strict,
			}, nil
		case "adopt":
			fs := newFlagSet("gate adopt")
			dir := fs.String("dir", "", "")
			projID := fs.String("project", "", "")
			name := fs.String("name", "", "")
			previewURL := fs.String("preview-url", "", "")
			fixedPortsRaw := fs.String("fixed-ports", "", "")
			watchBuildRaw := fs.String("watch-build", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			var bound []config.BoundContainerSpec
			var bindParseErr error
			fs.Func("bind", "", func(val string) error {
				bc, err := parseBoundContainerFlag(val)
				if err != nil {
					bindParseErr = err
					return err
				}
				bound = append(bound, bc)
				return nil
			})
			if err := parsePermissive(fs, subArgs); err != nil {
				if bindParseErr != nil {
					return "", nil, bindParseErr
				}
				return "", nil, err
			}
			targetDir := strings.TrimSpace(*dir)
			if targetDir == "" && fs.NArg() > 0 {
				targetDir = fs.Arg(0)
			}
			fixedPorts, pErr := parseCSVInts(*fixedPortsRaw)
			if pErr != nil {
				return "", nil, pErr
			}
			return "gate.adopt", map[string]any{
				"input": supervisor.AdoptGateInput{
					Dir:             targetDir,
					ProjectID:       *projID,
					Name:            *name,
					PreviewURL:      *previewURL,
					FixedPorts:      fixedPorts,
					WatchBuildPaths: splitCSV(*watchBuildRaw),
					BoundContainers: bound,
				},
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "replace-file":
			fs := newFlagSet("gate replace-file")
			dir := fs.String("dir", "", "")
			src := fs.String("src", "", "")
			dst := fs.String("dst", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, subArgs); err != nil {
				return "", nil, err
			}
			return "gate.replace_file", map[string]any{
				"dir":     *dir,
				"src":     *src,
				"dst":     *dst,
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		default:
			return "", nil, safety.NewInvalidError("未知 gate 子命令: " + subAct)
		}

	case "sync":
		if len(args) == 0 || args[0] == "status" {
			return "sync.status", nil, nil
		}
		switch args[0] {
		case "init":
			fs := newFlagSet("sync init")
			remote := fs.String("remote", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			_ = parsePermissive(fs, args[1:])
			return "sync.init", map[string]any{"remote": *remote, "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		case "auth":
			return "sync.auth", nil, nil
		case "preview":
			fs := newFlagSet("sync preview")
			direction := fs.String("direction", "pull", "")
			if err := parsePermissive(fs, args[1:]); err != nil {
				return "", nil, err
			}
			return "sync.preview", map[string]any{"direction": *direction}, nil
		case "push", "pull", "undo":
			fs := newFlagSet("sync " + args[0])
			digest := fs.String("digest", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, args[1:]); err != nil {
				return "", nil, err
			}
			return "sync." + args[0], map[string]any{"digest": *digest, "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		default:
			return "", nil, safety.NewInvalidError("未知 sync 子命令: " + args[0])
		}

	case "git":
		if len(args) == 0 || !slices.Contains([]string{"repair", "commit", "pull", "push", "clone"}, args[0]) {
			return "", nil, safety.NewInvalidError("用法: berth inspect git <dir> 或 berth git <repair|commit|pull|push|clone>")
		}
		fs := newFlagSet("git " + args[0])
		dir := fs.String("dir", "", "")
		message := fs.String("message", "", "")
		remote := fs.String("remote", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		paths := []string{}
		fs.Func("file", "", func(path string) error { paths = append(paths, path); return nil })
		if err := parsePermissive(fs, args[1:]); err != nil {
			return "", nil, err
		}
		confirm := safety.ConfirmToken{Confirmed: *confirmed}
		if args[0] == "clone" {
			return "projects.clone", map[string]any{"root": *dir, "remote": *remote, "confirm": confirm}, nil
		}
		return "projects.git", map[string]any{"action": args[0], "dir": *dir, "message": *message, "paths": paths, "confirm": confirm}, nil

	case "restore":
		fs := newFlagSet("restore")
		planOnly := fs.Bool("plan", false, "")
		confirmed := fs.Bool("confirmed", false, "")
		_ = parsePermissive(fs, args)
		execute := !*planOnly && *confirmed
		return "restore.run", map[string]any{"execute": execute, "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil

	case "skill":
		switch args[0] {
		case "status":
			return "skills.status", nil, nil
		case "inject":
			fs := newFlagSet("skill inject")
			targets := fs.String("target", "", "")
			incPath := fs.Bool("include-path", false, "")
			confirmed := fs.Bool("confirmed", false, "")
			_ = parsePermissive(fs, args[1:])
			return "skills.inject", map[string]any{
				"targets":      splitCSV(*targets),
				"include_path": *incPath,
				"confirm":      safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "eject":
			fs := newFlagSet("skill eject")
			targets := fs.String("target", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			_ = parsePermissive(fs, args[1:])
			return "skills.eject", map[string]any{
				"targets": splitCSV(*targets),
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		default:
			return "", nil, safety.NewInvalidError("未知 skill 子命令: " + args[0])
		}

	case "journal":
		return "journal.list", nil, nil

	case "rollback":
		fs := newFlagSet("rollback")
		opID := fs.String("op", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		_ = parsePermissive(fs, args)
		return "journal.rollback", map[string]any{
			"op_id":   *opID,
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	default:
		return "", nil, safety.NewInvalidError("未知子命令: " + sub)
	}
}

func newFlagSet(name string) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	return fs
}

func parsePermissive(fs *flag.FlagSet, args []string) error {
	var flagsFirst, pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			pos = append(pos, args[i+1:]...)
			break
		}
		if strings.HasPrefix(a, "-") && a != "-" {
			if strings.Contains(a, "=") {
				flagsFirst = append(flagsFirst, a)
				continue
			}
			name := strings.TrimLeft(a, "-")
			if f := fs.Lookup(name); f != nil {
				if bf, ok := f.Value.(interface{ IsBoolFlag() bool }); ok && bf.IsBoolFlag() {
					flagsFirst = append(flagsFirst, a)
				} else if i+1 < len(args) {
					flagsFirst = append(flagsFirst, a+"="+args[i+1])
					i++
				} else {
					flagsFirst = append(flagsFirst, a)
				}
				continue
			}
			flagsFirst = append(flagsFirst, a)
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				flagsFirst = append(flagsFirst, args[i+1])
				i++
			}
		} else {
			pos = append(pos, a)
		}
	}
	if err := fs.Parse(append(flagsFirst, pos...)); err != nil {
		return safety.NewInvalidError(err.Error())
	}
	return nil
}

func splitCSV(s string) []string {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		t := strings.TrimSpace(p)
		if t != "" {
			out = append(out, t)
		}
	}
	return out
}

func parseCSVInts(s string) ([]int, error) {
	items := splitCSV(s)
	if len(items) == 0 {
		return nil, nil
	}
	out := make([]int, 0, len(items))
	for _, item := range items {
		var v int
		if _, err := fmt.Sscanf(item, "%d", &v); err != nil || v < 1 || v > 65535 {
			return nil, safety.NewInvalidError("无效端口号: " + item)
		}
		out = append(out, v)
	}
	return out, nil
}

func parseBoundContainerFlag(raw string) (config.BoundContainerSpec, error) {
	parts := strings.Split(strings.TrimSpace(raw), ":")
	if len(parts) < 2 || len(parts) > 3 {
		return config.BoundContainerSpec{}, safety.NewInvalidError("容器绑定格式应为 <容器名>:<preview|service|database|infra>[:端口]")
	}
	spec := config.BoundContainerSpec{
		Name:      strings.TrimSpace(parts[0]),
		Role:      strings.TrimSpace(parts[1]),
		Protected: parts[1] == "database" || parts[1] == "infra",
	}
	if len(parts) == 3 && strings.TrimSpace(parts[2]) != "" {
		var pt int
		if _, err := fmt.Sscanf(strings.TrimSpace(parts[2]), "%d", &pt); err != nil || pt < 1 || pt > 65535 {
			return config.BoundContainerSpec{}, safety.NewInvalidError("容器绑定端口无效: " + parts[2])
		}
		spec.Port = pt
	}
	return spec, nil
}

func writeOut(w io.Writer, code int, traceID string, result any, errMsg string) int {
	env := Envelope{
		Schema:   schemaVersion,
		OK:       code == safety.ExitOK,
		ExitCode: code,
		TraceID:  traceID,
		Result:   result,
		Error:    errMsg,
	}
	b, _ := json.MarshalIndent(env, "", "  ")
	_, _ = w.Write(append(b, '\n'))
	return code
}
