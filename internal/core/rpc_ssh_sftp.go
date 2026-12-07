package core

import (
	"context"
	"encoding/json"

	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"ssh.sftp.ls":       (*Engine).rpcSshSftpLs,
		"ssh.sftp.read":     (*Engine).rpcSshSftpRead,
		"ssh.sftp.write":    (*Engine).rpcSshSftpWrite,
		"ssh.sftp.upload":   (*Engine).rpcSshSftpUpload,
		"ssh.sftp.download": (*Engine).rpcSshSftpDownload,
		"ssh.sftp.mkdir":    (*Engine).rpcSshSftpMkdir,
		"ssh.sftp.rename":   (*Engine).rpcSshSftpRename,
		"ssh.sftp.remove":   (*Engine).rpcSshSftpRemove,
		"ssh.sftp.chmod":    (*Engine).rpcSshSftpChmod,
		"ssh.sftp.search":   (*Engine).rpcSshSftpSearch,
	})
}

func (e *Engine) rpcSshSftpLs(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID   string `json:"id"`
		Path string `json:"path"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ListDir(ctx, p.ID, p.Path)
}

func (e *Engine) rpcSshSftpRead(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID       string `json:"id"`
		Path     string `json:"path"`
		MaxBytes int64  `json:"max_bytes"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.ReadRemoteFile(ctx, p.ID, p.Path, p.MaxBytes)
}

func (e *Engine) rpcSshSftpWrite(ctx context.Context, method string, raw json.RawMessage) (any, error) {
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
}

func (e *Engine) rpcSshSftpUpload(ctx context.Context, method string, raw json.RawMessage) (any, error) {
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
}

func (e *Engine) rpcSshSftpDownload(ctx context.Context, method string, raw json.RawMessage) (any, error) {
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
}

func (e *Engine) rpcSshSftpMkdir(ctx context.Context, method string, raw json.RawMessage) (any, error) {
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
}

func (e *Engine) rpcSshSftpRename(ctx context.Context, method string, raw json.RawMessage) (any, error) {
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
}

func (e *Engine) rpcSshSftpRemove(ctx context.Context, method string, raw json.RawMessage) (any, error) {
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
}

func (e *Engine) rpcSshSftpChmod(ctx context.Context, method string, raw json.RawMessage) (any, error) {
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
}

func (e *Engine) rpcSshSftpSearch(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		ID      string `json:"id"`
		RootDir string `json:"root_dir"`
		Keyword string `json:"keyword"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.SSH.SearchRemoteFiles(ctx, p.ID, p.RootDir, p.Keyword)
}
