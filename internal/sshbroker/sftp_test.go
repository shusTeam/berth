package sshbroker

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"io"
	"net"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"

	gossh "golang.org/x/crypto/ssh"
)

type memSFTPServer struct {
	mu      sync.Mutex
	files   map[string][]byte
	dirs    map[string]bool
	modes   map[string]uint32
	handles map[string]*memSFTPHandle
	nextHID int
}

type memSFTPHandle struct {
	isDir   bool
	path    string
	dirRead bool
}

func newMemSFTPServer() *memSFTPServer {
	return &memSFTPServer{
		files: map[string][]byte{
			"/root/hello.txt":       []byte("hello world\n"),
			"/etc/nginx/nginx.conf": []byte("worker_processes auto;\n"),
		},
		dirs: map[string]bool{
			"/":          true,
			"/root":      true,
			"/etc":       true,
			"/etc/nginx": true,
		},
		modes:   map[string]uint32{},
		handles: map[string]*memSFTPHandle{},
	}
}

func (s *memSFTPServer) clean(p string) string {
	if p == "" || p == "." || p == "~" {
		return "/root"
	}
	if !strings.HasPrefix(p, "/") {
		p = "/root/" + p
	}
	return path.Clean(p)
}

func (s *memSFTPServer) serveChannel(ch gossh.Channel) {
	defer ch.Close()
	for {
		var length uint32
		if err := binary.Read(ch, binary.BigEndian, &length); err != nil {
			return
		}
		pkt := make([]byte, length)
		if _, err := io.ReadFull(ch, pkt); err != nil {
			return
		}
		typ := pkt[0]
		body := pkt[1:]
		if typ == sftpInit {
			var resp bytes.Buffer
			putUint32(&resp, 3)
			_ = writeSFTPPacket(ch, sftpVersion, resp.Bytes())
			continue
		}
		reqID := binary.BigEndian.Uint32(body[:4])
		rest := body[4:]

		s.mu.Lock()
		switch typ {
		case sftpRealpath:
			off := 0
			rawPath, _ := readString(rest, &off)
			clean := s.clean(rawPath)
			var payload bytes.Buffer
			putUint32(&payload, reqID)
			putUint32(&payload, 1)
			putString(&payload, clean)
			putString(&payload, clean)
			putUint32(&payload, 0)
			_ = writeSFTPPacket(ch, sftpName, payload.Bytes())

		case sftpStat, sftpLstat:
			off := 0
			rawPath, _ := readString(rest, &off)
			clean := s.clean(rawPath)
			if s.dirs[clean] {
				_ = sendSFTPAttrs(ch, reqID, 0, 0o040755, uint32(time.Now().Unix()))
			} else if data, ok := s.files[clean]; ok {
				_ = sendSFTPAttrs(ch, reqID, uint64(len(data)), 0o100644, uint32(time.Now().Unix()))
			} else {
				_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "no such file")
			}

		case sftpOpendir:
			off := 0
			rawPath, _ := readString(rest, &off)
			clean := s.clean(rawPath)
			if !s.dirs[clean] {
				_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "not a dir")
			} else {
				s.nextHID++
				hid := "d" + string(rune('0'+s.nextHID))
				s.handles[hid] = &memSFTPHandle{isDir: true, path: clean}
				var payload bytes.Buffer
				putUint32(&payload, reqID)
				putString(&payload, hid)
				_ = writeSFTPPacket(ch, sftpHandle, payload.Bytes())
			}

		case sftpReaddir:
			off := 0
			hid, _ := readString(rest, &off)
			h, ok := s.handles[hid]
			if !ok || !h.isDir {
				_ = sendSFTPStatus(ch, reqID, 4, "bad dir handle")
			} else if h.dirRead {
				_ = sendSFTPStatus(ch, reqID, sftpStatusEOF, "eof")
			} else {
				h.dirRead = true
				type item struct {
					name string
					mode uint32
					size uint64
				}
				var items []item
				prefix := h.path
				if prefix != "/" {
					prefix += "/"
				}
				for d := range s.dirs {
					if d == h.path || !strings.HasPrefix(d, prefix) {
						continue
					}
					rel := strings.TrimPrefix(d, prefix)
					if !strings.Contains(rel, "/") {
						items = append(items, item{name: rel, mode: 0o040755})
					}
				}
				for f, data := range s.files {
					if !strings.HasPrefix(f, prefix) {
						continue
					}
					rel := strings.TrimPrefix(f, prefix)
					if !strings.Contains(rel, "/") {
						items = append(items, item{name: rel, mode: 0o100644, size: uint64(len(data))})
					}
				}
				sort.Slice(items, func(i, j int) bool { return items[i].name < items[j].name })
				var payload bytes.Buffer
				putUint32(&payload, reqID)
				putUint32(&payload, uint32(len(items)))
				now := uint32(time.Now().Unix())
				for _, it := range items {
					putString(&payload, it.name)
					putString(&payload, it.name)
					putUint32(&payload, sftpAttrSize|sftpAttrPermissions|sftpAttrAcModTime)
					putUint64(&payload, it.size)
					putUint32(&payload, it.mode)
					putUint32(&payload, now)
					putUint32(&payload, now)
				}
				_ = writeSFTPPacket(ch, sftpName, payload.Bytes())
			}

		case sftpOpen:
			off := 0
			rawPath, _ := readString(rest, &off)
			pflags, _ := readUint32(rest, &off)
			clean := s.clean(rawPath)
			if pflags&sftpFlagCreat != 0 {
				s.dirs[path.Dir(clean)] = true
				if _, exists := s.files[clean]; !exists || pflags&sftpFlagTrunc != 0 {
					s.files[clean] = []byte{}
				}
			} else if _, exists := s.files[clean]; !exists {
				_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "no such file")
				s.mu.Unlock()
				continue
			}
			s.nextHID++
			hid := "f" + string(rune('0'+s.nextHID))
			s.handles[hid] = &memSFTPHandle{path: clean}
			var payload bytes.Buffer
			putUint32(&payload, reqID)
			putString(&payload, hid)
			_ = writeSFTPPacket(ch, sftpHandle, payload.Bytes())

		case sftpRead:
			off := 0
			hid, _ := readString(rest, &off)
			readOff, _ := readUint64(rest, &off)
			maxLen, _ := readUint32(rest, &off)
			h, ok := s.handles[hid]
			if !ok {
				_ = sendSFTPStatus(ch, reqID, 4, "bad handle")
			} else {
				data := s.files[h.path]
				if readOff >= uint64(len(data)) {
					_ = sendSFTPStatus(ch, reqID, sftpStatusEOF, "eof")
				} else {
					end := readOff + uint64(maxLen)
					if end > uint64(len(data)) {
						end = uint64(len(data))
					}
					chunk := data[readOff:end]
					var payload bytes.Buffer
					putUint32(&payload, reqID)
					putUint32(&payload, uint32(len(chunk)))
					payload.Write(chunk)
					_ = writeSFTPPacket(ch, sftpData, payload.Bytes())
				}
			}

		case sftpWrite:
			off := 0
			hid, _ := readString(rest, &off)
			writeOffU64, _ := readUint64(rest, &off)
			chunk, _ := readBytes(rest, &off)
			writeOff := int(writeOffU64)
			h, ok := s.handles[hid]
			if !ok {
				_ = sendSFTPStatus(ch, reqID, 4, "bad handle")
			} else {
				cur := s.files[h.path]
				if writeOff+len(chunk) > len(cur) {
					next := make([]byte, writeOff+len(chunk))
					copy(next, cur)
					cur = next
				}
				copy(cur[writeOff:], chunk)
				s.files[h.path] = cur
				_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "ok")
			}

		case sftpClose:
			off := 0
			hid, _ := readString(rest, &off)
			delete(s.handles, hid)
			_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "closed")

		case sftpRemove:
			off := 0
			rawPath, _ := readString(rest, &off)
			clean := s.clean(rawPath)
			delete(s.files, clean)
			_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "removed")

		case sftpRename:
			off := 0
			oldRaw, _ := readString(rest, &off)
			newRaw, _ := readString(rest, &off)
			oldP := s.clean(oldRaw)
			newP := s.clean(newRaw)
			if s.dirs[oldP] {
				s.dirs[newP] = true
				delete(s.dirs, oldP)
				_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "renamed dir")
			} else if data, ok := s.files[oldP]; ok {
				s.files[newP] = data
				delete(s.files, oldP)
				_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "renamed")
			} else {
				_ = sendSFTPStatus(ch, reqID, sftpStatusNoSuch, "missing src")
			}

		case sftpMkdir:
			off := 0
			rawPath, _ := readString(rest, &off)
			clean := s.clean(rawPath)
			s.dirs[clean] = true
			_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "mkdir ok")

		case sftpRmdir:
			off := 0
			rawPath, _ := readString(rest, &off)
			clean := s.clean(rawPath)
			delete(s.dirs, clean)
			_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "rmdir ok")

		case sftpSetStat:
			off := 0
			rawPath, _ := readString(rest, &off)
			flags, _ := readUint32(rest, &off)
			clean := s.clean(rawPath)
			if flags&sftpAttrPermissions != 0 {
				perm, _ := readUint32(rest, &off)
				s.modes[clean] = perm
			}
			_ = sendSFTPStatus(ch, reqID, sftpStatusOK, "setstat ok")

		default:
			_ = sendSFTPStatus(ch, reqID, 4, "unsupported")
		}
		s.mu.Unlock()
	}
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
	putUint32(&payload, reqID)
	putUint32(&payload, code)
	putString(&payload, msg)
	putString(&payload, "")
	return writeSFTPPacket(w, sftpStatus, payload.Bytes())
}

