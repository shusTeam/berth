package projects

import (
	"os/exec"
	"path/filepath"
	"runtime"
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

const defaultAgentImportPrompt = "请对目录 {{dir}} 运行 berth project inspect \"{{dir}}\"，核对启动脚本、端口与容器线索后执行 berth project import \"{{dir}}\" --confirmed（如有固定预览入口请同步执行 berth gate adopt），不往项目仓库内写任何 Berth 文件。"

// DetectLocalAgentPresets 自动探测本机已安装的外部 CLI Agent（告别手工填写 4 个配置框的裸表单）。
func DetectLocalAgentPresets() []DetectedAgentPreset {
	candidates := []struct {
		id      string
		label   string
		bins    []string
		args    []string
		summary string
	}{
		{
			id:      "claude-code",
			label:   "Claude Code",
			bins:    []string{"claude", "claude.cmd", "claude.exe"},
			args:    []string{"-p", "{{prompt}}"},
			summary: "Anthropic 官方终端编码 Agent，支持无头 -p 执行识别与收编",
		},
		{
			id:      "codex-cli",
			label:   "Codex CLI",
			bins:    []string{"codex", "codex.cmd", "codex.exe"},
			args:    []string{"exec", "{{prompt}}"},
			summary: "OpenAI Codex 终端 Agent，通过 codex exec 执行目录识别导入",
		},
		{
			id:      "devin-cli",
			label:   "Devin CLI",
			bins:    []string{"devin", "devin.exe"},
			args:    []string{"-p", "{{prompt}}"},
			summary: "Cognition Devin 命令行工程 Agent",
		},
		{
			id:      "gemini-cli",
			label:   "Gemini CLI",
			bins:    []string{"gemini", "gemini.cmd", "gemini.exe"},
			args:    []string{"-p", "{{prompt}}"},
			summary: "Google Gemini 命令行开发助手",
		},
		{
			id:      "opencode",
			label:   "OpenCode",
			bins:    []string{"opencode", "opencode.cmd", "opencode.exe"},
			args:    []string{"run", "{{prompt}}"},
			summary: "开源终端多模型 Agent (opencode run)",
		},
	}

	out := make([]DetectedAgentPreset, 0, len(candidates))
	for _, c := range candidates {
		foundPath := ""
		for _, b := range c.bins {
			if runtime.GOOS != "windows" && filepath.Ext(b) != "" {
				continue
			}
			if p, err := exec.LookPath(b); err == nil && p != "" {
				foundPath = p
				break
			}
		}
		exe := c.bins[0]
		if foundPath != "" {
			exe = foundPath
		}
		out = append(out, DetectedAgentPreset{
			ID:             c.id,
			Label:          c.label,
			Executable:     exe,
			DetectedPath:   foundPath,
			Installed:      foundPath != "",
			Args:           c.args,
			PromptTemplate: defaultAgentImportPrompt,
			Summary:        c.summary,
		})
	}
	return out
}
