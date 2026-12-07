package sshtest

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	gossh "golang.org/x/crypto/ssh"
)

const (
	sftpInit     = 1
	sftpVersion  = 2
	sftpOpen     = 3
	sftpClose    = 4
	sftpRead     = 5
	sftpWrite    = 6
	sftpLstat    = 7
	sftpFstat    = 8
	sftpSetStat  = 9
	sftpFSetStat = 10
	sftpOpendir  = 11
	sftpReaddir  = 12
	sftpRemove   = 13
	sftpMkdir    = 14
	sftpRmdir    = 15
	sftpRealpath = 16
	sftpStat     = 17
	sftpRename   = 18

	sftpStatus = 101
	sftpHandle = 102
	sftpData   = 103
	sftpName   = 104
	sftpAttrs  = 105

	sftpStatusOK     = 0
	sftpStatusEOF    = 1
	sftpStatusNoSuch = 2

	sftpAttrSize        = 0x00000001
	sftpAttrPermissions = 0x00000004
	sftpAttrAcModTime   = 0x00000008

	sftpFlagCreat    = 0x00000008
	sftpFlagTrunc    = 0x00000010
	maxSFTPFileBytes = uint64(64 << 20)
)

type sftpHandleState struct {
	isDir   bool
	path    string
	rawPath string
	dirRead bool
}

type sftpBackend struct {
	rootDir string
	root    *os.Root
	rootErr error
	mu      sync.Mutex
	files   map[string][]byte
	dirs    map[string]bool
	modes   map[string]uint32
	handles map[string]*sftpHandleState
	nextHID int
}

func newSFTPBackend(rootDir string) *sftpBackend {
	b := &sftpBackend{
		rootDir: rootDir,
		files: map[string][]byte{
			"/etc/nginx/nginx.conf": []byte("worker_processes auto;\n"),
		},
		dirs: map[string]bool{
			"/":          true,
			"/etc":       true,
			"/etc/nginx": true,
			"/srv":       true,
			"/tmp":       true,
		},
		modes:   map[string]uint32{},
		handles: map[string]*sftpHandleState{},
	}
	if rootDir != "" {
		if err := os.MkdirAll(rootDir, 0o755); err != nil {
			b.rootErr = err
		} else {
			rt, rErr := os.OpenRoot(rootDir)
			b.root = rt
			b.rootErr = rErr
		}
	}
	return b
}

func (s *sftpBackend) activeRoot() (*os.Root, error) {
	if s.rootErr != nil {
		return nil, s.rootErr
	}
	if s.root == nil {
		return nil, fmt.Errorf("sandbox os.Root unavailable")
	}
	return s.root, nil
}

func (s *sftpBackend) close() error {
	s.mu.Lock()
	rt := s.root
	s.root = nil
	s.mu.Unlock()
	if rt != nil {
		return rt.Close()
	}
	return nil
}

func cleanPOSIXPath(p string) string {
	p = strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	if p == "" || p == "." {
		return "/"
	}
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	return path.Clean(p)
}

func cleanRootRelPath(relOrPosixPath string) (string, error) {
	raw := strings.ReplaceAll(strings.TrimSpace(relOrPosixPath), "\\", "/")
	if strings.ContainsRune(raw, 0) || filepath.VolumeName(relOrPosixPath) != "" {
		return "", fmt.Errorf("invalid path in sandbox root")
	}

	var rel string
	switch {
	case raw == "" || raw == "." || raw == "/":
		return ".", nil
	case strings.HasPrefix(raw, "/"):
		for _, seg := range strings.Split(strings.TrimPrefix(raw, "/"), "/") {
			if seg == ".." {
				return "", fmt.Errorf("path escapes root")
			}
		}
		cleaned := path.Clean(raw)
		rel = strings.TrimPrefix(cleaned, "/")
	default:
		for _, seg := range strings.Split(raw, "/") {
			if seg == ".." {
				return "", fmt.Errorf("path escapes root")
			}
		}
		cleaned := path.Clean(raw)
		if cleaned == ".." || strings.HasPrefix(cleaned, "../") {
			return "", fmt.Errorf("path escapes root")
		}
		if cleaned != "." {
			rel = cleaned
		}
	}
	if rel == "" {
		return ".", nil
	}
	return rel, nil
}

