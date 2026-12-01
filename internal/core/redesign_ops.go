package core

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"berth/internal/actionrun"
	"berth/internal/config"
	"berth/internal/placement"
	"berth/internal/projects"
	"berth/internal/safety"
	"berth/internal/sshbroker"
	bsync "berth/internal/sync"
	"berth/internal/telemetry"
)

type OpenersOverview struct {
	Openers    []config.OpenerView      `json:"openers"`
	Preference config.OpenersPreference `json:"preference"`
}

type DeleteProjectOptions struct {
	ProjectID    string              `json:"project_id"`
	MirrorBackup bool                `json:"mirror_backup"`
	TrashLocal   bool                `json:"trash_local"`
	DeleteRemote bool                `json:"delete_remote"`
	ConfirmRepo  string              `json:"confirm_repo,omitempty"`
	Confirm      safety.ConfirmToken `json:"confirm"`
}

func (e *Engine) StartDeepVolumeScan(ctx context.Context, mount string) (actionrun.Run, error) {
	label := strings.TrimSpace(mount)
	if label == "" {
		label = "全部卷"
	}
	return e.Actions.StartJob(ctx, actionrun.JobSpec{
		Category: "backup",
		ActionID: "deep_scan",
		Title:    "深入扫描 " + label,
		Steps:    []string{"收集归类根目录", "读取文件实际分配字节与硬链接去重", "更新卷容量快照"},
	}, func(jobCtx context.Context, ctl *actionrun.JobController) (any, string, bool, error) {
		ctl.Step(0, "running", 15)
		ctl.Log("stdout", "正在收集缓存、构建产物、工具链与个人目录根路径…")
		view, err := e.computeStorageWithMode(jobCtx, true, true, mount)
		if err != nil {
			return nil, "", false, err
		}
		if err := jobCtx.Err(); err != nil {
			return nil, "", false, err
		}
		ctl.Step(1, "succeeded", 80)
		ctl.Step(2, "running", 90)
		e.Sampler.mu.Lock()
		e.Sampler.storageSnap = &view
		e.Sampler.storageAt = time.Now()
		e.Sampler.mu.Unlock()
		e.Sampler.schedulePersistViewCache()
		e.Sampler.notifyInvalidated("storage")
		ctl.Log("stdout", fmt.Sprintf("深入扫描完成，共统计 %d 条归类占用记录", len(view.VolumeUsage)))
		return view.VolumeUsage, "", false, nil
	})
}

func (e *Engine) computeStorageWithMode(ctx context.Context, deep bool, _ bool, filterMount string) (StorageWorkspaceView, error) {
	base, err := e.Sampler.GetStorage(ctx, true, false)
	if err != nil {
		return StorageWorkspaceView{}, err
	}
	var roots []placement.UsageRoot
	for _, c := range base.ToolCaches {
		if c.Available && c.CacheDir != "" {
			roots = append(roots, placement.UsageRoot{Path: c.CacheDir, Category: "cache"})
		}
	}
	for _, g := range base.Artifacts {
		for _, it := range g.Entries {
			roots = append(roots, placement.UsageRoot{Path: it.Path, Category: "artifact"})
		}
	}
	for _, tc := range base.Toolchains {
		if tc.Installed && tc.ActivePath != "" {
			if dir := inferManagedToolchainDir(tc.ActivePath); dir != "" {
				roots = append(roots, placement.UsageRoot{Path: dir, Category: "toolchain"})
			}
		}
	}
	snapshot, _ := e.Config.Snapshot()
	if snapshot != nil {
		for _, rule := range projects.AttributionRules(snapshot, "") {
			if rule.Kind == "process" {
				continue
			}
			category := "project-data"
			if rule.Kind == "tool" {
				category = "tool-data"
			}
			roots = append(roots, placement.UsageRoot{Path: rule.Path, Category: category})
		}
	}
	home, _ := os.UserHomeDir()
	roots = append(roots, localStorageRoots(home)...)
	if filterMount != "" && filterMount != "全部卷" {
		norm := strings.ToUpper(strings.TrimRight(filterMount, `\/`))
		filtered := roots[:0]
		for _, r := range roots {
			vol := strings.ToUpper(strings.TrimRight(filepath.VolumeName(r.Path), `\/`))
			if vol == "" || vol == norm {
				filtered = append(filtered, r)
			}
		}
		roots = filtered
	}
	var usage []placement.VolumeUsage
	if deep {
		usage = placement.MeasureVolumeUsageDeep(ctx, roots)
	} else {
		usage = placement.MeasureVolumeUsage(ctx, roots)
	}
	usage = append(usage, detectDockerDiskUsage(base.Placement.Disks)...)
	usage = append(usage, measureSpecialSystemFiles(base.Placement.Disks)...)
	if filterMount == "" || filterMount == "全部卷" {
		base.VolumeUsage = usage
	} else {
		mountKey := func(mount string) string {
			if runtime.GOOS == "windows" {
				return strings.ToUpper(strings.TrimRight(mount, "/\\"))
			}
			return filepath.Clean(mount)
		}
		key := mountKey(filterMount)
		merged := make([]placement.VolumeUsage, 0, len(base.VolumeUsage)+len(usage))
		for _, row := range base.VolumeUsage {
			if mountKey(row.Mount) != key {
				merged = append(merged, row)
			}
		}
		for _, row := range usage {
			if mountKey(row.Mount) == key {
				merged = append(merged, row)
			}
		}
		base.VolumeUsage = merged
	}
	aggregateUsageToCategoryCache(e.DataDir, base.Placement.Disks, base.VolumeUsage, deep)
	base.RelocationBackups = e.Placement.ListRelocationBackups()
	base.ScannedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return base, nil
}

