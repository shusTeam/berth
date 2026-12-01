package sshbroker

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"berth/internal/config"
	"berth/internal/safety"
	"berth/internal/telemetry"

	toml "github.com/pelletier/go-toml/v2"
)

type CustomSiteAsset struct {
	Domain     string `toml:"domain" json:"domain"`
	Engine     string `toml:"engine,omitempty" json:"engine,omitempty"`
	ConfigPath string `toml:"config_path,omitempty" json:"config_path,omitempty"`
	RootPath   string `toml:"root_path,omitempty" json:"root_path,omitempty"`
	Upstream   string `toml:"upstream,omitempty" json:"upstream,omitempty"`
	CertPath   string `toml:"cert_path,omitempty" json:"cert_path,omitempty"`
	KeyPath    string `toml:"key_path,omitempty" json:"key_path,omitempty"`
	CaddyBlock string `toml:"caddy_block,omitempty" json:"caddy_block,omitempty"`
	ReloadCmd  string `toml:"reload_cmd,omitempty" json:"reload_cmd,omitempty"`
}

type CustomDBHookAsset struct {
	Name       string `toml:"name" json:"name"`
	Engine     string `toml:"engine" json:"engine"`
	DumpCmd    string `toml:"dump_cmd" json:"dump_cmd"`
	RestoreCmd string `toml:"restore_cmd,omitempty" json:"restore_cmd,omitempty"`
	Ext        string `toml:"ext,omitempty" json:"ext,omitempty"`
}

type HostAssetProfile struct {
	ExtraStackDirs   []string            `toml:"extra_stack_dirs,omitempty" json:"extra_stack_dirs"`
	ExtraSiteFiles   []string            `toml:"extra_site_files,omitempty" json:"extra_site_files"`
	ExtraBackupPaths []string            `toml:"extra_backup_paths,omitempty" json:"extra_backup_paths"`
	CustomSites      []CustomSiteAsset   `toml:"custom_sites,omitempty" json:"custom_sites"`
	CustomDBHooks    []CustomDBHookAsset `toml:"custom_db_hooks,omitempty" json:"custom_db_hooks"`
}

type sshAssetsFile struct {
	Schema int                         `toml:"schema"`
	Hosts  map[string]HostAssetProfile `toml:"hosts,omitempty"`
}

type RemotePanelDetail struct {
	Detected    bool     `json:"detected"`
	Kind        string   `json:"kind,omitempty"` // 1panel | bt-panel
	Label       string   `json:"label,omitempty"`
	Version     string   `json:"version,omitempty"`
	BaseDir     string   `json:"base_dir,omitempty"`
	Port        int      `json:"port,omitempty"`
	Entrance    string   `json:"entrance,omitempty"`
	Active      bool     `json:"active"`
	MemoryMB    int      `json:"memory_mb,omitempty"`
	Suites      []string `json:"suites,omitempty"`
	EntryNote   string   `json:"entry_note,omitempty"`
	TunnelURL   string   `json:"tunnel_url,omitempty"`
	TunnelLocal int      `json:"tunnel_local_port,omitempty"`
}

func init() {
	safety.RegisterReplayer("ssh_assets_file", func(_ context.Context, raw json.RawMessage) error {
		return restoreSSHFileBackup(raw)
	})
}

func (m *Manager) assetsFilePath() string {
	return filepath.Join(m.dataDir, "managed", "ssh-assets.toml")
}

func (m *Manager) loadAllHostAssets() (sshAssetsFile, error) {
	raw, err := os.ReadFile(m.assetsFilePath())
	if os.IsNotExist(err) {
		return sshAssetsFile{Schema: 1, Hosts: map[string]HostAssetProfile{}}, nil
	}
	if err != nil {
		return sshAssetsFile{}, err
	}
	var doc sshAssetsFile
	dec := toml.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&doc); err != nil {
		return sshAssetsFile{}, err
	}
	if doc.Hosts == nil {
		doc.Hosts = map[string]HostAssetProfile{}
	}
	return doc, nil
}

func normalizeAssetProfile(p HostAssetProfile) HostAssetProfile {
	if p.ExtraStackDirs == nil {
		p.ExtraStackDirs = []string{}
	}
	if p.ExtraSiteFiles == nil {
		p.ExtraSiteFiles = []string{}
	}
	if p.ExtraBackupPaths == nil {
		p.ExtraBackupPaths = []string{}
	}
	if p.CustomSites == nil {
		p.CustomSites = []CustomSiteAsset{}
	}
	if p.CustomDBHooks == nil {
		p.CustomDBHooks = []CustomDBHookAsset{}
	}
	return p
}

