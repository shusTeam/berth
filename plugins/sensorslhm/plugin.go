// Package sensorslhm reads temperatures and fans through a small sidecar
// built on LibreHardwareMonitorLib (MPL-2.0). The sidecar only prints
// readings; it takes no commands.
package sensorslhm

import (
	"errors"
	"os"
	"path/filepath"
	"time"

	"berth/internal/monitor"
	"berth/internal/pluginrt"
	"berth/internal/sensors"
)

func sidecarPath() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	return filepath.Join(filepath.Dir(exe), "berth-sensors-lhm.exe")
}

func init() {
	pluginrt.Register(pluginrt.Manifest{
		ID: "sensors-lhm", Name: "硬件温度与风扇", Platforms: []string{"windows"},
		Description: "通过 LibreHardwareMonitor 读取 CPU 温度和风扇转速。CPU 温度需要以管理员身份运行 Berth，并另行安装 PawnIO 驱动；Berth 不会代为安装。",
		Requires:    []string{"sensors"},
		Settings:    []pluginrt.Setting{{Key: "interval", Title: "采样间隔（秒）", Kind: "int", Default: 5, Min: 5, Max: 60}},
		Detect: func() (bool, string) {
			p := sidecarPath()
			if p == "" {
				return false, "未安装传感器组件 berth-sensors-lhm.exe"
			}
			if st, err := os.Stat(p); err != nil || st.IsDir() {
				return false, "未安装传感器组件 berth-sensors-lhm.exe（需置于 Berth 同目录后方可开启）"
			}
			return true, ""
		},
		Apply: func(ctx *pluginrt.Ctx) error {
			sidecar := sidecarPath()
			if sidecar == "" {
				return errors.New("无法定位传感器组件路径")
			}
			if _, err := os.Stat(sidecar); err != nil {
				return errors.New("没有找到传感器组件 berth-sensors-lhm.exe，请用 task build:sensors-lhm 构建后放在 Berth 同目录")
			}
			seconds, _ := ctx.Config["interval"].(int)
			reader := sensors.StartLines(ctx, sidecar, time.Duration(seconds)*time.Second)
			hub := ctx.Service("sensors").(*monitor.SensorHub)
			ctx.OnDispose(hub.Add("20-lhm", reader.Read))
			ctx.Note("不提权时只能读到部分传感器")
			return nil
		},
	})
}
