package cli

import (
	"fmt"
	"os"
	"strings"

	"berth/internal/actionrun"
	"berth/internal/safety"
)

type parameterFlags map[string]string

func (p *parameterFlags) String() string { return "" }
func (p *parameterFlags) Set(raw string) error {
	key, value, ok := strings.Cut(raw, "=")
	if !ok || key == "" || value == "" {
		return fmt.Errorf("参数应为 名称=值")
	}
	(*p)[key] = value
	return nil
}

func projectExtensionRPC(sub string, args []string) (string, any, error) {
	if len(args) == 0 {
		return "", nil, safety.NewInvalidError("请指定动作或项目配置子命令")
	}
	verb := args[0]
	fs := newFlagSet(sub + " " + verb)
	project := fs.String("project", "", "")
	worktree := fs.String("worktree", "", "")
	id := fs.String("id", "", "")
	source := fs.String("source", "", "")
	requestID := fs.String("request-id", "", "")
	runID := fs.String("run", "", "")
	kind := fs.String("kind", "", "")
	file := fs.String("file", "", "")
	directory := fs.String("dir", "", "")
	ref := fs.String("ref", "", "")
	cursor := fs.Int64("cursor", 0, "")
	limit := fs.Int("limit", 100, "")
	confirmed := fs.Bool("confirmed", false, "")
	planID := fs.String("plan-id", "", "")
	digest := fs.String("digest", "", "")
	values := parameterFlags{}
	fs.Var(&values, "param", "")
	if err := parsePermissive(fs, args[1:]); err != nil {
		return "", nil, safety.NewInvalidError(err.Error())
	}
	if fs.NArg() != 0 {
		return "", nil, safety.NewInvalidError("请使用命名参数")
	}
	confirm := safety.ConfirmToken{Confirmed: *confirmed, PlanID: *planID, PlanDigest: *digest}
	switch sub + " " + verb {
	case "project-config read":
		return "project.extension.read", map[string]string{"project_id": *project, "kind": *kind, "id": *id}, nil
	case "project-config preview-attribution":
		raw, err := os.ReadFile(*file)
		if err != nil {
			return "", nil, err
		}
		return "project.attribution.preview", map[string]string{"project_id": *project, "toml": string(raw)}, nil
	case "project-config worktree-add", "project-config worktree-archive":
		return "project.worktree." + strings.TrimPrefix(verb, "worktree-"), map[string]any{"project_id": *project, "worktree_id": *worktree, "directory": *directory, "ref": *ref, "confirm": confirm}, nil
	case "project-config import", "project-config check":
		raw, err := os.ReadFile(*file)
		if err != nil {
			return "", nil, err
		}
		return "project.extension." + verb, map[string]any{"project_id": *project, "kind": *kind, "id": *id, "toml": string(raw), "confirm": confirm}, nil
	case "action preview", "action start":
		return "project.action." + verb, actionrun.Request{ProjectID: *project, WorktreeID: *worktree, ActionID: *id, Parameters: values, Source: *source, RequestID: *requestID, Confirm: confirm}, nil
	case "project-config list", "action list":
		return "project.extension.list", map[string]string{"project_id": *project}, nil
	case "action runs", "action get", "action logs":
		return "project.action." + verb, map[string]any{"project_id": *project, "run_id": *runID, "cursor": *cursor, "limit": *limit}, nil
	case "project-config worktrees", "project-config backups":
		return "project." + verb, map[string]string{"project_id": *project, "worktree_id": *worktree, "run_id": *runID}, nil
	}
	return "", nil, safety.NewInvalidError("未知动作或项目配置子命令")
}
