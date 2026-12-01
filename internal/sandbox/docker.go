//go:build berth_sandbox

package sandbox

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

type fakeDockerContainer struct {
	ID         string
	Name       string
	ImageID    string
	ImageName  string
	Running    bool
	Status     string
	Created    string
	StartedAt  string
	WorkingDir string
	Ports      map[string][]map[string]string
	LogLines   []string
}

type fakeDockerImage struct {
	ID        string
	Tags      []string
	Created   string
	Size      int64
	RootLayer string
}

type fakeDockerVolume struct {
	Name       string
	Driver     string
	CreatedAt  string
	Mountpoint string
	Labels     map[string]any
}

type dockerRunner struct {
	mu         sync.Mutex
	paths      Paths
	exe        string
	containers map[string]*fakeDockerContainer
	images     map[string]*fakeDockerImage
	volumes    map[string]*fakeDockerVolume
}

var dockerRunnerCache sync.Map

func NewDockerRunner(p Paths) *dockerRunner {
	key := normalizePath(p.DataDir)
	if cached, ok := dockerRunnerCache.Load(key); ok {
		return cached.(*dockerRunner)
	}
	runner := newDockerRunner(p)
	actual, _ := dockerRunnerCache.LoadOrStore(key, runner)
	return actual.(*dockerRunner)
}

func newDockerRunner(p Paths) *dockerRunner {
	exe, _ := os.Executable()
	now := time.Now().UTC().Add(-30 * time.Minute).Format(time.RFC3339)
	webImage := "sha256:" + strings.Repeat("e", 64)
	pgImage := "sha256:" + strings.Repeat("f", 64)
	r := &dockerRunner{
		paths:      p,
		exe:        exe,
		containers: map[string]*fakeDockerContainer{},
		images: map[string]*fakeDockerImage{
			webImage: {ID: webImage, Tags: []string{"sandbox/web:dev"}, Created: now, Size: 42 << 20, RootLayer: "sha256:" + strings.Repeat("1", 64)},
			pgImage:  {ID: pgImage, Tags: []string{"postgres:16-alpine"}, Created: now, Size: 238 << 20, RootLayer: "sha256:" + strings.Repeat("2", 64)},
		},
		volumes: map[string]*fakeDockerVolume{
			"sandbox-unused-volume": {
				Name: "sandbox-unused-volume", Driver: "local", CreatedAt: now,
				Mountpoint: filepathJoin(p.DataDir, "sandbox-docker", "volumes", "sandbox-unused-volume"),
				Labels:     map[string]any{"dev-environment.disposable": "true"},
			},
		},
	}
	webID := strings.Repeat("a", 64)
	pgID := strings.Repeat("b", 64)
	r.containers[webID] = &fakeDockerContainer{
		ID: webID, Name: "sandbox-web", ImageID: webImage, ImageName: "sandbox/web:dev",
		Running: true, Status: "running", Created: now, StartedAt: now,
		WorkingDir: filepathJoin(p.ProjectsRoot, "plain-app"),
		Ports: map[string][]map[string]string{
			"8080/tcp": {{"HostIp": "127.0.0.1", "HostPort": "28101"}},
		},
		LogLines: []string{"sandbox-web ready"},
	}
	r.containers[pgID] = &fakeDockerContainer{
		ID: pgID, Name: "sandbox-postgres", ImageID: pgImage, ImageName: "postgres:16-alpine",
		Running: true, Status: "running", Created: now, StartedAt: now,
		WorkingDir: filepathJoin(p.ProjectsRoot, "plain-app"),
		Ports: map[string][]map[string]string{
			"5432/tcp": {{"HostIp": "127.0.0.1", "HostPort": "25432"}},
		},
		LogLines: []string{"sandbox-postgres ready"},
	}
	return r
}

func filepathJoin(parts ...string) string {
	return filepath.Join(parts...)
}

func (r *dockerRunner) LookPath() (string, error) {
	if r.exe == "" {
		return "berth-sandbox-docker", nil
	}
	return r.exe, nil
}