func (e *Engine) LaunchOpener(openerID, projectID, targetPath string, line int, hostID, rawURL string) error {
	views, pref := e.Config.OpenersOverview()
	chosen := strings.TrimSpace(openerID)
	if chosen == "" && projectID != "" {
		if ov, ok := pref.ProjectOverrides[projectID]; ok && ov["editor"] != "" {
			chosen = ov["editor"]
		}
	}
	if chosen == "" {
		chosen = pref.Defaults["editor"]
	}
	var spec *config.OpenerView
	for i := range views {
		if views[i].ID == chosen {
			spec = &views[i]
			break
		}
	}
	if spec == nil {
		for i := range views {
			if views[i].Ready {
				spec = &views[i]
				break
			}
		}
	}
	if spec == nil {
		return safety.NewInvalidError("未找到可用的打开方式: " + chosen)
	}
	if spec.Kind == "browser" || spec.ID == "system" {
		u := strings.TrimSpace(rawURL)
		if u == "" {
			u = strings.TrimSpace(targetPath)
		}
		parsed, pErr := url.Parse(u)
		if pErr != nil || parsed == nil || strings.ContainsAny(u, "\r\n\x00") {
			return safety.NewInvalidError("浏览器仅允许打开有效的本机回环或 https 地址")
		}
		host := strings.ToLower(parsed.Hostname())
		isLoopback := host == "127.0.0.1" || host == "localhost" || host == "::1"
		if !((parsed.Scheme == "http" && isLoopback) || (parsed.Scheme == "https" && host != "")) {
			return safety.NewInvalidError("浏览器仅允许打开本机回环或 https 地址")
		}
		var cmd *exec.Cmd
		switch runtime.GOOS {
		case "windows":
			cmd = exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", u)
		case "darwin":
			cmd = exec.Command("open", u)
		default:
			cmd = exec.Command("xdg-open", u)
		}
		return cmd.Start()
	}
	if spec.DetectedBin == "" || spec.DetectedBin == "builtin" {
		return nil
	}
	target := targetPath
	if line > 0 && target != "" {
		target = fmt.Sprintf("%s:%d", target, line)
	}
	var args []string
	for _, tpl := range spec.ArgsTemplate {
		r := strings.NewReplacer(
			"{target}", target,
			"{dir}", targetPath,
			"{file}", targetPath,
			"{line}", fmt.Sprintf("%d", max(1, line)),
			"{host}", hostID,
			"{url}", rawURL,
		).Replace(tpl)
		if r != "" {
			args = append(args, r)
		}
	}
	if len(args) == 0 && target != "" {
		args = []string{target}
	}
	cmd := exec.Command(spec.DetectedBin, args...)
	return cmd.Start()
}

func substituteRecipeParams(cmdTpl string, matched *config.RemoteRecipeSpec, params map[string]string) (string, error) {
	cmdStr := cmdTpl
	if matched != nil && len(matched.Parameters) > 0 {
		for k := range params {
			if _, ok := matched.Parameters[k]; !ok {
				return "", safety.NewInvalidError("运维配方不支持未知参数: " + k)
			}
		}
		for name, spec := range matched.Parameters {
			val := strings.TrimSpace(params[name])
			if val == "" {
				val = spec.Default
			}
			if val == "" {
				return "", safety.NewInvalidError("缺少运维配方参数: " + name)
			}
			if len(spec.Choices) > 0 {
				allowed := false
				for _, c := range spec.Choices {
					if c == val {
						allowed = true
						break
					}
				}
				if !allowed {
					return "", safety.NewInvalidError(fmt.Sprintf("配方参数 %s 的值 %q 不在允许列表内", name, val))
				}
			}
			quoted := shellSingleQuote(val)
			cmdStr = strings.ReplaceAll(cmdStr, "{{"+name+"}}", quoted)
			cmdStr = strings.ReplaceAll(cmdStr, "{"+name+"}", quoted)
		}
	} else {
		for k, v := range params {
			quoted := shellSingleQuote(v)
			cmdStr = strings.ReplaceAll(cmdStr, "{{"+k+"}}", quoted)
			cmdStr = strings.ReplaceAll(cmdStr, "{"+k+"}", quoted)
		}
	}
	return cmdStr, nil
}

