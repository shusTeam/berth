package sshbroker

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"berth/internal/safety"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
)

const (
	sftpInit           = 1
	sftpVersion        = 2
	sftpOpen           = 3
	sftpClose          = 4
	sftpRead           = 5
	sftpWrite          = 6
	sftpLstat          = 7
	sftpSetStat        = 9
	sftpOpendir        = 11
	sftpReaddir        = 12
	sftpRemove         = 13
	sftpMkdir          = 14
	sftpRmdir          = 15
	sftpRealpath       = 16
	sftpStat           = 17
	sftpRename         = 18
	sftpStatus         = 101
	sftpHandle         = 102
	sftpData           = 103
	sftpName           = 104
	sftpAttrs          = 105

	sftpFlagRead  = 0x00000001
	sftpFlagWrite = 0x00000002
	sftpFlagCreat = 0x00000008
	sftpFlagTrunc = 0x00000010

	sftpAttrSize        = 0x00000001
	sftpAttrUIDGID      = 0x00000002
	sftpAttrPermissions = 0x00000004
	sftpAttrAcModTime   = 0x00000008
	sftpAttrExtended    = 0x80000000

	sftpStatusOK       = 0
	sftpStatusEOF      = 1
	sftpStatusNoSuch   = 2
	sftpStatusPermDeny = 3

	sftpMaxPacketBytes = 4 * 1024 * 1024
	sftpChunkBytes     = 32 * 1024
)

type RemoteFileEntry struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	IsDir     bool   `json:"is_dir"`
	IsSymlink bool   `json:"is_symlink,omitempty"`
	Size      int64  `json:"size"`
	Mode      string `json:"mode"`
	ModTime   string `json:"mod_time,omitempty"`
}

type RemoteDirListing struct {
	HostID  string            `json:"host_id"`
	Path    string            `json:"path"`
	Entries []RemoteFileEntry `json:"entries"`
}

