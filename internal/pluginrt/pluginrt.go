// Package pluginrt runs Berth's built-in plugins: the parts not everyone
// needs, each a package under plugins/ that can be switched off. A plugin
// registers a manifest from init; the runtime applies the ones that are on in
// the order their services allow and disposes what each set up when it goes.
package pluginrt

import (
	"context"
	"fmt"
	"reflect"
	"runtime"
	"sort"
	"sync"
)

type Setting struct {
	Key         string   `json:"key"`
	Title       string   `json:"title"`
	Description string   `json:"description,omitempty"`
	Kind        string   `json:"kind"` // bool | int | string
	Default     any      `json:"default"`
	Min         int      `json:"min,omitempty"`
	Max         int      `json:"max,omitempty"`
	Enum        []string `json:"enum,omitempty"`
}

type Manifest struct {
	ID          string
	Name        string
	Description string
	// Platforms lists the GOOS values the plugin runs on; empty means all.
	Platforms []string
	Requires  []string
	Provides  []string
	DefaultOn bool
	Settings  []Setting
	// Detect optionally checks whether the host has the required binary/sidecar installed.
	Detect func() (installed bool, reason string)
	Apply  func(*Ctx) error
}

type Ctx struct {
	context.Context
	Config   map[string]any
	rt       *Runtime
	id       string
	disposer []func()
	provided []string
}

// OnDispose registers cleanup; disposers run newest first.
func (c *Ctx) OnDispose(f func()) { c.disposer = append(c.disposer, f) }

// Provide offers a service to other plugins until this one is disposed.
func (c *Ctx) Provide(name string, value any) {
	if c.rt.provided(name) {
		panic("pluginrt: service already provided: " + name)
	}
	c.rt.services[name] = value
	c.provided = append(c.provided, name)
	c.OnDispose(func() { delete(c.rt.services, name) })
}

func (c *Ctx) Service(name string) any { return c.rt.services[name] }

// Note lets a plugin say why it is on but not delivering, e.g. a missing tool.
func (c *Ctx) Note(text string) { c.rt.notes[c.id] = text }

type Status string

const (
	Off         Status = "off"
	Pending     Status = "pending"
	Active      Status = "active"
	Failed      Status = "failed"
	Unsupported Status = "unsupported"
)

type State struct {
	ID          string         `json:"id"`
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Installed   bool           `json:"installed"`
	Enabled     bool           `json:"enabled"`
	Status      Status         `json:"status"`
	Reason      string         `json:"reason,omitempty"`
	Settings    []Setting      `json:"settings"`
	Config      map[string]any `json:"config"`
}

var (
	registryMu sync.Mutex
	registry   = map[string]Manifest{}
)

// Register is called from a plugin's init. Two plugins with one id panic.
func Register(m Manifest) {
	registryMu.Lock()
	defer registryMu.Unlock()
	if m.ID == "" || m.Apply == nil {
		panic("pluginrt: manifest needs an id and Apply")
	}
	if _, taken := registry[m.ID]; taken {
		panic("pluginrt: duplicate plugin " + m.ID)
	}
	for _, setting := range m.Settings {
		if setting.Key == "" || (setting.Kind != "bool" && setting.Kind != "int" && setting.Kind != "string") {
			panic("pluginrt: bad setting in " + m.ID)
		}
	}
	registry[m.ID] = m
}