func validateNoSymlinksUnderRoot(rt *os.Root, rel string) error {
	if rel == "." || rel == "" {
		return nil
	}
	cur := ""
	for _, part := range strings.Split(rel, "/") {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			return fmt.Errorf("path escapes root")
		}
		if cur == "" {
			cur = part
		} else {
			cur += "/" + part
		}
		info, lErr := rt.Lstat(cur)
		if lErr == nil {
			if info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
				return fmt.Errorf("symlink or reparse point forbidden in sandbox root")
			}
			continue
		}
		if errors.Is(lErr, os.ErrNotExist) {
			break
		}
		return lErr
	}
	return nil
}

func resolveContainedDiskPath(rootDir, relOrPosixPath string) (string, error) {
	if strings.TrimSpace(rootDir) == "" {
		return "", fmt.Errorf("in-memory mode")
	}
	rel, err := cleanRootRelPath(relOrPosixPath)
	if err != nil {
		return "", err
	}
	rt, err := os.OpenRoot(rootDir)
	if err != nil {
		return "", err
	}
	defer func() { _ = rt.Close() }()
	if err := validateNoSymlinksUnderRoot(rt, rel); err != nil {
		return "", err
	}

	cleanRoot := filepath.Clean(rootDir)
	rootReal, err := filepath.EvalSymlinks(cleanRoot)
	if err != nil {
		return "", err
	}
	rootReal = filepath.Clean(rootReal)
	if rel == "." {
		return rootReal, nil
	}
	disk := filepath.Clean(filepath.Join(rootReal, filepath.FromSlash(rel)))
	if !isPathWithinRoot(rootReal, disk) {
		return "", fmt.Errorf("path escapes root")
	}
	return disk, nil
}

func isPathWithinRoot(rootReal, candidate string) bool {
	rel, err := filepath.Rel(rootReal, candidate)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return false
	}
	return true
}

func (s *sftpBackend) resolveRootRel(rawOrPosixPath string) (string, error) {
	if s.rootDir == "" {
		return "", fmt.Errorf("in-memory mode")
	}
	rt, err := s.activeRoot()
	if err != nil {
		return "", err
	}
	rel, err := cleanRootRelPath(rawOrPosixPath)
	if err != nil {
		return "", err
	}
	if err := validateNoSymlinksUnderRoot(rt, rel); err != nil {
		return "", err
	}
	return rel, nil
}

func (s *sftpBackend) serveChannel(ch gossh.Channel) {
	defer ch.Close()
	for {
		var lenBuf [4]byte
		if _, err := io.ReadFull(ch, lenBuf[:]); err != nil {
			return
		}
		pktLen := binary.BigEndian.Uint32(lenBuf[:])
		if pktLen == 0 || pktLen > 1<<20 {
			return
		}
		pkt := make([]byte, pktLen)
		if _, err := io.ReadFull(ch, pkt); err != nil {
			return
		}
		typ := pkt[0]
		if typ == sftpInit {
			var resp bytes.Buffer
			putPacketUint32(&resp, 3)
			_ = writeSFTPPacket(ch, sftpVersion, resp.Bytes())
			continue
		}
		if len(pkt) < 5 {
			continue
		}
		reqID := binary.BigEndian.Uint32(pkt[1:5])
		rest := pkt[5:]
		s.handlePacket(ch, typ, reqID, rest)
	}
}

