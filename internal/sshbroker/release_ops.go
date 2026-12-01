package sshbroker

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

// UploadReleaseArtifact uploads either a built file (atomically via .berth-new + mv -f to avoid ETXTBSY on running binaries)
// or a built directory (e.g. frontend dist/ via streaming tar.gz) to remotePath, optionally preserving remotePath.prev for instant rollback.
func (m *Manager) UploadReleaseArtifact(ctx context.Context, idOrName, localPath, remotePath string, keepPrev bool, emit func(string)) error {
	ctx, span := m.tel.StartFlow(ctx, "发版上传产物至远程主机")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return err
	}
	cleanRemote := path.Clean(strings.TrimSpace(remotePath))
	if !strings.HasPrefix(cleanRemote, "/") || cleanRemote == "/" {
		retErr = safety.NewInvalidError("发版远端路径必须为非根绝对路径: " + remotePath)
		return retErr
	}
	st, err := os.Stat(localPath)
	if err != nil {
		retErr = fmt.Errorf("本地发版产物不存在 (%s): %w", localPath, err)
		return retErr
	}

	logMsg := func(msg string) {
		if emit != nil {
			emit(msg)
		}
	}

	if !st.IsDir() {
		stagePath := cleanRemote + ".berth-new"
		parentDir := path.Dir(cleanRemote)
		prepCmd := fmt.Sprintf("sudo mkdir -p %s", shellQuotePOSIX(parentDir))
		if h.User == "root" {
			prepCmd = fmt.Sprintf("mkdir -p %s", shellQuotePOSIX(parentDir))
		}
		_, _, _ = m.execWithAutoSudo(ctx, h, prepCmd)

		logMsg(fmt.Sprintf("正在上传单文件产物 %s (%s) -> %s:%s", filepath.Base(localPath), humanBytesShort(st.Size()), h.Name, cleanRemote))
		pc, _, err := m.acquireClient(ctx, h)
		if err != nil {
			retErr = err
			return err
		}
		sess, sErr := pc.client.NewSession()
		if sErr != nil {
			m.releaseClient(pc, false)
			retErr = sErr
			return sErr
		}
		stdinPipe, pErr := sess.StdinPipe()
		if pErr != nil {
			_ = sess.Close()
			m.releaseClient(pc, false)
			retErr = pErr
			return pErr
		}
		var stderrBuf strings.Builder
		sess.Stderr = &stderrBuf

		modeOct := "0644"
		if st.Mode().Perm()&0o111 != 0 || strings.HasPrefix(cleanRemote, "/usr/local/bin/") || strings.HasPrefix(cleanRemote, "/opt/") {
			modeOct = "0755"
		}
		prevHook := ""
		if keepPrev {
			prevHook = fmt.Sprintf("if [ -e %s ]; then cp -pf %s %s; fi && ",
				shellQuotePOSIX(cleanRemote), shellQuotePOSIX(cleanRemote), shellQuotePOSIX(cleanRemote+".prev"))
		}
		inner := fmt.Sprintf("cat > %s && chmod %s %s && %smv -f %s %s",
			shellQuotePOSIX(stagePath), modeOct, shellQuotePOSIX(stagePath),
			prevHook, shellQuotePOSIX(stagePath), shellQuotePOSIX(cleanRemote))
		remoteCmd := "sh -c " + shellQuotePOSIX(inner)
		if h.User != "root" {
			remoteCmd = "sudo sh -c " + shellQuotePOSIX(inner)
		}
		if err := sess.Start(remoteCmd); err != nil {
			_ = sess.Close()
			m.releaseClient(pc, false)
			retErr = err
			return err
		}
		f, oErr := os.Open(localPath)
		if oErr != nil {
			_ = stdinPipe.Close()
			_ = sess.Close()
			m.releaseClient(pc, false)
			retErr = oErr
			return oErr
		}
		_, copyErr := io.Copy(stdinPipe, f)
		_ = f.Close()
		_ = stdinPipe.Close()
		waitErr := sess.Wait()
		_ = sess.Close()
		m.releaseClient(pc, false)
		if copyErr != nil {
			retErr = copyErr
			return copyErr
		}
		if waitErr != nil {
			retErr = fmt.Errorf("远端原子替换产物失败: %v (%s)", waitErr, strings.TrimSpace(stderrBuf.String()))
			return retErr
		}
		logMsg("远端产物原子替换完成" + map[bool]string{true: "（已保留 .prev 回滚副本）", false: ""}[keepPrev])
		return nil
	}

	// Directory upload (e.g., frontend dist/) via streaming tar.gz + atomic directory swap
	logMsg(fmt.Sprintf("正在流式打包并上传目录产物 %s -> %s:%s", localPath, h.Name, cleanRemote))
	pc, _, err := m.acquireClient(ctx, h)
	if err != nil {
		retErr = err
		return err
	}
	defer m.releaseClient(pc, false)

	sess, err := pc.client.NewSession()
	if err != nil {
		retErr = err
		return err
	}
	defer sess.Close()

	stdinPipe, err := sess.StdinPipe()
	if err != nil {
		retErr = err
		return err
	}
	var stderrBuf strings.Builder
	sess.Stderr = &stderrBuf

	stageDir := cleanRemote + ".berth-new"
	prevDir := cleanRemote + ".prev"
	var swapScript string
	if keepPrev {
		swapScript = fmt.Sprintf("rm -rf %s && mkdir -p %s && tar -xzf - -C %s && rm -rf %s && (if [ -d %s ]; then mv %s %s; fi) && mv %s %s",
			shellQuotePOSIX(stageDir), shellQuotePOSIX(stageDir), shellQuotePOSIX(stageDir),
			shellQuotePOSIX(prevDir), shellQuotePOSIX(cleanRemote), shellQuotePOSIX(cleanRemote), shellQuotePOSIX(prevDir),
			shellQuotePOSIX(stageDir), shellQuotePOSIX(cleanRemote))
	} else {
		swapScript = fmt.Sprintf("rm -rf %s && mkdir -p %s && tar -xzf - -C %s && rm -rf %s && mv %s %s",
			shellQuotePOSIX(stageDir), shellQuotePOSIX(stageDir), shellQuotePOSIX(stageDir),
			shellQuotePOSIX(cleanRemote), shellQuotePOSIX(stageDir), shellQuotePOSIX(cleanRemote))
	}
	remoteCmd := "mkdir -p " + shellQuotePOSIX(path.Dir(cleanRemote)) + " && " + swapScript
	if h.User != "root" {
		remoteCmd = "sudo sh -c " + shellQuotePOSIX(remoteCmd)
	} else {
		remoteCmd = "sh -c " + shellQuotePOSIX(remoteCmd)
	}
	if err := sess.Start(remoteCmd); err != nil {
		retErr = err
		return err
	}

	gz := gzip.NewWriter(stdinPipe)
	tw := tar.NewWriter(gz)
	walkErr := filepath.Walk(localPath, func(p string, info os.FileInfo, wErr error) error {
		if wErr != nil {
			return wErr
		}
		rel, rErr := filepath.Rel(localPath, p)
		if rErr != nil || rel == "." {
			return rErr
		}
		hdr, hErr := tar.FileInfoHeader(info, "")
		if hErr != nil {
			return hErr
		}
		hdr.Name = filepath.ToSlash(rel)
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			f, fErr := os.Open(p)
			if fErr != nil {
				return fErr
			}
			_, cErr := io.Copy(tw, f)
			_ = f.Close()
			if cErr != nil {
				return cErr
			}
		}
		return nil
	})
	_ = tw.Close()
	_ = gz.Close()
	_ = stdinPipe.Close()
	waitErr := sess.Wait()
	if walkErr != nil {
		retErr = walkErr
		return walkErr
	}
	if waitErr != nil {
		retErr = fmt.Errorf("远端解压并切换目录失败: %v (%s)", waitErr, strings.TrimSpace(stderrBuf.String()))
		return retErr
	}
	logMsg("目录产物原子切换完成" + map[bool]string{true: "（已保留 .prev 目录副本）", false: ""}[keepPrev])
	return nil
}

