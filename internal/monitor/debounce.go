package monitor

import "time"

// DevIdleShrink 是开发类指标变空后保持占列的时长，避免宽度来回跳动。
const DevIdleShrink = 30 * time.Second

// DevDebouncer 让开发类指标“只增不减”：有内容立即占列，变空后空闲 DevIdleShrink 才收缩。
type DevDebouncer struct {
	lastActive map[string]time.Time
}

// Update 按当前快照刷新并返回各开发类指标是否应占列。
func (d *DevDebouncer) Update(s Snapshot, now time.Time) map[string]bool {
	if d.lastActive == nil {
		d.lastActive = map[string]time.Time{}
	}
	out := map[string]bool{}
	for _, metric := range Metrics {
		if !IsDevMetric(metric) {
			continue
		}
		if DevActive(metric, s) {
			d.lastActive[metric] = now
		}
		if at, ok := d.lastActive[metric]; ok && now.Sub(at) < DevIdleShrink {
			out[metric] = true
		} else {
			out[metric] = false
		}
	}
	return out
}