func (s *sftpBackend) handlePacket(ch gossh.Channel, typ byte, reqID uint32, rest []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()

	switch typ {
	case sftpRealpath:
		off := 0
		rawPath, _ := readPacketString(rest, &off)
		clean := cleanPOSIXPath(rawPath)
		var payload bytes.Buffer
		putPacketUint32(&payload, reqID)
		putPacketUint32(&payload, 1)
		putPacketString(&payload, clean)
		putPacketString(&payload, clean)
		putPacketUint32(&payload, 0)
		_ = writeSFTPPacket(ch, sftpName, payload.Bytes())

	case sftpStat, sftpLstat:
		off := 0
		rawPath, _ := readPacketString(rest, &off)
		if s.rootDir != "" {
			if _, err := s.resolveRootRel(rawPath); err != nil {
				_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "invalid path")
				return
			}
		}
		s.replyStat(ch, reqID, cleanPOSIXPath(rawPath))

	case sftpFstat:
		off := 0
		hid, _ := readPacketString(rest, &off)
		h, ok := s.handles[hid]
		if !ok {
			_ = sendSFTPStatus(ch, reqID, 4, "bad handle")
			return
		}
		s.replyStat(ch, reqID, h.path)

	case sftpOpendir:
		off := 0
		rawPath, _ := readPacketString(rest, &off)
		if s.rootDir != "" {
			if _, err := s.resolveRootRel(rawPath); err != nil {
				_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "invalid path")
				return
			}
		}
		clean := cleanPOSIXPath(rawPath)
		if !s.isDir(clean) {
			_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "not a dir")
			return
		}
		hid := s.allocHandle(true, clean, rawPath)
		var payload bytes.Buffer
		putPacketUint32(&payload, reqID)
		putPacketString(&payload, hid)
		_ = writeSFTPPacket(ch, sftpHandle, payload.Bytes())

	case sftpReaddir:
		off := 0
		hid, _ := readPacketString(rest, &off)
		h, ok := s.handles[hid]
		if !ok || !h.isDir {
			_ = sendSFTPStatus(ch, reqID, 4, "bad dir handle")
			return
		}
		if h.dirRead {
			_ = sendSFTPStatus(ch, reqID, sftpStatusEOF, "eof")
			return
		}
		h.dirRead = true
		s.replyDirEntries(ch, reqID, h.path)

	case sftpOpen:
		off := 0
		rawPath, _ := readPacketString(rest, &off)
		pflags, _ := readPacketUint32(rest, &off)
		if s.rootDir != "" {
			if _, err := s.resolveRootRel(rawPath); err != nil {
				_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "invalid path")
				return
			}
		}
		clean := cleanPOSIXPath(rawPath)
		if !s.openFile(clean, pflags) {
			_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "no such file")
			return
		}
		hid := s.allocHandle(false, clean, rawPath)
		var payload bytes.Buffer
		putPacketUint32(&payload, reqID)
		putPacketString(&payload, hid)
		_ = writeSFTPPacket(ch, sftpHandle, payload.Bytes())

	case sftpRead:
		off := 0
		hid, _ := readPacketString(rest, &off)
		readOff, _ := readPacketUint64(rest, &off)
		maxLen, _ := readPacketUint32(rest, &off)
		h, ok := s.handles[hid]
		if !ok {
			_ = sendSFTPStatus(ch, reqID, 4, "bad handle")
			return
		}
		data, exists := s.readFileBytes(h.path)
		if !exists || readOff >= uint64(len(data)) {
			_ = sendSFTPStatus(ch, reqID, sftpStatusEOF, "eof")
			return
		}
		end := readOff + uint64(maxLen)
		if end > uint64(len(data)) {
			end = uint64(len(data))
		}
		chunk := data[readOff:end]
		var payload bytes.Buffer
		putPacketUint32(&payload, reqID)
		putPacketUint32(&payload, uint32(len(chunk)))
		payload.Write(chunk)
		_ = writeSFTPPacket(ch, sftpData, payload.Bytes())

	case sftpWrite:
		off := 0
		hid, okHID := readPacketString(rest, &off)
		writeOffU64, okOff := readPacketUint64(rest, &off)
		chunk, okChunk := readPacketBytes(rest, &off)
		if !okHID || !okOff || !okChunk {
			_ = sendSFTPStatus(ch, reqID, 4, "malformed write packet")
			return
		}
		if writeOffU64 > maxSFTPFileBytes || uint64(len(chunk)) > maxSFTPFileBytes-writeOffU64 {
			_ = sendSFTPStatus(ch, reqID, 4, fmt.Sprintf("write exceeds %d byte sandbox limit", maxSFTPFileBytes))
			return
		}
		h, ok := s.handles[hid]
		if !ok {
			_ = sendSFTPStatus(ch, reqID, 4, "bad handle")
			return
		}
		if err := s.writeFileChunk(h.path, writeOffU64, chunk); err != nil {
			_ = sendSFTPStatus(ch, reqID, 4, err.Error())
			return
		}
		_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "ok")

	case sftpClose:
		off := 0
		hid, _ := readPacketString(rest, &off)
		delete(s.handles, hid)
		_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "closed")

	case sftpRemove:
		off := 0
		rawPath, _ := readPacketString(rest, &off)
		if s.rootDir != "" {
			if _, err := s.resolveRootRel(rawPath); err != nil {
				_ = sendSFTPStatus(ch, reqID, 4, err.Error())
				return
			}
		}
		if err := s.removeFile(cleanPOSIXPath(rawPath)); err != nil {
			_ = sendSFTPStatus(ch, reqID, 4, err.Error())
			return
		}
		_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "removed")

	case sftpRename:
		off := 0
		oldRaw, _ := readPacketString(rest, &off)
		newRaw, _ := readPacketString(rest, &off)
		if s.rootDir != "" {
			if _, err := s.resolveRootRel(oldRaw); err != nil {
				_ = sendSFTPStatus(ch, reqID, 4, err.Error())
				return
			}
			if _, err := s.resolveRootRel(newRaw); err != nil {
				_ = sendSFTPStatus(ch, reqID, 4, err.Error())
				return
			}
		}
		if s.renamePath(cleanPOSIXPath(oldRaw), cleanPOSIXPath(newRaw)) {
			_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "renamed")
		} else {
			_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "missing src")
		}

	case sftpMkdir:
		off := 0
		rawPath, _ := readPacketString(rest, &off)
		if s.rootDir != "" {
			if _, err := s.resolveRootRel(rawPath); err != nil {
				_ = sendSFTPStatus(ch, reqID, 4, err.Error())
				return
			}
		}
		if err := s.mkdir(cleanPOSIXPath(rawPath)); err != nil {
			_ = sendSFTPStatus(ch, reqID, 4, err.Error())
			return
		}
		_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "mkdir ok")

	case sftpRmdir:
		off := 0
		rawPath, _ := readPacketString(rest, &off)
		if s.rootDir != "" {
			if _, err := s.resolveRootRel(rawPath); err != nil {
				_ = sendSFTPStatus(ch, reqID, 4, err.Error())
				return
			}
		}
		if err := s.rmdir(cleanPOSIXPath(rawPath)); err != nil {
			_ = sendSFTPStatus(ch, reqID, 4, err.Error())
			return
		}
		_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "rmdir ok")

	case sftpSetStat:
		off := 0
		rawPath, _ := readPacketString(rest, &off)
		flags, _ := readPacketUint32(rest, &off)
		clean := cleanPOSIXPath(rawPath)
		if s.rootDir != "" {
			rel, err := s.resolveRootRel(rawPath)
			if err != nil {
				_ = sendSFTPStatus(ch, reqID, 4, err.Error())
				return
			}
			if flags&sftpAttrPermissions != 0 {
				perm, _ := readPacketUint32(rest, &off)
				if rel != "." {
					if rt, rErr := s.activeRoot(); rErr == nil {
						_ = rt.Chmod(rel, os.FileMode(perm&0o7777))
					}
				}
				s.modes[clean] = perm
			}
			_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "setstat ok")
			return
		}
		if flags&sftpAttrPermissions != 0 {
			perm, _ := readPacketUint32(rest, &off)
			s.modes[clean] = perm
		}
		_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "setstat ok")

	case sftpFSetStat:
		off := 0
		hid, _ := readPacketString(rest, &off)
		flags, _ := readPacketUint32(rest, &off)
		h, ok := s.handles[hid]
		if !ok {
			_ = sendSFTPStatus(ch, reqID, 4, "bad handle")
			return
		}
		if flags&sftpAttrPermissions != 0 {
			perm, _ := readPacketUint32(rest, &off)
			if s.rootDir != "" {
				if rel, err := s.resolveRootRel(h.path); err == nil && rel != "." {
					if rt, rErr := s.activeRoot(); rErr == nil {
						_ = rt.Chmod(rel, os.FileMode(perm&0o7777))
					}
				}
			}
			s.modes[h.path] = perm
		}
		_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "fsetstat ok")

	default:
		_ = sendSFTPStatus(ch, reqID, 4, "unsupported")
	}
}

