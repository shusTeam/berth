//go:build berth_sandbox

package sandbox

import (
	"context"
	"fmt"
	"os"
	"sync"

	"berth/internal/safety"

	gopsnet "github.com/shirou/gopsutil/v4/net"
	"github.com/shirou/gopsutil/v4/process"
)

var fixturePIDs struct {
	sync.RWMutex
	items map[int32]int64
}

func installProcessGuard() {
	fixturePIDs.Lock()
	if fixturePIDs.items == nil {
		fixturePIDs.items = map[int32]int64{}
	}
	fixturePIDs.Unlock()
	safety.SetProcessKillGuard(sandboxProcessGuard)
}

func registerFixtureProcess(pid int32) error {
	if pid <= 0 {
		return fmt.Errorf("无效夹具 PID: %d", pid)
	}
	ct, err := processCreateTimeMS(pid)
	if err != nil {
		return fmt.Errorf("无法读取夹具进程 PID %d 的创建时间: %w", pid, err)
	}
	if ct <= 0 {
		return fmt.Errorf("夹具进程 PID %d 的创建时间无效: %d", pid, ct)
	}
	fixturePIDs.Lock()
	if fixturePIDs.items == nil {
		fixturePIDs.items = map[int32]int64{}
	}
	fixturePIDs.items[pid] = ct
	fixturePIDs.Unlock()
	return nil
}

func absDiffMS(a, b int64) int64 {
	if a >= b {
		return a - b
	}
	return b - a
}

func sandboxProcessGuard(pid int32) error {
	if pid <= 4 {
		return safety.NewBlockedError("sandbox_process_blocked", fmt.Sprintf("沙箱拒绝结束系统进程 PID %d", pid))
	}
	if pid == int32(os.Getpid()) {
		return safety.NewBlockedError("sandbox_process_blocked", "沙箱拒绝通过结束进程操作终止守护进程自身")
	}
	if isWhitelistedSandboxProcess(pid) {
		return nil
	}
	return safety.NewBlockedError("sandbox_process_blocked", fmt.Sprintf("沙箱只允许结束夹具进程、其子进程或 Berth 托管启动的进程，已拒绝 PID %d", pid))
}

// isWhitelistedSandboxProcess 与进程终止守卫共用同一套判定：夹具登记进程、
// 夹具后代或沙箱守护进程后代（含守护进程自身）才属于沙箱世界。
func isWhitelistedSandboxProcess(pid int32) bool {
	if pid <= 0 {
		return false
	}
	self := int32(os.Getpid())
	return pid == self || isRegisteredFixturePID(pid) || hasRegisteredFixtureAncestor(pid) || hasAncestor(pid, self)
}

// computeWhitelistedPIDs 用一次进程快照计算沙箱白名单 PID 集合（守护进程自身及其后代、
// 登记夹具及其后代），避免逐 PID 走系统快照的 O(n²) 开销。
func computeWhitelistedPIDs() map[int32]bool {
	ppids := snapshotPPIDs()
	self := int32(os.Getpid())
	fixturePIDs.RLock()
	registered := make(map[int32]int64, len(fixturePIDs.items))
	for pid, ct := range fixturePIDs.items {
		registered[pid] = ct
	}
	fixturePIDs.RUnlock()
	validFixture := map[int32]bool{}
	for pid, expectCT := range registered {
		if expectCT <= 0 {
			continue
		}
		if _, alive := ppids[pid]; !alive {
			continue
		}
		ct, err := processCreateTimeMS(pid)
		if err == nil && ct > 0 && absDiffMS(ct, expectCT) <= 1000 {
			validFixture[pid] = true
		}
	}
	out := map[int32]bool{self: true}
	for pid := range ppids {
		if pid == self || validFixture[pid] {
			out[pid] = true
			continue
		}
		seen := map[int32]bool{pid: true}
		cur := pid
		for depth := 0; depth < 32; depth++ {
			parent, ok := ppids[cur]
			if !ok || parent <= 0 || seen[parent] {
				break
			}
			if parent == self || validFixture[parent] {
				out[pid] = true
				break
			}
			seen[parent] = true
			cur = parent
		}
	}
	return out
}

// FilterConnStats 只保留属于沙箱世界的进程持有的 TCP 连接，宿主机其他进程的连接对沙箱运行台不可见。
func FilterConnStats(conns []gopsnet.ConnectionStat) []gopsnet.ConnectionStat {
	whitelisted := computeWhitelistedPIDs()
	out := make([]gopsnet.ConnectionStat, 0, len(conns))
	for _, c := range conns {
		if whitelisted[c.Pid] {
			out = append(out, c)
		}
	}
	return out
}

// FilteredTCPConnScanner 读取真实系统 TCP 连接表后按沙箱白名单过滤，注入 supervisor.EngineOptions.PortScan。
func FilteredTCPConnScanner(ctx context.Context) ([]gopsnet.ConnectionStat, error) {
	conns, err := gopsnet.ConnectionsWithContext(ctx, "tcp")
	if err != nil {
		return nil, err
	}
	return FilterConnStats(conns), nil
}

// FilterProcesses 只保留沙箱白名单进程，宿主机其他进程对沙箱运行台不可见。
func FilterProcesses(procs []*process.Process) []*process.Process {
	whitelisted := computeWhitelistedPIDs()
	out := make([]*process.Process, 0, len(procs))
	for _, proc := range procs {
		if proc != nil && whitelisted[proc.Pid] {
			out = append(out, proc)
		}
	}
	return out
}

// FilteredProcessLister 枚举系统进程后按沙箱白名单过滤，注入 supervisor.EngineOptions.ProcScan。
func FilteredProcessLister(ctx context.Context) ([]*process.Process, error) {
	procs, err := process.ProcessesWithContext(ctx)
	if err != nil {
		return nil, err
	}
	return FilterProcesses(procs), nil
}

func isRegisteredFixturePID(pid int32) bool {
	fixturePIDs.RLock()
	expected, ok := fixturePIDs.items[pid]
	fixturePIDs.RUnlock()
	if !ok || expected <= 0 {
		return false
	}
	ct, err := processCreateTimeMS(pid)
	return err == nil && ct > 0 && absDiffMS(ct, expected) <= 1000
}

func hasRegisteredFixtureAncestor(pid int32) bool {
	return walkAncestors(pid, func(parent int32) bool {
		return isRegisteredFixturePID(parent)
	})
}

// IsLockFixture restricts unlock to registered fixture identities.
func IsLockFixture(pid int32) bool {
	fixturePIDs.RLock()
	expected := fixturePIDs.items[pid]
	fixturePIDs.RUnlock()
	if expected <= 0 {
		return false
	}
	ct, err := processCreateTimeMS(pid)
	return err == nil && ct == expected
}

func hasAncestor(pid, ancestor int32) bool {
	if ancestor <= 0 {
		return false
	}
	return walkAncestors(pid, func(parent int32) bool {
		return parent == ancestor
	})
}

func walkAncestors(pid int32, match func(int32) bool) bool {
	if pid <= 0 {
		return false
	}
	current, err := process.NewProcess(pid)
	if err != nil {
		return false
	}
	seen := map[int32]bool{pid: true}
	for depth := 0; depth < 32; depth++ {
		ppid, err := current.Ppid()
		if err != nil || ppid <= 0 || seen[ppid] {
			return false
		}
		if match(ppid) {
			return true
		}
		seen[ppid] = true
		current, err = process.NewProcess(ppid)
		if err != nil {
			return false
		}
	}
	return false
}