func (e *Engine) RunRemoteRecipe(ctx context.Context, hostID, recipeID, customCommand string, params map[string]string, tok safety.ConfirmToken) (actionrun.Run, error) {
	h, err := e.SSH.FindHost(hostID)
	if err != nil {
		return actionrun.Run{}, err
	}
	needConfirm := recipeID != "" || h.RequireConfirm || h.EnvTag == "prod"
	if needConfirm && !e.SSH.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "执行远程主机命令或运维配方"); err != nil {
			return actionrun.Run{}, err
		}
	}
	snap, _ := e.Config.Snapshot()
	title := "远程执行"
	cmdStr := strings.TrimSpace(customCommand)
	var backups []string
	hasRollback := false
	if recipeID != "" && snap != nil {
		var matched *config.RemoteRecipeSpec
		for i := range snap.RemoteRecipes {
			if snap.RemoteRecipes[i].ID == recipeID {
				matched = &snap.RemoteRecipes[i]
				break
			}
		}
		if matched == nil {
			return actionrun.Run{}, safety.NewInvalidError("未找到运维配方: " + recipeID)
		}
		title = matched.Title
		backups = matched.BackupPaths
		hasRollback = strings.TrimSpace(matched.RollbackCommand) != "" || len(backups) > 0
		expanded, pErr := substituteRecipeParams(matched.Command, matched, params)
		if pErr != nil {
			return actionrun.Run{}, pErr
		}
		cmdStr = expanded
	}
	if cmdStr == "" {
		return actionrun.Run{}, safety.NewInvalidError("远程执行命令不能为空")
	}
	confirmedTok := safety.ConfirmToken{Confirmed: true}
	return e.Actions.StartJob(ctx, actionrun.JobSpec{
		Category: "remote",
		ActionID: "ssh_recipe",
		Title:    h.Name + " · " + title,
		Steps:    []string{"复用常驻 SSH 连接", "备份将修改的远端配置 (.berth-bak)", "执行命令并收集输出"},
	}, func(jobCtx context.Context, ctl *actionrun.JobController) (any, string, bool, error) {
		ctl.Step(0, "running", 15)
		if len(backups) > 0 {
			ctl.Step(1, "running", 35)
			for _, bp := range backups {
				qbp := shellSingleQuote(bp)
				qbak := shellSingleQuote(bp + ".berth-bak")
				bakCmd := fmt.Sprintf("if [ -f %s ]; then cp -p %s %s 2>/dev/null || sudo cp -p %s %s; fi", qbp, qbp, qbak, qbp, qbak)
				bRes, bErr := e.SSH.Exec(jobCtx, h.ID, bakCmd, confirmedTok)
				if bErr != nil || bRes.ExitCode != 0 {
					ctl.Step(1, "failed", -1)
					if bErr != nil {
						return bRes, "", false, fmt.Errorf("远端配置备份失败 (%s): %w", bp, bErr)
					}
					return bRes, "", false, fmt.Errorf("远端配置备份失败 (%s, 退出码 %d): %s", bp, bRes.ExitCode, strings.TrimSpace(bRes.Output))
				}
				ctl.Log("stdout", "已检查并备份远端文件 "+bp+" -> "+bp+".berth-bak")
			}
			ctl.Step(1, "succeeded", 45)
		} else {
			ctl.Step(1, "skipped", 40)
		}
		ctl.Step(2, "running", 65)
		ctl.Log("stdout", "$ "+cmdStr)
		res, err := e.SSH.Exec(jobCtx, h.ID, cmdStr, confirmedTok)
		if res.Output != "" {
			for _, line := range strings.Split(strings.TrimRight(res.Output, "\n"), "\n") {
				ctl.Log("stdout", line)
			}
		}
		if err != nil {
			ctl.Step(2, "failed", -1)
			return res, "", false, err
		}
		if res.ExitCode != 0 {
			ctl.Step(2, "failed", -1)
			return res, "", false, fmt.Errorf("远端命令退出码 %d", res.ExitCode)
		}
		ctl.Step(2, "succeeded", 100)
		return res, "", hasRollback, nil
	})
}

func (e *Engine) RollbackRemoteRecipe(ctx context.Context, hostID, recipeID string, params map[string]string, tok safety.ConfirmToken) (actionrun.Run, error) {
	h, err := e.SSH.FindHost(hostID)
	if err != nil {
		return actionrun.Run{}, err
	}
	if !e.SSH.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "回滚远程主机运维配方"); err != nil {
			return actionrun.Run{}, err
		}
	}
	snap, _ := e.Config.Snapshot()
	if snap == nil {
		return actionrun.Run{}, safety.NewInvalidError("未加载配置快照")
	}
	var matched *config.RemoteRecipeSpec
	for i := range snap.RemoteRecipes {
		if snap.RemoteRecipes[i].ID == recipeID {
			matched = &snap.RemoteRecipes[i]
			break
		}
	}
	if matched == nil {
		return actionrun.Run{}, safety.NewInvalidError("未找到运维配方: " + recipeID)
	}
	rbCmd := strings.TrimSpace(matched.RollbackCommand)
	if rbCmd != "" {
		expanded, pErr := substituteRecipeParams(rbCmd, matched, params)
		if pErr != nil {
			return actionrun.Run{}, pErr
		}
		rbCmd = expanded
	} else if len(matched.BackupPaths) > 0 {
		var parts []string
		for _, bp := range matched.BackupPaths {
			qbp := shellSingleQuote(bp)
			qbak := shellSingleQuote(bp + ".berth-bak")
			parts = append(parts, fmt.Sprintf("if [ -f %s ]; then cp -p %s %s 2>/dev/null || sudo cp -p %s %s; fi", qbak, qbak, qbp, qbak, qbp))
		}
		rbCmd = strings.Join(parts, " && ")
	}
	if rbCmd == "" {
		return actionrun.Run{}, safety.NewInvalidError("该运维配方未声明回滚命令或备份路径")
	}
	confirmedTok := safety.ConfirmToken{Confirmed: true}
	return e.Actions.StartJob(ctx, actionrun.JobSpec{
		Category: "remote",
		ActionID: "ssh_recipe_rollback",
		Title:    h.Name + " · 回滚 " + matched.Title,
		Steps:    []string{"复用常驻 SSH 连接", "执行回滚恢复命令"},
	}, func(jobCtx context.Context, ctl *actionrun.JobController) (any, string, bool, error) {
		ctl.Step(0, "succeeded", 25)
		ctl.Step(1, "running", 60)
		ctl.Log("stdout", "$ "+rbCmd)
		res, execErr := e.SSH.Exec(jobCtx, h.ID, rbCmd, confirmedTok)
		if res.Output != "" {
			for _, line := range strings.Split(strings.TrimRight(res.Output, "\n"), "\n") {
				ctl.Log("stdout", line)
			}
		}
		if execErr != nil {
			ctl.Step(1, "failed", -1)
			return res, "", false, execErr
		}
		if res.ExitCode != 0 {
			ctl.Step(1, "failed", -1)
			return res, "", false, fmt.Errorf("回滚命令退出码 %d", res.ExitCode)
		}
		ctl.Step(1, "succeeded", 100)
		return res, "", false, nil
	})
}