func (s *sftpBackend) allocHandle(isDir bool, p, rawPath string) string {
	s.nextHID++
	prefix := "f"
	if isDir {
		prefix = "d"
	}
	hid := fmt.Sprintf("%s%d", prefix, s.nextHID)
	s.handles[hid] = &sftpHandleState{isDir: isDir, path: p, rawPath: rawPath}
	return hid
}

func (s *sftpBackend) isDir(clean string) bool {
	if s.rootDir != "" {
		rt, err := s.activeRoot()
		if err != nil {
			return false
		}
		rel, err := s.resolveRootRel(clean)
		if err != nil {
			return false
		}
		st, err := rt.Lstat(rel)
		return err == nil && st.IsDir()
	}
	return s.dirs[clean]
}

func (s *sftpBackend) replyStat(ch gossh.Channel, reqID uint32, clean string) {
	if s.rootDir != "" {
		rt, err := s.activeRoot()
		if err != nil {
			_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "invalid root")
			return
		}
		rel, err := s.resolveRootRel(clean)
		if err != nil {
			_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "invalid path")
			return
		}
		st, err := rt.Lstat(rel)
		if err != nil || st.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "no such file")
			return
		}
		mode := uint32(0o100644)
		size := uint64(st.Size())
		if st.IsDir() {
			mode = 0o040755
			size = 0
		}
		if override, ok := s.modes[clean]; ok {
			mode = (mode &^ 0o7777) | (override & 0o7777)
		}
		_ = sendSFTPAttrs(ch, reqID, size, mode, uint32(st.ModTime().Unix()))
		return
	}
	if s.dirs[clean] {
		_ = sendSFTPAttrs(ch, reqID, 0, 0o040755, uint32(time.Now().Unix()))
	} else if data, ok := s.files[clean]; ok {
		mode := uint32(0o100644)
		if override, ok := s.modes[clean]; ok {
			mode = 0o100000 | (override & 0o7777)
		}
		_ = sendSFTPAttrs(ch, reqID, uint64(len(data)), mode, uint32(time.Now().Unix()))
	} else {
		_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "no such file")
	}
}

