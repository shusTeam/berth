package cli

import (
	"os"
	"strings"

	"berth/internal/safety"
	"berth/internal/sshbroker"
)

type multiStringFlag []string

func (m *multiStringFlag) String() string { return strings.Join(*m, ",") }
func (m *multiStringFlag) Set(v string) error {
	*m = append(*m, v)
	return nil
}

func isWindowsDrivePath(s string) bool {
	if len(s) < 3 {
		return false
	}
	c := s[0]
	isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
	return isAlpha && s[1] == ':' && (s[2] == '\\' || s[2] == '/')
}

func parseRemoteCopyEndpoint(raw string) (host, remotePath string, isRemote bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || isWindowsDrivePath(trimmed) || strings.HasPrefix(trimmed, "./") || strings.HasPrefix(trimmed, `.\`) || strings.HasPrefix(trimmed, "../") || strings.HasPrefix(trimmed, `..\`) || strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`) {
		return "", trimmed, false
	}
	colon := strings.IndexByte(trimmed, ':')
	if colon <= 0 {
		return "", trimmed, false
	}
	host = strings.TrimSpace(trimmed[:colon])
	remotePath = strings.TrimSpace(trimmed[colon+1:])
	if remotePath == "" {
		remotePath = "."
	}
	return host, remotePath, host != ""
}

func parseKeyValueParams(items []string) (map[string]string, error) {
	if len(items) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(items))
	for _, raw := range items {
		k, v, ok := strings.Cut(raw, "=")
		k = strings.TrimSpace(k)
		if !ok || k == "" {
			return nil, safety.NewInvalidError("参数格式须为 --param key=value: " + raw)
		}
		out[k] = strings.TrimSpace(v)
	}
	return out, nil
}

