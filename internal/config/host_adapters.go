package config

import (
	"bytes"
	"fmt"
	"path/filepath"
	"strings"

	toml "github.com/pelletier/go-toml/v2"
)

type HostAdapterSpec struct {
	ID           string   `toml:"id" json:"id"`
	Kind         string   `toml:"kind" json:"kind"` // panel | gateway | runtime
	Label        string   `toml:"label" json:"label"`
	DetectPaths  []string `toml:"detect_paths,omitempty" json:"detect_paths,omitempty"`
	ServiceUnits []string `toml:"service_units,omitempty" json:"service_units,omitempty"`
	StackGlobs   []string `toml:"stack_globs,omitempty" json:"stack_globs,omitempty"`
	SiteGlobs    []string `toml:"site_globs,omitempty" json:"site_globs,omitempty"`
	CertGlobs    []string `toml:"cert_globs,omitempty" json:"cert_globs,omitempty"`
	ValidateCmd  string   `toml:"validate_cmd,omitempty" json:"validate_cmd,omitempty"`
	ReloadCmd    string   `toml:"reload_cmd,omitempty" json:"reload_cmd,omitempty"`
}

type DBDumpHookSpec struct {
	ID         string `toml:"id" json:"id"`
	Engine     string `toml:"engine" json:"engine"` // postgres | mysql | sqlite | redis
	ImageMatch string `toml:"image_match,omitempty" json:"image_match,omitempty"`
	DetectPath string `toml:"detect_path,omitempty" json:"detect_path,omitempty"`
	DumpCmd    string `toml:"dump_cmd" json:"dump_cmd"`
	RestoreCmd string `toml:"restore_cmd,omitempty" json:"restore_cmd,omitempty"`
	Ext        string `toml:"ext" json:"ext"`
}

type StackTemplateSpec struct {
	ID          string `toml:"id" json:"id"`
	Title       string `toml:"title" json:"title"`
	Summary     string `toml:"summary,omitempty" json:"summary,omitempty"`
	DefaultDir  string `toml:"default_dir" json:"default_dir"`
	ComposeYAML string `toml:"compose_yaml" json:"compose_yaml"`
	DefaultEnv  string `toml:"default_env,omitempty" json:"default_env,omitempty"`
}

// Strict validation schemas for SSH managed module TOML files so `berth config check` catches any unknown field or bad schema.
type sshAssetsDocCheck struct {
	Schema int `toml:"schema"`
	Hosts  map[string]struct {
		ExtraStackDirs []string `toml:"extra_stack_dirs,omitempty"`
		ExtraSiteFiles []string `toml:"extra_site_files,omitempty"`
		ExtraBackupPaths []string `toml:"extra_backup_paths,omitempty"`
		CustomSites []struct {
			Domain      string `toml:"domain"`
			Engine      string `toml:"engine,omitempty"`
			ConfigPath  string `toml:"config_path,omitempty"`
			RootPath    string `toml:"root_path,omitempty"`
			Upstream    string `toml:"upstream,omitempty"`
			CertPath    string `toml:"cert_path,omitempty"`
			KeyPath     string `toml:"key_path,omitempty"`
			CaddyBlock  string `toml:"caddy_block,omitempty"`
			ReloadCmd   string `toml:"reload_cmd,omitempty"`
		} `toml:"custom_sites,omitempty"`
		CustomDBHooks []struct {
			Name       string `toml:"name"`
			Engine     string `toml:"engine"`
			DumpCmd    string `toml:"dump_cmd"`
			RestoreCmd string `toml:"restore_cmd,omitempty"`
			Ext        string `toml:"ext,omitempty"`
		} `toml:"custom_db_hooks,omitempty"`
	} `toml:"hosts,omitempty"`
}

type sshBackupsDocCheck struct {
	Schema   int `toml:"schema"`
	Policies []struct {
		ID            string   `toml:"id"`
		Title         string   `toml:"title"`
		SourceHostID  string   `toml:"source_host_id"`
		TargetKind    string   `toml:"target_kind"` // remote_host | local_vault
		TargetHostID  string   `toml:"target_host_id,omitempty"`
		TargetDir     string   `toml:"target_dir"`
		Schedule      string   `toml:"schedule"`
		IntervalHours int      `toml:"interval_hours,omitempty"`
		KeepCount     int      `toml:"keep_count"`
		IncludeStacks []string `toml:"include_stacks,omitempty"`
		IncludeSites  []string `toml:"include_sites,omitempty"`
		ExtraPaths    []string `toml:"extra_paths,omitempty"`
		DumpDatabases bool     `toml:"dump_databases"`
		Enabled       bool     `toml:"enabled"`
		LastRunAt     string   `toml:"last_run_at,omitempty"`
		LastStatus    string   `toml:"last_status,omitempty"`
		LastSummary   string   `toml:"last_summary,omitempty"`
		LastBytes     int64    `toml:"last_bytes,omitempty"`
		LastDeltaBytes int64   `toml:"last_delta_bytes,omitempty"`
	} `toml:"policies,omitempty"`
}

type sshWorkspaceDocCheck struct {
	Schema int `toml:"schema"`
	Tabs   []struct {
		TabID       string `toml:"tab_id"`
		HostID      string `toml:"host_id"`
		SplitMode   string `toml:"split_mode,omitempty"`
		SplitHostID string `toml:"split_host_id,omitempty"`
	} `toml:"tabs,omitempty"`
	ActiveTabID string `toml:"active_tab_id,omitempty"`
	SideOpen    bool   `toml:"side_open,omitempty"`
	SideTab     string `toml:"side_tab,omitempty"`
	PersistentTunnels []struct {
		HostID     string `toml:"host_id"`
		LocalPort  int    `toml:"local_port"`
		RemoteHost string `toml:"remote_host,omitempty"`
		RemotePort int    `toml:"remote_port"`
		Label      string `toml:"label,omitempty"`
	} `toml:"persistent_tunnels,omitempty"`
}

func validateSSHManagedFile(layer LayerName, file string, raw []byte) []ConfigDiagnostic {
	base := strings.ToLower(filepath.Base(file))
	decodeStrict := func(dst any, getSchema func() int) []ConfigDiagnostic {
		dec := toml.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		if err := dec.Decode(dst); err != nil {
			return extractTOMLDiagnostics(layer, file, err)
		}
		if getSchema() != 1 {
			return []ConfigDiagnostic{{Layer: layer, File: file, Line: 1, Column: 1, Message: fmt.Sprintf("%s 开头必须声明 schema = 1", base)}}
		}
		return nil
	}
	switch base {
	case "ssh-assets.toml":
		var doc sshAssetsDocCheck
		return decodeStrict(&doc, func() int { return doc.Schema })
	case "ssh-backups.toml":
		var doc sshBackupsDocCheck
		return decodeStrict(&doc, func() int { return doc.Schema })
	case "ssh-workspace.toml":
		var doc sshWorkspaceDocCheck
		return decodeStrict(&doc, func() int { return doc.Schema })
	default:
		return nil
	}
}