func sendSFTPAttrs(w io.Writer, reqID uint32, size uint64, mode, mtime uint32) error {
	var payload bytes.Buffer
	putUint32(&payload, reqID)
	putUint32(&payload, sftpAttrSize|sftpAttrPermissions|sftpAttrAcModTime)
	putUint64(&payload, size)
	putUint32(&payload, mode)
	putUint32(&payload, mtime)
	putUint32(&payload, mtime)
	return writeSFTPPacket(w, sftpAttrs, payload.Bytes())
}

func startMockSFTPServer(t *testing.T, sftpSrv *memSFTPServer) (string, int, func()) {
	t.Helper()
	_, hostPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	hostSigner, err := gossh.NewSignerFromKey(hostPriv)
	if err != nil {
		t.Fatal(err)
	}
	cfg := &gossh.ServerConfig{
		PasswordCallback: func(_ gossh.ConnMetadata, pass []byte) (*gossh.Permissions, error) {
			if string(pass) == "sftp123" {
				return &gossh.Permissions{}, nil
			}
			return nil, io.EOF
		},
	}
	cfg.AddHostKey(hostSigner)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func(nc net.Conn) {
				defer wg.Done()
				defer nc.Close()
				sc, chans, reqs, err := gossh.NewServerConn(nc, cfg)
				if err != nil {
					return
				}
				defer sc.Close()
				go gossh.DiscardRequests(reqs)
				for newChan := range chans {
					if newChan.ChannelType() != "session" {
						_ = newChan.Reject(gossh.UnknownChannelType, "unsupported")
						continue
					}
					ch, chReqs, err := newChan.Accept()
					if err != nil {
						return
					}
					go func(channel gossh.Channel, in <-chan *gossh.Request) {
						for req := range in {
							if req.Type == "subsystem" && len(req.Payload) >= 4 {
								off := 0
								sub, _ := readString(req.Payload, &off)
								if sub == "sftp" {
									_ = req.Reply(true, nil)
									sftpSrv.serveChannel(channel)
									return
								}
							}
							if req.WantReply {
								_ = req.Reply(false, nil)
							}
						}
						_ = channel.Close()
					}(ch, chReqs)
				}
			}(conn)
		}
	}()
	addr := ln.Addr().(*net.TCPAddr)
	return "127.0.0.1", addr.Port, func() {
		_ = ln.Close()
		wg.Wait()
	}
}