func (m *Manager) GetHostAssets(idOrName string) (HostAssetProfile, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return HostAssetProfile{}, err
	}
	doc, err := m.loadAllHostAssets()
	if err != nil {
		return HostAssetProfile{}, err
	}
	return normalizeAssetProfile(doc.Hosts[h.ID]), nil
}

func (m *Manager) SaveHostAssets(ctx context.Context, idOrName string, profile HostAssetProfile, tok safety.ConfirmToken) (HostAssetProfile, error) {
	if err := safety.RequireConfirmed(tok, "保存远程主机增量资产清单"); err != nil {
		return HostAssetProfile{}, err
	}
	h, err := m.findHost(idOrName)
	if err != nil {
		return HostAssetProfile{}, err
	}
	doc, err := m.loadAllHostAssets()
	if err != nil {
		return HostAssetProfile{}, err
	}
	doc.Schema = 1
	norm := normalizeAssetProfile(profile)
	doc.Hosts[h.ID] = norm
	raw, err := toml.Marshal(doc)
	if err != nil {
		return HostAssetProfile{}, err
	}
	dst := m.assetsFilePath()
	prev, rErr := os.ReadFile(dst)
	payload := sshFileBackupPayload{Path: dst, Existed: rErr == nil}
	if rErr == nil {
		payload.BeforeBase64 = base64.StdEncoding.EncodeToString(prev)
	}
	_, err = safety.RunJournaled(ctx, m.dataDir, "保存主机增量资产 TOML", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "ssh_assets_file",
		Target:  dst,
		Summary: "更新 managed/ssh-assets.toml 主机 " + h.Name,
		Payload: payload,
		Apply: func(context.Context) error {
			if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
				return err
			}
			return safety.WriteFileAtomic(dst, raw, 0o600)
		},
		Rollback: func(context.Context) error {
			if rErr != nil {
				if rmErr := os.Remove(dst); rmErr != nil && !os.IsNotExist(rmErr) {
					return rmErr
				}
				return nil
			}
			return safety.WriteFileAtomic(dst, prev, 0o600)
		},
	}})
	return norm, err
}

func (m *Manager) effectiveAdapters() []config.HostAdapterSpec {
	if snap := m.configSnapshot(); snap != nil && len(snap.HostAdapters) > 0 {
		return snap.HostAdapters
	}
	return []config.HostAdapterSpec{
		{ID: "1panel", Kind: "panel", Label: "1Panel", StackGlobs: []string{"{base_dir}/apps/*/*", "{base_dir}/docker/compose/*"}, SiteGlobs: []string{"{base_dir}/apps/openresty/*/conf/conf.d/*.conf"}},
		{ID: "bt-panel", Kind: "panel", Label: "宝塔面板", StackGlobs: []string{"/www/dk_project/dk_app/*", "/www/server/panel/data/compose/*"}, SiteGlobs: []string{"/www/server/panel/vhost/nginx/*.conf"}, ValidateCmd: "/www/server/nginx/sbin/nginx -t", ReloadCmd: "/www/server/nginx/sbin/nginx -s reload"},
		{ID: "caddy", Kind: "gateway", Label: "Caddy", SiteGlobs: []string{"/etc/caddy/Caddyfile", "/etc/caddy/conf.d/*.caddy"}, ValidateCmd: "caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile", ReloadCmd: "systemctl reload caddy || caddy reload --config /etc/caddy/Caddyfile"},
		{ID: "nginx", Kind: "gateway", Label: "Nginx", SiteGlobs: []string{"/etc/nginx/sites-enabled/*", "/etc/nginx/conf.d/*.conf"}, ValidateCmd: "nginx -t", ReloadCmd: "systemctl reload nginx || nginx -s reload"},
		{ID: "docker-compose", Kind: "runtime", Label: "Docker Compose", StackGlobs: []string{"/opt/stacks/*", "/opt/*", "/srv/*"}},
	}
}

func (m *Manager) effectiveStackTemplates() []config.StackTemplateSpec {
	if snap := m.configSnapshot(); snap != nil && len(snap.StackTemplates) > 0 {
		return snap.StackTemplates
	}
	return []config.StackTemplateSpec{}
}

