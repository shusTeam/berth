package core

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"berth/internal/supervisor"

	gopsnet "github.com/shirou/gopsutil/v4/net"
	"github.com/shirou/gopsutil/v4/process"
)

func listenConn(port uint32, pid int32) gopsnet.ConnectionStat {
	return gopsnet.ConnectionStat{
		Status: "LISTEN",
		Laddr:  gopsnet.Addr{IP: "127.0.0.1", Port: port},
		Pid:    pid,
	}
}

func snapshotHasPort(snap supervisor.RuntimeSnapshot, port int) bool {
	for _, s := range snap.PortListeners {
		if s.Port == port {
			return true
		}
	}
	for _, b := range snap.PortBands {
		for _, s := range b.Slots {
			if s.Port == port {
				return true
			}
		}
	}
	return false
}

// 显式 Invalidate("runtime") 之后，GetRuntime(false) 不得再通过
// stale-while-revalidate 返回失效前的旧快照——否则结束进程后端口列表永远残留。
func TestRuntimeInvalidateNeverServesPreInvalidationSnapshot(t *testing.T) {
	dataDir := t.TempDir()
	var conns atomic.Value
	conns.Store([]gopsnet.ConnectionStat{listenConn(28113, 999999)})
	eng, err := NewEngine(EngineOptions{
		DataDir: dataDir,
		HomeDir: t.TempDir(),
		PortScan: func(context.Context) ([]gopsnet.ConnectionStat, error) {
			return conns.Load().([]gopsnet.ConnectionStat), nil
		},
		ProcScan: func(context.Context) ([]*process.Process, error) { return nil, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()

	ctx := context.Background()
	first, err := eng.Sampler.GetRuntime(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if !snapshotHasPort(first, 28113) {
		t.Fatal("前置条件失败：首次快照应包含端口 28113")
	}

	// 进程已死（连接表为空），执行失效——与 StopUnregistered 的路径一致。
	conns.Store([]gopsnet.ConnectionStat{})
	eng.Sampler.Invalidate("runtime")

	snap, err := eng.Sampler.GetRuntime(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	if snapshotHasPort(snap, 28113) {
		t.Fatal("Invalidate 后 GetRuntime 仍返回失效前的端口快照")
	}
}

// fresh 读取不得合流进 Invalidate 之前启动的扫描：那种扫描读的是进程死前的连接表，
// 合流会让 StopUnregistered 的返回值本身就带着已死端口。
func TestRuntimeFreshReadDoesNotJoinPreInvalidationScan(t *testing.T) {
	dataDir := t.TempDir()
	var conns atomic.Value
	conns.Store([]gopsnet.ConnectionStat{listenConn(28113, 999999)})

	var armed atomic.Bool
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	eng, err := NewEngine(EngineOptions{
		DataDir: dataDir,
		HomeDir: t.TempDir(),
		PortScan: func(context.Context) ([]gopsnet.ConnectionStat, error) {
			captured := conns.Load().([]gopsnet.ConnectionStat)
			if armed.Load() {
				select {
				case started <- struct{}{}:
				default:
				}
				<-release
			}
			return captured, nil
		},
		ProcScan: func(context.Context) ([]*process.Process, error) { return nil, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()

	ctx := context.Background()
	// 预热完结后台 warm-up 扫描，再武装阻塞门。
	if _, err := eng.Sampler.GetRuntime(ctx, true); err != nil {
		t.Fatal(err)
	}
	armed.Store(true)

	// 扫描A：在进程死前启动，捕获带端口的连接表后阻塞。
	type scanResult struct {
		snap supervisor.RuntimeSnapshot
		err  error
	}
	staleCh := make(chan scanResult, 1)
	go func() {
		snap, err := eng.Sampler.GetRuntime(ctx, true)
		staleCh <- scanResult{snap, err}
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("扫描A未按预期启动")
	}

	// 进程死亡：连接表清空，执行失效（与 StopUnregistered 顺序一致）。
	conns.Store([]gopsnet.ConnectionStat{})
	eng.Sampler.Invalidate("runtime")

	// fresh 读取（即 StopUnregistered 返回前的最后一跳）必须自己重扫，
	// 不能合流进扫描A。先放行扫描A，再看结果。
	freshCh := make(chan scanResult, 1)
	go func() {
		snap, err := eng.Sampler.GetRuntime(ctx, true)
		freshCh <- scanResult{snap, err}
	}()
	time.Sleep(100 * time.Millisecond)
	close(release)

	select {
	case got := <-freshCh:
		if got.err != nil {
			t.Fatal(got.err)
		}
		if snapshotHasPort(got.snap, 28113) {
			t.Fatal("fresh 读取合流进了失效前启动的扫描，返回了带死端口的快照")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("fresh 读取超时")
	}
	<-staleCh
}