func TestSFTPListReadWriteUploadDownloadAndRollback(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	t.Setenv("BERTH_DATA_DIR", dataDir)
	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(ctx)

	memSrv := newMemSFTPServer()
	host, port, stop := startMockSFTPServer(t, memSrv)
	defer stop()

	mgr := NewManager(dataDir, tel, &memSecretStore{})
	defer mgr.Close()
	trustMockHost(t, mgr, host, port)
	tok := safety.ConfirmToken{Confirmed: true}

	hv, err := mgr.SaveHost(ctx, HostEntry{
		ID:       "sftp-box",
		Name:     "SFTP Box",
		Host:     host,
		Port:     port,
		User:     "root",
		AuthMode: "password",
		EnvTag:   "dev",
	}, "sftp123", tok)
	if err != nil {
		t.Fatal(err)
	}

	// 1. ListDir
	dir, err := mgr.ListDir(ctx, hv.ID, "/etc/nginx")
	if err != nil {
		t.Fatalf("ListDir failed: %v", err)
	}
	if dir.Path != "/etc/nginx" || len(dir.Entries) != 1 || dir.Entries[0].Name != "nginx.conf" {
		t.Fatalf("unexpected ListDir result: %+v", dir)
	}

	// 2. ReadRemoteFile
	rf, err := mgr.ReadRemoteFile(ctx, hv.ID, "/etc/nginx/nginx.conf", 0)
	if err != nil || rf.Content != "worker_processes auto;\n" || rf.Binary {
		t.Fatalf("unexpected ReadRemoteFile: %+v err=%v", rf, err)
	}

	// 3. WriteRemoteFile with backup (.berth-bak) — even dev host must reject unconfirmed writes unless session-approved
	if _, unconfErr := mgr.WriteRemoteFile(ctx, hv.ID, "/etc/nginx/nginx.conf", []byte("worker_processes 4;\n"), true, safety.ConfirmToken{}); unconfErr == nil {
		t.Fatalf("expected unconfirmed WriteRemoteFile on dev host to be rejected")
	}
	wr, err := mgr.WriteRemoteFile(ctx, hv.ID, "/etc/nginx/nginx.conf", []byte("worker_processes 4;\n"), true, tok)
	if err != nil {
		t.Fatalf("WriteRemoteFile failed: %v", err)
	}
	if wr.BackupPath != "/etc/nginx/nginx.conf.berth-bak" {
		t.Fatalf("expected .berth-bak backup path, got %+v", wr)
	}
	bak, err := mgr.ReadRemoteFile(ctx, hv.ID, "/etc/nginx/nginx.conf.berth-bak", 0)
	if err != nil || bak.Content != "worker_processes auto;\n" {
		t.Fatalf("expected backup content preserved, got %+v err=%v", bak, err)
	}

	// 4. UploadFile
	localSrc := filepath.Join(t.TempDir(), "release.txt")
	if err := os.WriteFile(localSrc, []byte("v2.0.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, unconfErr := mgr.UploadFile(ctx, hv.ID, localSrc, "/root", true, safety.ConfirmToken{}); unconfErr == nil {
		t.Fatalf("expected unconfirmed UploadFile on dev host to be rejected")
	}
	upRes, err := mgr.UploadFile(ctx, hv.ID, localSrc, "/root", true, tok)
	if err != nil || upRes.RemotePath != "/root/release.txt" {
		t.Fatalf("UploadFile failed: %+v err=%v", upRes, err)
	}

	// 5. DownloadFile + Journal rollback
	localDst := filepath.Join(t.TempDir(), "downloaded.txt")
	dlRes, err := mgr.DownloadFile(ctx, hv.ID, "/root/release.txt", localDst, tok)
	if err != nil {
		t.Fatalf("DownloadFile failed: %v", err)
	}
	rawDl, err := os.ReadFile(dlRes.LocalPath)
	if err != nil || string(rawDl) != "v2.0.0\n" {
		t.Fatalf("unexpected downloaded content: %q err=%v", string(rawDl), err)
	}

	journals, err := safety.ListJournals(dataDir, 10)
	if err != nil || len(journals) == 0 {
		t.Fatalf("expected download journal entry, got %d err=%v", len(journals), err)
	}
	if _, err := safety.RollbackJournal(ctx, dataDir, journals[0].OperationID, tok); err != nil {
		t.Fatalf("Rollback download journal failed: %v", err)
	}
	if _, err := os.Stat(localDst); !os.IsNotExist(err) {
		t.Fatalf("expected newly downloaded file removed after journal rollback, stat err=%v", err)
	}

	// 6. MkdirRemote, RenameRemote, ChmodRemote, RemoveRemote (all require ConfirmToken or session approval)
	if _, unconfErr := mgr.MkdirRemote(ctx, hv.ID, "/root/releases", safety.ConfirmToken{}); unconfErr == nil {
		t.Fatalf("expected unconfirmed MkdirRemote on dev host to be rejected")
	}
	createdDir, err := mgr.MkdirRemote(ctx, hv.ID, "/root/releases", tok)
	if err != nil || createdDir != "/root/releases" {
		t.Fatalf("MkdirRemote failed: created=%q err=%v", createdDir, err)
	}
	if _, unconfErr := mgr.RenameRemote(ctx, hv.ID, "/root/hello.txt", "greeting.txt", safety.ConfirmToken{}); unconfErr == nil {
		t.Fatalf("expected unconfirmed RenameRemote on dev host to be rejected")
	}
	renamedPath, err := mgr.RenameRemote(ctx, hv.ID, "/root/hello.txt", "greeting.txt", tok)
	if err != nil || renamedPath != "/root/greeting.txt" {
		t.Fatalf("RenameRemote failed: dst=%q err=%v", renamedPath, err)
	}
	if unconfErr := mgr.ChmodRemote(ctx, hv.ID, "/root/greeting.txt", "0755", safety.ConfirmToken{}); unconfErr == nil {
		t.Fatalf("expected unconfirmed ChmodRemote on dev host to be rejected")
	}
	if err := mgr.ChmodRemote(ctx, hv.ID, "/root/greeting.txt", "0755", tok); err != nil {
		t.Fatalf("ChmodRemote failed: %v", err)
	}
	memSrv.mu.Lock()
	gotMode := memSrv.modes["/root/greeting.txt"]
	memSrv.mu.Unlock()
	if gotMode != 0o755 {
		t.Fatalf("expected chmod 0755 recorded, got %04o", gotMode)
	}
	if err := mgr.RemoveRemote(ctx, hv.ID, "/root/greeting.txt", safety.ConfirmToken{}); err == nil {
		t.Fatalf("expected unconfirmed RemoveRemote to be rejected")
	}
	if err := mgr.RemoveRemote(ctx, hv.ID, "/root/greeting.txt", tok); err != nil {
		t.Fatalf("RemoveRemote failed: %v", err)
	}
	if err := mgr.RemoveRemote(ctx, hv.ID, "/root/releases", tok); err != nil {
		t.Fatalf("RemoveRemote empty dir failed: %v", err)
	}
}