const inspectPanelScript = `sh -c '
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
if [ -f /usr/local/bin/1pctl ] || [ -d /opt/1panel ]; then
  bdir=$(grep -E "^ORIGINAL_DIR=|^BASE_DIR=" /usr/local/bin/1pctl 2>/dev/null | head -n1 | cut -d= -f2 | tr -d "\"'\'' ")
  [ -z "$bdir" ] && bdir="/opt"
  pdir="${bdir%/}/1panel"
  [ ! -d "$pdir" ] && [ -d /opt/1panel ] && pdir="/opt/1panel"
  ver=$(grep -E "^ORIGINAL_VERSION=" /usr/local/bin/1pctl 2>/dev/null | head -n1 | cut -d= -f2 | tr -d "\"'\'' ")
  prt=$(grep -E "^ORIGINAL_PORT=" /usr/local/bin/1pctl 2>/dev/null | head -n1 | cut -d= -f2 | tr -d "\"'\'' ")
  ent=$(grep -E "^ORIGINAL_ENTRANCE=" /usr/local/bin/1pctl 2>/dev/null | head -n1 | cut -d= -f2 | tr -d "\"'\'' ")
  act=0
  if systemctl is-active 1panel >/dev/null 2>&1 || systemctl is-active 1panel-core >/dev/null 2>&1; then act=1; fi
  rss=$(ps -eo rss,comm 2>/dev/null | awk "/1panel/{s+=\$1}END{printf \"%d\",s/1024}")
  suites=""
  [ -d "$pdir/apps" ] && suites=$(ls -1 "$pdir/apps" 2>/dev/null | tr "\n" " ")
  printf "KIND=1panel\nDIR=%s\nVER=%s\nPORT=%s\nENTRANCE=%s\nACT=%s\nMEM=%s\nSUITES=%s\n" "$pdir" "$ver" "$prt" "$ent" "$act" "$rss" "$suites"
elif [ -d /www/server/panel ]; then
  prt=""
  [ -f /www/server/panel/data/port.pl ] && prt=$(tr -d " \r\n" < /www/server/panel/data/port.pl 2>/dev/null)
  ent=""
  [ -f /www/server/panel/data/admin_path.pl ] && ent=$(tr -d " \r\n" < /www/server/panel/data/admin_path.pl 2>/dev/null)
  ver=$(grep -Eo "[0-9]+\.[0-9]+\.[0-9]+" /www/server/panel/class/common.py 2>/dev/null | head -n1)
  act=0
  if pgrep -f "BT-Panel|btpanel" >/dev/null 2>&1; then act=1; fi
  rss=$(ps -eo rss,args 2>/dev/null | awk "/BT-Panel|BT-Task|btpanel/{s+=\$1}END{printf \"%d\",s/1024}")
  suites=""
  for s in nginx apache mysql php redis pure-ftpd memcached; do
    [ -d "/www/server/$s" ] && suites="$suites $s"
  done
  printf "KIND=bt-panel\nDIR=/www/server/panel\nVER=%s\nPORT=%s\nENTRANCE=%s\nACT=%s\nMEM=%s\nSUITES=%s\n" "$ver" "$prt" "$ent" "$act" "$rss" "$suites"
else
  printf "KIND=none\n"
fi
'`

func (m *Manager) InspectRemotePanel(ctx context.Context, idOrName string) (RemotePanelDetail, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return RemotePanelDetail{}, err
	}
	cctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	out, _, err := m.execWithAutoSudo(cctx, h, inspectPanelScript)
	if err != nil {
		return RemotePanelDetail{}, err
	}
	res := parseRemotePanelOutput(string(out))
	if res.Detected && res.Port > 0 {
		for _, t := range m.ListTunnels() {
			if t.HostID == h.ID && t.RemotePort == res.Port {
				res.TunnelLocal = t.LocalPort
				path := strings.TrimPrefix(res.Entrance, "/")
				if path != "" {
					res.TunnelURL = fmt.Sprintf("http://127.0.0.1:%d/%s", t.LocalPort, path)
				} else {
					res.TunnelURL = fmt.Sprintf("http://127.0.0.1:%d/", t.LocalPort)
				}
				break
			}
		}
	}
	return res, nil
}