func (s *sftpBackend) replyDirEntries(ch gossh.Channel, reqID uint32, dirPath string) {
	type dirItem struct {
		name string
		mode uint32
		size uint64
		mod  uint32
	}
	var items []dirItem
	if s.rootDir != "" {
		rt, rErr := s.activeRoot()
		rel, err := s.resolveRootRel(dirPath)
		if rErr == nil && err == nil {
			if f, oErr := rt.Open(rel); oErr == nil {
				entries, _ := f.ReadDir(-1)
				_ = f.Close()
				for _, ent := range entries {
					entRel := ent.Name()
					if rel != "." {
						entRel = path.Join(rel, ent.Name())
					}
					info, iErr := rt.Lstat(entRel)
					if iErr != nil || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
						continue
					}
					mode := uint32(0o100644)
					size := uint64(info.Size())
					if info.IsDir() {
						mode = 0o040755
						size = 0
					}
					items = append(items, dirItem{
						name: ent.Name(),
						mode: mode,
						size: size,
						mod:  uint32(info.ModTime().Unix()),
					})
				}
			}
		}
	} else {
		now := uint32(time.Now().Unix())
		prefix := dirPath
		if prefix != "/" {
			prefix += "/"
		}
		for d := range s.dirs {
			if d == dirPath || !strings.HasPrefix(d, prefix) {
				continue
			}
			rel := strings.TrimPrefix(d, prefix)
			if !strings.Contains(rel, "/") {
				items = append(items, dirItem{name: rel, mode: 0o040755, mod: now})
			}
		}
		for f, data := range s.files {
			if !strings.HasPrefix(f, prefix) {
				continue
			}
			rel := strings.TrimPrefix(f, prefix)
			if !strings.Contains(rel, "/") {
				items = append(items, dirItem{name: rel, mode: 0o100644, size: uint64(len(data)), mod: now})
			}
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].name < items[j].name })
	var payload bytes.Buffer
	putPacketUint32(&payload, reqID)
	putPacketUint32(&payload, uint32(len(items)))
	for _, it := range items {
		putPacketString(&payload, it.name)
		putPacketString(&payload, it.name)
		putPacketUint32(&payload, sftpAttrSize|sftpAttrPermissions|sftpAttrAcModTime)
		putPacketUint64(&payload, it.size)
		putPacketUint32(&payload, it.mode)
		putPacketUint32(&payload, it.mod)
		putPacketUint32(&payload, it.mod)
	}
	_ = writeSFTPPacket(ch, sftpName, payload.Bytes())
}

