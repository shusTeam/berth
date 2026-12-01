package projects

import (
	"path/filepath"
	"strings"

	"berth/internal/config"
)

type ResolvedAttribution struct {
	ProjectID string                 `json:"project_id"`
	RuleID    string                 `json:"rule_id"`
	Kind      string                 `json:"kind"`
	Label     string                 `json:"label"`
	Path      string                 `json:"path"`
	Argument  string                 `json:"-"`
	Source    config.ExtensionSource `json:"source"`
	Conflict  bool                   `json:"conflict"`
}

func AttributionRules(snap *config.Snapshot, kind string) []ResolvedAttribution {
	out := []ResolvedAttribution{}
	for id, ext := range snap.ProjectExtensions {
		root := snap.Projects[id].Project.LocalPath
		if root == "" {
			continue
		}
		for _, rule := range ext.Attribution {
			if rule.Disabled || (kind != "" && rule.Kind != kind) {
				continue
			}
			path := rule.Path
			if !filepath.IsAbs(path) {
				path = filepath.Join(root, path)
			}
			out = append(out, ResolvedAttribution{ProjectID: id, RuleID: rule.ID, Kind: rule.Kind, Label: rule.Label, Path: path, Argument: rule.Argument, Source: rule.Source})
		}
	}
	return out
}

func MatchProcessRules(rules []ResolvedAttribution, cwd, exe, args string) ResolvedAttribution {
	return matchAttribution(rules, func(rule ResolvedAttribution) bool {
		return rule.Kind == "process" && (pathContains(rule.Path, cwd) || pathContains(rule.Path, exe)) && (rule.Argument == "" || strings.Contains(args, rule.Argument))
	})
}

func MatchDirectoryRules(rules []ResolvedAttribution, path string) ResolvedAttribution {
	return matchAttribution(rules, func(rule ResolvedAttribution) bool { return rule.Kind != "process" && pathContains(rule.Path, path) })
}

func matchAttribution(rules []ResolvedAttribution, matches func(ResolvedAttribution) bool) ResolvedAttribution {
	best := ResolvedAttribution{}
	for _, rule := range rules {
		if !matches(rule) {
			continue
		}
		switch {
		case len(rule.Path) > len(best.Path):
			best = rule
		case len(rule.Path) == len(best.Path):
			if best.ProjectID != rule.ProjectID || best.Kind != rule.Kind || best.Label != rule.Label {
				best.Conflict = true
			}
			if rule.RuleID < best.RuleID {
				rule.Conflict = best.Conflict
				best = rule
			}
		}
	}
	return best
}

func pathContains(root, path string) bool {
	if root == "" || path == "" {
		return false
	}
	rel, err := filepath.Rel(normalizeKey(root), normalizeKey(path))
	return err == nil && filepath.IsLocal(rel)
}