func (r *dockerRunner) Exec(_ context.Context, _ string, args []string, _ time.Duration) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	args = stripDockerContext(args)
	if len(args) == 0 {
		return "", fmt.Errorf("沙箱 Docker 收到空命令")
	}
	if args[0] == "context" {
		return r.contextCommand(args[1:])
	}
	switch args[0] {
	case "info":
		return jsonEncode(map[string]any{"id": "sandbox-daemon", "root": filepathJoin(r.paths.DataDir, "sandbox-docker"), "os": "linux"})
	case "ps":
		ids := make([]string, 0, len(r.containers))
		for id := range r.containers {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		return strings.Join(ids, "\n") + "\n", nil
	case "container":
		return r.containerCommand(args[1:])
	case "logs":
		return r.logsCommand(args[1:])
	case "image":
		return r.imageCommand(args[1:])
	case "volume":
		return r.volumeCommand(args[1:])
	case "buildx":
		if len(args) > 1 && args[1] == "ls" {
			return "", nil
		}
		if len(args) > 1 && args[1] == "prune" {
			return "sandbox build cache pruned\n", nil
		}
	case "exec":
		return "sandbox buildkit prune\n", nil
	}
	return "", fmt.Errorf("沙箱 Docker 不支持命令: %s", strings.Join(args, " "))
}

func stripDockerContext(args []string) []string {
	if len(args) >= 3 && args[0] == "--context" {
		return append([]string(nil), args[2:]...)
	}
	return append([]string(nil), args...)
}

