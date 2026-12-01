// Package sensorsnvidia provides GPU load, memory and temperature from nvidia-smi.
package sensorsnvidia

import (
	"time"

	"berth/internal/monitor"
	"berth/internal/pluginrt"
	"berth/internal/sensors"
)

func init() {
	pluginrt.Register(pluginrt.Manifest{
		ID: "sensors-nvidia", Name: "NVIDIA 显卡读数", Platforms: []string{"windows"},
		Description: "通过 nvidia-smi 读取显卡占用、显存和温度。",
		Requires:    []string{"sensors"}, DefaultOn: true,
		Settings: []pluginrt.Setting{{Key: "interval", Title: "采样间隔（秒）", Kind: "int", Default: 5, Min: 5, Max: 60}},
		Detect: func() (bool, string) {
			if sensors.FindNVIDIASMI() == "" {
				return false, "未检测到 NVIDIA 驱动工具 nvidia-smi"
			}
			return true, ""
		},
		Apply: func(ctx *pluginrt.Ctx) error {
			hub := ctx.Service("sensors").(*monitor.SensorHub)
			seconds, _ := ctx.Config["interval"].(int)
			gpu := sensors.StartNVIDIA(ctx, time.Duration(seconds)*time.Second)
			if gpu == nil {
				ctx.Note("没有找到 nvidia-smi，本机可能不是 NVIDIA 显卡")
				return nil
			}
			ctx.OnDispose(hub.Add("10-nvidia", gpu.Read))
			return nil
		},
	})
}
