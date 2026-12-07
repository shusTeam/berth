package core

import (
	"context"
	"encoding/json"
	"os"
	"strings"

	"berth/internal/placement"
	"berth/internal/safety"
)

func init() {
	registerRPC(map[string]rpcHandler{
		"placement.audit":               (*Engine).rpcPlacementAudit,
		"placement.apply":               (*Engine).rpcPlacementApply,
		"placement.clean_path":          (*Engine).rpcPlacementCleanPath,
		"placement.clean_env":           (*Engine).rpcPlacementCleanEnv,
		"placement.path_remove":         (*Engine).rpcPlacementPathRemove,
		"placement.fix_wslconfig":       (*Engine).rpcPlacementFixWslconfig,
		"placement.machine_path_script": (*Engine).rpcPlacementMachinePathScript,
		"placement.toolchains":          (*Engine).rpcPlacementToolchains,
		"placement.relocate":            (*Engine).rpcPlacementRelocate,
		"placement.plan_relocation":     (*Engine).rpcPlacementPlanRelocation,
		"placement.apply_relocation":    (*Engine).rpcPlacementApplyRelocation,
		"placement.trash_backup":        (*Engine).rpcPlacementTrashBackup,
		"placement.mise_install":        (*Engine).rpcPlacementMiseInstall,
		"placement.mise_use":            (*Engine).rpcPlacementMiseInstall,
		"placement.preflight":           (*Engine).rpcPlacementPreflight,
		"placement.memory":              (*Engine).rpcPlacementMemory,
		"placement.migrate_legacy":      (*Engine).rpcPlacementMigrateLegacy,
	})
}

func (e *Engine) rpcPlacementAudit(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Fresh bool `json:"fresh"`
	}
	_ = dec(raw, &p)
	return e.Placement.Audit(ctx, p.Fresh)
}

func (e *Engine) rpcPlacementApply(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Accept       []string            `json:"accept"`
		Decline      []string            `json:"decline"`
		HotRoot      string              `json:"hot_root"`
		MinFreeGB    float64             `json:"min_free_gb"`
		OldCacheMode string              `json:"old_cache_mode"`
		Confirm      safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Placement.ApplyWithMode(ctx, p.Accept, p.Decline, p.HotRoot, p.MinFreeGB, p.OldCacheMode, p.Confirm)
}

func (e *Engine) rpcPlacementCleanPath(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Placement.CleanUserPath(ctx, p.Confirm)
}

func (e *Engine) rpcPlacementCleanEnv(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Placement.CleanUserEnvDuplicates(ctx, p.Confirm)
}

func (e *Engine) rpcPlacementPathRemove(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Entry   string              `json:"entry"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Placement.RemoveUserPathEntry(ctx, p.Entry, p.Confirm)
}

func (e *Engine) rpcPlacementFixWslconfig(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Placement.FixWSLConfig(ctx, p.Confirm)
}

func (e *Engine) rpcPlacementMachinePathScript(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.Placement.GenerateMachinePathScript()
}

func (e *Engine) rpcPlacementToolchains(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.Placement.InspectToolchains(ctx)
}

func (e *Engine) rpcPlacementRelocate(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Src     string              `json:"src"`
		Dst     string              `json:"dst"`
		Confirm safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if dstClean := strings.TrimSpace(p.Dst); dstClean != "" {
		if st, lErr := os.Lstat(dstClean); lErr == nil {
			if st.Mode()&os.ModeSymlink != 0 {
				return nil, safety.NewBlockedError("dst_is_link", "迁移目标已存在符号链接或目录联接，拒绝覆盖: "+dstClean)
			}
			if _, rErr := os.Readlink(dstClean); rErr == nil {
				return nil, safety.NewBlockedError("dst_is_link", "迁移目标已存在符号链接或目录联接，拒绝覆盖: "+dstClean)
			}
		}
	}
	return e.Placement.RelocateDirectory(ctx, p.Src, p.Dst, p.Confirm)
}

func (e *Engine) rpcPlacementPlanRelocation(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct{ Source, Destination string }
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Placement.PlanRelocation(ctx, p.Source, p.Destination)
}

func (e *Engine) rpcPlacementApplyRelocation(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Plan    placement.RelocationPlan
		Confirm safety.ConfirmToken
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.StartRelocation(ctx, p.Plan, p.Confirm, "CLI")
}

func (e *Engine) rpcPlacementTrashBackup(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Operation string
		Confirm   safety.ConfirmToken
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	_, err := e.Placement.TrashRelocationBackup(ctx, p.Operation, p.Confirm)
	return nil, err
}

func (e *Engine) rpcPlacementMiseInstall(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		Spec    string
		Confirm safety.ConfirmToken
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	if method == "placement.mise_use" {
		return e.Placement.MiseUse(ctx, p.Spec, p.Confirm)
	}
	return e.Placement.MiseInstall(ctx, p.Spec, p.Confirm)
}

func (e *Engine) rpcPlacementPreflight(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.Placement.PreflightDowntimeMigration(ctx)
}

func (e *Engine) rpcPlacementMemory(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	return e.Placement.SampleMemory(ctx)
}

func (e *Engine) rpcPlacementMigrateLegacy(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p struct {
		LegacyDir string              `json:"legacy_dir"`
		Confirm   safety.ConfirmToken `json:"confirm"`
	}
	if err := dec(raw, &p); err != nil {
		return nil, err
	}
	return e.Placement.ImportLegacyDevEnvironment(ctx, p.LegacyDir, p.Confirm)
}
