package monitor

import "time"

// History series keys and column specs. Every sampler writes through these so
// the IPC/CLI query, the snapshot and the ADR describe one set of series.
const (
	// HistoryLocalKey is this machine's vitals series.
	HistoryLocalKey = "local"
	// RecentHistoryPoints is how many points embedded projections carry
	// (TrayPopover/MonitorView trends, host probe history, service sparkline).
	RecentHistoryPoints = 60
)

// HostHistoryKey names a remote host probe series.
func HostHistoryKey(hostID string) string { return "host:" + hostID }

// ServiceHistoryKey names a managed service series.
func ServiceHistoryKey(projectID, service string) string {
	return "service:" + projectID + "/" + service
}

// Local vitals columns, in Record order.
const (
	LocalCPUPct = iota
	LocalMemPct
	LocalNetRxBps
	LocalNetTxBps
	LocalDiskReadBps
	LocalDiskWriteBps
)

var LocalVitalsSpec = SeriesSpec{
	Fields:   []string{"cpu_pct", "mem_pct", "net_rx_bps", "net_tx_bps", "disk_read_bps", "disk_write_bps"},
	GapAfter: 15 * time.Second, // interactive 2s, strip-only 6s
	Priority: 2,
}

// Host probe columns, in Record order.
const (
	HostCPUPct = iota
	HostMemPct
	HostNetRxBps
	HostNetTxBps
	HostLatencyMS
)

var HostProbeSpec = SeriesSpec{
	Fields:   []string{"cpu_pct", "mem_pct", "net_rx_bps", "net_tx_bps", "latency_ms"},
	GapAfter: 150 * time.Second, // viewing 6s, background 60s
	Priority: 1,
}

// Managed service columns, in Record order.
const (
	ServiceCPUPct = iota
	ServiceMemMB
)

var ServiceMetricSpec = SeriesSpec{
	Fields:   []string{"cpu_pct", "mem_mb"},
	GapAfter: 30 * time.Second,
	Priority: 0,
}
