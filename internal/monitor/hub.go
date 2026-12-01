package monitor

import (
	"sort"
	"sync"
)

// SensorHub merges the readings of several providers; for each value the
// first provider (by name) that knows it wins.
type SensorHub struct {
	mu        sync.RWMutex
	providers map[string]func() Sensors
}

func NewSensorHub() *SensorHub { return &SensorHub{providers: map[string]func() Sensors{}} }

// Add registers a provider and returns the function that removes it.
func (h *SensorHub) Add(name string, read func() Sensors) func() {
	h.mu.Lock()
	h.providers[name] = read
	h.mu.Unlock()
	return func() {
		h.mu.Lock()
		delete(h.providers, name)
		h.mu.Unlock()
	}
}

func (h *SensorHub) Read() Sensors {
	h.mu.RLock()
	names := make([]string, 0, len(h.providers))
	for name := range h.providers {
		names = append(names, name)
	}
	sort.Strings(names)
	readers := make([]func() Sensors, len(names))
	for index, name := range names {
		readers[index] = h.providers[name]
	}
	h.mu.RUnlock()
	var out Sensors
	for _, read := range readers {
		next := read()
		if out.GPUName == "" {
			out.GPUName = next.GPUName
		}
		for _, pair := range []struct{ dst, src **float64 }{
			{&out.GPUPercent, &next.GPUPercent}, {&out.GPUMemUsedMB, &next.GPUMemUsedMB}, {&out.GPUMemTotalMB, &next.GPUMemTotalMB},
			{&out.GPUTempC, &next.GPUTempC}, {&out.CPUTempC, &next.CPUTempC}, {&out.FanRPM, &next.FanRPM},
		} {
			if *pair.dst == nil {
				*pair.dst = *pair.src
			}
		}
	}
	return out
}