type RemoteFileContent struct {
	HostID    string `json:"host_id"`
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	Mode      string `json:"mode"`
	ModTime   string `json:"mod_time,omitempty"`
	Binary    bool   `json:"binary,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
	Content   string `json:"content"`
}

type RemoteTransferResult struct {
	HostID     string `json:"host_id"`
	Direction  string `json:"direction"` // upload | download | write
	LocalPath  string `json:"local_path,omitempty"`
	RemotePath string `json:"remote_path"`
	BackupPath string `json:"backup_path,omitempty"`
	Bytes      int64  `json:"bytes"`
	DurationMS int64  `json:"duration_ms"`
}

func init() {
	safety.RegisterReplayer("ssh_sftp_download", func(_ context.Context, raw json.RawMessage) error {
		return restoreSSHFileBackup(raw)
	})
}

type sftpStatInfo struct {
	size  uint64
	perm  uint32
	mtime uint32
}

func (st sftpStatInfo) isDir() bool {
	return (st.perm & 0o170000) == 0o040000
}

func (st sftpStatInfo) isSymlink() bool {
	return (st.perm & 0o170000) == 0o120000
}

func formatUnixPerm(perm uint32) string {
	return fmt.Sprintf("0%03o", perm&0o7777)
}

func formatUnixTime(sec uint32) string {
	if sec == 0 {
		return ""
	}
	return time.Unix(int64(sec), 0).UTC().Format(time.RFC3339)
}

type sftpSession struct {
	sess   *gossh.Session
	stdin  io.WriteCloser
	stdout io.Reader
	seq    uint32
}

func openSFTPSession(ctx context.Context, client *gossh.Client) (*sftpSession, error) {
	sess, err := client.NewSession()
	if err != nil {
		return nil, err
	}
	stdin, err := sess.StdinPipe()
	if err != nil {
		_ = sess.Close()
		return nil, err
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		_ = sess.Close()
		return nil, err
	}
	if err := sess.RequestSubsystem("sftp"); err != nil {
		_ = sess.Close()
		return nil, fmt.Errorf("远端未启用 SFTP 子系统: %w", err)
	}
	s := &sftpSession{sess: sess, stdin: stdin, stdout: stdout}
	done := make(chan error, 1)
	go func() {
		var payload [4]byte
		binary.BigEndian.PutUint32(payload[:], 3)
		if wErr := s.sendPacket(sftpInit, payload[:]); wErr != nil {
			done <- wErr
			return
		}
		typ, body, rErr := s.recvPacket()
		if rErr != nil {
			done <- rErr
			return
		}
		if typ != sftpVersion || len(body) < 4 {
			done <- fmt.Errorf("无效的 SFTP 握手响应 (type=%d)", typ)
			return
		}
		done <- nil
	}()
	select {
	case err := <-done:
		if err != nil {
			s.close()
			return nil, err
		}
		return s, nil
	case <-ctx.Done():
		s.close()
		return nil, ctx.Err()
	}
}

func (s *sftpSession) close() {
	if s.stdin != nil {
		_ = s.stdin.Close()
	}
	if s.sess != nil {
		_ = s.sess.Close()
	}
}

func (s *sftpSession) nextID() uint32 {
	s.seq++
	return s.seq
}

func (s *sftpSession) sendPacket(pktType byte, payload []byte) error {
	total := uint32(1 + len(payload))
	var hdr [5]byte
	binary.BigEndian.PutUint32(hdr[0:4], total)
	hdr[4] = pktType
	if _, err := s.stdin.Write(hdr[:]); err != nil {
		return err
	}
	if len(payload) > 0 {
		_, err := s.stdin.Write(payload)
		return err
	}
	return nil
}

func (s *sftpSession) recvPacket() (byte, []byte, error) {
	var lenBuf [4]byte
	if _, err := io.ReadFull(s.stdout, lenBuf[:]); err != nil {
		return 0, nil, err
	}
	pktLen := binary.BigEndian.Uint32(lenBuf[:])
	if pktLen < 1 || pktLen > sftpMaxPacketBytes {
		return 0, nil, fmt.Errorf("SFTP 数据包大小异常 (%d bytes)", pktLen)
	}
	buf := make([]byte, pktLen)
	if _, err := io.ReadFull(s.stdout, buf); err != nil {
		return 0, nil, err
	}
	return buf[0], buf[1:], nil
}

func putString(b *bytes.Buffer, v string) {
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(v)))
	b.Write(lenBuf[:])
	b.WriteString(v)
}

func putUint32(b *bytes.Buffer, v uint32) {
	var buf [4]byte
	binary.BigEndian.PutUint32(buf[:], v)
	b.Write(buf[:])
}

func putUint64(b *bytes.Buffer, v uint64) {
	var buf [8]byte
	binary.BigEndian.PutUint64(buf[:], v)
	b.Write(buf[:])
}

func readUint32(data []byte, off *int) (uint32, error) {
	if *off+4 > len(data) {
		return 0, io.ErrUnexpectedEOF
	}
	v := binary.BigEndian.Uint32(data[*off : *off+4])
	*off += 4
	return v, nil
}

func readUint64(data []byte, off *int) (uint64, error) {
	if *off+8 > len(data) {
		return 0, io.ErrUnexpectedEOF
	}
	v := binary.BigEndian.Uint64(data[*off : *off+8])
	*off += 8
	return v, nil
}

func readString(data []byte, off *int) (string, error) {
	n, err := readUint32(data, off)
	if err != nil {
		return "", err
	}
	if int(n) < 0 || *off+int(n) > len(data) {
		return "", io.ErrUnexpectedEOF
	}
	out := string(data[*off : *off+int(n)])
	*off += int(n)
	return out, nil
}

func readBytes(data []byte, off *int) ([]byte, error) {
	n, err := readUint32(data, off)
	if err != nil {
		return nil, err
	}
	if int(n) < 0 || *off+int(n) > len(data) {
		return nil, io.ErrUnexpectedEOF
	}
	out := append([]byte(nil), data[*off:*off+int(n)]...)
	*off += int(n)
	return out, nil
}

func readAttrs(data []byte, off *int) (sftpStatInfo, error) {
	flags, err := readUint32(data, off)
	if err != nil {
		return sftpStatInfo{}, err
	}
	var st sftpStatInfo
	if flags&sftpAttrSize != 0 {
		if st.size, err = readUint64(data, off); err != nil {
			return sftpStatInfo{}, err
		}
	}
	if flags&sftpAttrUIDGID != 0 {
		if _, err = readUint32(data, off); err != nil {
			return sftpStatInfo{}, err
		}
		if _, err = readUint32(data, off); err != nil {
			return sftpStatInfo{}, err
		}
	}
	if flags&sftpAttrPermissions != 0 {
		if st.perm, err = readUint32(data, off); err != nil {
			return sftpStatInfo{}, err
		}
	}
	if flags&sftpAttrAcModTime != 0 {
		if _, err = readUint32(data, off); err != nil {
			return sftpStatInfo{}, err
		}
		if st.mtime, err = readUint32(data, off); err != nil {
			return sftpStatInfo{}, err
		}
	}
	if flags&sftpAttrExtended != 0 {
		cnt, err := readUint32(data, off)
		if err != nil {
			return sftpStatInfo{}, err
		}
		for i := uint32(0); i < cnt; i++ {
			if _, err = readString(data, off); err != nil {
				return sftpStatInfo{}, err
			}
			if _, err = readString(data, off); err != nil {
				return sftpStatInfo{}, err
			}
		}
	}
	return st, nil
}

type sftpStatusErr struct {
	code uint32
	msg  string
}

func (e *sftpStatusErr) Error() string {
	switch e.code {
	case sftpStatusNoSuch:
		return "远端路径不存在"
	case sftpStatusPermDeny:
		return "远端权限不足: " + e.msg
	default:
		if e.msg != "" {
			return "SFTP 错误: " + e.msg
		}
		return fmt.Sprintf("SFTP 错误 (code=%d)", e.code)
	}
}

func parseStatus(body []byte) error {
	off := 0
	_, err := readUint32(body, &off)
	if err != nil {
		return err
	}
	code, err := readUint32(body, &off)
	if err != nil {
		return err
	}
	msg, _ := readString(body, &off)
	if code == sftpStatusOK {
		return nil
	}
	return &sftpStatusErr{code: code, msg: msg}
}

func (s *sftpSession) realpath(p string) (string, error) {
	if p == "" || p == "~" {
		p = "."
	}
	var b bytes.Buffer
	putUint32(&b, s.nextID())
	putString(&b, p)
	if err := s.sendPacket(sftpRealpath, b.Bytes()); err != nil {
		return "", err
	}
	typ, body, err := s.recvPacket()
	if err != nil {
		return "", err
	}
	if typ == sftpStatus {
		return "", parseStatus(body)
	}
	if typ != sftpName {
		return "", fmt.Errorf("REALPATH 意外响应 type=%d", typ)
	}
	off := 0
	if _, err := readUint32(body, &off); err != nil {
		return "", err
	}
	cnt, err := readUint32(body, &off)
	if err != nil || cnt < 1 {
		return "", errors.New("REALPATH 返回空路径")
	}
	resolved, err := readString(body, &off)
	if err != nil {
		return "", err
	}
	return resolved, nil
}

func (s *sftpSession) resolvePath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "." || trimmed == "~" {
		return s.realpath(".")
	}
	if strings.HasPrefix(trimmed, "~/") {
		home, err := s.realpath(".")
		if err != nil {
			return "", err
		}
		return path.Join(home, trimmed[2:]), nil
	}
	return trimmed, nil
}

func (s *sftpSession) stat(p string, follow bool) (sftpStatInfo, error) {
	var b bytes.Buffer
	putUint32(&b, s.nextID())
	putString(&b, p)
	op := byte(sftpLstat)
	if follow {
		op = sftpStat
	}
	if err := s.sendPacket(op, b.Bytes()); err != nil {
		return sftpStatInfo{}, err
	}
	typ, body, err := s.recvPacket()
	if err != nil {
		return sftpStatInfo{}, err
	}
	if typ == sftpStatus {
		return sftpStatInfo{}, parseStatus(body)
	}
	if typ != sftpAttrs {
		return sftpStatInfo{}, fmt.Errorf("STAT 意外响应 type=%d", typ)
	}
	off := 0
	if _, err := readUint32(body, &off); err != nil {
		return sftpStatInfo{}, err
	}
	return readAttrs(body, &off)
}

func (s *sftpSession) openHandle(p string, pflags uint32, perm uint32) (string, error) {
	var b bytes.Buffer
	putUint32(&b, s.nextID())
	putString(&b, p)
	putUint32(&b, pflags)
	if perm != 0 {
		putUint32(&b, sftpAttrPermissions)
		putUint32(&b, perm)
	} else {
		putUint32(&b, 0)
	}
	if err := s.sendPacket(sftpOpen, b.Bytes()); err != nil {
		return "", err
	}
	typ, body, err := s.recvPacket()
	if err != nil {
		return "", err
	}
	if typ == sftpStatus {
		return "", parseStatus(body)
	}
	if typ != sftpHandle {
		return "", fmt.Errorf("OPEN 意外响应 type=%d", typ)
	}
	off := 0
	if _, err := readUint32(body, &off); err != nil {
		return "", err
	}
	return readString(body, &off)
}

func (s *sftpSession) closeHandle(handle string) error {
	var b bytes.Buffer
	putUint32(&b, s.nextID())
	putString(&b, handle)
	if err := s.sendPacket(sftpClose, b.Bytes()); err != nil {
		return err
	}
	typ, body, err := s.recvPacket()
	if err != nil {
		return err
	}
	if typ == sftpStatus {
		return parseStatus(body)
	}
	return nil
}

func (s *sftpSession) readChunk(handle string, offset uint64, length uint32) ([]byte, bool, error) {
	var b bytes.Buffer
	putUint32(&b, s.nextID())
	putString(&b, handle)
	putUint64(&b, offset)
	putUint32(&b, length)
	if err := s.sendPacket(sftpRead, b.Bytes()); err != nil {
		return nil, false, err
	}
	typ, body, err := s.recvPacket()
	if err != nil {
		return nil, false, err
	}
	if typ == sftpStatus {
		sErr := parseStatus(body)
		var stErr *sftpStatusErr
		if errors.As(sErr, &stErr) && stErr.code == sftpStatusEOF {
			return nil, true, nil
		}
		return nil, false, sErr
	}
	if typ != sftpData {
		return nil, false, fmt.Errorf("READ 意外响应 type=%d", typ)
	}
	off := 0
	if _, err := readUint32(body, &off); err != nil {
		return nil, false, err
	}
	chunk, err := readBytes(body, &off)
	if err != nil {
		return nil, false, err
	}
	return chunk, false, nil
}

func (s *sftpSession) writeChunk(handle string, offset uint64, chunk []byte) error {
	var b bytes.Buffer
	putUint32(&b, s.nextID())
	putString(&b, handle)
	putUint64(&b, offset)
	putUint32(&b, uint32(len(chunk)))
	b.Write(chunk)
	if err := s.sendPacket(sftpWrite, b.Bytes()); err != nil {
		return err
	}
	typ, body, err := s.recvPacket()
	if err != nil {
		return err
	}
	if typ == sftpStatus {
		return parseStatus(body)
	}
	return fmt.Errorf("WRITE 意外响应 type=%d", typ)
}

func (s *sftpSession) removeFile(p string) error {
	var b bytes.Buffer
	putUint32(&b, s.nextID())
	putString(&b, p)
	if err := s.sendPacket(sftpRemove, b.Bytes()); err != nil {
		return err
	}
	typ, body, err := s.recvPacket()
	if err != nil {
		return err
	}
	if typ == sftpStatus {
		return parseStatus(body)
	}
	return nil
}

func (s *sftpSession) renameFile(oldPath, newPath string) error {
	var b bytes.Buffer
	putUint32(&b, s.nextID())
	putString(&b, oldPath)
	putString(&b, newPath)
	if err := s.sendPacket(sftpRename, b.Bytes()); err != nil {
		return err
	}
	typ, body, err := s.recvPacket()
	if err != nil {
		return err
	}
	if typ == sftpStatus {
		return parseStatus(body)
	}
	return nil
}

func (s *sftpSession) copyRemoteToBackup(srcPath, bakPath string) error {
	inH, err := s.openHandle(srcPath, sftpFlagRead, 0)
	if err != nil {
		return err
	}
	defer func() { _ = s.closeHandle(inH) }()

	outH, err := s.openHandle(bakPath, sftpFlagWrite|sftpFlagCreat|sftpFlagTrunc, 0o600)
	if err != nil {
		return err
	}
	closedOut := false
	defer func() {
		if !closedOut {
			_ = s.closeHandle(outH)
		}
	}()

	var offset uint64
	for {
		chunk, eof, rErr := s.readChunk(inH, offset, sftpChunkBytes)
		if rErr != nil {
			return rErr
		}
		if len(chunk) > 0 {
			if wErr := s.writeChunk(outH, offset, chunk); wErr != nil {
				return wErr
			}
			offset += uint64(len(chunk))
		}
		if eof {
			break
		}
	}
	closedOut = true
	return s.closeHandle(outH)
}

func (m *Manager) withSFTP(ctx context.Context, h HostEntry, fn func(s *sftpSession) error) error {
	for attempt := 0; attempt < 2; attempt++ {
		pc, reused, err := m.acquireClient(ctx, h)
		if err != nil {
			return err
		}
		sess, oErr := openSFTPSession(ctx, pc.client)
		if oErr != nil {
			m.releaseClient(pc, reused && attempt == 0)
			if reused && attempt == 0 {
				m.poolMu.Lock()
				m.reconnects++
				m.poolMu.Unlock()
				continue
			}
			return oErr
		}
		done := make(chan struct{})
		go func() {
			select {
			case <-ctx.Done():
				sess.close()
			case <-done:
			}
		}()
		runErr := fn(sess)
		close(done)
		sess.close()
		m.releaseClient(pc, false)
		return runErr
	}
	return errors.New("SFTP 会话重连后仍失败")
}

// ListDir lists entries of a remote directory over pooled SFTP without requiring shell quoting.
func (m *Manager) ListDir(ctx context.Context, idOrName, remotePath string) (RemoteDirListing, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return RemoteDirListing{}, err
	}
	if err := validateControlFree(remotePath, "远端路径"); err != nil {
		return RemoteDirListing{}, err
	}
	cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	var out RemoteDirListing
	err = m.withSFTP(cctx, h, func(s *sftpSession) error {
		resolved, rErr := s.resolvePath(remotePath)
		if rErr != nil {
			return rErr
		}
		var b bytes.Buffer
		putUint32(&b, s.nextID())
		putString(&b, resolved)
		if err := s.sendPacket(sftpOpendir, b.Bytes()); err != nil {
			return err
		}
		typ, body, err := s.recvPacket()
		if err != nil {
			return err
		}
		if typ == sftpStatus {
			return parseStatus(body)
		}
		if typ != sftpHandle {
			return fmt.Errorf("OPENDIR 意外响应 type=%d", typ)
		}
		off := 0
		if _, err := readUint32(body, &off); err != nil {
			return err
		}
		dirHandle, err := readString(body, &off)
		if err != nil {
			return err
		}
		defer func() { _ = s.closeHandle(dirHandle) }()

		entries := make([]RemoteFileEntry, 0, 32)
		for len(entries) < 500 {
			var rb bytes.Buffer
			putUint32(&rb, s.nextID())
			putString(&rb, dirHandle)
			if err := s.sendPacket(sftpReaddir, rb.Bytes()); err != nil {
				return err
			}
			rt, rBody, err := s.recvPacket()
			if err != nil {
				return err
			}
			if rt == sftpStatus {
				sErr := parseStatus(rBody)
				var stErr *sftpStatusErr
				if errors.As(sErr, &stErr) && stErr.code == sftpStatusEOF {
					break
				}
				return sErr
			}
			if rt != sftpName {
				return fmt.Errorf("READDIR 意外响应 type=%d", rt)
			}
			roff := 0
			if _, err := readUint32(rBody, &roff); err != nil {
				return err
			}
			cnt, err := readUint32(rBody, &roff)
			if err != nil {
				return err
			}
			for i := uint32(0); i < cnt; i++ {
				name, err := readString(rBody, &roff)
				if err != nil {
					return err
				}
				if _, err := readString(rBody, &roff); err != nil { // longname
					return err
				}
				attrs, err := readAttrs(rBody, &roff)
				if err != nil {
					return err
				}
				if name == "." || name == ".." || name == "" {
					continue
				}
				full := path.Join(resolved, name)
				isDir := attrs.isDir()
				isLink := attrs.isSymlink()
				if isLink {
					if targetSt, stErr := s.stat(full, true); stErr == nil && targetSt.isDir() {
						isDir = true
					}
				}
				entries = append(entries, RemoteFileEntry{
					Name:      name,
					Path:      full,
					IsDir:     isDir,
					IsSymlink: isLink,
					Size:      int64(attrs.size),
					Mode:      formatUnixPerm(attrs.perm),
					ModTime:   formatUnixTime(attrs.mtime),
				})
			}
		}
		sort.Slice(entries, func(i, j int) bool {
			if entries[i].IsDir != entries[j].IsDir {
				return entries[i].IsDir
			}
			return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
		})
		out = RemoteDirListing{
			HostID:  h.ID,
			Path:    resolved,
			Entries: entries,
		}
		return nil
	})
	return out, err
}

// ReadRemoteFile reads a remote text or config file over pooled SFTP up to maxBytes.
func (m *Manager) ReadRemoteFile(ctx context.Context, idOrName, remotePath string, maxBytes int64) (RemoteFileContent, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return RemoteFileContent{}, err
	}
	if strings.TrimSpace(remotePath) == "" {
		return RemoteFileContent{}, safety.NewInvalidError("请指定要读取的远端文件路径")
	}
	if err := validateControlFree(remotePath, "远端文件路径"); err != nil {
		return RemoteFileContent{}, err
	}
	if maxBytes <= 0 || maxBytes > 2*1024*1024 {
		maxBytes = 512 * 1024
	}
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	var out RemoteFileContent
	err = m.withSFTP(cctx, h, func(s *sftpSession) error {
		resolved, rErr := s.resolvePath(remotePath)
		if rErr != nil {
			return rErr
		}
		st, stErr := s.stat(resolved, true)
		if stErr != nil {
			return stErr
		}
		if st.isDir() {
			return safety.NewInvalidError("目标路径是目录，不能按文件读取: " + resolved)
		}
		handle, oErr := s.openHandle(resolved, sftpFlagRead, 0)
		if oErr != nil {
			return oErr
		}
		defer func() { _ = s.closeHandle(handle) }()

		var buf bytes.Buffer
		var offset uint64
		truncated := false
		for int64(buf.Len()) < maxBytes {
			want := uint32(min(int64(sftpChunkBytes), maxBytes-int64(buf.Len())))
			chunk, eof, cErr := s.readChunk(handle, offset, want)
			if cErr != nil {
				return cErr
			}
			if len(chunk) > 0 {
				buf.Write(chunk)
				offset += uint64(len(chunk))
			}
			if eof {
				break
			}
		}
		if int64(st.size) > int64(buf.Len()) {
			truncated = true
		}
		rawBytes := buf.Bytes()
		isBinary := bytes.IndexByte(rawBytes, 0) >= 0 || !utf8.Valid(rawBytes)
		content := ""
		if !isBinary {
			content = string(rawBytes)
		}
		out = RemoteFileContent{
			HostID:    h.ID,
			Path:      resolved,
			Size:      int64(st.size),
			Mode:      formatUnixPerm(st.perm),
			ModTime:   formatUnixTime(st.mtime),
			Binary:    isBinary,
			Truncated: truncated,
			Content:   content,
		}
		return nil
	})
	return out, err
}

// WriteRemoteFile writes UTF-8 or raw content to a remote path over pooled SFTP, backing up any existing target to .berth-bak first.
func (m *Manager) WriteRemoteFile(ctx context.Context, idOrName, remotePath string, content []byte, backup bool, tok safety.ConfirmToken) (RemoteTransferResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "写入远程主机文件")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return RemoteTransferResult{}, err
	}
	if strings.TrimSpace(remotePath) == "" {
		retErr = safety.NewInvalidError("请指定远端目标文件路径")
		return RemoteTransferResult{}, retErr
	}
	if err := validateControlFree(remotePath, "远端文件路径"); err != nil {
		retErr = err
		return RemoteTransferResult{}, err
	}
	if (h.RequireConfirm || h.EnvTag == "prod") && !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, fmt.Sprintf("写入远程主机 %s 文件 %s", h.Name, remotePath)); err != nil {
			retErr = err
			return RemoteTransferResult{}, err
		}
	}

	start := time.Now()
	cctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()

	var res RemoteTransferResult
	err = m.withSFTP(cctx, h, func(s *sftpSession) error {
		resolved, rErr := s.resolvePath(remotePath)
		if rErr != nil {
			return rErr
		}
		perm := uint32(0o644)
		bakPath := ""
		if existing, stErr := s.stat(resolved, true); stErr == nil {
			if existing.isDir() {
				return safety.NewInvalidError("目标路径是目录: " + resolved)
			}
			if existing.perm&0o7777 != 0 {
				perm = existing.perm & 0o7777
			}
			if backup {
				bakPath = resolved + ".berth-bak"
				if bErr := s.copyRemoteToBackup(resolved, bakPath); bErr != nil {
					return fmt.Errorf("备份远端文件 %s 失败: %w", bakPath, bErr)
				}
			}
		}

		handle, oErr := s.openHandle(resolved, sftpFlagWrite|sftpFlagCreat|sftpFlagTrunc, perm)
		if oErr != nil {
			return oErr
		}
		var offset uint64
		for offset < uint64(len(content)) {
			end := min(len(content), int(offset)+sftpChunkBytes)
			if wErr := s.writeChunk(handle, offset, content[offset:end]); wErr != nil {
				_ = s.closeHandle(handle)
				return wErr
			}
			offset = uint64(end)
		}
		if cErr := s.closeHandle(handle); cErr != nil {
			return cErr
		}
		res = RemoteTransferResult{
			HostID:     h.ID,
			Direction:  "write",
			RemotePath: resolved,
			BackupPath: bakPath,
			Bytes:      int64(len(content)),
			DurationMS: time.Since(start).Milliseconds(),
		}
		return nil
	})
	if err != nil {
		retErr = err
		return RemoteTransferResult{}, err
	}
	m.tel.Audit(ctx, "写入远程主机文件", "sftp_write", h.ID+":"+res.RemotePath, "ok", map[string]string{
		"bytes":  fmt.Sprintf("%d", res.Bytes),
		"backup": res.BackupPath,
	})
	return res, nil
}

// UploadFile streams a local file to a remote path over pooled SFTP with optional .berth-bak backup.
func (m *Manager) UploadFile(ctx context.Context, idOrName, localPath, remotePath string, backup bool, tok safety.ConfirmToken) (RemoteTransferResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "上传文件至远程主机")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return RemoteTransferResult{}, err
	}
	cleanLocal := strings.TrimSpace(localPath)
	if cleanLocal == "" || strings.TrimSpace(remotePath) == "" {
		retErr = safety.NewInvalidError("请同时指定本地源文件路径与远端目标路径")
		return RemoteTransferResult{}, retErr
	}
	if err := validateControlFree(remotePath, "远端路径"); err != nil {
		retErr = err
		return RemoteTransferResult{}, err
	}
	if (h.RequireConfirm || h.EnvTag == "prod") && !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, fmt.Sprintf("上传本地文件至远程主机 %s (%s)", h.Name, remotePath)); err != nil {
			retErr = err
			return RemoteTransferResult{}, err
		}
	}

	stLocal, err := os.Stat(cleanLocal)
	if err != nil {
		retErr = err
		return RemoteTransferResult{}, fmt.Errorf("读取本地源文件失败: %w", err)
	}
	if stLocal.IsDir() {
		retErr = safety.NewInvalidError("暂不支持直接上传整个目录，请先打包或指定单个文件")
		return RemoteTransferResult{}, retErr
	}
	if stLocal.Size() > 512*1024*1024 {
		retErr = safety.NewInvalidError("单次 SFTP 上传文件不能超过 512 MiB")
		return RemoteTransferResult{}, retErr
	}
	f, err := os.Open(cleanLocal)
	if err != nil {
		retErr = err
		return RemoteTransferResult{}, err
	}
	defer f.Close()

	start := time.Now()
	cctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	var res RemoteTransferResult
	err = m.withSFTP(cctx, h, func(s *sftpSession) error {
		resolved, rErr := s.resolvePath(remotePath)
		if rErr != nil {
			return rErr
		}
		if strings.HasSuffix(remotePath, "/") {
			resolved = path.Join(resolved, filepath.Base(cleanLocal))
		} else if existing, stErr := s.stat(resolved, true); stErr == nil && existing.isDir() {
			resolved = path.Join(resolved, filepath.Base(cleanLocal))
		}

		perm := uint32(0o644)
		if stLocal.Mode().Perm()&0o111 != 0 {
			perm = 0o755
		}
		bakPath := ""
		if existing, stErr := s.stat(resolved, true); stErr == nil && !existing.isDir() {
			if existing.perm&0o7777 != 0 {
				perm = existing.perm & 0o7777
			}
			if backup {
				bakPath = resolved + ".berth-bak"
				if bErr := s.copyRemoteToBackup(resolved, bakPath); bErr != nil {
					return fmt.Errorf("备份远端旧文件 %s 失败: %w", bakPath, bErr)
				}
			}
		}

		if _, sErr := f.Seek(0, io.SeekStart); sErr != nil {
			return sErr
		}
		handle, oErr := s.openHandle(resolved, sftpFlagWrite|sftpFlagCreat|sftpFlagTrunc, perm)
		if oErr != nil {
			return oErr
		}
		buf := make([]byte, sftpChunkBytes)
		var offset uint64
		for {
			n, rErr := f.Read(buf)
			if n > 0 {
				if wErr := s.writeChunk(handle, offset, buf[:n]); wErr != nil {
					_ = s.closeHandle(handle)
					return wErr
				}
				offset += uint64(n)
			}
			if errors.Is(rErr, io.EOF) {
				break
			}
			if rErr != nil {
				_ = s.closeHandle(handle)
				return rErr
			}
		}
		if cErr := s.closeHandle(handle); cErr != nil {
			return cErr
		}
		res = RemoteTransferResult{
			HostID:     h.ID,
			Direction:  "upload",
			LocalPath:  cleanLocal,
			RemotePath: resolved,
			BackupPath: bakPath,
			Bytes:      int64(offset),
			DurationMS: time.Since(start).Milliseconds(),
		}
		return nil
	})
	if err != nil {
		retErr = err
		return RemoteTransferResult{}, err
	}
	m.tel.Audit(ctx, "上传文件至远程主机", "sftp_upload", h.ID+":"+res.RemotePath, "ok", map[string]string{
		"bytes": fmt.Sprintf("%d", res.Bytes),
	})
	return res, nil
}

// DownloadFile downloads a remote file over pooled SFTP into a local path under pre-write Journal protection.
func (m *Manager) DownloadFile(ctx context.Context, idOrName, remotePath, localPath string, tok safety.ConfirmToken) (RemoteTransferResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "从远程主机下载文件")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "下载远程主机文件至本地"); err != nil {
		retErr = err
		return RemoteTransferResult{}, err
	}
	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return RemoteTransferResult{}, err
	}
	if strings.TrimSpace(remotePath) == "" || strings.TrimSpace(localPath) == "" {
		retErr = safety.NewInvalidError("请同时指定远端源文件路径与本地目标路径")
		return RemoteTransferResult{}, retErr
	}
	if err := validateControlFree(remotePath, "远端路径"); err != nil {
		retErr = err
		return RemoteTransferResult{}, err
	}

	targetLocal := strings.TrimSpace(localPath)
	if st, sErr := os.Stat(targetLocal); sErr == nil && st.IsDir() {
		targetLocal = filepath.Join(targetLocal, path.Base(remotePath))
	}
	absLocal, err := filepath.Abs(targetLocal)
	if err != nil {
		retErr = err
		return RemoteTransferResult{}, err
	}

	start := time.Now()
	cctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	var resolvedRemote string
	var downloaded []byte
	err = m.withSFTP(cctx, h, func(s *sftpSession) error {
		var rErr error
		resolvedRemote, rErr = s.resolvePath(remotePath)
		if rErr != nil {
			return rErr
		}
		st, stErr := s.stat(resolvedRemote, true)
		if stErr != nil {
			return stErr
		}
		if st.isDir() {
			return safety.NewInvalidError("远端目标是目录，请指定具体文件: " + resolvedRemote)
		}
		if st.size > 128*1024*1024 {
			return safety.NewInvalidError("单次下载文件超过 128 MiB 上限")
		}
		handle, oErr := s.openHandle(resolvedRemote, sftpFlagRead, 0)
		if oErr != nil {
			return oErr
		}
		defer func() { _ = s.closeHandle(handle) }()

		var buf bytes.Buffer
		var offset uint64
		for {
			chunk, eof, cErr := s.readChunk(handle, offset, sftpChunkBytes)
			if cErr != nil {
				return cErr
			}
			if len(chunk) > 0 {
				buf.Write(chunk)
				offset += uint64(len(chunk))
			}
			if eof {
				break
			}
		}
		downloaded = buf.Bytes()
		return nil
	})
	if err != nil {
		retErr = err
		return RemoteTransferResult{}, err
	}

	prevLocal, prevErr := os.ReadFile(absLocal)
	backupPayload := sshFileBackupPayload{
		Path:    absLocal,
		Existed: prevErr == nil && len(prevLocal) <= 2*1024*1024,
	}
	if backupPayload.Existed {
		backupPayload.BeforeBase64 = base64.StdEncoding.EncodeToString(prevLocal)
	}
	_, jErr := safety.RunJournaled(ctx, m.dataDir, "下载远程文件 "+path.Base(resolvedRemote), telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "ssh_sftp_download",
		Target:  absLocal,
		Summary: "保存远端下载文件 " + absLocal,
		Payload: backupPayload,
		Apply: func(context.Context) error {
			if err := os.MkdirAll(filepath.Dir(absLocal), 0o755); err != nil {
				return err
			}
			return safety.WriteFileAtomic(absLocal, downloaded, 0o644)
		},
		Rollback: func(context.Context) error {
			if prevErr != nil {
				if rmErr := os.Remove(absLocal); rmErr != nil && !os.IsNotExist(rmErr) {
					return rmErr
				}
				return nil
			}
			return safety.WriteFileAtomic(absLocal, prevLocal, 0o644)
		},
	}})
	if jErr != nil {
		retErr = jErr
		return RemoteTransferResult{}, jErr
	}

	res := RemoteTransferResult{
		HostID:     h.ID,
		Direction:  "download",
		LocalPath:  absLocal,
		RemotePath: resolvedRemote,
		Bytes:      int64(len(downloaded)),
		DurationMS: time.Since(start).Milliseconds(),
	}
	m.tel.Audit(ctx, "从远程主机下载文件", "sftp_download", h.ID+":"+resolvedRemote, "ok", map[string]string{
		"bytes": fmt.Sprintf("%d", res.Bytes),
		"local": absLocal,
	})
	return res, nil
}

func (s *sftpSession) mkdir(p string, perm uint32) error {
	var b bytes.Buffer
	putUint32(&b, s.nextID())
	putString(&b, p)
	if perm != 0 {
		putUint32(&b, sftpAttrPermissions)
		putUint32(&b, perm)
	} else {
		putUint32(&b, 0)
	}
	if err := s.sendPacket(sftpMkdir, b.Bytes()); err != nil {
		return err
	}
	typ, body, err := s.recvPacket()
	if err != nil {
		return err
	}
	if typ != sftpStatus {
		return fmt.Errorf("MKDIR 意外响应 type=%d", typ)
	}
	return parseStatus(body)
}

func (s *sftpSession) removePath(p string, isDir bool) error {
	var b bytes.Buffer
	putUint32(&b, s.nextID())
	putString(&b, p)
	op := byte(sftpRemove)
	if isDir {
		op = sftpRmdir
	}
	if err := s.sendPacket(op, b.Bytes()); err != nil {
		return err
	}
	typ, body, err := s.recvPacket()
	if err != nil {
		return err
	}
	if typ != sftpStatus {
		return fmt.Errorf("REMOVE 意外响应 type=%d", typ)
	}
	return parseStatus(body)
}

func (s *sftpSession) renamePath(oldPath, newPath string) error {
	var b bytes.Buffer
	putUint32(&b, s.nextID())
	putString(&b, oldPath)
	putString(&b, newPath)
	if err := s.sendPacket(sftpRename, b.Bytes()); err != nil {
		return err
	}
	typ, body, err := s.recvPacket()
	if err != nil {
		return err
	}
	if typ != sftpStatus {
		return fmt.Errorf("RENAME 意外响应 type=%d", typ)
	}
	return parseStatus(body)
}

func (s *sftpSession) chmodPath(p string, perm uint32) error {
	var b bytes.Buffer
	putUint32(&b, s.nextID())
	putString(&b, p)
	putUint32(&b, sftpAttrPermissions)
	putUint32(&b, perm)
	if err := s.sendPacket(sftpSetStat, b.Bytes()); err != nil {
		return err
	}
	typ, body, err := s.recvPacket()
	if err != nil {
		return err
	}
	if typ != sftpStatus {
		return fmt.Errorf("SETSTAT 意外响应 type=%d", typ)
	}
	return parseStatus(body)
}

// MkdirRemote creates a directory on the remote host over SFTP v3.
func (m *Manager) MkdirRemote(ctx context.Context, idOrName, remotePath string, tok safety.ConfirmToken) (string, error) {
	ctx, span := m.tel.StartFlow(ctx, "写入远程主机文件")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return "", err
	}
	if strings.TrimSpace(remotePath) == "" {
		retErr = safety.NewInvalidError("请指定要创建的远端目录路径")
		return "", retErr
	}
	if err := validateControlFree(remotePath, "远端目录路径"); err != nil {
		retErr = err
		return "", err
	}
	if (h.RequireConfirm || h.EnvTag == "prod") && !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, fmt.Sprintf("在远程主机 %s 创建目录 %s", h.Name, remotePath)); err != nil {
			retErr = err
			return "", err
		}
	}
	var created string
	err = m.withSFTP(ctx, h, func(s *sftpSession) error {
		resolved, rErr := s.resolvePath(remotePath)
		if rErr != nil {
			return rErr
		}
		if err := s.mkdir(resolved, 0o755); err != nil {
			return err
		}
		created = resolved
		return nil
	})
	if err != nil {
		retErr = err
		return "", err
	}
	m.tel.Audit(ctx, "写入远程主机文件", "sftp_mkdir", h.ID+":"+created, "ok", nil)
	return created, nil
}

// RenameRemote renames or moves a remote file or directory over SFTP v3.
func (m *Manager) RenameRemote(ctx context.Context, idOrName, oldPath, newPath string, tok safety.ConfirmToken) (string, error) {
	ctx, span := m.tel.StartFlow(ctx, "写入远程主机文件")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return "", err
	}
	if strings.TrimSpace(oldPath) == "" || strings.TrimSpace(newPath) == "" {
		retErr = safety.NewInvalidError("请同时指定原路径与新路径")
		return "", retErr
	}
	if err := validateControlFree(oldPath, "原路径"); err != nil {
		retErr = err
		return "", err
	}
	if err := validateControlFree(newPath, "新路径"); err != nil {
		retErr = err
		return "", err
	}
	if (h.RequireConfirm || h.EnvTag == "prod") && !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, fmt.Sprintf("在远程主机 %s 重命名 %s -> %s", h.Name, oldPath, newPath)); err != nil {
			retErr = err
			return "", err
		}
	}
	var dst string
	err = m.withSFTP(ctx, h, func(s *sftpSession) error {
		srcResolved, rErr := s.resolvePath(oldPath)
		if rErr != nil {
			return rErr
		}
		dstResolved := strings.TrimSpace(newPath)
		if !strings.HasPrefix(dstResolved, "/") && !strings.HasPrefix(dstResolved, "~/") {
			dstResolved = path.Join(path.Dir(srcResolved), dstResolved)
		} else {
			var err2 error
			dstResolved, err2 = s.resolvePath(dstResolved)
			if err2 != nil {
				return err2
			}
		}
		if err := s.renamePath(srcResolved, dstResolved); err != nil {
			return err
		}
		dst = dstResolved
		return nil
	})
	if err != nil {
		retErr = err
		return "", err
	}
	m.tel.Audit(ctx, "写入远程主机文件", "sftp_rename", h.ID+":"+dst, "ok", nil)
	return dst, nil
}

// RemoveRemote removes a remote file or empty directory over SFTP v3 (always requires confirmation).
func (m *Manager) RemoveRemote(ctx context.Context, idOrName, remotePath string, tok safety.ConfirmToken) error {
	ctx, span := m.tel.StartFlow(ctx, "写入远程主机文件")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "删除远程主机文件或目录"); err != nil {
		retErr = err
		return err
	}
	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return err
	}
	if strings.TrimSpace(remotePath) == "" {
		retErr = safety.NewInvalidError("请指定要删除的远端路径")
		return retErr
	}
	if err := validateControlFree(remotePath, "远端路径"); err != nil {
		retErr = err
		return err
	}
	var resolved string
	err = m.withSFTP(ctx, h, func(s *sftpSession) error {
		var rErr error
		resolved, rErr = s.resolvePath(remotePath)
		if rErr != nil {
			return rErr
		}
		if resolved == "/" || resolved == "." {
			return safety.NewBlockedError("sftp_refuse_root", "拒绝删除远端根目录")
		}
		st, stErr := s.stat(resolved, false)
		if stErr != nil {
			return stErr
		}
		return s.removePath(resolved, st.isDir())
	})
	if err != nil {
		retErr = err
		return err
	}
	m.tel.Audit(ctx, "写入远程主机文件", "sftp_remove", h.ID+":"+resolved, "ok", nil)
	return nil
}

// ChmodRemote updates POSIX permissions (e.g. "0644" or "755") on a remote file or directory over SFTP v3.
func (m *Manager) ChmodRemote(ctx context.Context, idOrName, remotePath, modeOctal string, tok safety.ConfirmToken) error {
	ctx, span := m.tel.StartFlow(ctx, "写入远程主机文件")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return err
	}
	cleanMode := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(modeOctal)), "0o")
	var perm uint64
	if _, pErr := fmt.Sscanf(cleanMode, "%o", &perm); pErr != nil || perm > 0o7777 {
		retErr = safety.NewInvalidError("无效的八进制权限（如 644、755、0600）: " + modeOctal)
		return retErr
	}
	if err := validateControlFree(remotePath, "远端路径"); err != nil {
		retErr = err
		return err
	}
	if (h.RequireConfirm || h.EnvTag == "prod") && !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, fmt.Sprintf("修改远程主机 %s 文件权限 %s -> %04o", h.Name, remotePath, perm)); err != nil {
			retErr = err
			return err
		}
	}
	var resolved string
	err = m.withSFTP(ctx, h, func(s *sftpSession) error {
		var rErr error
		resolved, rErr = s.resolvePath(remotePath)
		if rErr != nil {
			return rErr
		}
		return s.chmodPath(resolved, uint32(perm))
	})
	if err != nil {
		retErr = err
		return err
	}
	m.tel.Audit(ctx, "写入远程主机文件", "sftp_chmod", h.ID+":"+resolved, "ok", map[string]string{
		"mode": fmt.Sprintf("%04o", perm),
	})
	return nil
}
