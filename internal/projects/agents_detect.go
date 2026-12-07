package projects

import (
	"os/exec"
	"path/filepath"
	"runtime"

	"berth/internal/config"
)

type DetectedAgentPreset struct {
	ID             string   `json:"id"`
	Label          string   `json:"label"`
	Executable     string   `json:"executable"`
	DetectedPath   string   `json:"detected_path,omitempty"`
	Installed      bool     `json:"installed"`
	Args           []string `json:"args"`
	PromptTemplate string   `json:"prompt_template"`
	Summary        string   `json:"summary"`
}

// DetectLocalAgentPresets probes executable candidates from the effective rules.
func DetectLocalAgentPresets(candidates []config.AgentPresetSpec) []DetectedAgentPreset {
	out := make([]DetectedAgentPreset, 0, len(candidates))
	for _, c := range candidates {
		if len(c.Bins) == 0 {
			continue
		}
		foundPath := ""
		for _, b := range c.Bins {
			if runtime.GOOS != "windows" && filepath.Ext(b) != "" {
				continue
			}
			if p, err := exec.LookPath(b); err == nil && p != "" {
				foundPath = p
				break
			}
		}
		exe := c.Bins[0]
		if foundPath != "" {
			exe = foundPath
		}
		out = append(out, DetectedAgentPreset{
			ID:             c.ID,
			Label:          c.Label,
			Executable:     exe,
			DetectedPath:   foundPath,
			Installed:      foundPath != "",
			Args:           c.Args,
			PromptTemplate: c.PromptTemplate,
			Summary:        c.Summary,
		})
	}
	return out
}