func (s *sftpBackend) openFile(clean string, pflags uint32) bool {
	if s.rootDir != "" {
		rt, err := s.activeRoot()
		if err != nil {
			return false
		}
		rel, err := s.resolveRootRel(clean)
		if err != nil || rel == "." {
			return false
		}
		if pflags&sftpFlagCreat != 0 {
			if parent := path.Dir(rel); parent != "." {
				if err := rt.MkdirAll(parent, 0o755); err != nil {
					return false
				}
			}
			flags := os.O_CREATE | os.O_WRONLY
			if pflags&sftpFlagTrunc != 0 {
				flags |= os.O_TRUNC
			}
			f, oErr := rt.OpenFile(rel, flags, 0o644)
			if oErr != nil {
				return false
			}
			_ = f.Close()
			return true
		}
		st, statErr := rt.Lstat(rel)
		return statErr == nil && st.Mode()&(os.ModeSymlink|os.ModeIrregular) == 0 && !st.IsDir()
	}
	if pflags&sftpFlagCreat != 0 {
		s.dirs[path.Dir(clean)] = true
		if _, exists := s.files[clean]; !exists || pflags&sftpFlagTrunc != 0 {
			s.files[clean] = []byte{}
		}
		return true
	}
	_, exists := s.files[clean]
	return exists
}

func (s *sftpBackend) readFileBytes(clean string) ([]byte, bool) {
	if s.rootDir != "" {
		rt, err := s.activeRoot()
		if err != nil {
			return nil, false
		}
		rel, err := s.resolveRootRel(clean)
		if err != nil || rel == "." {
			return nil, false
		}
		if st, lErr := rt.Lstat(rel); lErr != nil || st.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			return nil, false
		}
		data, err := rt.ReadFile(rel)
		if err != nil {
			return nil, false
		}
		return data, true
	}
	data, ok := s.files[clean]
	return data, ok
}

func (s *sftpBackend) writeFileChunk(clean string, writeOff uint64, chunk []byte) error {
	if writeOff > maxSFTPFileBytes || uint64(len(chunk)) > maxSFTPFileBytes-writeOff {
		return fmt.Errorf("sftp write exceeds %d byte limit", maxSFTPFileBytes)
	}
	if s.rootDir != "" {
		rt, err := s.activeRoot()
		if err != nil {
			return err
		}
		rel, err := s.resolveRootRel(clean)
		if err != nil {
			return err
		}
		if rel == "." {
			return fmt.Errorf("refuse write to sandbox root")
		}
		if parent := path.Dir(rel); parent != "." {
			if err := rt.MkdirAll(parent, 0o755); err != nil {
				return err
			}
		}
		if st, lErr := rt.Lstat(rel); lErr == nil && st.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			return fmt.Errorf("symlink or reparse point forbidden in sandbox root")
		}
		f, err := rt.OpenFile(rel, os.O_CREATE|os.O_WRONLY, 0o644)
		if err != nil {
			return err
		}
		n, wErr := f.WriteAt(chunk, int64(writeOff))
		cErr := f.Close()
		if wErr != nil {
			return wErr
		}
		if n != len(chunk) {
			return io.ErrShortWrite
		}
		return cErr
	}
	end := int(writeOff) + len(chunk)
	cur := s.files[clean]
	if end > len(cur) {
		next := make([]byte, end)
		copy(next, cur)
		cur = next
	}
	copy(cur[int(writeOff):], chunk)
	s.files[clean] = cur
	return nil
}

func (s *sftpBackend) removeFile(clean string) error {
	if s.rootDir != "" {
		rt, err := s.activeRoot()
		if err != nil {
			return err
		}
		rel, err := s.resolveRootRel(clean)
		if err != nil {
			return err
		}
		if rel == "." {
			return fmt.Errorf("refuse remove sandbox root")
		}
		_ = rt.Remove(rel)
		return nil
	}
	delete(s.files, clean)
	return nil
}