func (e *Engine) PushAndRunRemoteScript(ctx context.Context, hostID, localPath, remoteDest, postCommand string, tok safety.ConfirmToken) (actionrun.Run, error) {
	h, err := e.SSH.FindHost(hostID)
	if err != nil {
		return actionrun.Run{}, err
	}
	if !e.SSH.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "推送本机文件并在远程主机执行"); err != nil {
			return actionrun.Run{}, err
		}
	}
	cleanLocal := strings.TrimSpace(localPath)
	if cleanLocal == "" {
		return actionrun.Run{}, safety.NewInvalidError("请指定要推送的本机脚本或离线包路径")
	}
	dest := strings.TrimSpace(remoteDest)
	if dest == "" {
		dest = "/tmp/" + filepath.Base(cleanLocal)
	}
	confirmedTok := safety.ConfirmToken{Confirmed: true}
	return e.Actions.StartJob(ctx, actionrun.JobSpec{
		Category: "remote",
		ActionID: "ssh_push_run",
		Title:    h.Name + " · 推送并执行 " + filepath.Base(cleanLocal),
		Steps:    []string{"通过 SFTP 推送本机离线包/脚本", "在远端主机执行指定命令"},
	}, func(jobCtx context.Context, ctl *actionrun.JobController) (any, string, bool, error) {
		ctl.Step(0, "running", 25)
		upRes, uErr := e.SSH.UploadFile(jobCtx, h.ID, cleanLocal, dest, true, confirmedTok)
		if uErr != nil {
			ctl.Step(0, "failed", -1)
			return nil, "", false, uErr
		}
		ctl.Log("stdout", fmt.Sprintf("已推送 %s -> %s (%d 字节)", cleanLocal, upRes.RemotePath, upRes.Bytes))
		ctl.Step(0, "succeeded", 55)

		runCmd := strings.TrimSpace(postCommand)
		if runCmd == "" {
			qDest := shellSingleQuote(upRes.RemotePath)
			runCmd = fmt.Sprintf("chmod +x %s && %s", qDest, qDest)
		} else {
			runCmd = strings.ReplaceAll(runCmd, "{remote}", shellSingleQuote(upRes.RemotePath))
		}
		ctl.Step(1, "running", 75)
		ctl.Log("stdout", "$ "+runCmd)
		execRes, eErr := e.SSH.Exec(jobCtx, h.ID, runCmd, confirmedTok)
		if execRes.Output != "" {
			for _, line := range strings.Split(strings.TrimRight(execRes.Output, "\n"), "\n") {
				ctl.Log("stdout", line)
			}
		}
		if eErr != nil {
			ctl.Step(1, "failed", -1)
			return execRes, "", false, eErr
		}
		if execRes.ExitCode != 0 {
			ctl.Step(1, "failed", -1)
			return execRes, "", false, fmt.Errorf("远端命令退出码 %d", execRes.ExitCode)
		}
		ctl.Step(1, "succeeded", 100)
		return execRes, "", false, nil
	})
}

func (e *Engine) ExecSSHCommand(ctx context.Context, hostID, command string, asyncMode, stateful, requestApproval bool, reason string, tok safety.ConfirmToken) (any, error) {
	h, err := e.SSH.FindHost(hostID)
	if err != nil {
		return nil, err
	}
	trimmedCmd := strings.TrimSpace(command)
	if trimmedCmd == "" {
		return nil, safety.NewInvalidError("请提供要执行的远程命令")
	}
	if (h.RequireConfirm || h.EnvTag == "prod") && !e.SSH.HasActiveApprovalFor(h.ID) && !tok.Confirmed {
		if requestApproval && e.Actions != nil {
			req := e.Actions.EnqueueApproval(actionrun.ApprovalRequest{
				Who:       "Agent CLI",
				ProjectID: h.ProjectID,
				HostID:    h.ID,
				EnvTag:    h.EnvTag,
				Command:   trimmedCmd,
				Reason:    strings.TrimSpace(reason),
			})
			if e.Sampler != nil {
				e.Sampler.pushTrayLabel()
				e.Sampler.notifyMonitor()
				e.Sampler.Invalidate("activity")
			}
			return req, safety.NewBlockedError("ssh_approval_queued", fmt.Sprintf("受保护主机 %s 需人工批准，已加入待审批队列 (id=%s)；请让用户在 Berth 界面批准本会话后再执行", h.Name, req.ID))
		}
		return nil, safety.RequireConfirmed(tok, fmt.Sprintf("在受保护远程主机 %s (%s) 上执行命令", h.Name, h.Host))
	}
	confirmedTok := safety.ConfirmToken{Confirmed: true}
	if asyncMode {
		return e.RunRemoteRecipe(ctx, h.ID, "", trimmedCmd, nil, confirmedTok)
	}
	if stateful {
		sRes, sErr := e.SSH.ExecStateful(ctx, h.ID, trimmedCmd, confirmedTok)
		if sErr != nil {
			return nil, sErr
		}
		if sRes.ExitCode != 0 {
			return sRes, safety.NewPartialError(fmt.Sprintf("远端命令退出码 %d", sRes.ExitCode))
		}
		return sRes, nil
	}
	res, execErr := e.SSH.Exec(ctx, h.ID, trimmedCmd, confirmedTok)
	if execErr != nil {
		return nil, execErr
	}
	if res.ExitCode != 0 {
		return res, safety.NewPartialError(fmt.Sprintf("远端命令退出码 %d", res.ExitCode))
	}
	return res, nil
}

