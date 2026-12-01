//go:build berth_sandbox && !windows

package sandbox

import (
	"context"
	"time"

	"github.com/shirou/gopsutil/v4/process"
)

// snapshotPPIDs 枚举系统进程构建 pid -> ppid 映射（macOS/Linux 上单次 sysctl/proc 读取开销可控）。
func snapshotPPIDs() map[int32]int32 {
	out := map[int32]int32{}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	procs, err := process.ProcessesWithContext(ctx)
	if err != nil {
		return out
	}
	for _, p := range procs {
		ppid, err := p.PpidWithContext(ctx)
		if err == nil {
			out[p.Pid] = ppid
		}
	}
	return out
}