// StreamDockerImage streams `docker save <image>` compressed with gzip directly over SSH to `docker load` on the remote host.
func (m *Manager) StreamDockerImage(ctx context.Context, idOrName, imageRef string, emit func(string)) error {
	ctx, span := m.tel.StartFlow(ctx, "发版直推 Docker 镜像至远程主机")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return err
	}
	img := strings.TrimSpace(imageRef)
	if img == "" || strings.ContainsAny(img, " \t\r\n;|`$&") {
		retErr = safety.NewInvalidError("无效的 Docker 镜像引用: " + imageRef)
		return retErr
	}
	dockerBin, err := exec.LookPath("docker")
	if err != nil {
		retErr = fmt.Errorf("本机未找到 docker CLI: %w", err)
		return retErr
	}
	if emit != nil {
		emit(fmt.Sprintf("正在将本机镜像 %s 经 gzip 流式直推至 %s (无需第三方镜像仓库)...", img, h.Name))
	}

	pc, _, err := m.acquireClient(ctx, h)
	if err != nil {
		retErr = err
		return err
	}
	defer m.releaseClient(pc, false)

	sess, err := pc.client.NewSession()
	if err != nil {
		retErr = err
		return err
	}
	defer sess.Close()

	remoteIn, err := sess.StdinPipe()
	if err != nil {
		retErr = err
		return err
	}
	var remoteOut, remoteErr strings.Builder
	sess.Stdout = &remoteOut
	sess.Stderr = &remoteErr

	loadCmd := "gunzip -c | docker load"
	if h.User != "root" {
		loadCmd = "gunzip -c | (docker load 2>/dev/null || sudo docker load)"
	}
	if err := sess.Start("sh -c " + shellQuotePOSIX(loadCmd)); err != nil {
		retErr = err
		return err
	}

	saveCmd := exec.CommandContext(ctx, dockerBin, "save", img)
	safety.HideChildWindow(saveCmd)
	saveOut, err := saveCmd.StdoutPipe()
	if err != nil {
		retErr = err
		return err
	}
	var saveErrBuf strings.Builder
	saveCmd.Stderr = &saveErrBuf
	if err := saveCmd.Start(); err != nil {
		retErr = err
		return err
	}

	gz, _ := gzip.NewWriterLevel(remoteIn, gzip.BestSpeed)
	copied, copyErr := io.Copy(gz, saveOut)
	_ = gz.Close()
	_ = remoteIn.Close()
	saveWaitErr := saveCmd.Wait()
	remoteWaitErr := sess.Wait()

	if saveWaitErr != nil {
		retErr = fmt.Errorf("本机 docker save 失败: %v (%s)", saveWaitErr, strings.TrimSpace(saveErrBuf.String()))
		return retErr
	}
	if copyErr != nil {
		retErr = fmt.Errorf("SSH 镜像流传输中断: %w", copyErr)
		return retErr
	}
	if remoteWaitErr != nil {
		retErr = fmt.Errorf("远端 docker load 失败: %v (%s)", remoteWaitErr, strings.TrimSpace(remoteErr.String()))
		return retErr
	}
	if emit != nil {
		emit(fmt.Sprintf("镜像流式加载成功（原始流 %s）: %s", humanBytesShort(copied), strings.TrimSpace(remoteOut.String())))
	}
	return nil
}

