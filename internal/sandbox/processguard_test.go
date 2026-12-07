//go:build berth_sandbox

package sandbox

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"berth/internal/safety"

	gopsnet "github.com/shirou/gopsutil/v4/net"
	"github.com/shirou/gopsutil/v4/process"
)

func TestFilterConnStatsDropsNonWhitelistedPIDs(t *testing.T) {
	exe := mustExe(t)
	port := freeTestPort(t, 39101)
	pid, err := startVerifiedFixture(exe, os.TempDir(), port, "")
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
	if err := registerFixtureProcess(orphanPID); err != nil {
		t.Fatalf("registerFixtureProcess failed: %v", err)
	}
	t.Cleanup(func() {
		fixturePIDs.Lock()
		delete(fixturePIDs.items, orphanPID)
		fixturePIDs.Unlock()
	})
	if got := FilterConnStats([]gopsnet.ConnectionStat{conn}); len(got) != 1 {
		t.Fatal("夹具登记后的孤儿进程连接应保留")
	}
}

func TestFilterProcessesDropsNonWhitelisted(t *testing.T) {
	exe := mustExe(t)
	port := freeTestPort(t, 39301)
	pid, err := startVerifiedFixture(exe, os.TempDir(), port, "")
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

func TestRegisterFixtureProcessFailsClosedAndChecksCreateTime(t *testing.T) {
	installProcessGuard()
	exe := mustExe(t)

	if err := registerFixtureProcess(0); err == nil {
		t.Fatal("expected error registering PID 0")
	}
	if err := registerFixtureProcess(99999999); err == nil {
		t.Fatal("expected error registering dead PID")
	}
	fixturePIDs.RLock()
	_, existsDead := fixturePIDs.items[99999999]
	fixturePIDs.RUnlock()
	if existsDead {
		t.Fatal("failed registerFixtureProcess must not populate fixturePIDs")
	}

	port := freeTestPort(t, 39401)
	orphanPID := spawnOrphanListener(t, exe, port)
	t.Cleanup(func() {
		fixturePIDs.Lock()
		delete(fixturePIDs.items, orphanPID)
		fixturePIDs.Unlock()
		killAndWait(t, orphanPID)
	})
	if hasAncestor(orphanPID, int32(os.Getpid())) {
		t.Skip("孤儿进程父链未断裂，无法验证创建时间戳防复用判定")
	}

	conn := gopsnet.ConnectionStat{Status: "LISTEN", Pid: orphanPID}
	conn.Laddr.Port = uint32(port)

	// 1. Bare PID entry with expectCT == 0 must fail closed.
	fixturePIDs.Lock()
	fixturePIDs.items[orphanPID] = 0
	fixturePIDs.Unlock()
	if isRegisteredFixturePID(orphanPID) {
		t.Fatal("expected isRegisteredFixturePID to fail closed when expected CreateTime == 0")
	}
	if got := FilterConnStats([]gopsnet.ConnectionStat{conn}); len(got) != 0 {
		t.Fatalf("expected FilterConnStats to drop bare-PID entry with CreateTime == 0, got %+v", got)
	}
	if err := sandboxProcessGuard(orphanPID); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected sandboxProcessGuard to block bare-PID entry, got %v", err)
	}

	// 2. Real registration records positive CreateTime and passes.
	if err := registerFixtureProcess(orphanPID); err != nil {
		t.Fatalf("registerFixtureProcess(orphanPID): %v", err)
	}
	ct, err := processCreateTimeMS(orphanPID)
	if err != nil || ct <= 0 {
		t.Fatalf("processCreateTimeMS: ct=%d err=%v", ct, err)
	}
	if !isRegisteredFixturePID(orphanPID) {
		t.Fatal("expected registered orphanPID to pass isRegisteredFixturePID")
	}
	if got := FilterConnStats([]gopsnet.ConnectionStat{conn}); len(got) != 1 {
		t.Fatalf("expected registered orphanPID in FilterConnStats, got %+v", got)
	}
	if err := sandboxProcessGuard(orphanPID); err != nil {
		t.Fatalf("expected registered orphanPID allowed by sandboxProcessGuard, got %v", err)
	}

	// 3. Within 1000ms tolerance still matches.
	fixturePIDs.Lock()
	fixturePIDs.items[orphanPID] = ct - 500
	fixturePIDs.Unlock()
	if !isRegisteredFixturePID(orphanPID) || len(FilterConnStats([]gopsnet.ConnectionStat{conn})) != 1 {
		t.Fatal("expected <= 1000ms CreateTime drift to be accepted")
	}

	// 4. Beyond 1000ms tolerance fails closed (PID reuse protection).
	fixturePIDs.Lock()
	fixturePIDs.items[orphanPID] = ct - 2000
	fixturePIDs.Unlock()
	if isRegisteredFixturePID(orphanPID) {
		t.Fatal("expected > 1000ms CreateTime mismatch to fail closed")
	}
	if got := FilterConnStats([]gopsnet.ConnectionStat{conn}); len(got) != 0 {
		t.Fatalf("expected > 1000ms CreateTime mismatch to be dropped, got %+v", got)
	}
	if err := sandboxProcessGuard(orphanPID); safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected > 1000ms CreateTime mismatch to be blocked, got %v", err)
	}
}

func TestEnsureWildFixtureKillsChildWhenCreateTimeUnavailable(t *testing.T) {
	useTestBinaryAsFixtureCLI(t)
	p := testSandboxPaths(t)
	port := freeTestPort(t, 39501)
	st := fixtureState{Generated: true, ServicePort: freeTestPort(t, 39551), WildPort: port}

	origCTFn := processCreateTimeMSFn
	processCreateTimeMSFn = func(pid int32) (int64, error) {
		return 0, fmt.Errorf("injected create time failure for %d", pid)
	}
	t.Cleanup(func() { processCreateTimeMSFn = origCTFn })

	err := ensureWildFixture(p, &st)
	if err == nil {
		t.Fatal("expected ensureWildFixture to fail when CreateTime cannot be read")
	}
	if !waitPortFree(port, 3*time.Second) {
		t.Fatalf("expected spawned child on port %d to be killed when CreateTime lookup failed", port)
	}
	if _, statErr := os.Stat(filepath.Join(p.StateDir, "fixtures.json")); !os.IsNotExist(statErr) {
		t.Fatalf("expected fixtures.json not saved on CreateTime failure, err=%v", statErr)
	}
}
