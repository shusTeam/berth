package cli

import (
	"flag"
	"strings"

	"berth/internal/projects"
	"berth/internal/safety"
)

func buildLeaseCarbonRPC(args []string) (string, any, error) {
	if len(args) == 0 {
		return "", nil, safety.NewInvalidError("用法: berth lease <list|cleanup> <项目ID或目录> [参数]")
	}
	switch args[0] {
	case "list":
		if len(args) != 2 {
			return "", nil, safety.NewInvalidError("用法: berth lease list <项目ID或目录>")
		}
		return "worktree.leases", map[string]any{"target": args[1]}, nil
	case "cleanup":
		fs := flag.NewFlagSet("lease cleanup", flag.ContinueOnError)
		path := fs.String("path", "", "")
		pid := fs.Int("pid", 0, "")
		createTime := fs.Int64("create-time", 0, "")
		exe := fs.String("exe", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, args[1:]); err != nil {
			return "", nil, safety.NewInvalidError(err.Error())
		}
		target := fs.Args()
		if len(target) != 1 || strings.TrimSpace(*path) == "" || *pid <= 0 || *createTime <= 0 || strings.TrimSpace(*exe) == "" {
			return "", nil, safety.NewInvalidError("用法: berth lease cleanup <项目ID或目录> --path <工作树路径> --pid <PID> --create-time <毫秒时间戳> --exe <可执行路径> --confirmed")
		}
		return "worktree.lease.cleanup", map[string]any{
			"target": target[0],
			"path":   *path,
			"process": safety.ProcessIdentity{
				PID:        int32(*pid),
				CreateTime: *createTime,
				Exe:        strings.TrimSpace(*exe),
			},
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil
	default:
		return "", nil, safety.NewInvalidError("未知 lease 子命令: " + args[0])
	}
}

func buildWorktreeCarbonRPC(args []string) (string, any, error) {
	if len(args) < 2 {
		return "", nil, nil
	}
	group, action := args[0], args[1]
	if group != "reap" && group != "spotlight" {
		return "", nil, nil
	}
	rest := args[2:]
	switch group + "." + action {
	case "reap.inspect", "reap.plan":
		fs := flag.NewFlagSet("worktree "+group+" "+action, flag.ContinueOnError)
		paths := fs.String("paths", "", "")
		branch := fs.String("default-branch", "", "")
		if err := parsePermissive(fs, rest); err != nil {
			return "", nil, safety.NewInvalidError(err.Error())
		}
		target := fs.Args()
		if len(target) != 1 {
			return "", nil, safety.NewInvalidError("用法: berth worktree reap " + action + " <项目ID或目录> [--paths <路径,...>] [--default-branch <分支>]")
		}
		method := "worktree.reap." + action
		return method, map[string]any{
			"target": target[0], "request": projects.ReapRequest{WorktreePaths: splitCSV(*paths), DefaultBranch: *branch},
		}, nil
	case "reap.execute":
		fs := flag.NewFlagSet("worktree reap execute", flag.ContinueOnError)
		planID := fs.String("plan-id", "", "")
		digest := fs.String("plan-digest", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil {
			return "", nil, safety.NewInvalidError(err.Error())
		}
		target := fs.Args()
		if len(target) != 1 || (*planID == "" && *digest == "") {
			return "", nil, safety.NewInvalidError("用法: berth worktree reap execute <项目ID或目录> --plan-id <计划ID> --plan-digest <摘要> --confirmed")
		}
		return "worktree.reap.execute", map[string]any{
			"target": target[0], "plan_digest": *digest,
			"confirm": safety.ConfirmToken{Confirmed: *confirmed, PlanID: *planID, PlanDigest: *digest},
		}, nil
	case "spotlight.status", "spotlight.stop":
		if len(rest) != 1 {
			return "", nil, safety.NewInvalidError("用法: berth worktree spotlight " + action + " <项目ID或目录>")
		}
		method := "worktree.spotlight." + action
		return method, map[string]any{"target": rest[0]}, nil
	case "spotlight.start":
		fs := flag.NewFlagSet("worktree spotlight start", flag.ContinueOnError)
		addr := fs.String("listen", "127.0.0.1:0", "")
		targetURL := fs.String("url", "", "")
		slug := fs.String("slug", "", "")
		branch := fs.String("branch", "", "")
		port := fs.Int("port", 0, "")
		if err := parsePermissive(fs, rest); err != nil {
			return "", nil, safety.NewInvalidError(err.Error())
		}
		target := fs.Args()
		if len(target) != 1 {
			return "", nil, safety.NewInvalidError("用法: berth worktree spotlight start <项目ID或目录> [--listen 127.0.0.1:0] [--url <http://127.0.0.1:端口>]")
		}
		return "worktree.spotlight.start", map[string]any{
			"target": target[0], "listen_addr": *addr,
			"spotlight_target": projects.SpotlightTarget{Slug: *slug, Branch: *branch, TargetURL: *targetURL, Port: *port},
		}, nil
	case "spotlight.switch":
		fs := flag.NewFlagSet("worktree spotlight switch", flag.ContinueOnError)
		targetURL := fs.String("url", "", "")
		slug := fs.String("slug", "", "")
		branch := fs.String("branch", "", "")
		port := fs.Int("port", 0, "")
		if err := parsePermissive(fs, rest); err != nil {
			return "", nil, safety.NewInvalidError(err.Error())
		}
		target := fs.Args()
		if len(target) != 1 || (*targetURL == "" && *port == 0) {
			return "", nil, safety.NewInvalidError("用法: berth worktree spotlight switch <项目ID或目录> --url <环回预览URL> 或 --port <端口>")
		}
		return "worktree.spotlight.switch", map[string]any{
			"target": target[0], "spotlight_target": projects.SpotlightTarget{Slug: *slug, Branch: *branch, TargetURL: *targetURL, Port: *port},
		}, nil
	default:
		return "", nil, safety.NewInvalidError("未知 worktree 子命令: " + group + " " + action)
	}
}
