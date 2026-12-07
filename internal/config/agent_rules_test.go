package config

import (
	"slices"
	"testing"
)

func TestAgentRulesLayeringAndValidation(t *testing.T) {
	var low, high RulesFile
	for file, item := range map[string]struct {
		raw string
		out *RulesFile
	}{
		"builtin": {`schema = 1
[process_categories]
devtool_prefixes = ["code", "node"]
devtool_exact = ["wt"]
[[agent_presets]]
id = "test-agent"
label = "Base"
bins = ["agent"]
skill_rel_dir = ".agents/skills/berth"
`, &low},
		"user": {`schema = 1
[process_categories]
devtool_prefixes = []
[[agent_presets]]
id = "test-agent"
label = "Patched"
bins = ["other-agent"]
`, &high},
	} {
		if got := decodeRulesTOML(LayerUser, file, []byte(item.raw), item.out); len(got) != 0 {
			t.Fatalf("%s: %+v", file, got)
		}
	}
	snapshot := mergeRuleLayers([]layeredRules{{layer: LayerBuiltin, rules: low}, {layer: LayerUser, rules: high}})
	if len(snapshot.AgentPresets) != 1 || snapshot.AgentPresets[0].Label != "Patched" ||
		!slices.Equal(snapshot.ProcessCategories.DevtoolExact, []string{"wt"}) ||
		snapshot.ProcessCategories.DevtoolPrefixes == nil || len(snapshot.ProcessCategories.DevtoolPrefixes) != 0 {
		t.Fatalf("layered rules: %+v %+v", snapshot.AgentPresets, snapshot.ProcessCategories)
	}
	for _, invalid := range []string{
		"schema = 0\n[process_categories]\ndevtool_prefixes = []",
		"schema = 1\n[process_categories]\na_typo = []",
		"schema = 1\n[process_categories]\ndevtool_exact = ['']",
		"schema = 1\n[[agent_presets]]\nid = 'a'\nlabel = 'A'\nbins = ['a']\nunknown = 1",
		"schema = 1\n[[agent_presets]]\nid = 'a'\nlabel = 'A'\nskill_rel_dir = '../berth'",
		"schema = 1\n[[agent_presets]]\nid = 'a'\nlabel = 'A'\nskill_rel_dir = 'C:/berth'",
	} {
		var rules RulesFile
		if got := decodeRulesTOML(LayerUser, "invalid", []byte(invalid), &rules); len(got) == 0 {
			t.Errorf("accepted invalid rules %q", invalid)
		}
	}
}

func TestAgentPresetsSupportDeclarativeProcessMatchers(t *testing.T) {
	raw := []byte("schema = 1\n[[agent_presets]]\nid = 'codex'\nexecutable = 'codex*'\ncommand_contains = 'worker'\n")
	var rules RulesFile
	if diagnostics := decodeRulesTOML(LayerUser, "matcher", raw, &rules); len(diagnostics) != 0 {
		t.Fatalf("valid agent process matcher rejected: %+v", diagnostics)
	}
	if len(rules.AgentPresets) != 1 || rules.AgentPresets[0].Executable != "codex*" {
		t.Fatalf("matcher not decoded: %+v", rules.AgentPresets)
	}
	for _, invalid := range []string{
		"schema = 1\n[[agent_presets]]\nid = 'codex'\nexecutable = '../codex'\n",
		"schema = 1\n[[agent_presets]]\nid = 'codex'\ncommand_contains = ' worker '\n",
	} {
		var rejected RulesFile
		if diagnostics := decodeRulesTOML(LayerUser, "matcher", []byte(invalid), &rejected); len(diagnostics) == 0 {
			t.Errorf("invalid matcher accepted: %s", invalid)
		}
	}
}

func TestProjectWorktreeStateForkConfigIsStrict(t *testing.T) {
	valid := []byte("schema = 1\nname = 'demo'\n[worktree]\n[[worktree.state_forks]]\nkind = 'files'\nsource_path = 'var/state'\ndest_rel_path = 'var/state'\nenv_var_name = 'APP_STATE_DIR'\n")
	var project ProjectFile
	if diagnostics := decodeProjectTOML(LayerUser, "project.toml", valid, &project); len(diagnostics) != 0 {
		t.Fatalf("valid state fork rejected: %+v", diagnostics)
	}
	if len(project.Worktree.StateForks) != 1 || project.Worktree.StateForks[0].Kind != "files" {
		t.Fatalf("state forks not decoded: %+v", project.Worktree)
	}
	invalid := []byte("schema = 1\nname = 'demo'\n[worktree]\n[[worktree.state_forks]]\nkind = 'files'\ntarget_typo = 'x'\n")
	if diagnostics := decodeProjectTOML(LayerUser, "project.toml", invalid, &project); len(diagnostics) == 0 {
		t.Fatal("unknown state fork field accepted")
	}
}