func Registered() []Manifest {
	registryMu.Lock()
	defer registryMu.Unlock()
	out := make([]Manifest, 0, len(registry))
	for _, m := range registry {
		out = append(out, m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

type active struct {
	ctx    *Ctx
	cancel context.CancelFunc
	order  int
}

type Runtime struct {
	mu        sync.Mutex
	manifests []Manifest
	goos      string
	services  map[string]any
	running   map[string]*active
	failed    map[string]string
	notes     map[string]string
	enabled   map[string]bool
	config    map[string]map[string]any
	seq       int
}

// New takes the services the core offers to every plugin.
func New(manifests []Manifest, core map[string]any) *Runtime {
	rt := &Runtime{manifests: manifests, goos: runtime.GOOS, services: map[string]any{},
		running: map[string]*active{}, failed: map[string]string{}, notes: map[string]string{}, enabled: map[string]bool{}, config: map[string]map[string]any{}}
	for name, value := range core {
		rt.services[name] = value
	}
	return rt
}

func (m Manifest) supports(goos string) bool {
	if len(m.Platforms) == 0 {
		return true
	}
	for _, platform := range m.Platforms {
		if platform == goos {
			return true
		}
	}
	return false
}

// Compose returns the defaults overlaid with the valid values of given;
// a value the setting does not allow is left out, so the default stands.
func (m Manifest) Compose(given map[string]any) map[string]any {
	out := map[string]any{}
	for _, setting := range m.Settings {
		out[setting.Key] = setting.Default
		if value, ok := given[setting.Key]; ok {
			if valid, ok := setting.Validate(value); ok {
				out[setting.Key] = valid
			}
		}
	}
	return out
}

func (s Setting) Validate(value any) (any, bool) {
	switch s.Kind {
	case "bool":
		v, ok := value.(bool)
		return v, ok
	case "int":
		var n int
		switch v := value.(type) {
		case int:
			n = v
		case int64:
			n = int(v)
		case float64:
			if v != float64(int(v)) {
				return nil, false
			}
			n = int(v)
		default:
			return nil, false
		}
		if (s.Min != 0 || s.Max != 0) && (n < s.Min || n > s.Max) {
			return nil, false
		}
		return n, true
	case "string":
		v, ok := value.(string)
		if !ok {
			return nil, false
		}
		if len(s.Enum) > 0 {
			for _, allowed := range s.Enum {
				if allowed == v {
					return v, true
				}
			}
			return nil, false
		}
		return v, true
	}
	return nil, false
}

func (rt *Runtime) dispose(id string) {
	run := rt.running[id]
	if run == nil {
		return
	}
	delete(rt.running, id)
	delete(rt.notes, id)
	run.cancel()
	for index := len(run.ctx.disposer) - 1; index >= 0; index-- {
		func() {
			defer func() { _ = recover() }()
			run.ctx.disposer[index]()
		}()
	}
}

func (rt *Runtime) provided(name string) bool {
	_, ok := rt.services[name]
	return ok
}

// Reconcile brings the running set in line with what is switched on. Off
// first, newest first, including plugins that required a service that went;
// then on, again and again until no more can start. A failing plugin never
// stops the others.
func (rt *Runtime) Reconcile(enabled map[string]bool, config map[string]map[string]any) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	previousEnabled, previousConfig := rt.enabled, rt.config
	rt.enabled, rt.config = map[string]bool{}, map[string]map[string]any{}
	byID := map[string]Manifest{}
	for _, m := range rt.manifests {
		byID[m.ID] = m
		on, set := enabled[m.ID]
		if !set {
			on = m.DefaultOn
		}
		rt.enabled[m.ID] = on
		rt.config[m.ID] = m.Compose(config[m.ID])
	}
	stopping, unavailable := map[string]bool{}, map[string]bool{}
	for changed := true; changed; {
		changed = false
		for id, run := range rt.running {
			if stopping[id] {
				continue
			}
			m := byID[id]
			stale := !rt.enabled[id] || !reflect.DeepEqual(run.ctx.Config, rt.config[id])
			for _, need := range m.Requires {
				stale = stale || unavailable[need] || !rt.provided(need)
			}
			if stale {
				stopping[id], changed = true, true
				for _, service := range run.ctx.provided {
					unavailable[service] = true
				}
			}
		}
	}
	victims := make([]string, 0, len(stopping))
	for id := range stopping {
		victims = append(victims, id)
	}
	sort.Slice(victims, func(i, j int) bool { return rt.running[victims[i]].order > rt.running[victims[j]].order })
	for _, id := range victims {
		rt.dispose(id)
	}
	for id := range rt.failed {
		if previousEnabled[id] != rt.enabled[id] || !reflect.DeepEqual(previousConfig[id], rt.config[id]) {
			delete(rt.failed, id)
			continue
		}
		for _, service := range byID[id].Requires {
			if unavailable[service] {
				delete(rt.failed, id)
				break
			}
		}
	}
	for progress := true; progress; {
		progress = false
		for _, m := range rt.manifests {
			if !rt.enabled[m.ID] || rt.running[m.ID] != nil || rt.failed[m.ID] != "" || !m.supports(rt.goos) {
				continue
			}
			if m.Detect != nil {
				if installed, _ := m.Detect(); !installed {
					continue
				}
			}
			ready := true
			for _, need := range m.Requires {
				ready = ready && rt.provided(need)
			}
			if !ready {
				continue
			}
			progress = true
			base, cancel := context.WithCancel(context.Background())
			ctx := &Ctx{Context: base, Config: rt.config[m.ID], rt: rt, id: m.ID}
			rt.seq++
			rt.running[m.ID] = &active{ctx: ctx, cancel: cancel, order: rt.seq}
			if err := safeApply(m, ctx); err != nil {
				rt.dispose(m.ID)
				rt.failed[m.ID] = err.Error()
			}
		}
	}
}

func safeApply(m Manifest, ctx *Ctx) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("插件启动时出错：%v", r)
		}
	}()
	return m.Apply(ctx)
}

func (rt *Runtime) States() []State {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	out := make([]State, 0, len(rt.manifests))
	for _, m := range rt.manifests {
		installed := true
		detectReason := ""
		if m.supports(rt.goos) && m.Detect != nil {
			installed, detectReason = m.Detect()
		}
		state := State{
			ID: m.ID, Name: m.Name, Description: m.Description,
			Installed: installed && m.supports(rt.goos),
			Enabled:   installed && rt.enabled[m.ID],
			Settings:  m.Settings, Config: rt.config[m.ID], Status: Off,
		}
		if state.Settings == nil {
			state.Settings = []Setting{}
		}
		switch {
		case !m.supports(rt.goos):
			state.Status, state.Reason = Unsupported, "当前系统不适用"
		case !installed:
			state.Status, state.Reason = Off, detectReason
		case rt.running[m.ID] != nil:
			state.Status, state.Reason = Active, rt.notes[m.ID]
		case rt.failed[m.ID] != "":
			state.Status, state.Reason = Failed, rt.failed[m.ID]
		case rt.enabled[m.ID]:
			state.Status = Pending
			for _, need := range m.Requires {
				if !rt.provided(need) {
					state.Reason = "等待 " + need
				}
			}
		}
		out = append(out, state)
	}
	return out
}

// Close disposes every running plugin, newest first.
func (rt *Runtime) Close() {
	off := map[string]bool{}
	for _, m := range rt.manifests {
		off[m.ID] = false
	}
	rt.Reconcile(off, nil)
}
