package core

import (
	"context"
	"errors"
	"os"
	"path/filepath"

	"berth/internal/monitor"
	"berth/internal/pluginrt"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func (e *Engine) pluginsPath() string {
	return filepath.Join(e.DataDir, "managed", "plugins.toml")
}

// StartPlugins applies the built-in plugins that are switched on. Only the
// desktop process calls it; the CLI talks to that process.
func (e *Engine) StartPlugins(manifests []pluginrt.Manifest) {
	e.Sensors = monitor.NewSensorHub()
	e.Sampler.SetSensorProvider(e.Sensors.Read)
	e.Plugins = pluginrt.New(manifests, map[string]any{"sensors": e.Sensors, "data-dir": e.DataDir})
	e.reconcilePlugins()
}

func (e *Engine) reconcilePlugins() {
	choices, err := pluginrt.Load(e.pluginsPath())
	if err != nil {
		e.Sampler.RecordError(HealthOperation, errors.New("插件配置无效，已按默认值运行："+err.Error()))
	}
	e.Plugins.Reconcile(choices.Enabled, choices.Config)
}

func (e *Engine) PluginStates() []pluginrt.State {
	if e.Plugins == nil {
		return []pluginrt.State{}
	}
	all := e.Plugins.States()
	out := make([]pluginrt.State, 0, len(all))
	for _, s := range all {
		if s.Status == pluginrt.Unsupported {
			continue
		}
		out = append(out, s)
	}
	return out
}

// SetPlugin switches a plugin or changes its settings. enabled may be nil to
// keep the switch; config may be nil to keep the settings.
func (e *Engine) SetPlugin(ctx context.Context, id string, enabled *bool, config map[string]any, tok safety.ConfirmToken) ([]pluginrt.State, error) {
	if e.Plugins == nil {
		return nil, safety.NewInvalidError("插件只在 Berth 桌面进程里运行")
	}
	var manifest *pluginrt.Manifest
	for _, m := range pluginrt.Registered() {
		if m.ID == id {
			manifest = &m
			break
		}
	}
	if manifest == nil {
		return nil, safety.NewInvalidError("没有这个插件：" + id)
	}
	for _, st := range e.Plugins.States() {
		if st.ID == id {
			if st.Status == pluginrt.Unsupported {
				return nil, safety.NewInvalidError("当前系统不支持该插件：" + manifest.Name)
			}
			if enabled != nil && *enabled && !st.Installed {
				msg := st.Reason
				if msg == "" {
					msg = "组件尚未安装，请先安装对应组件后再启用"
				}
				return nil, safety.NewBlockedError("plugin_not_installed", msg)
			}
			break
		}
	}
	choices, err := pluginrt.Load(e.pluginsPath())
	if err != nil {
		choices = pluginrt.Choices{Enabled: map[string]bool{}, Config: map[string]map[string]any{}}
	}
	if enabled != nil {
		choices.Enabled[id] = *enabled
	}
	if config != nil {
		kept := map[string]any{}
		for _, setting := range manifest.Settings {
			value, given := config[setting.Key]
			if !given {
				continue
			}
			valid, ok := setting.Validate(value)
			if !ok {
				return nil, safety.NewInvalidError("设置项取值无效：" + setting.Title)
			}
			kept[setting.Key] = valid
		}
		choices.Config[id] = kept
	}
	raw, err := choices.Encode()
	if err != nil {
		return nil, err
	}
	path := e.pluginsPath()
	previous, readErr := os.ReadFile(path)
	ctx, span := e.Telemetry.StartFlow(ctx, "修改插件")
	_, err = safety.RunJournaled(ctx, e.DataDir, "修改插件", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind: "plugin_config", Target: path, Summary: "更新插件开关与设置",
		Apply: func(context.Context) error {
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				return err
			}
			return safety.WriteFileAtomic(path, raw, 0o600)
		},
		Rollback: func(context.Context) error {
			if readErr != nil {
				return os.Remove(path)
			}
			return safety.WriteFileAtomic(path, previous, 0o600)
		},
	}})
	telemetry.EndSpan(span, err)
	if err != nil {
		return nil, err
	}
	e.reconcilePlugins()
	return e.PluginStates(), nil
}
