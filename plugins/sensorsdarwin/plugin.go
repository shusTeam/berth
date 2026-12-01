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
		ID: "sensors-darwin", Name: "温度与风扇", Platforms: []string{"darwin"},
		Description: "读取 Mac 的温度和风扇转速。读取传感器比其他指标更耗电，不需要时可以关闭。",
		Requires:    []string{"sensors"}, DefaultOn: true,
		Settings: []pluginrt.Setting{{Key: "interval", Title: "采样间隔（秒）", Kind: "int", Default: 10, Min: 5, Max: 60}},
		Apply: func(ctx *pluginrt.Ctx) error {
			seconds, _ := ctx.Config["interval"].(int)
			reader := sensors.StartSMC(ctx, time.Duration(seconds)*time.Second)
			hub := ctx.Service("sensors").(*monitor.SensorHub)
			ctx.OnDispose(hub.Add("10-smc", reader.Read))
			return nil
		},
	})
}
