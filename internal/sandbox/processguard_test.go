//go:build berth_sandbox

package sandbox

import (
	"os"
	"testing"

	gopsnet "github.com/shirou/gopsutil/v4/net"
	"github.com/shirou/gopsutil/v4/process"
)

func TestFilterConnStatsDropsNonWhitelistedPIDs(t *testing.T) {
	exe := mustExe(t)
	port := freeTestPort(t, 39101)
	pid, err := startVerifiedFixture(exe, os.TempDir(), port)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { killAndWait(t, int32(pid)) })

	// 未登记的守护进程后代：保留
	childConn := gopsnet.ConnectionStat{Status: "LISTEN", Pid: int32(pid)}
	childConn.Laddr.Port = uint32(port)
	// 系统进程：丢弃
	sysConn := gopsnet.ConnectionStat{Status: "LISTEN", Pid: 4}
	sysConn.Laddr.Port = 445
	// 不存在的白名单外进程：丢弃
	deadConn := gopsnet.ConnectionStat{Status: "LISTEN", Pid: 99999999}
	deadConn.Laddr.Port = 59999
	// 守护进程自身：保留
	selfConn := gopsnet.ConnectionStat{Status: "LISTEN", Pid: int32(os.Getpid())}
	selfConn.Laddr.Port = 50001

	out := FilterConnStats([]gopsnet.ConnectionStat{childConn, sysConn, deadConn, selfConn})
	kept := map[int32]bool{}
	for _, c := range out {
		kept[c.Pid] = true
	}
	if !kept[int32(pid)] {
		t.Error("守护进程后代的连接应保留")
	}
	if !kept[int32(os.Getpid())] {
		t.Error("守护进程自身的连接应保留")
	}
	if kept[4] || kept[99999999] {
		t.Error("系统进程与白名单外进程的连接应被过滤")
	}
	for _, c := range out {
		if c.Pid == 4 || c.Pid == 99999999 {
			t.Fatalf("过滤结果含宿主进程连接: %+v", c)
		}
	}
}

func TestFilterConnStatsKeepsRegisteredFixtureAfterReparent(t *testing.T) {
	exe := mustExe(t)
	port := freeTestPort(t, 39201)
	// 经中间进程拉起孤儿夹具，父链断裂后只能凭夹具登记判定白名单。
	orphanPID := spawnOrphanListener(t, exe, port)
	t.Cleanup(func() { killAndWait(t, orphanPID) })
	if hasAncestor(orphanPID, int32(os.Getpid())) {
		t.Skip("孤儿进程父链未断裂，无法验证登记判定")
	}
	conn := gopsnet.ConnectionStat{Status: "LISTEN", Pid: orphanPID}
	conn.Laddr.Port = uint32(port)
	if len(FilterConnStats([]gopsnet.ConnectionStat{conn})) != 0 {
		t.Fatal("未登记的孤儿进程连接应被过滤")
	}
	registerFixtureProcess(orphanPID)
	if got := FilterConnStats([]gopsnet.ConnectionStat{conn}); len(got) != 1 {
		t.Fatal("夹具登记后的孤儿进程连接应保留")
	}
}

func TestFilterProcessesDropsNonWhitelisted(t *testing.T) {
	exe := mustExe(t)
	port := freeTestPort(t, 39301)
	pid, err := startVerifiedFixture(exe, os.TempDir(), port)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { killAndWait(t, int32(pid)) })

	child, err := process.NewProcess(int32(pid))
	if err != nil {
		t.Fatal(err)
	}
	self, err := process.NewProcess(int32(os.Getpid()))
	if err != nil {
		t.Fatal(err)
	}
	sys, sysErr := process.NewProcess(4)
	out := FilterProcesses([]*process.Process{child, self, sys})
	kept := map[int32]bool{}
	for _, p := range out {
		kept[p.Pid] = true
	}
	if !kept[int32(pid)] || !kept[int32(os.Getpid())] {
		t.Error("守护进程自身及后代应保留")
	}
	if sysErr == nil && sys != nil && kept[4] {
		t.Error("系统进程应被过滤")
	}
}
