package sshbroker

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"berth/internal/safety"
)

type VaultFileEntry struct {
	RemotePath string `json:"remote_path"`
	Size       int64  `json:"size"`
	Mode       uint32 `json:"mode"`
	ModTime    uint32 `json:"mod_time"`
	SHA256     string `json:"sha256"`
}

type BackupVaultManifest struct {
	Schema       int              `json:"schema"`
	SnapshotID   string           `json:"snapshot_id"`
	PolicyID     string           `json:"policy_id"`
	SourceHostID string           `json:"source_host_id"`
	CreatedAt    string           `json:"created_at"`
	TotalBytes   int64            `json:"total_bytes"`
	DeltaBytes   int64            `json:"delta_bytes"`
	HasDBDump    bool             `json:"has_db_dump"`
	Entries      []VaultFileEntry `json:"entries"`
}

const maxVaultSingleFileBytes = 256 * 1024 * 1024 // 256 MiB safety cap per SFTP file

func vaultBlobPath(vaultRoot, digest string) string {
	if len(digest) < 4 {
		return filepath.Join(vaultRoot, "_blobs", "00", digest)
	}
	return filepath.Join(vaultRoot, "_blobs", digest[:2], digest)
}

func (m *Manager) listLocalVaultSnapshots(p BackupPolicy) ([]BackupSnapshot, error) {
	snapsRoot := filepath.Join(p.TargetDir, "snapshots")
	entries, err := os.ReadDir(snapsRoot)
	if os.IsNotExist(err) {
		return []BackupSnapshot{}, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() && snapshotDirNameRe.MatchString(e.Name()) {
			names = append(names, e.Name())
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	out := make([]BackupSnapshot, 0, len(names))
	for idx, name := range names {
		mfPath := filepath.Join(snapsRoot, name, "manifest.json")
		var mf BackupVaultManifest
		if rErr := safety.ReadJSON(mfPath, &mf); rErr != nil {
			continue
		}
		out = append(out, BackupSnapshot{
			ID:         name,
			PolicyID:   p.ID,
			CreatedAt:  mf.CreatedAt,
			TotalBytes: mf.TotalBytes,
			DeltaBytes: mf.DeltaBytes,
			FileCount:  len(mf.Entries),
			HasDBDump:  mf.HasDBDump,
			IsLatest:   idx == 0,
			Path:       filepath.Join(snapsRoot, name),
		})
	}
	return out, nil
}

func loadLatestVaultIndex(vaultRoot string) map[string]VaultFileEntry {
	index := map[string]VaultFileEntry{}
	snapsRoot := filepath.Join(vaultRoot, "snapshots")
	entries, err := os.ReadDir(snapsRoot)
	if err != nil {
		return index
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() && snapshotDirNameRe.MatchString(e.Name()) {
			names = append(names, e.Name())
		}
	}
	if len(names) == 0 {
		return index
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	var mf BackupVaultManifest
	if err := safety.ReadJSON(filepath.Join(snapsRoot, names[0], "manifest.json"), &mf); err != nil {
		return index
	}
	for _, item := range mf.Entries {
		if item.SHA256 != "" {
			if _, stErr := os.Stat(vaultBlobPath(vaultRoot, item.SHA256)); stErr == nil {
				index[item.RemotePath] = item
			}
		}
	}
	return index
}

func (s *sftpSession) walkRemoteFiles(rootPath string, maxFiles int, visit func(remotePath string, st sftpStatInfo) error) error {
	resolved, err := s.resolvePath(rootPath)
	if err != nil {
		return nil // skip missing optional path gracefully
	}
	st, err := s.stat(resolved, true)
	if err != nil {
		return nil
	}
	if !st.isDir() {
		return visit(resolved, st)
	}
	count := 0
	var walkDir func(dir string, depth int) error
	walkDir = func(dir string, depth int) error {
		if depth > 12 || count >= maxFiles {
			return nil
		}
		var b bytes.Buffer
		putUint32(&b, s.nextID())
		putString(&b, dir)
		if err := s.sendPacket(sftpOpendir, b.Bytes()); err != nil {
			return err
		}
		typ, body, err := s.recvPacket()
		if err != nil {
			return err
		}
		if typ == sftpStatus {
			return nil
		}
		if typ != sftpHandle {
			return nil
		}
		off := 0
		_, _ = readUint32(body, &off)
		dirHandle, err := readString(body, &off)
		if err != nil {
			return nil
		}
		type childDir struct {
			full string
		}
		var subdirs []childDir
		for count < maxFiles {
			var rb bytes.Buffer
			putUint32(&rb, s.nextID())
			putString(&rb, dirHandle)
			if err := s.sendPacket(sftpReaddir, rb.Bytes()); err != nil {
				_ = s.closeHandle(dirHandle)
				return err
			}
			rt, rBody, err := s.recvPacket()
			if err != nil {
				_ = s.closeHandle(dirHandle)
				return err
			}
			if rt == sftpStatus {
				sErr := parseStatus(rBody)
				var stErr *sftpStatusErr
				if errors.As(sErr, &stErr) && stErr.code == sftpStatusEOF {
					break
				}
				break
			}
			if rt != sftpName {
				break
			}
			roff := 0
			_, _ = readUint32(rBody, &roff)
			cnt, _ := readUint32(rBody, &roff)
			for i := uint32(0); i < cnt; i++ {
				name, err := readString(rBody, &roff)
				if err != nil {
					break
				}
				_, _ = readString(rBody, &roff)
				attrs, err := readAttrs(rBody, &roff)
				if err != nil {
					break
				}
				if name == "." || name == ".." || name == "" || name == "node_modules" || name == ".git" || strings.HasSuffix(name, ".sock") {
					continue
				}
				full := path.Join(dir, name)
				if attrs.isSymlink() {
					continue
				}
				if attrs.isDir() {
					subdirs = append(subdirs, childDir{full: full})
				} else if int64(attrs.size) <= maxVaultSingleFileBytes {
					count++
					if vErr := visit(full, attrs); vErr != nil {
						_ = s.closeHandle(dirHandle)
						return vErr
					}
				}
			}
		}
		_ = s.closeHandle(dirHandle)
		for _, sd := range subdirs {
			if err := walkDir(sd.full, depth+1); err != nil {
				return err
			}
		}
		return nil
	}
	return walkDir(resolved, 0)
}

func (m *Manager) runLocalVaultBackup(ctx context.Context, p BackupPolicy, emit func(string)) (BackupRunResult, error) {
	srcHost, err := m.findHost(p.SourceHostID)
	if err != nil {
		return BackupRunResult{}, err
	}
	start := time.Now()
	vaultRoot := p.TargetDir
	if err := os.MkdirAll(filepath.Join(vaultRoot, "_blobs"), 0o700); err != nil {
		return BackupRunResult{}, err
	}
	if err := os.MkdirAll(filepath.Join(vaultRoot, "snapshots"), 0o700); err != nil {
		return BackupRunResult{}, err
	}

	paths, err := m.resolvePolicyPaths(ctx, srcHost, p)
	if err != nil {
		return BackupRunResult{}, err
	}
	dumpDir := "/var/backups/berth-dumps/" + p.ID
	if p.DumpDatabases {
		emit(fmt.Sprintf("正在主机 %s 执行无锁数据库热导出...", srcHost.Name))
		dumpScriptB64 := base64.StdEncoding.EncodeToString([]byte(m.buildRemoteDBDumpScript(srcHost.ID, dumpDir, p.IncludeStacks)))
		_, _, _ = m.execWithAutoSudo(ctx, srcHost, fmt.Sprintf("sudo sh -c 'echo %s | base64 -d | sh'", dumpScriptB64))
		paths = append(paths, dumpDir)
	}

	prevIndex := loadLatestVaultIndex(vaultRoot)
	var manifestEntries []VaultFileEntry
	var totalBytes, deltaBytes int64
	reusedCount := 0
	downloadedCount := 0

	emit(fmt.Sprintf("正在扫描并增量同步 %d 个远端资产根路径至本机保险库...", len(paths)))
	err = m.withSFTP(ctx, srcHost, func(s *sftpSession) error {
		for _, rootPath := range paths {
			wErr := s.walkRemoteFiles(rootPath, 5000, func(remoteFile string, st sftpStatInfo) error {
				select {
				case <-ctx.Done():
					return ctx.Err()
				default:
				}
				sz := int64(st.size)
				if prev, ok := prevIndex[remoteFile]; ok && prev.Size == sz && prev.ModTime == st.mtime && st.mtime > 0 {
					manifestEntries = append(manifestEntries, prev)
					totalBytes += sz
					reusedCount++
					return nil
				}
				handle, oErr := s.openHandle(remoteFile, sftpFlagRead, 0)
				if oErr != nil {
					return nil // skip unreadable root-only file if non-root SFTP
				}
				tmpPath := filepath.Join(vaultRoot, "_blobs", fmt.Sprintf(".tmp-%d", time.Now().UnixNano()))
				tmpFile, fErr := os.OpenFile(tmpPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
				if fErr != nil {
					_ = s.closeHandle(handle)
					return fErr
				}
				hasher := sha256.New()
				var offset uint64
				var readErr error
				for {
					chunk, eof, cErr := s.readChunk(handle, offset, sftpChunkBytes)
					if cErr != nil {
						readErr = cErr
						break
					}
					if len(chunk) > 0 {
						_, _ = tmpFile.Write(chunk)
						_, _ = hasher.Write(chunk)
						offset += uint64(len(chunk))
					}
					if eof {
						break
					}
				}
				_ = tmpFile.Close()
				_ = s.closeHandle(handle)
				if readErr != nil {
					_ = os.Remove(tmpPath)
					return readErr
				}

				digest := hex.EncodeToString(hasher.Sum(nil))
				blobDst := vaultBlobPath(vaultRoot, digest)
				if _, stErr := os.Stat(blobDst); stErr == nil {
					_ = os.Remove(tmpPath)
				} else {
					if mkErr := os.MkdirAll(filepath.Dir(blobDst), 0o700); mkErr != nil {
						_ = os.Remove(tmpPath)
						return mkErr
					}
					if rnErr := os.Rename(tmpPath, blobDst); rnErr != nil {
						_ = os.Remove(tmpPath)
						return rnErr
					}
					deltaBytes += int64(offset)
				}
				downloadedCount++
				totalBytes += int64(offset)
				manifestEntries = append(manifestEntries, VaultFileEntry{
					RemotePath: remoteFile,
					Size:       int64(offset),
					Mode:       st.perm & 0o7777,
					ModTime:    st.mtime,
					SHA256:     digest,
				})
				return nil
			})
			if wErr != nil {
				return wErr
			}
		}
		return nil
	})
	if err != nil {
		return BackupRunResult{}, err
	}

	sort.Slice(manifestEntries, func(i, j int) bool {
		return manifestEntries[i].RemotePath < manifestEntries[j].RemotePath
	})
	snapID := time.Now().UTC().Format("20060102-150405")
	mf := BackupVaultManifest{
		Schema:       1,
		SnapshotID:   snapID,
		PolicyID:     p.ID,
		SourceHostID: srcHost.ID,
		CreatedAt:    time.Now().UTC().Format(time.RFC3339),
		TotalBytes:   totalBytes,
		DeltaBytes:   deltaBytes,
		HasDBDump:    p.DumpDatabases,
		Entries:      manifestEntries,
	}
	snapDir := filepath.Join(vaultRoot, "snapshots", snapID)
	if err := os.MkdirAll(snapDir, 0o700); err != nil {
		return BackupRunResult{}, err
	}
	if err := safety.WriteJSONAtomic(filepath.Join(snapDir, "manifest.json"), mf); err != nil {
		return BackupRunResult{}, err
	}
	pruneLocalVault(vaultRoot, p.KeepCount)

	summary := fmt.Sprintf("本机保险库快照 %s 完成 (%d 文件, 复用 %d, 新增增量 %s / 总计 %s)",
		snapID, len(manifestEntries), reusedCount, humanBytesShort(deltaBytes), humanBytesShort(totalBytes))
	emit(summary)
	return BackupRunResult{
		PolicyID:   p.ID,
		SnapshotID: snapID,
		TargetKind: "local_vault",
		TotalBytes: totalBytes,
		DeltaBytes: deltaBytes,
		DurationMS: time.Since(start).Milliseconds(),
		Summary:    summary,
	}, nil
}

func pruneLocalVault(vaultRoot string, keepCount int) {
	if keepCount <= 0 {
		keepCount = 14
	}
	snapsRoot := filepath.Join(vaultRoot, "snapshots")
	entries, err := os.ReadDir(snapsRoot)
	if err != nil {
		return
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() && snapshotDirNameRe.MatchString(e.Name()) {
			names = append(names, e.Name())
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	referenced := map[string]bool{}
	for i, name := range names {
		dir := filepath.Join(snapsRoot, name)
		if i >= keepCount {
			_ = os.RemoveAll(dir)
			continue
		}
		var mf BackupVaultManifest
		if safety.ReadJSON(filepath.Join(dir, "manifest.json"), &mf) == nil {
			for _, ent := range mf.Entries {
				referenced[ent.SHA256] = true
			}
		}
	}
	blobsRoot := filepath.Join(vaultRoot, "_blobs")
	shards, _ := os.ReadDir(blobsRoot)
	for _, shard := range shards {
		if !shard.IsDir() {
			continue
		}
		shardDir := filepath.Join(blobsRoot, shard.Name())
		blobs, _ := os.ReadDir(shardDir)
		for _, b := range blobs {
			if !b.IsDir() && !referenced[b.Name()] {
				_ = os.Remove(filepath.Join(shardDir, b.Name()))
			}
		}
	}
}

func (s *sftpSession) mkdirParents(remoteDir string) {
	clean := path.Clean(remoteDir)
	if clean == "/" || clean == "." {
		return
	}
	parts := strings.Split(strings.TrimPrefix(clean, "/"), "/")
	cur := ""
	for _, p := range parts {
		if p == "" {
			continue
		}
		cur += "/" + p
		if _, err := s.stat(cur, true); err != nil {
			_ = s.mkdir(cur, 0o755)
		}
	}
}

func (m *Manager) restoreLocalVaultSnapshot(ctx context.Context, p BackupPolicy, snapshotID string, targetHost HostEntry, emit func(string)) error {
	mfPath := filepath.Join(p.TargetDir, "snapshots", snapshotID, "manifest.json")
	var mf BackupVaultManifest
	if err := safety.ReadJSON(mfPath, &mf); err != nil {
		return fmt.Errorf("读取本机快照清单失败: %w", err)
	}
	emit(fmt.Sprintf("正在将本机快照 %s (%d 个文件) 推送恢复至主机 %s...", snapshotID, len(mf.Entries), targetHost.Name))
	err := m.withSFTP(ctx, targetHost, func(s *sftpSession) error {
		madeDirs := map[string]bool{}
		for _, ent := range mf.Entries {
			blobPath := vaultBlobPath(p.TargetDir, ent.SHA256)
			raw, rErr := os.ReadFile(blobPath)
			if rErr != nil {
				return fmt.Errorf("快照内容块缺失 (%s): %w", ent.RemotePath, rErr)
			}
			parent := path.Dir(ent.RemotePath)
			if !madeDirs[parent] {
				s.mkdirParents(parent)
				madeDirs[parent] = true
			}
			perm := ent.Mode
			if perm == 0 {
				perm = 0o644
			}
			handle, oErr := s.openHandle(ent.RemotePath, sftpFlagWrite|sftpFlagCreat|sftpFlagTrunc, perm)
			if oErr != nil {
				return fmt.Errorf("打开远端恢复路径 %s 失败: %w", ent.RemotePath, oErr)
			}
			var off uint64
			for off < uint64(len(raw)) {
				end := min(len(raw), int(off)+sftpChunkBytes)
				if wErr := s.writeChunk(handle, off, raw[off:end]); wErr != nil {
					_ = s.closeHandle(handle)
					return wErr
				}
				off = uint64(end)
			}
			_ = s.closeHandle(handle)
		}
		return nil
	})
	if err != nil {
		return err
	}
	_, _, _ = m.execWithAutoSudo(ctx, targetHost, `sudo sh -c 'systemctl reload caddy 2>/dev/null || systemctl reload nginx 2>/dev/null || /www/server/nginx/sbin/nginx -s reload 2>/dev/null || true'`)
	emit("本机快照恢复完成")
	return nil
}

// StartBackupScheduler starts the daemon-side Missed-Run Catch-up & periodic scheduler for local_vault policies.
func (m *Manager) StartBackupScheduler() {
	m.backupOnce.Do(func() {
		go func() {
			// Initial catch-up check 15s after daemon boot/wake so missed overnight backups run automatically
			initialTimer := time.NewTimer(15 * time.Second)
			select {
			case <-m.stopCh:
				initialTimer.Stop()
				return
			case <-initialTimer.C:
				m.runDueLocalBackups()
			}

			ticker := time.NewTicker(5 * time.Minute)
			defer ticker.Stop()
			for {
				select {
				case <-m.stopCh:
					return
				case <-ticker.C:
					m.runDueLocalBackups()
				}
			}
		}()
	})
}

func (m *Manager) runDueLocalBackups() {
	policies, err := m.ListBackupPolicies()
	if err != nil || len(policies) == 0 {
		return
	}
	now := time.Now().UTC()
	for _, p := range policies {
		if !p.Enabled || p.TargetKind != "local_vault" {
			continue
		}
		interval := time.Duration(max(1, p.IntervalHours)) * time.Hour
		due := p.LastRunAt == ""
		if !due {
			if lastT, tErr := time.Parse(time.RFC3339, p.LastRunAt); tErr == nil {
				due = now.Sub(lastT) >= interval
			} else {
				due = true
			}
		}
		if !due {
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
		res, runErr := m.runLocalVaultBackup(ctx, p, nil)
		cancel()
		if runErr != nil {
			m.updatePolicyRunMeta(p.ID, "failed", "定时补偿拉取失败: "+runErr.Error(), 0, -1)
		} else {
			m.updatePolicyRunMeta(p.ID, "succeeded", res.Summary, res.TotalBytes, res.DeltaBytes)
		}
	}
}