func (e *Engine) DeleteProjectLifecycle(ctx context.Context, opts DeleteProjectOptions) (actionrun.Run, error) {
	if err := safety.RequireConfirmed(opts.Confirm, "删除项目生命周期资源"); err != nil {
		return actionrun.Run{}, err
	}
	rp, err := e.Projects.EnsureRegistered(ctx, opts.ProjectID, "", opts.Confirm)
	if err != nil {
		return actionrun.Run{}, err
	}
	if opts.TrashLocal && rp.Project.LocalPath != "" {
		if err := safety.AssertGitSafeToDelete(ctx, rp.Project.LocalPath); err != nil {
			return actionrun.Run{}, err
		}
	}
	var stepTitles []string
	if opts.MirrorBackup {
		stepTitles = append(stepTitles, "镜像备份 git clone --mirror")
	}
	if opts.TrashLocal {
		stepTitles = append(stepTitles, "停止受管服务并将本地目录移入回收站")
	}
	if opts.DeleteRemote {
		stepTitles = append(stepTitles, "删除 GitHub 远端仓库（不可撤销）")
	}
	stepTitles = append(stepTitles, "记录预写式 Journal")

	return e.Actions.StartJob(ctx, actionrun.JobSpec{
		Category:  "backup",
		ActionID:  "project_delete",
		ProjectID: opts.ProjectID,
		Title:     "删除项目 " + rp.Project.Name,
		Steps:     stepTitles,
	}, func(jobCtx context.Context, ctl *actionrun.JobController) (any, string, bool, error) {
		stepIdx := 0
		if opts.MirrorBackup && rp.Project.LocalPath != "" {
			ctl.Step(stepIdx, "running", 20)
			mirrorDir := filepath.Join(e.DataDir, "backups", "mirrors", opts.ProjectID+"-"+time.Now().Format("20060102-150405")+".git")
			_ = os.MkdirAll(filepath.Dir(mirrorDir), 0o700)
			cmd := exec.CommandContext(jobCtx, "git", "clone", "--mirror", rp.Project.LocalPath, mirrorDir)
			cmd.Env = safety.CleanGitEnv()
			safety.HideChildWindow(cmd)
			if out, mErr := cmd.CombinedOutput(); mErr != nil {
				ctl.Log("stderr", string(out))
				ctl.Step(stepIdx, "failed", -1)
				return nil, "", false, fmt.Errorf("镜像备份失败: %w", mErr)
			}
			ctl.Log("stdout", "已完成完整镜像备份: "+mirrorDir)
			ctl.Step(stepIdx, "succeeded", 40)
			stepIdx++
		}
		var journalID string
		if opts.TrashLocal && rp.Project.LocalPath != "" {
			ctl.Step(stepIdx, "running", 55)
			_ = e.Supervisor.StopProject(jobCtx, opts.ProjectID, safety.ConfirmToken{Confirmed: true})
			entry, tErr := safety.RunJournaled(jobCtx, e.DataDir, "回收项目目录 "+rp.Project.Name, telemetry.TraceIDFromContext(jobCtx), opts.Confirm, []safety.TxStep{{
				Kind:    "trash_project_dir",
				Target:  rp.Project.LocalPath,
				Summary: "移入系统回收站 " + rp.Project.LocalPath,
				Apply: func(context.Context) error {
					return safety.MoveToTrash(rp.Project.LocalPath, opts.Confirm)
				},
			}})
			if tErr != nil {
				ctl.Step(stepIdx, "failed", -1)
				return nil, "", false, tErr
			}
			journalID = entry.OperationID
			ctl.Log("stdout", "本地目录已移入系统回收站")
			ctl.Step(stepIdx, "succeeded", 75)
			stepIdx++
		}
		if opts.DeleteRemote {
			ctl.Step(stepIdx, "running", 80)
			if err := e.Sync.MutateRemoteRepo(jobCtx, opts.ConfirmRepo, "delete", opts.ConfirmRepo, opts.Confirm); err != nil {
				ctl.Step(stepIdx, "failed", -1)
				return nil, journalID, false, err
			}
			ctl.Log("stdout", "已删除远端仓库 "+opts.ConfirmRepo+"（远端删除不可撤销）")
			ctl.Step(stepIdx, "succeeded", 90)
			stepIdx++
		}
		ctl.Step(stepIdx, "succeeded", 100)
		e.Sampler.Invalidate("fleet", "runtime", "storage")
		return map[string]any{"deleted": opts.ProjectID, "remote_deleted": opts.DeleteRemote}, journalID, opts.TrashLocal && !opts.DeleteRemote, nil
	})
}