func (s *sftpBackend) renamePath(oldP, newP string) bool {
	if s.rootDir != "" {
		rt, err := s.activeRoot()
		if err != nil {
			return false
		}
		oldRel, err1 := s.resolveRootRel(oldP)
		newRel, err2 := s.resolveRootRel(newP)
		if err1 != nil || err2 != nil || oldRel == "." || newRel == "." {
			return false
		}
		if parent := path.Dir(newRel); parent != "." {
			if err := rt.MkdirAll(parent, 0o755); err != nil {
				return false
			}
		}
		return rt.Rename(oldRel, newRel) == nil
	}
	if s.dirs[oldP] {
		s.dirs[newP] = true
		delete(s.dirs, oldP)
		return true
	}
	if data, ok := s.files[oldP]; ok {
		s.files[newP] = data
		delete(s.files, oldP)
		return true
	}
	return false
}

func (s *sftpBackend) mkdir(clean string) error {
	if s.rootDir != "" {
		rt, err := s.activeRoot()
		if err != nil {
			return err
		}
		rel, err := s.resolveRootRel(clean)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		return rt.MkdirAll(rel, 0o755)
	}
	s.dirs[clean] = true
	return nil
}

func (s *sftpBackend) rmdir(clean string) error {
	if s.rootDir != "" {
		rt, err := s.activeRoot()
		if err != nil {
			return err
		}
		rel, err := s.resolveRootRel(clean)
		if err != nil {
			return err
		}
		if rel == "." {
			return fmt.Errorf("refuse rmdir sandbox root")
		}
		_ = rt.Remove(rel)
		return nil
	}
	delete(s.dirs, clean)
	return nil
}

func putPacketUint32(b *bytes.Buffer, v uint32) {
	var buf [4]byte
	binary.BigEndian.PutUint32(buf[:], v)
	b.Write(buf[:])
}

func putPacketUint64(b *bytes.Buffer, v uint64) {
	var buf [8]byte
	binary.BigEndian.PutUint64(buf[:], v)
	b.Write(buf[:])
}

func putPacketString(b *bytes.Buffer, s string) {
	putPacketUint32(b, uint32(len(s)))
	b.WriteString(s)
}

func readPacketUint32(b []byte, off *int) (uint32, bool) {
	if *off+4 > len(b) {
		return 0, false
	}
	v := binary.BigEndian.Uint32(b[*off : *off+4])
	*off += 4
	return v, true
}

func readPacketUint64(b []byte, off *int) (uint64, bool) {
	if *off+8 > len(b) {
		return 0, false
	}
	v := binary.BigEndian.Uint64(b[*off : *off+8])
	*off += 8
	return v, true
}

func readPacketBytes(b []byte, off *int) ([]byte, bool) {
	n, ok := readPacketUint32(b, off)
	if !ok || *off+int(n) > len(b) {
		return nil, false
	}
	out := b[*off : *off+int(n)]
	*off += int(n)
	return out, true
}

func readPacketString(b []byte, off *int) (string, bool) {
	bs, ok := readPacketBytes(b, off)
	if !ok {
		return "", false
	}
	return string(bs), true
}

func writeSFTPPacket(w io.Writer, typ byte, body []byte) error {
	var hdr [5]byte
	binary.BigEndian.PutUint32(hdr[0:4], uint32(1+len(body)))
	hdr[4] = typ
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	if len(body) > 0 {
		_, err := w.Write(body)
		return err
	}
	return nil
}

func sendSFTPStatus(w io.Writer, reqID, code uint32, msg string) error {
	var payload bytes.Buffer
	putPacketUint32(&payload, reqID)
	putPacketUint32(&payload, code)
	putPacketString(&payload, msg)
	putPacketString(&payload, "")
	return writeSFTPPacket(w, sftpStatus, payload.Bytes())
}

func sendSFTPAttrs(w io.Writer, reqID uint32, size uint64, mode, mtime uint32) error {
	var payload bytes.Buffer
	putPacketUint32(&payload, reqID)
	putPacketUint32(&payload, sftpAttrSize|sftpAttrPermissions|sftpAttrAcModTime)
	putPacketUint64(&payload, size)
	putPacketUint32(&payload, mode)
	putPacketUint32(&payload, mtime)
	putPacketUint32(&payload, mtime)
	return writeSFTPPacket(w, sftpAttrs, payload.Bytes())
}