// ExecReleaseCommand executes a remote release step command and returns error if exit code != 0.
func (m *Manager) ExecReleaseCommand(ctx context.Context, idOrName, command string, emit func(string)) error {
	h, err := m.findHost(idOrName)
	if err != nil {
		return err
	}
	out, code, err := m.execWithAutoSudo(ctx, h, command+" 2>&1")
	text := strings.TrimSpace(string(out))
	if text != "" && emit != nil {
		for _, ln := range strings.Split(text, "\n") {
			emit(ln)
		}
	}
	if err != nil {
		return err
	}
	if code != 0 {
		return fmt.Errorf("远端命令退出码 %d: %s", code, text)
	}
	return nil
}

// RollbackReleasePrev restores <prevTarget>.prev back to <prevTarget> and runs rollbackCommand on the remote host.
func (m *Manager) RollbackReleasePrev(ctx context.Context, idOrName, prevTarget, rollbackCommand string, tok safety.ConfirmToken, emit func(string)) error {
	ctx, span := m.tel.StartFlow(ctx, "回滚远程主机发版至上一版本")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "回滚远程主机至 .prev 上一版本"); err != nil {
		retErr = err
		return err
	}
	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return err
	}
	cctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()

	var parts []string
	cleanTarget := path.Clean(strings.TrimSpace(prevTarget))
	if cleanTarget != "" && cleanTarget != "." && cleanTarget != "/" && strings.HasPrefix(cleanTarget, "/") {
		prevPath := cleanTarget + ".prev"
		parts = append(parts, fmt.Sprintf("if [ ! -e %s ]; then echo '未找到上一版本备份 %s' >&2; exit 2; fi", shellQuotePOSIX(prevPath), prevPath))
		parts = append(parts, fmt.Sprintf("rm -rf %s && cp -a %s %s", shellQuotePOSIX(cleanTarget+".rollback-stage"), shellQuotePOSIX(prevPath), shellQuotePOSIX(cleanTarget+".rollback-stage")))
		parts = append(parts, fmt.Sprintf("rm -rf %s && mv %s %s", shellQuotePOSIX(cleanTarget), shellQuotePOSIX(cleanTarget+".rollback-stage"), shellQuotePOSIX(cleanTarget)))
	}
	if strings.TrimSpace(rollbackCommand) != "" {
		parts = append(parts, rollbackCommand)
	}
	if len(parts) == 0 {
		retErr = safety.NewInvalidError("请提供要恢复的目标路径或回滚命令")
		return retErr
	}
	fullCmd := strings.Join(parts, " && ")
	if h.User != "root" {
		fullCmd = "sudo sh -c " + shellQuotePOSIX(fullCmd)
	} else {
		fullCmd = "sh -c " + shellQuotePOSIX(fullCmd)
	}
	out, code, runErr := m.execWithAutoSudo(cctx, h, fullCmd+" 2>&1")
	outStr := strings.TrimSpace(string(out))
	if outStr != "" && emit != nil {
		emit(outStr)
	}
	if runErr != nil {
		retErr = runErr
		return runErr
	}
	if code != 0 {
		retErr = fmt.Errorf("远端回滚失败 (退出码 %d): %s", code, outStr)
		return retErr
	}
	if emit != nil {
		emit(fmt.Sprintf("主机 %s 已成功回滚至上一版本", h.Name))
	}
	return nil
}