func buildSSHRPC(args []string) (string, any, error) {
	if len(args) == 0 || args[0] == "list" {
		return "ssh.list", nil, nil
	}
	act := args[0]
	rest := args[1:]

	switch act {
	case "inspect":
		fs := newFlagSet("ssh inspect")
		probe := fs.Bool("probe", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh inspect <主机ID或名称> [--probe]")
		}
		return "ssh.inspect", map[string]any{
			"id":    fs.Arg(0),
			"probe": *probe,
		}, nil

	case "probe":
		fs := newFlagSet("ssh probe")
		all := fs.Bool("all", false, "")
		if err := parsePermissive(fs, rest); err != nil {
			return "", nil, err
		}
		if *all || fs.NArg() == 0 {
			return "ssh.probe", map[string]any{"all": true}, nil
		}
		return "ssh.probe", map[string]any{"id": fs.Arg(0)}, nil

	case "probes":
		return "ssh.probes", nil, nil

	case "ops":
		if len(rest) < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh ops <主机ID或名称>")
		}
		return "ssh.ops.inspect", map[string]any{"id": rest[0]}, nil

	case "pool":
		return "ssh.pool_stats", nil, nil

	case "discover":
		return "ssh.discover", nil, nil

	case "import":
		fs := newFlagSet("ssh import")
		all := fs.Bool("all", false, "")
		envTag := fs.String("env", "dev", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil {
			return "", nil, err
		}
		alias := ""
		if fs.NArg() > 0 {
			alias = fs.Arg(0)
		}
		if !*all && strings.TrimSpace(alias) == "" {
			return "", nil, safety.NewInvalidError("用法: berth ssh import (<别名> | --all) [--env dev|staging|prod] --confirmed")
		}
		return "ssh.import_config", map[string]any{
			"alias":   alias,
			"all":     *all,
			"env_tag": *envTag,
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "save":
		fs := newFlagSet("ssh save")
		id := fs.String("id", "", "")
		name := fs.String("name", "", "")
		group := fs.String("group", "", "")
		starred := fs.Bool("starred", false, "")
		host := fs.String("host", "", "")
		port := fs.Int("port", 22, "")
		user := fs.String("user", "root", "")
		auth := fs.String("auth", "key", "")
		keyPath := fs.String("key", "", "")
		jump := fs.String("jump", "", "")
		proj := fs.String("project", "", "")
		panel := fs.String("panel", "", "")
		envTag := fs.String("env", "dev", "")
		reqConfirm := fs.Bool("require-confirm", false, "")
		provider := fs.String("provider", "", "")
		expiresAt := fs.String("expires", "", "")
		billingCycle := fs.String("cycle", "", "")
		renewURL := fs.String("renew-url", "", "")
		note := fs.String("note", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil {
			return "", nil, err
		}
		if strings.TrimSpace(*host) == "" && fs.NArg() > 0 {
			*host = fs.Arg(0)
		}
		if strings.TrimSpace(*host) == "" {
			return "", nil, safety.NewInvalidError("用法: berth ssh save --host <IP或域名> [--name 名称] [--group 分组] [--starred] [--port 22] [--user root] [--auth key|agent|password] [--key 私钥路径] [--jump 跳板] [--project 项目ID] [--panel URL] [--env dev|staging|prod] [--provider 厂商] [--expires YYYY-MM-DD] [--cycle monthly|yearly] [--renew-url URL] [--note 备注] --confirmed")
		}
		entry := sshbroker.HostEntry{
			ID:             *id,
			Name:           *name,
			Group:          *group,
			Starred:        *starred,
			Host:           *host,
			Port:           *port,
			User:           *user,
			AuthMode:       *auth,
			KeyPath:        *keyPath,
			ProxyJump:      *jump,
			ProjectID:      *proj,
			PanelURL:       *panel,
			EnvTag:         *envTag,
			RequireConfirm: *reqConfirm || *envTag == "prod",
			Provider:       *provider,
			ExpiresAt:      *expiresAt,
			BillingCycle:   *billingCycle,
			RenewURL:       *renewURL,
			Note:           *note,
		}
		return "ssh.save", map[string]any{
			"host":    entry,
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "note":
		fs := newFlagSet("ssh note")
		appendMode := fs.Bool("append", false, "")
		textFlag := fs.String("text", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh note <主机ID或名称> <备注内容> [--append] --confirmed")
		}
		hostID := fs.Arg(0)
		noteText := strings.TrimSpace(*textFlag)
		if noteText == "" && fs.NArg() > 1 {
			noteText = strings.Join(fs.Args()[1:], " ")
		}
		return "ssh.note", map[string]any{
			"id":      hostID,
			"note":    noteText,
			"append":  *appendMode,
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "rm", "delete", "remove":
		fs := newFlagSet("ssh rm")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh rm <主机ID或名称> [远端文件或空目录] --confirmed")
		}
		if fs.NArg() >= 2 {
			return "ssh.sftp.remove", map[string]any{
				"id":      fs.Arg(0),
				"path":    fs.Arg(1),
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		}
		return "ssh.delete", map[string]any{
			"id":      fs.Arg(0),
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "unlink", "sftp-rm":
		fs := newFlagSet("ssh unlink")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 2 {
			return "", nil, safety.NewInvalidError("用法: berth ssh unlink <主机ID> <远端文件或空目录> --confirmed")
		}
		return "ssh.sftp.remove", map[string]any{
			"id":      fs.Arg(0),
			"path":    fs.Arg(1),
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "test":
		if len(rest) < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh test <主机ID或名称>")
		}
		return "ssh.test", map[string]any{"id": rest[0]}, nil

	case "trust":
		fs := newFlagSet("ssh trust")
		planID := fs.String("plan-id", "", "")
		digest := fs.String("digest", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 1 || strings.TrimSpace(*planID) == "" || strings.TrimSpace(*digest) == "" {
			return "", nil, safety.NewInvalidError("用法: berth ssh trust <主机ID> --plan-id <计划ID> --digest <指纹摘要> --confirmed")
		}
		return "ssh.trust", map[string]any{
			"id": fs.Arg(0),
			"confirm": safety.ConfirmToken{
				Confirmed:  *confirmed,
				PlanID:     strings.TrimSpace(*planID),
				PlanDigest: strings.TrimSpace(*digest),
			},
		}, nil

	case "deploy-key":
		fs := newFlagSet("ssh deploy-key")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh deploy-key <主机ID或名称> --confirmed")
		}
		return "ssh.deploy_key", map[string]any{
			"id":      fs.Arg(0),
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "exec":
		var cmdParts []string
		var flagPart []string
		dashIdx := -1
		for i, a := range rest {
			if a == "--" {
				dashIdx = i
				break
			}
		}
		if dashIdx >= 0 {
			flagPart = rest[:dashIdx]
			cmdParts = rest[dashIdx+1:]
		} else {
			flagPart = rest
		}
		fs := newFlagSet("ssh exec")
		confirmed := fs.Bool("confirmed", false, "")
		asyncMode := fs.Bool("async", false, "")
		stateful := fs.Bool("stateful", false, "")
		reqApproval := fs.Bool("request-approval", false, "")
		reason := fs.String("reason", "", "")
		cmdFlag := fs.String("cmd", "", "")
		if err := parsePermissive(fs, flagPart); err != nil {
			return "", nil, err
		}
		if fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh exec <主机ID> [--stateful] [--async] [--request-approval --reason \"...\"] [--confirmed] -- <远程命令>")
		}
		hostID := fs.Arg(0)
		remoteCmd := strings.TrimSpace(*cmdFlag)
		if remoteCmd == "" {
			if len(cmdParts) > 0 {
				remoteCmd = strings.Join(cmdParts, " ")
			} else if fs.NArg() > 1 {
				remoteCmd = strings.Join(fs.Args()[1:], " ")
			}
		}
		return "ssh.exec", map[string]any{
			"host":             hostID,
			"command":          remoteCmd,
			"async":            *asyncMode,
			"stateful":         *stateful,
			"request_approval": *reqApproval,
			"reason":           *reason,
			"confirm":          safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "unit":
		fs := newFlagSet("ssh unit")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 4 {
			return "", nil, safety.NewInvalidError("用法: berth ssh unit <主机ID> <systemd|docker> <start|stop|restart|reload> <单元或容器名> --confirmed")
		}
		return "ssh.ops.control", map[string]any{
			"id":      fs.Arg(0),
			"kind":    fs.Arg(1),
			"action":  fs.Arg(2),
			"target":  fs.Arg(3),
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "recipe":
		if len(rest) == 0 || rest[0] == "list" {
			return "ssh.recipes.list", nil, nil
		}
		subAct := rest[0]
		if subAct != "run" && subAct != "rollback" {
			return "", nil, safety.NewInvalidError("用法: berth ssh recipe <list|run|rollback> ...")
		}
		fs := newFlagSet("ssh recipe " + subAct)
		var paramFlags multiStringFlag
		fs.Var(&paramFlags, "param", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest[1:]); err != nil || fs.NArg() < 2 {
			return "", nil, safety.NewInvalidError("用法: berth ssh recipe " + subAct + " <主机ID> <配方ID> [--param key=val]... --confirmed")
		}
		kv, pErr := parseKeyValueParams(paramFlags)
		if pErr != nil {
			return "", nil, pErr
		}
		rpcName := "ssh.recipe.run"
		if subAct == "rollback" {
			rpcName = "ssh.recipe.rollback"
		}
		return rpcName, map[string]any{
			"host_id":   fs.Arg(0),
			"recipe_id": fs.Arg(1),
			"params":    kv,
			"confirm":   safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "ls":
		if len(rest) < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh ls <主机ID> [远端目录]")
		}
		rPath := "."
		if len(rest) >= 2 {
			rPath = rest[1]
		}
		return "ssh.sftp.ls", map[string]any{"id": rest[0], "path": rPath}, nil

	case "cat":
		fs := newFlagSet("ssh cat")
		maxBytes := fs.Int64("max-bytes", 512*1024, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 2 {
			return "", nil, safety.NewInvalidError("用法: berth ssh cat <主机ID> <远端文件路径> [--max-bytes 524288]")
		}
		return "ssh.sftp.read", map[string]any{
			"id":        fs.Arg(0),
			"path":      fs.Arg(1),
			"max_bytes": *maxBytes,
		}, nil

	case "write":
		fs := newFlagSet("ssh write")
		fromFile := fs.String("file", "", "")
		content := fs.String("content", "", "")
		noBackup := fs.Bool("no-backup", false, "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 2 {
			return "", nil, safety.NewInvalidError("用法: berth ssh write <主机ID> <远端文件路径> (--file <本地文件> | --content <文本>) [--no-backup] --confirmed")
		}
		body := *content
		if strings.TrimSpace(*fromFile) != "" {
			rawBytes, rErr := os.ReadFile(*fromFile)
			if rErr != nil {
				return "", nil, safety.NewInvalidError("读取本地文件失败: " + rErr.Error())
			}
			body = string(rawBytes)
		}
		return "ssh.sftp.write", map[string]any{
			"id":      fs.Arg(0),
			"path":    fs.Arg(1),
			"content": body,
			"backup":  !*noBackup,
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "cp":
		fs := newFlagSet("ssh cp")
		noBackup := fs.Bool("no-backup", false, "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 2 {
			return "", nil, safety.NewInvalidError("用法: berth ssh cp (<本地文件> <主机ID>:<远端路径> | <主机ID>:<远端路径> <本地路径>) [--no-backup] --confirmed")
		}
		srcH, srcP, srcRem := parseRemoteCopyEndpoint(fs.Arg(0))
		dstH, dstP, dstRem := parseRemoteCopyEndpoint(fs.Arg(1))
		if srcRem == dstRem {
			return "", nil, safety.NewInvalidError("ssh cp 必须一端为本地路径、另一端为 <主机ID>:<远端路径>")
		}
		if dstRem {
			return "ssh.sftp.upload", map[string]any{
				"id":          dstH,
				"local_path":  srcP,
				"remote_path": dstP,
				"backup":      !*noBackup,
				"confirm":     safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		}
		return "ssh.sftp.download", map[string]any{
			"id":          srcH,
			"remote_path": srcP,
			"local_path":  dstP,
			"confirm":     safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "mkdir":
		fs := newFlagSet("ssh mkdir")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 2 {
			return "", nil, safety.NewInvalidError("用法: berth ssh mkdir <主机ID> <远端目录路径> --confirmed")
		}
		return "ssh.sftp.mkdir", map[string]any{
			"id":      fs.Arg(0),
			"path":    fs.Arg(1),
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "mv", "rename":
		fs := newFlagSet("ssh mv")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 3 {
			return "", nil, safety.NewInvalidError("用法: berth ssh mv <主机ID> <原路径> <新路径> --confirmed")
		}
		return "ssh.sftp.rename", map[string]any{
			"id":       fs.Arg(0),
			"old_path": fs.Arg(1),
			"new_path": fs.Arg(2),
			"confirm":  safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "chmod":
		fs := newFlagSet("ssh chmod")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 3 {
			return "", nil, safety.NewInvalidError("用法: berth ssh chmod <主机ID> <八进制权限如755> <远端路径> --confirmed")
		}
		return "ssh.sftp.chmod", map[string]any{
			"id":      fs.Arg(0),
			"mode":    fs.Arg(1),
			"path":    fs.Arg(2),
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "push-run":
		fs := newFlagSet("ssh push-run")
		remoteDest := fs.String("dest", "", "")
		postCmd := fs.String("cmd", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 2 {
			return "", nil, safety.NewInvalidError("用法: berth ssh push-run <主机ID> <本地脚本或离线包> [--dest /tmp/pkg] [--cmd \"...\"] --confirmed")
		}
		return "ssh.push_run", map[string]any{
			"id":           fs.Arg(0),
			"local_path":   fs.Arg(1),
			"remote_dest":  *remoteDest,
			"post_command": *postCmd,
			"confirm":      safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "harden":
		fs := newFlagSet("ssh harden")
		suggestOnly := fs.Bool("suggest-port", false, "")
		disablePw := fs.Bool("disable-password", true, "")
		newPort := fs.Int("port", 0, "")
		finalize := fs.Bool("finalize", false, "")
		revert := fs.Bool("revert", false, "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh harden <主机ID> [--suggest-port | [--disable-password=true] [--port 高位端口] | --finalize | --revert] --confirmed")
		}
		hostID := fs.Arg(0)
		if *suggestOnly {
			return "ssh.harden.suggest_port", map[string]any{"id": hostID}, nil
		}
		if *revert {
			return "ssh.harden.revert", map[string]any{
				"host_id": hostID,
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		}
		if *finalize {
			return "ssh.harden.finalize", map[string]any{
				"host_id":          hostID,
				"new_port":         *newPort,
				"disable_password": *disablePw,
				"confirm":          safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		}
		return "ssh.harden.apply", map[string]any{
			"host_id":          hostID,
			"disable_password": *disablePw,
			"new_port":         *newPort,
			"confirm":          safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "tunnel":
		if len(rest) == 0 || rest[0] == "list" {
			return "ssh.tunnel.list", nil, nil
		}
		switch rest[0] {
		case "start":
			fs := newFlagSet("ssh tunnel start")
			localPort := fs.Int("local-port", 0, "")
			remoteHost := fs.String("remote-host", "127.0.0.1", "")
			remotePort := fs.Int("remote-port", 0, "")
			label := fs.String("label", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, rest[1:]); err != nil || fs.NArg() < 1 || *remotePort <= 0 {
				return "", nil, safety.NewInvalidError("用法: berth ssh tunnel start <主机ID> --remote-port <远端端口> [--local-port <本地回环端口>] [--remote-host 127.0.0.1] [--label 标签] --confirmed")
			}
			return "ssh.tunnel.start", map[string]any{
				"host_id":     fs.Arg(0),
				"local_port":  *localPort,
				"remote_host": *remoteHost,
				"remote_port": *remotePort,
				"label":       *label,
				"confirm":     safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "stop":
			if len(rest) < 2 {
				return "", nil, safety.NewInvalidError("用法: berth ssh tunnel stop <隧道ID>")
			}
			return "ssh.tunnel.stop", map[string]any{"id": rest[1]}, nil
		default:
			return "", nil, safety.NewInvalidError("用法: berth ssh tunnel <list|start|stop> ...")
		}

	case "keys":
		return "ssh.keys.list", nil, nil

	case "known-hosts":
		if len(rest) == 0 || rest[0] == "list" {
			return "ssh.known_hosts.list", nil, nil
		}
		if rest[0] == "rm" || rest[0] == "remove" {
			fs := newFlagSet("ssh known-hosts rm")
			lineNum := fs.Int("line", 0, "")
			fp := fs.String("fingerprint", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, rest[1:]); err != nil || *lineNum <= 0 {
				return "", nil, safety.NewInvalidError("用法: berth ssh known-hosts rm --line <行号> [--fingerprint <指纹>] --confirmed")
			}
			return "ssh.known_hosts.remove", map[string]any{
				"line_number": *lineNum,
				"fingerprint": *fp,
				"confirm":     safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		}
		return "", nil, safety.NewInvalidError("用法: berth ssh known-hosts <list|rm>")

	case "session":
		if len(rest) == 0 {
			return "ssh.pool_stats", nil, nil
		}
		switch rest[0] {
		case "grant":
			fs := newFlagSet("ssh session grant")
			host := fs.String("host", "", "")
			minutes := fs.Int("minutes", 30, "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, rest[1:]); err != nil {
				return "", nil, err
			}
			scope := "session"
			if strings.TrimSpace(*host) != "" {
				scope = "host:" + strings.TrimSpace(*host)
			}
			return "ssh.session.grant", map[string]any{
				"minutes": *minutes,
				"scope":   scope,
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "revoke":
			fs := newFlagSet("ssh session revoke")
			host := fs.String("host", "", "")
			_ = parsePermissive(fs, rest[1:])
			scope := ""
			if strings.TrimSpace(*host) != "" {
				scope = "host:" + strings.TrimSpace(*host)
			}
			return "ssh.session.revoke", map[string]any{"scope": scope}, nil
		default:
			return "", nil, safety.NewInvalidError("用法: berth ssh session <grant|revoke> [--host <主机ID>] [--minutes 30] [--confirmed]")
		}

	case "group-rename":
		fs := newFlagSet("ssh group-rename")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 2 {
			return "", nil, safety.NewInvalidError("用法: berth ssh group-rename <原分组名> <新分组名> --confirmed")
		}
		return "ssh.group.rename", map[string]any{
			"old_group": fs.Arg(0),
			"new_group": fs.Arg(1),
			"confirm":   safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "terminals":
		return "ssh.terminals.list", nil, nil

	case "panel":
		fs := newFlagSet("ssh panel")
		action := fs.String("action", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh panel <主机ID> [--action tunnel_open|inspect_entry|stop_panel_only|start_panel --confirmed]")
		}
		if strings.TrimSpace(*action) == "" {
			return "ssh.panel.inspect", map[string]any{"id": fs.Arg(0)}, nil
		}
		return "ssh.panel.control", map[string]any{
			"id":      fs.Arg(0),
			"action":  *action,
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "assets":
		if len(rest) < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh assets <主机ID>")
		}
		return "ssh.assets.get", map[string]any{"id": rest[0]}, nil

	case "stacks":
		if len(rest) < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh stacks <主机ID> [up|stop|restart|pull_up|down <目录> --confirmed]")
		}
		if len(rest) == 1 {
			return "ssh.stacks.list", map[string]any{"id": rest[0]}, nil
		}
		fs := newFlagSet("ssh stacks")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest[2:]); err != nil || fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh stacks <主机ID> <up|stop|restart|pull_up|down> <栈目录> --confirmed")
		}
		return "ssh.stacks.control", map[string]any{
			"id":        rest[0],
			"action":    rest[1],
			"stack_dir": fs.Arg(0),
			"confirm":   safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "sites":
		if len(rest) < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh sites <主机ID> [create-proxy --domain <域名> --upstream <上游> [--install-caddy] --confirmed]")
		}
		if len(rest) == 1 {
			return "ssh.sites.list", map[string]any{"id": rest[0]}, nil
		}
		if rest[1] == "create-proxy" {
			fs := newFlagSet("ssh sites create-proxy")
			domain := fs.String("domain", "", "")
			upstream := fs.String("upstream", "", "")
			engine := fs.String("engine", "auto", "")
			installCaddy := fs.Bool("install-caddy", false, "")
			ws := fs.Bool("ws", true, "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, rest[2:]); err != nil || *domain == "" || *upstream == "" {
				return "", nil, safety.NewInvalidError("用法: berth ssh sites <主机ID> create-proxy --domain <域名> --upstream <127.0.0.1:端口> [--install-caddy] --confirmed")
			}
			return "ssh.sites.create_proxy", map[string]any{
				"id": rest[0],
				"spec": sshbroker.ReverseProxySiteSpec{
					Domain:           *domain,
					Upstream:         *upstream,
					Engine:           *engine,
					AutoInstallCaddy: *installCaddy,
					EnableWebSocket:  *ws,
				},
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		}
		return "", nil, safety.NewInvalidError("未知 sites 子操作: " + rest[1])

	case "procs":
		fs := newFlagSet("ssh procs")
		sortBy := fs.String("sort", "cpu", "")
		limit := fs.Int("limit", 40, "")
		killPID := fs.Int("kill", 0, "")
		sig := fs.String("signal", "TERM", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh procs <主机ID> [--sort cpu|mem] [--kill <PID> --signal TERM|KILL --confirmed]")
		}
		if *killPID > 0 {
			return "ssh.procs.kill", map[string]any{
				"id":      fs.Arg(0),
				"pid":     *killPID,
				"signal":  *sig,
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		}
		return "ssh.procs.list", map[string]any{"id": fs.Arg(0), "sort_by": *sortBy, "limit": *limit}, nil

	case "firewall":
		fs := newFlagSet("ssh firewall")
		allowPort := fs.String("allow", "", "")
		denyPort := fs.String("deny", "", "")
		delNum := fs.Int("delete-num", 0, "")
		proto := fs.String("proto", "tcp", "")
		fromIP := fs.String("from", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh firewall <主机ID> [--allow 443 | --deny 8080 | --delete-num 3] [--proto tcp|udp] --confirmed")
		}
		hostID := fs.Arg(0)
		if *allowPort != "" {
			return "ssh.firewall.apply", map[string]any{"id": hostID, "op": "allow", "port_spec": *allowPort, "proto": *proto, "source_ip": *fromIP, "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		}
		if *denyPort != "" {
			return "ssh.firewall.apply", map[string]any{"id": hostID, "op": "deny", "port_spec": *denyPort, "proto": *proto, "source_ip": *fromIP, "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		}
		if *delNum > 0 {
			return "ssh.firewall.apply", map[string]any{"id": hostID, "op": "delete", "rule_num": *delNum, "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		}
		return "ssh.firewall.inspect", map[string]any{"id": hostID}, nil

	case "cron":
		fs := newFlagSet("ssh cron")
		op := fs.String("op", "", "")
		idx := fs.Int("index", 0, "")
		sched := fs.String("schedule", "", "")
		cmd := fs.String("cmd", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh cron <主机ID> [--op add|toggle|delete --index N --schedule \"0 3 * * *\" --cmd \"...\" --confirmed]")
		}
		if *op == "" {
			return "ssh.cron.list", map[string]any{"id": fs.Arg(0)}, nil
		}
		return "ssh.cron.mutate", map[string]any{
			"id":       fs.Arg(0),
			"op":       *op,
			"index":    *idx,
			"schedule": *sched,
			"command":  *cmd,
			"confirm":  safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "tuning":
		fs := newFlagSet("ssh tuning")
		action := fs.String("action", "", "")
		val := fs.String("value", "", "")
		confirmed := fs.Bool("confirmed", false, "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 1 || *action == "" {
			return "", nil, safety.NewInvalidError("用法: berth ssh tuning <主机ID> --action enable_bbr|configure_swap|set_timezone|set_hostname|clean_system|reboot [--value 值] --confirmed")
		}
		return "ssh.system.tune", map[string]any{
			"id":      fs.Arg(0),
			"action":  *action,
			"value":   *val,
			"confirm": safety.ConfirmToken{Confirmed: *confirmed},
		}, nil

	case "search":
		fs := newFlagSet("ssh search")
		rootDir := fs.String("dir", "/", "")
		if err := parsePermissive(fs, rest); err != nil || fs.NArg() < 2 {
			return "", nil, safety.NewInvalidError("用法: berth ssh search <主机ID> <关键词> [--dir /etc]")
		}
		return "ssh.sftp.search", map[string]any{"id": fs.Arg(0), "root_dir": *rootDir, "keyword": fs.Arg(1)}, nil

	case "backup":
		if len(rest) == 0 || rest[0] == "list" {
			return "ssh.backup.list", nil, nil
		}
		switch rest[0] {
		case "snapshots":
			if len(rest) < 2 {
				return "", nil, safety.NewInvalidError("用法: berth ssh backup snapshots <策略ID>")
			}
			return "ssh.backup.snapshots", map[string]any{"policy_id": rest[1]}, nil
		case "run":
			fs := newFlagSet("ssh backup run")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, rest[1:]); err != nil || fs.NArg() < 1 {
				return "", nil, safety.NewInvalidError("用法: berth ssh backup run <策略ID> --confirmed")
			}
			return "ssh.backup.run", map[string]any{"policy_id": fs.Arg(0), "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		case "restore":
			fs := newFlagSet("ssh backup restore")
			toHost := fs.String("to-host", "", "")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, rest[1:]); err != nil || fs.NArg() < 2 {
				return "", nil, safety.NewInvalidError("用法: berth ssh backup restore <策略ID> <快照ID> [--to-host 容灾主机ID] --confirmed")
			}
			return "ssh.backup.restore", map[string]any{
				"policy_id":      fs.Arg(0),
				"snapshot_id":    fs.Arg(1),
				"target_host_id": *toHost,
				"confirm":        safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		case "rm", "delete":
			fs := newFlagSet("ssh backup rm")
			confirmed := fs.Bool("confirmed", false, "")
			if err := parsePermissive(fs, rest[1:]); err != nil || fs.NArg() < 1 {
				return "", nil, safety.NewInvalidError("用法: berth ssh backup rm <策略ID> --confirmed")
			}
			return "ssh.backup.delete", map[string]any{"id": fs.Arg(0), "confirm": safety.ConfirmToken{Confirmed: *confirmed}}, nil
		default:
			return "", nil, safety.NewInvalidError("用法: berth ssh backup <list|snapshots|run|restore|rm> ...")
		}

	case "migrate":
		if len(rest) < 1 {
			return "", nil, safety.NewInvalidError("用法: berth ssh migrate <inspect <源主机ID> | run --from <源主机> --to <目标主机> [--mode full|site|stack] [--rewrite-caddy] --confirmed>")
		}
		if rest[0] == "inspect" && len(rest) >= 2 {
			return "ssh.migrate.inspect", map[string]any{"source_host_id": rest[1]}, nil
		}
		if rest[0] == "run" {
			fs := newFlagSet("ssh migrate run")
			src := fs.String("from", "", "")
			dst := fs.String("to", "", "")
			mode := fs.String("mode", "full", "")
			rewriteCaddy := fs.Bool("rewrite-caddy", false, "")
			dumpDB := fs.Bool("dump-db", true, "")
			smoke := fs.Bool("smoke", true, "")
			confirmed := fs.Bool("confirmed", false, "")
			var stacks, sites multiStringFlag
			fs.Var(&stacks, "stack", "")
			fs.Var(&sites, "site", "")
			if err := parsePermissive(fs, rest[1:]); err != nil || *src == "" || *dst == "" {
				return "", nil, safety.NewInvalidError("用法: berth ssh migrate run --from <源主机ID> --to <目标主机ID> [--mode full|site|stack] [--site domain] [--stack /dir] [--rewrite-caddy] --confirmed")
			}
			gwMode := "preserve"
			if *rewriteCaddy {
				gwMode = "caddy"
			}
			return "ssh.migrate.run", map[string]any{
				"spec": sshbroker.MigrationSpec{
					SourceHostID:   *src,
					TargetHostID:   *dst,
					Mode:           *mode,
					TransferMode:   "berth_relay",
					StackDirs:      stacks,
					SiteDomains:    sites,
					IncludeDBDumps: *dumpDB,
					RewriteGateway: gwMode,
					StartOnTarget:  true,
					VerifySmoke:    *smoke,
				},
				"confirm": safety.ConfirmToken{Confirmed: *confirmed},
			}, nil
		}
		return "", nil, safety.NewInvalidError("未知 migrate 子命令")

	default:
		return "", nil, safety.NewInvalidError("未知 ssh 子命令（可选 list、inspect、probe、ops、discover、import、save、group-rename、terminals、panel、assets、stacks、sites、procs、firewall、cron、tuning、search、backup、migrate、note、rm、unlink、test、trust、deploy-key、exec、unit、recipe、ls、cat、write、cp、mkdir、mv、chmod、push-run、harden、tunnel、keys、known-hosts、pool、session）")
	}
}
