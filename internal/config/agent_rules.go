package config

import (
	"fmt"
	"path"
	"strings"
)

type AgentPresetSpec struct {
	ID              string   `toml:"id" json:"id"`
	Label           string   `toml:"label" json:"label"`
	Bins            []string `toml:"bins,omitempty" json:"bins,omitempty"`
	Executable      string   `toml:"executable,omitempty" json:"executable,omitempty"`
	CommandContains string   `toml:"command_contains,omitempty" json:"command_contains,omitempty"`
	Args            []string `toml:"args,omitempty" json:"args,omitempty"`
	PromptTemplate  string   `toml:"prompt_template,omitempty" json:"prompt_template,omitempty"`
	Summary         string   `toml:"summary,omitempty" json:"summary,omitempty"`
	SkillRelDir     string   `toml:"skill_rel_dir,omitempty" json:"skill_rel_dir,omitempty"`
	SkillID         string   `toml:"skill_id,omitempty" json:"skill_id,omitempty"`
	SkillLabel      string   `toml:"skill_label,omitempty" json:"skill_label,omitempty"`
}

type ProcessCategories struct {
	DevtoolPrefixes        []string `toml:"devtool_prefixes,omitempty" json:"devtool_prefixes,omitempty"`
	DevtoolExact           []string `toml:"devtool_exact,omitempty" json:"devtool_exact,omitempty"`
	DevtoolVersionPrefixes []string `toml:"devtool_version_prefixes,omitempty" json:"devtool_version_prefixes,omitempty"`
}

func (c *ProcessCategories) merge(next ProcessCategories, record func(string, []string)) {
	for _, field := range []struct {
		key string
		dst *[]string
		src []string
	}{
		{"devtool_prefixes", &c.DevtoolPrefixes, next.DevtoolPrefixes},
		{"devtool_exact", &c.DevtoolExact, next.DevtoolExact},
		{"devtool_version_prefixes", &c.DevtoolVersionPrefixes, next.DevtoolVersionPrefixes},
	} {
		if field.src != nil {
			*field.dst = append([]string{}, field.src...)
			record("process_categories."+field.key, *field.dst)
		}
	}
}

func validateAgentRules(rules *RulesFile) error {
	presetIDs, skillIDs, skillDirs := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for _, preset := range rules.AgentPresets {
		if strings.TrimSpace(preset.ID) == "" || presetIDs[preset.ID] {
			return fmt.Errorf("agent_presets 必须提供唯一的 id: %q", preset.ID)
		}
		presetIDs[preset.ID] = true
		if len(preset.Bins) == 0 && preset.SkillRelDir == "" && preset.Executable == "" && preset.CommandContains == "" {
			return fmt.Errorf("agent_presets.%s 必须声明可执行文件、命令特征或技能目录", preset.ID)
		}
		if (len(preset.Bins) > 0 || preset.SkillRelDir != "") && strings.TrimSpace(preset.Label) == "" {
			return fmt.Errorf("agent_presets.%s 的命令或技能目录必须提供 label", preset.ID)
		}
		if _, err := path.Match(preset.Executable, ""); err != nil || strings.ContainsAny(preset.Executable, "/\\: \t\r\n") ||
			strings.TrimSpace(preset.CommandContains) != preset.CommandContains {
			return fmt.Errorf("agent_presets.%s 的进程匹配模式无效", preset.ID)
		}
		for _, bin := range preset.Bins {
			if bin == "" || bin == "." || bin == ".." || strings.ContainsAny(bin, "/\\: \t\r\n") {
				return fmt.Errorf("agent_presets.%s.bins 只接受可执行文件名: %q", preset.ID, bin)
			}
		}
		if preset.SkillRelDir == "" {
			if preset.SkillID != "" || preset.SkillLabel != "" {
				return fmt.Errorf("agent_presets.%s 必须为技能目标指定 skill_rel_dir", preset.ID)
			}
			continue
		}
		dir := preset.SkillRelDir
		if path.Clean(dir) != dir || path.IsAbs(dir) || dir == "." || dir == ".." ||
			strings.HasPrefix(dir, "../") || strings.ContainsAny(dir, "\\:\x00") || strings.TrimSpace(dir) != dir {
			return fmt.Errorf("agent_presets.%s.skill_rel_dir 必须是用户目录内的规范相对路径: %q", preset.ID, dir)
		}
		id := preset.SkillID
		if id == "" {
			id = preset.ID
		}
		dirKey := strings.ToLower(dir)
		if skillIDs[id] || skillDirs[dirKey] {
			return fmt.Errorf("agent_presets.%s 的技能目标 ID 或目录重复", preset.ID)
		}
		skillIDs[id], skillDirs[dirKey] = true, true
	}
	for _, patterns := range [][]string{rules.ProcessCategories.DevtoolPrefixes, rules.ProcessCategories.DevtoolExact, rules.ProcessCategories.DevtoolVersionPrefixes} {
		for _, pattern := range patterns {
			if strings.TrimSpace(pattern) == "" || strings.ToLower(strings.TrimSpace(pattern)) != pattern {
				return fmt.Errorf("process_categories 只接受非空小写名称: %q", pattern)
			}
		}
	}
	return nil
}