func jsonEncode(v any) (string, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

func (r *dockerRunner) contextCommand(args []string) (string, error) {
	if len(args) == 1 && args[0] == "show" {
		return "sandbox\n", nil
	}
	if len(args) >= 1 && args[0] == "inspect" {
		return jsonEncode(map[string]any{"Host": "npipe:////./pipe/berth_sandbox_docker"})
	}
	return "", fmt.Errorf("沙箱 Docker 不支持 context %s", strings.Join(args, " "))
}

func (r *dockerRunner) containerCommand(args []string) (string, error) {
	if len(args) == 0 {
		return "", fmt.Errorf("缺少 container 子命令")
	}
	switch args[0] {
	case "inspect":
		out := make([]map[string]any, 0, len(args)-1)
		for _, ref := range args[1:] {
			c := r.findContainer(ref)
			if c == nil {
				return "", fmt.Errorf("沙箱 Docker 未找到容器 %s", ref)
			}
			out = append(out, containerInspectJSON(c))
		}
		return jsonEncode(out)
	case "stop", "start", "restart":
		if len(args) < 2 {
			return "", fmt.Errorf("container %s 缺少容器 ID", args[0])
		}
		c := r.findContainer(args[1])
		if c == nil {
			return "", fmt.Errorf("沙箱 Docker 未找到容器 %s", args[1])
		}
		now := time.Now().UTC().Format(time.RFC3339)
		switch args[0] {
		case "stop":
			if c.Running {
				c.Running = false
				c.Status = "exited"
				c.LogLines = append(c.LogLines, now+" stopped")
			}
		case "start":
			if !c.Running {
				c.Running = true
				c.Status = "running"
				c.StartedAt = now
				c.LogLines = append(c.LogLines, now+" started")
			}
		case "restart":
			c.Running = true
			c.Status = "running"
			c.StartedAt = now
			c.LogLines = append(c.LogLines, now+" restarted")
		}
		return c.ID + "\n", nil
	case "rm":
		if len(args) < 2 {
			return "", fmt.Errorf("container rm 缺少容器 ID")
		}
		c := r.findContainer(args[1])
		if c == nil {
			return "", fmt.Errorf("沙箱 Docker 未找到容器 %s", args[1])
		}
		if c.Running {
			return "", fmt.Errorf("容器 %s 仍在运行，不能移除", c.Name)
		}
		delete(r.containers, c.ID)
		return c.ID + "\n", nil
	}
	return "", fmt.Errorf("沙箱 Docker 不支持 container %s", strings.Join(args, " "))
}

func (r *dockerRunner) logsCommand(args []string) (string, error) {
	if len(args) == 0 {
		return "", fmt.Errorf("logs 缺少容器 ID")
	}
	c := r.findContainer(args[len(args)-1])
	if c == nil {
		return "", fmt.Errorf("沙箱 Docker 未找到容器 %s", args[len(args)-1])
	}
	return strings.Join(c.LogLines, "\n") + "\n", nil
}

func (r *dockerRunner) imageCommand(args []string) (string, error) {
	if len(args) == 0 {
		return "", fmt.Errorf("缺少 image 子命令")
	}
	switch args[0] {
	case "ls":
		ids := make([]string, 0, len(r.images))
		for id := range r.images {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		return strings.Join(ids, "\n") + "\n", nil
	case "inspect":
		out := make([]map[string]any, 0, len(args)-1)
		for _, ref := range args[1:] {
			im := r.findImage(ref)
			if im == nil {
				return "", fmt.Errorf("沙箱 Docker 未找到镜像 %s", ref)
			}
			out = append(out, map[string]any{
				"Id": im.ID, "Created": im.Created, "Size": im.Size,
				"RepoTags": append([]string(nil), im.Tags...), "RepoDigests": []any{},
				"RootFS": map[string]any{"Layers": []any{im.RootLayer}},
			})
		}
		return jsonEncode(out)
	case "rm":
		if len(args) < 2 {
			return "", fmt.Errorf("image rm 缺少镜像")
		}
		ref := args[1]
		im := r.findImage(ref)
		if im == nil {
			return "", fmt.Errorf("沙箱 Docker 未找到镜像 %s", ref)
		}
		for _, c := range r.containers {
			if c.ImageID == im.ID {
				return "", fmt.Errorf("镜像 %s 仍被容器引用", ref)
			}
		}
		delete(r.images, im.ID)
		return im.ID + "\n", nil
	}
	return "", fmt.Errorf("沙箱 Docker 不支持 image %s", strings.Join(args, " "))
}

func (r *dockerRunner) volumeCommand(args []string) (string, error) {
	if len(args) == 0 {
		return "", fmt.Errorf("缺少 volume 子命令")
	}
	switch args[0] {
	case "ls":
		names := make([]string, 0, len(r.volumes))
		for name := range r.volumes {
			names = append(names, name)
		}
		sort.Strings(names)
		return strings.Join(names, "\n") + "\n", nil
	case "inspect":
		out := make([]map[string]any, 0, len(args)-1)
		for _, name := range args[1:] {
			v, ok := r.volumes[name]
			if !ok {
				return "", fmt.Errorf("沙箱 Docker 未找到数据卷 %s", name)
			}
			out = append(out, map[string]any{
				"Name": v.Name, "Driver": v.Driver, "CreatedAt": v.CreatedAt,
				"Mountpoint": v.Mountpoint, "Options": map[string]any{}, "Labels": v.Labels,
			})
		}
		return jsonEncode(out)
	case "rm":
		if len(args) < 2 {
			return "", fmt.Errorf("volume rm 缺少数据卷")
		}
		if _, ok := r.volumes[args[1]]; !ok {
			return "", fmt.Errorf("沙箱 Docker 未找到数据卷 %s", args[1])
		}
		delete(r.volumes, args[1])
		return args[1] + "\n", nil
	}
	return "", fmt.Errorf("沙箱 Docker 不支持 volume %s", strings.Join(args, " "))
}

func (r *dockerRunner) findContainer(ref string) *fakeDockerContainer {
	ref = strings.TrimPrefix(ref, "/")
	if c, ok := r.containers[ref]; ok {
		return c
	}
	for _, c := range r.containers {
		if c.Name == ref {
			return c
		}
	}
	return nil
}

func (r *dockerRunner) findImage(ref string) *fakeDockerImage {
	if im, ok := r.images[ref]; ok {
		return im
	}
	for _, im := range r.images {
		for _, tag := range im.Tags {
			if tag == ref {
				return im
			}
		}
	}
	return nil
}

func containerInspectJSON(c *fakeDockerContainer) map[string]any {
	started := c.StartedAt
	if !c.Running {
		started = "0001-01-01T00:00:00Z"
	}
	ports := map[string]any{}
	for spec, bindings := range c.Ports {
		arr := make([]any, 0, len(bindings))
		for _, binding := range bindings {
			arr = append(arr, map[string]any{"HostIp": binding["HostIp"], "HostPort": binding["HostPort"]})
		}
		ports[spec] = arr
	}
	return map[string]any{
		"Id": c.ID, "Name": "/" + c.Name, "Image": c.ImageID, "Created": c.Created,
		"Config": map[string]any{
			"Image": c.ImageName,
			"Labels": map[string]any{
				"com.docker.compose.project":             "sandbox-fixtures",
				"com.docker.compose.service":             strings.TrimPrefix(c.Name, "sandbox-"),
				"com.docker.compose.project.working_dir": c.WorkingDir,
			},
		},
		"State":           map[string]any{"Status": c.Status, "Running": c.Running, "StartedAt": started},
		"NetworkSettings": map[string]any{"Ports": ports},
		"Mounts":          []any{},
	}
}
