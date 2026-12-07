//go:build !darwin

package core

import gopsnet "github.com/shirou/gopsutil/v4/net"

func readNetIOBytes() (rx uint64, tx uint64, ok bool) {
	if nio, err := gopsnet.IOCounters(false); err == nil && len(nio) > 0 {
		return nio[0].BytesRecv, nio[0].BytesSent, true
	}
	return 0, 0, false
}
