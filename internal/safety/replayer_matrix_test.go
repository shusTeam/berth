package safety_test

import (
	"context"
	"slices"
	"strings"
	"testing"

	// The desktop dependency graph registers the production replayers.
	_ "berth/internal/desktop"
	"berth/internal/safety"
)

var productionReplayerKinds = safety.RegisteredReplayerKinds()

func TestRegisteredReplayerFailureMatrix(t *testing.T) {
	wantKinds := []string{
		"config_file",
		"desktop_autostart",
		"docker_container_lifecycle",
		"ext_plugin_config",
		"gate_replace_file",
		"git_branch_delete",
		"git_commit",
		"git_discard_file",
		"git_discard_files",
		"git_file_bytes",
		"git_intent_to_add",
		"git_stash_drop",
		"git_worktree_add",
		"git_worktree_remove",
		"local_sftp_mkdir",
		"local_sftp_rename",
		"managed_service_patch",
		"mise_config",
		"placement_policy_save",
		"pnpm_rc_write",
		"relocate_create_junction",
		"relocate_publish_copy",
		"relocate_rename_old",
		"repair_file_paths",
		"skill_link_create",
		"skill_link_remove",
		"skill_path_add",
		"ssh_assets_file",
		"ssh_backups_file",
		"ssh_hosts_file",
		"ssh_known_hosts_backup",
		"ssh_known_hosts_write",
		"ssh_managed_key_trash",
		"ssh_private_key_import",
		"ssh_secret_delete",
		"ssh_sftp_download",
		"ssh_workspace_file",
		"sync_pull",
		"sync_push_file",
		"sync_undo_pull",
		"user_env_set",
		"wallpaper_replace",
		"worktree_inherit_files",
		"worktree_post_create",
		"worktree_reap_detach",
		"worktree_reap_prune",
		"worktree_reap_trash",
		"worktree_shared_dirs",
		"worktree_slot_release",
		"worktree_state_fork_env",
		"worktree_state_fork_files",
		"worktree_state_fork_postgres",
	}
	kinds := productionReplayerKinds
	if !slices.Equal(kinds, wantKinds) {
		t.Errorf("registered kinds = %q, want %q", kinds, wantKinds)
	}
	for _, kind := range kinds {
		t.Run(kind, func(t *testing.T) {
			hook, err := safety.ReplayerFailHook(kind)
			if err != nil || hook == nil {
				t.Fatalf("injector for %s: %v", kind, err)
			}
			safety.SetTxStepFailHook(hook)
			t.Cleanup(func() { safety.SetTxStepFailHook(nil) })
			var order []string
			makeStep := func(name string) safety.TxStep {
				return safety.TxStep{
					Kind: name, Target: name, Summary: name,
					Apply: func(context.Context) error {
						order = append(order, "apply:"+name)
						return nil
					},
					Rollback: func(context.Context) error {
						order = append(order, "rollback:"+name)
						return nil
					},
				}
			}
			dir := t.TempDir()
			steps := []safety.TxStep{makeStep("matrix_first"), makeStep("matrix_second"), makeStep(kind), makeStep("matrix_last")}
			entry, err := safety.RunJournaledLocked(t.Context(), dir, "回滚矩阵", "", steps)
			if err == nil || !strings.Contains(err.Error(), "BERTH_SANDBOX_FAIL_STEP") || entry == nil || entry.Status != "rolled_back" {
				t.Fatalf("injected transaction = %+v, %v", entry, err)
			}
			wantOrder := []string{"apply:matrix_first", "apply:matrix_second", "rollback:matrix_second", "rollback:matrix_first"}
			if !slices.Equal(order, wantOrder) {
				t.Fatalf("rollback order = %q, want %q", order, wantOrder)
			}
			journals, err := safety.ListJournals(dir, 10)
			if err != nil || len(journals) != 1 || journals[0].Status != "rolled_back" {
				t.Fatalf("persisted journal = %+v, %v", journals, err)
			}
			stepsOnDisk := journals[0].Steps
			if len(stepsOnDisk) != 3 || stepsOnDisk[0].RollbackStatus != "rolled_back" || stepsOnDisk[1].RollbackStatus != "rolled_back" || stepsOnDisk[2].Status != "failed" {
				t.Fatalf("persisted steps = %+v", stepsOnDisk)
			}
		})
	}
}

func TestReplayerFailHookRejectsUnknownKind(t *testing.T) {
	if hook, err := safety.ReplayerFailHook("  "); hook != nil || err != nil {
		t.Fatalf("empty kind must disable injection: %v", err)
	}
	if hook, err := safety.ReplayerFailHook("unregistered_matrix_kind"); hook != nil || err == nil || !strings.Contains(err.Error(), "unregistered_matrix_kind") {
		t.Fatalf("unknown kind must fail validation: %v", err)
	}
}
