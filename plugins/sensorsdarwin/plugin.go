// Package sensorsdarwin reads temperature and fan speed from the SMC without
// elevated rights; what the SMC does not answer stays unknown.
package sensorsdarwin

import (
	"time"

	"berth/internal/monitor"
	"berth/internal/pluginrt"
	"berth/internal/sensors"
)

func init() {
	pluginrt.Register(pluginrt.Manifest{
		ID: "sensors-darwin", Name: "GPU、温度与风扇", Platforms: []string{"darwin"},
		Description: "通过 IOKit 读取 Mac 的 GPU 占用率、温度和风扇转速。读取 SMC 比其他指标更耗电，不需要时可以关闭。",
		Requires:    []string{"sensors"}, DefaultOn: true,
		Settings: []pluginrt.Setting{{Key: "interval", Title: "采样间隔（秒）", Kind: "int", Default: 10, Min: 5, Max: 60}},
		Apply: func(ctx *pluginrt.Ctx) error {
			seconds, _ := ctx.Config["interval"].(int)
			smcReader := sensors.StartSMC(ctx, time.Duration(seconds)*time.Second)
			gpuEvery := time.Duration(seconds) * time.Second
			if gpuEvery > 3*time.Second || gpuEvery <= 0 {
				gpuEvery = 3 * time.Second
			}
			gpuReader := sensors.StartDarwinGPU(ctx, gpuEvery)
			hub := ctx.Service("sensors").(*monitor.SensorHub)
			unsubSMC := hub.Add("10-smc", smcReader.Read)
			unsubGPU := hub.Add("15-gpu", gpuReader.Read)
			ctx.OnDispose(func() {
				unsubGPU()
				unsubSMC()
			})
			return nil
		},
	})
}
