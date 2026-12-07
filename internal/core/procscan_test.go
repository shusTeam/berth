package core

import (
	"context"
	"os"
	"testing"

	"github.com/shirou/gopsutil/v4/process"
)

func TestTaskManagerAndMonitorHonorProcScan(t *testing.T) {
	selfPID := int32(os.Getpid())
	eng, err := NewEngine(EngineOptions{
		DataDir: t.TempDir(),
		HomeDir: t.TempDir(),
		ProcScan: func(ctx context.Context) ([]*process.Process, error) {
			p, err := process.NewProcessWithContext(ctx, selfPID)
			if err != nil {
				return nil, err
			}
			return []*process.Process{p}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()

	snap, err := eng.sampleTaskManager(context.Background())
	if err != nil {
		t.Fatalf("sampleTaskManager failed: %v", err)
	}
	if len(snap.Processes) != 1 || snap.Processes[0].PID != selfPID {
		t.Fatalf("expected only self PID %d via ProcScan, got %+v", selfPID, snap.Processes)
	}
	if _, err := eng.Sampler.GetRuntime(context.Background(), true); err != nil {
		t.Fatalf("GetRuntime failed: %v", err)
	}
	mv := eng.MonitorView(context.Background(), 20)
	for _, top := range mv.Top {
		if top.PID != selfPID {
			t.Fatalf("expected MonitorView TopProcesses filtered to self PID %d, got PID %d", selfPID, top.PID)
		}
	}
}