func parseRemotePanelOutput(raw string) RemotePanelDetail {
	var d RemotePanelDetail
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		v = strings.TrimSpace(v)
		switch k {
		case "KIND":
			if v == "1panel" {
				d.Detected = true
				d.Kind = "1panel"
				d.Label = "1Panel"
			} else if v == "bt-panel" {
				d.Detected = true
				d.Kind = "bt-panel"
				d.Label = "宝塔面板"
			}
		case "DIR":
			d.BaseDir = v
		case "VER":
			d.Version = v
		case "PORT":
			d.Port, _ = strconv.Atoi(v)
		case "ENTRANCE":
			d.Entrance = v
		case "ACT":
			d.Active = v == "1"
		case "MEM":
			d.MemoryMB, _ = strconv.Atoi(v)
		case "SUITES":
			d.Suites = strings.Fields(v)
		}
	}
	if d.Suites == nil {
		d.Suites = []string{}
	}
	return d
}

// ControlRemotePanel supports "tunnel_open", "inspect_entry", "stop_panel_only" (saves RAM while keeping Nginx/Docker alive), and "start_panel".
func (m *Manager) ControlRemotePanel(ctx context.Context, idOrName, action string, tok safety.ConfirmToken) (RemotePanelDetail, error) {
	ctx, span := m.tel.StartFlow(ctx, "控制远程服务或容器")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return RemotePanelDetail{}, err
	}
	if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "控制远程主机面板"); err != nil {
			retErr = err
			return RemotePanelDetail{}, err
		}
	}

	detail, err := m.InspectRemotePanel(ctx, h.ID)
	if err != nil {
		retErr = err
		return RemotePanelDetail{}, err
	}
	if !detail.Detected {
		retErr = safety.NewInvalidError("当前主机未检测到已安装的 1Panel 或宝塔面板")
		return detail, retErr
	}

	switch action {
	case "tunnel_open":
		if detail.Port <= 0 {
			retErr = safety.NewInvalidError("未能识别远端面板监听端口，请确认面板已启动")
			return detail, retErr
		}
		if detail.TunnelLocal <= 0 {
			tv, tErr := m.StartTunnel(ctx, TunnelSpec{
				HostID:     h.ID,
				RemoteHost: "127.0.0.1",
				RemotePort: detail.Port,
				Label:      detail.Label + " 安全隧道",
			}, safety.ConfirmToken{Confirmed: true})
			if tErr != nil {
				retErr = tErr
				return detail, tErr
			}
			detail.TunnelLocal = tv.LocalPort
		}
		ent := strings.TrimPrefix(detail.Entrance, "/")
		if ent != "" {
			detail.TunnelURL = fmt.Sprintf("http://127.0.0.1:%d/%s", detail.TunnelLocal, ent)
		} else {
			detail.TunnelURL = fmt.Sprintf("http://127.0.0.1:%d/", detail.TunnelLocal)
		}
		return detail, nil

	case "inspect_entry":
		var cmd string
		if detail.Kind == "1panel" {
			cmd = "sudo 1pctl user-info 2>&1 || 1pctl user-info 2>&1"
		} else {
			cmd = "sudo /etc/init.d/bt default 2>&1 || sudo bt 14 2>&1"
		}
		out, _, _ := m.execWithAutoSudo(ctx, h, cmd)
		detail.EntryNote = strings.TrimSpace(string(out))
		return detail, nil

	case "stop_panel_only":
		var cmd string
		if detail.Kind == "1panel" {
			cmd = "sudo systemctl stop 1panel 1panel-core 1panel-agent 2>/dev/null || systemctl stop 1panel 1panel-core 1panel-agent 2>/dev/null || true"
		} else {
			cmd = "sudo /etc/init.d/bt stop 2>&1 || /etc/init.d/bt stop 2>&1"
		}
		_, _, err = m.execWithAutoSudo(ctx, h, cmd)
		if err != nil {
			retErr = err
			return detail, err
		}
		_, _ = m.ProbeHost(ctx, h.ID)
		return m.InspectRemotePanel(ctx, h.ID)

	case "start_panel":
		var cmd string
		if detail.Kind == "1panel" {
			cmd = "sudo systemctl start 1panel 2>/dev/null || sudo systemctl start 1panel-core 1panel-agent 2>/dev/null || systemctl start 1panel 2>/dev/null"
		} else {
			cmd = "sudo /etc/init.d/bt start 2>&1 || /etc/init.d/bt start 2>&1"
		}
		_, _, err = m.execWithAutoSudo(ctx, h, cmd)
		if err != nil {
			retErr = err
			return detail, err
		}
		_, _ = m.ProbeHost(ctx, h.ID)
		return m.InspectRemotePanel(ctx, h.ID)

	default:
		retErr = safety.NewInvalidError("不支持的面板操作: " + action)
		return detail, retErr
	}
}
