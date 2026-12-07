package core

import (
	"fmt"
	"runtime"
	"sort"
	"strings"
	"time"

	"berth/internal/monitor"
	"berth/internal/safety"
)

// history returns the engine RingStore; nil (a no-op store) for bare test coordinators.
func (sc *SamplingCoordinator) history() *monitor.RingStore {
	if sc == nil || sc.eng == nil {
		return nil
	}
	return sc.eng.History
}

// recentTrends projects the local vitals history onto the embedded trend list
// carried by MonitorView, TaskManagerView and TrayPopoverSnapshot.
func (sc *SamplingCoordinator) recentTrends() []VitalTrendPoint {
	points := sc.history().Recent(monitor.HistoryLocalKey, monitor.RecentHistoryPoints)
	out := make([]VitalTrendPoint, 0, len(points))
	for _, p := range points {
		out = append(out, VitalTrendPoint{
			Timestamp:    p.TS,
			CPUPercent:   p.Value(monitor.LocalCPUPct),
			MemPercent:   p.Value(monitor.LocalMemPct),
			NetRecvBps:   p.Value(monitor.LocalNetRxBps),
			NetSentBps:   p.Value(monitor.LocalNetTxBps),
			DiskReadBps:  p.Value(monitor.LocalDiskReadBps),
			DiskWriteBps: p.Value(monitor.LocalDiskWriteBps),
		})
	}
	return out
}

// attachCPUCulprits stores the top CPU movers of this sample in the newest
// local vitals bucket. cpuPct must already be normalised to the whole machine.
// It stamps the attach time, not the scan start: a slow process walk must not
// fall behind the vitals that advanced meanwhile.
func (sc *SamplingCoordinator) attachCPUCulprits(ids []string, cpuPct []float64) {
	type mover struct {
		id  string
		cpu float64
	}
	// Several processes of one project (or one exe) add up before ranking.
	byID := map[string]int{}
	movers := make([]mover, 0, len(ids))
	for i, id := range ids {
		if id == "" || cpuPct[i] <= 0 {
			continue
		}
		if at, ok := byID[id]; ok {
			movers[at].cpu += cpuPct[i]
			continue
		}
		byID[id] = len(movers)
		movers = append(movers, mover{id: id, cpu: cpuPct[i]})
	}
	sort.SliceStable(movers, func(i, j int) bool { return movers[i].cpu > movers[j].cpu })
	if len(movers) > monitor.CulpritSlots {
		movers = movers[:monitor.CulpritSlots]
	}
	culprits := make([]monitor.Culprit, 0, len(movers))
	for _, m := range movers {
		cpu := m.cpu
		culprits = append(culprits, monitor.Culprit{ID: m.id, DCPUPct: &cpu})
	}
	sc.history().AttachCulprits(monitor.HistoryLocalKey, time.Now(), culprits)
}

// culpritID prefers the attributed project over the process name.
func culpritID(projectID, name string) string {
	if projectID != "" {
		return projectID
	}
	return name
}

func (sc *SamplingCoordinator) attachTopCulprits(top []monitor.TopProcess) {
	cores := float64(max(runtime.NumCPU(), 1))
	ids := make([]string, len(top))
	cpu := make([]float64, len(top))
	for i, p := range top {
		ids[i] = culpritID(p.ProjectID, p.Name)
		cpu[i] = p.CPUPercent / cores // TopProcess CPU is per-core
	}
	sc.attachCPUCulprits(ids, cpu)
}

func (sc *SamplingCoordinator) attachTaskCulprits(rows []TaskProcess) {
	ids := make([]string, 0, len(rows))
	cpu := make([]float64, 0, len(rows))
	for _, row := range rows {
		if row.CPU == nil {
			continue
		}
		ids = append(ids, culpritID(row.ProjectID, row.Name))
		cpu = append(cpu, *row.CPU)
	}
	sc.attachCPUCulprits(ids, cpu)
}

// monitorHistoryMaxKeys bounds one query; the store holds at most 256 series.
const monitorHistoryMaxKeys = 256

// MonitorHistory answers the windowed history query for IPC, desktop and CLI.
// keys are exact series keys or prefixes ending in "*"; empty means all.
func (e *Engine) MonitorHistory(window string, keys []string) (monitor.HistoryView, error) {
	w, err := monitor.ParseWindow(window)
	if err != nil {
		return monitor.HistoryView{}, safety.NewInvalidError(err.Error())
	}
	if len(keys) > monitorHistoryMaxKeys {
		return monitor.HistoryView{}, safety.NewInvalidError(fmt.Sprintf("一次最多查询 %d 个序列", monitorHistoryMaxKeys))
	}
	for _, key := range keys {
		if strings.TrimSpace(key) == "" || len(key) > 512 {
			return monitor.HistoryView{}, safety.NewInvalidError("序列键不能为空，且不超过 512 字节")
		}
	}
	return e.History.Query(w, keys)
}
