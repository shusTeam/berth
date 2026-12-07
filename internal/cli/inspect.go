package cli

import (
	"fmt"
	"strings"

	"berth/internal/safety"
)

func buildInspectRPC(args []string) (string, any, error) {
	if len(args) == 0 {
		return "", nil, safety.NewInvalidError("用法: berth inspect <cache|project|docker|git|ssh|ssh-migrate|database|lock> [参数]")
	}

	target := args[0]
	fs := newFlagSet("inspect " + target)
	var method, targetKey string
	params := map[string]any{}
	buildParams := func() {}
	switch target {
	case "cache":
		method = "cache.inspect"
		measure := fs.Bool("measure", false, "")
		buildParams = func() { params["measure"] = *measure }
	case "docker":
		method = "docker.inspect"
		context := fs.String("context", "", "")
		builder := fs.String("cache-builder", "", "")
		buildParams = func() {
			params["context"] = *context
			params["cache_builder"] = *builder
		}
	case "project":
		method, targetKey = "projects.inspect", "dir"
	case "git":
		method, targetKey = "projects.git", "dir"
		params["action"] = "inspect"
		dir := fs.String("dir", "", "")
		buildParams = func() { params["dir"] = *dir }
	case "ssh":
		method, targetKey = "ssh.inspect", "id"
		probe := fs.Bool("probe", false, "")
		buildParams = func() { params["probe"] = *probe }
	case "ssh-migrate":
		method, targetKey = "ssh.migrate.inspect", "source_host_id"
	case "database":
		method, targetKey = "dbview.inspect", "project_dir"
	case "lock":
		method, targetKey = "lock.inspect", "target_path"
		osProbe := fs.Bool("os-probe", false, "")
		timeout := fs.Int("timeout-ms", 0, "")
		buildParams = func() {
			params["include_os_probe"] = *osProbe
			params["timeout_ms"] = *timeout
		}
	default:
		return "", nil, safety.NewInvalidError("未知 inspect 子项: " + target)
	}

	if err := parsePermissive(fs, args[1:]); err != nil {
		return "", nil, err
	}
	buildParams()
	flagTarget, _ := params[targetKey].(string)
	switch {
	case targetKey == "" && fs.NArg() == 0:
	case targetKey != "" && fs.NArg() == 1 && flagTarget == "" && strings.TrimSpace(fs.Arg(0)) != "":
		params[targetKey] = fs.Arg(0)
	case targetKey != "" && fs.NArg() == 0 && strings.TrimSpace(flagTarget) != "":
	default:
		return "", nil, safety.NewInvalidError(fmt.Sprintf("berth inspect %s 的目标参数无效", target))
	}
	return method, params, nil
}