func (e *Engine) handleRedesignRPC(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "jobs.cancel":
		var p struct {
			RunID string `json:"run_id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, e.Actions.Cancel(p.RunID)
	case "jobs.approvals":
		return e.Actions.ListApprovals(), nil
	case "jobs.approval.resolve":
		var p struct {
			ID             string              `json:"id"`
			Approved       bool                `json:"approved"`
			SessionMinutes int                 `json:"session_minutes"`
			Confirm        safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := safety.RequireConfirmed(p.Confirm, "处理待审批操作"); err != nil {
			return nil, err
		}
		req, ok := e.Actions.ResolveApproval(p.ID)
		if !ok {
			return nil, safety.NewInvalidError("未找到待确认项")
		}
		if !p.Approved {
			return map[string]any{"resolved": p.ID, "approved": false}, nil
		}
		if p.SessionMinutes > 0 {
			scope := "agent"
			if req.HostID != "" {
				scope = "host:" + req.HostID
			}
			_, _ = e.SSH.GrantSessionApproval(p.SessionMinutes, scope, p.Confirm)
		}
		return e.RunRemoteRecipe(ctx, req.HostID, "", req.Command, nil, p.Confirm)
	case "space.deep_scan":
		var p struct {
			Mount string `json:"mount"`
		}
		_ = json.Unmarshal(raw, &p)
		return e.StartDeepVolumeScan(ctx, p.Mount)
	case "ssh.pool_stats":
		return e.SSH.Stats(), nil
	case "ssh.inspect":
		var p struct {
			ID    string `json:"id"`
			Probe bool   `json:"probe"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if p.Probe {
			_, _ = e.SSH.ProbeHost(ctx, p.ID)
		}
		return e.SSH.Inspect(p.ID)
	case "ssh.probe":
		var p struct {
			ID  string `json:"id"`
			All bool   `json:"all"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if p.All || strings.TrimSpace(p.ID) == "" {
			return e.SSH.ProbeDueHosts(ctx, 0, false), nil
		}
		return e.SSH.ProbeHost(ctx, p.ID)
	case "ssh.probes":
		return e.SSH.CachedProbes(), nil
	case "ssh.discover":
		return e.SSH.DiscoverConfigHosts()
	case "ssh.import_config":
		var p struct {
			Alias   string              `json:"alias"`
			All     bool                `json:"all"`
			EnvTag  string              `json:"env_tag"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		saved, err := e.SSH.ImportConfigHosts(ctx, p.Alias, p.All, p.EnvTag, p.Confirm)
		if err == nil && e.Sampler != nil {
			e.Sampler.Invalidate("ssh")
		}
		return saved, err
	case "ssh.note":
		var p struct {
			ID      string              `json:"id"`
			Note    string              `json:"note"`
			Append  bool                `json:"append"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		saved, err := e.SSH.UpdateNote(ctx, p.ID, p.Note, p.Append, p.Confirm)
		if err == nil && e.Sampler != nil {
			e.Sampler.Invalidate("ssh")
		}
		return saved, err
	case "ssh.trust":
		var p struct {
			ID      string              `json:"id"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.SSH.TrustHostKey(ctx, p.ID, p.Confirm); err != nil {
			return nil, err
		}
		return map[string]any{"trusted": p.ID}, nil
	case "ssh.session.grant":
		var p struct {
			Minutes int                 `json:"minutes"`
			Scope   string              `json:"scope"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.GrantSessionApproval(p.Minutes, p.Scope, p.Confirm)
	case "ssh.session.revoke":
		var p struct {
			Scope string `json:"scope"`
		}
		_ = json.Unmarshal(raw, &p)
		return e.SSH.RevokeSessionApproval(p.Scope), nil
	case "ssh.deploy_key":
		var p struct {
			ID      string              `json:"id"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		saved, err := e.SSH.GenerateAndDeployEd25519(ctx, p.ID, p.Confirm)
		if err == nil && e.Sampler != nil {
			e.Sampler.Invalidate("ssh")
		}
		return saved, err
	case "ssh.recipes.list":
		snap, _ := e.Config.Snapshot()
		if snap == nil || snap.RemoteRecipes == nil {
			return []config.RemoteRecipeSpec{}, nil
		}
		return snap.RemoteRecipes, nil
	case "ssh.recipe.run":
		var p struct {
			HostID  string              `json:"host_id"`
			Recipe  string              `json:"recipe_id"`
			Command string              `json:"command"`
			Params  map[string]string   `json:"params"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.RunRemoteRecipe(ctx, p.HostID, p.Recipe, p.Command, p.Params, p.Confirm)
	case "ssh.recipe.rollback":
		var p struct {
			HostID  string              `json:"host_id"`
			Recipe  string              `json:"recipe_id"`
			Params  map[string]string   `json:"params"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.RollbackRemoteRecipe(ctx, p.HostID, p.Recipe, p.Params, p.Confirm)
	case "ssh.sftp.ls":
		var p struct {
			ID   string `json:"id"`
			Path string `json:"path"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ListDir(ctx, p.ID, p.Path)
	case "ssh.sftp.read":
		var p struct {
			ID       string `json:"id"`
			Path     string `json:"path"`
			MaxBytes int64  `json:"max_bytes"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.ReadRemoteFile(ctx, p.ID, p.Path, p.MaxBytes)
	case "ssh.sftp.write":
		var p struct {
			ID      string              `json:"id"`
			Path    string              `json:"path"`
			Content string              `json:"content"`
			Backup  bool                `json:"backup"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.WriteRemoteFile(ctx, p.ID, p.Path, []byte(p.Content), p.Backup, p.Confirm)
	case "ssh.sftp.upload":
		var p struct {
			ID         string              `json:"id"`
			LocalPath  string              `json:"local_path"`
			RemotePath string              `json:"remote_path"`
			Backup     bool                `json:"backup"`
			Confirm    safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.UploadFile(ctx, p.ID, p.LocalPath, p.RemotePath, p.Backup, p.Confirm)
	case "ssh.sftp.download":
		var p struct {
			ID         string              `json:"id"`
			RemotePath string              `json:"remote_path"`
			LocalPath  string              `json:"local_path"`
			Confirm    safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.DownloadFile(ctx, p.ID, p.RemotePath, p.LocalPath, p.Confirm)
	case "ssh.sftp.mkdir":
		var p struct {
			ID      string              `json:"id"`
			Path    string              `json:"path"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		created, err := e.SSH.MkdirRemote(ctx, p.ID, p.Path, p.Confirm)
		if err != nil {
			return nil, err
		}
		return map[string]any{"id": p.ID, "path": created}, nil
	case "ssh.sftp.rename":
		var p struct {
			ID      string              `json:"id"`
			OldPath string              `json:"old_path"`
			NewPath string              `json:"new_path"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		dst, err := e.SSH.RenameRemote(ctx, p.ID, p.OldPath, p.NewPath, p.Confirm)
		if err != nil {
			return nil, err
		}
		return map[string]any{"id": p.ID, "path": dst}, nil
	case "ssh.sftp.remove":
		var p struct {
			ID      string              `json:"id"`
			Path    string              `json:"path"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.SSH.RemoveRemote(ctx, p.ID, p.Path, p.Confirm); err != nil {
			return nil, err
		}
		return map[string]any{"id": p.ID, "removed": p.Path}, nil
	case "ssh.sftp.chmod":
		var p struct {
			ID      string              `json:"id"`
			Path    string              `json:"path"`
			Mode    string              `json:"mode"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.SSH.ChmodRemote(ctx, p.ID, p.Path, p.Mode, p.Confirm); err != nil {
			return nil, err
		}
		return map[string]any{"id": p.ID, "path": p.Path, "mode": p.Mode}, nil
	case "ssh.push_run":
		var p struct {
			ID          string              `json:"id"`
			LocalPath   string              `json:"local_path"`
			RemoteDest  string              `json:"remote_dest"`
			PostCommand string              `json:"post_command"`
			Confirm     safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.PushAndRunRemoteScript(ctx, p.ID, p.LocalPath, p.RemoteDest, p.PostCommand, p.Confirm)
	case "ssh.harden.suggest_port":
		var p struct {
			ID string `json:"id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		port, err := e.SSH.SuggestUnusedHighPort(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"id": p.ID, "suggested_port": port}, nil
	case "ssh.harden.apply":
		var p struct {
			HostID          string              `json:"host_id"`
			DisablePassword bool                `json:"disable_password"`
			NewPort         int                 `json:"new_port"`
			Confirm         safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		res, err := e.SSH.ApplySSHHardening(ctx, sshbroker.SSHHardeningOptions{
			HostID:          p.HostID,
			DisablePassword: p.DisablePassword,
			NewPort:         p.NewPort,
		}, p.Confirm)
		if err == nil && e.Sampler != nil {
			e.Sampler.Invalidate("ssh")
		}
		return res, err
	case "ssh.harden.finalize":
		var p struct {
			HostID          string              `json:"host_id"`
			NewPort         int                 `json:"new_port"`
			DisablePassword bool                `json:"disable_password"`
			Confirm         safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		res, err := e.SSH.FinalizeSSHHardening(ctx, p.HostID, p.NewPort, p.DisablePassword, p.Confirm)
		if err == nil && e.Sampler != nil {
			e.Sampler.Invalidate("ssh")
		}
		return res, err
	case "ssh.harden.revert":
		var p struct {
			HostID  string              `json:"host_id"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		res, err := e.SSH.RevertSSHHardening(ctx, p.HostID, p.Confirm)
		if err == nil && e.Sampler != nil {
			e.Sampler.Invalidate("ssh")
		}
		return res, err
	case "ssh.sudo.save":
		var p struct {
			ID       string              `json:"id"`
			Password string              `json:"password"`
			Confirm  safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.SSH.SaveSudoPassword(ctx, p.ID, p.Password, p.Confirm); err != nil {
			return nil, err
		}
		return map[string]any{"id": p.ID, "saved": p.Password != ""}, nil
	case "ssh.tunnel.list":
		return e.SSH.ListTunnels(), nil
	case "ssh.tunnel.start":
		var p struct {
			HostID     string              `json:"host_id"`
			LocalPort  int                 `json:"local_port"`
			RemoteHost string              `json:"remote_host"`
			RemotePort int                 `json:"remote_port"`
			Label      string              `json:"label"`
			Confirm    safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.SSH.StartTunnel(ctx, sshbroker.TunnelSpec{
			HostID:     p.HostID,
			LocalPort:  p.LocalPort,
			RemoteHost: p.RemoteHost,
			RemotePort: p.RemotePort,
			Label:      p.Label,
		}, p.Confirm)
	case "ssh.tunnel.stop":
		var p struct {
			ID string `json:"id"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.SSH.StopTunnel(p.ID); err != nil {
			return nil, err
		}
		return map[string]any{"stopped": p.ID}, nil
	case "ssh.keys.list":
		return e.SSH.ListManagedKeys()
	case "ssh.known_hosts.list":
		return e.SSH.ListKnownHostsEntries()
	case "ssh.known_hosts.remove":
		var p struct {
			LineNumber  int                 `json:"line_number"`
			Fingerprint string              `json:"fingerprint"`
			Confirm     safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.SSH.RemoveKnownHostEntry(ctx, p.LineNumber, p.Fingerprint, p.Confirm); err != nil {
			return nil, err
		}
		return map[string]any{"removed_line": p.LineNumber}, nil
	case "openers.list":
		views, pref := e.Config.OpenersOverview()
		return OpenersOverview{Openers: views, Preference: pref}, nil
	case "openers.save":
		var p struct {
			Preference config.OpenersPreference `json:"preference"`
			Custom     []config.OpenerSpec      `json:"custom,omitempty"`
			Confirm    safety.ConfirmToken      `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.Config.SaveOpenersPreference(ctx, p.Preference, p.Custom, p.Confirm); err != nil {
			return nil, err
		}
		views, pref := e.Config.OpenersOverview()
		return OpenersOverview{Openers: views, Preference: pref}, nil
	case "openers.launch":
		var p struct {
			OpenerID  string `json:"opener_id"`
			ProjectID string `json:"project_id"`
			Path      string `json:"path"`
			Line      int    `json:"line"`
			HostID    string `json:"host_id"`
			URL       string `json:"url"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, e.LaunchOpener(p.OpenerID, p.ProjectID, p.Path, p.Line, p.HostID, p.URL)
	case "activity.policy.get":
		snap, _ := e.Config.Snapshot()
		if snap == nil {
			return config.EffectiveActivityPolicy{}, nil
		}
		return snap.Activity, nil
	case "activity.policy.save":
		var p struct {
			Policy  config.ActivityPolicySpec `json:"policy"`
			Confirm safety.ConfirmToken       `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.Config.SaveActivityPolicy(ctx, p.Policy, p.Confirm); err != nil {
			return nil, err
		}
		snap, _ := e.Config.Snapshot()
		return snap.Activity, nil
	case "process.ignore.set":
		var p struct {
			Patterns []string            `json:"patterns"`
			Confirm  safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := e.Config.SetIgnoredPatterns(ctx, p.Patterns, p.Confirm); err != nil {
			return nil, err
		}
		e.Sampler.Invalidate("runtime")
		snap, _ := e.Config.Snapshot()
		return snap.Processes.IgnoredPatterns, nil
	case "projects.archive":
		var p struct {
			ProjectID string              `json:"project_id"`
			Archived  bool                `json:"archived"`
			Confirm   safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if err := safety.RequireConfirmed(p.Confirm, "更新项目归档状态"); err != nil {
			return nil, err
		}
		if _, err := e.Projects.EnsureRegistered(ctx, p.ProjectID, "", p.Confirm); err != nil {
			return nil, err
		}
		if p.Archived {
			_ = e.Supervisor.StopProject(ctx, p.ProjectID, p.Confirm)
		}
		if err := e.Config.SetProjectArchived(ctx, p.ProjectID, p.Archived, p.Confirm); err != nil {
			return nil, err
		}
		e.Sampler.Invalidate("fleet", "runtime")
		return map[string]any{"project_id": p.ProjectID, "archived": p.Archived}, nil
	case "projects.delete_lifecycle":
		var p DeleteProjectOptions
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.DeleteProjectLifecycle(ctx, p)
	case "github.repos":
		var p struct {
			Owner string `json:"owner"`
			Limit int    `json:"limit"`
		}
		_ = json.Unmarshal(raw, &p)
		return e.Sync.ListManagedRepos(ctx, p.Owner, p.Limit)
	case "github.starred":
		var p struct {
			Limit int `json:"limit"`
		}
		_ = json.Unmarshal(raw, &p)
		return e.Sync.ListStarredRepos(ctx, p.Limit)
	case "github.readme":
		var p struct {
			Repo string `json:"repo"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.Sync.GetRepoReadme(ctx, p.Repo)
	case "worktree.list":
		var p struct {
			Target string `json:"target"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.ListProjectWorktrees(ctx, p.Target)
	case "worktree.create":
		var p struct {
			Target       string              `json:"target"`
			Slug         string              `json:"slug"`
			Branch       string              `json:"branch"`
			BaseRef      string              `json:"base_ref"`
			CreateBranch bool                `json:"create_branch"`
			Confirm      safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return e.CreateProjectWorktree(ctx, p.Target, projects.CreateWorktreeOptions{
			Slug:         p.Slug,
			Branch:       p.Branch,
			BaseRef:      p.BaseRef,
			CreateBranch: p.CreateBranch,
		}, p.Confirm)
	case "worktree.remove":
		var p struct {
			Target       string              `json:"target"`
			Path         string              `json:"path"`
			DeleteBranch bool                `json:"delete_branch"`
			Force        bool                `json:"force"`
			Confirm      safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, e.RemoveProjectWorktree(ctx, p.Target, p.Path, p.DeleteBranch, p.Force, p.Confirm)
	case "worktree.detach":
		var p struct {
			Path    string              `json:"path"`
			Dir     string              `json:"dir"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, e.DetachProjectWorktreeSharedDir(ctx, p.Path, p.Dir, p.Confirm)
	case "worktree.prune":
		var p struct {
			Target  string              `json:"target"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, e.PruneProjectWorktrees(ctx, p.Target, p.Confirm)
	case "github.repo.mutate":
		var p struct {
			Repo    string              `json:"repo"`
			Op      string              `json:"op"`
			Value   string              `json:"value"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, e.Sync.MutateRemoteRepo(ctx, p.Repo, p.Op, p.Value, p.Confirm)
	case "github.scope.refresh":
		var p struct {
			Revoke  bool                `json:"revoke"`
			Confirm safety.ConfirmToken `json:"confirm"`
		}
		if err := dec(raw, &p); err != nil {
			return nil, err
		}
		if p.Revoke {
			return bsync.DeviceFlowSession{Status: "authorized"}, e.Sync.RevokeDeleteScope(ctx, p.Confirm)
		}
		return e.Sync.StartGitHubDeviceFlow(ctx, bsync.DeviceFlowDeleteScope, p.Confirm)
	default:
		return sshbroker.PoolStats{}, safety.NewInvalidError("未知操作: " + method)
	}
}

func (e *Engine) StarredRepos(ctx context.Context, limit int) ([]bsync.StarredRepoItem, error) {
	return e.Sync.ListStarredRepos(ctx, limit)
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
