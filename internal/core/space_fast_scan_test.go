package core

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"berth/internal/placement"
)

func TestFastScanCancellationPublishesQueryablePartialResult(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "sample"), []byte("scan"), 0o600); err != nil {
		t.Fatal(err)
	}
	engine := &Engine{DataDir: root}
	t.Cleanup(func() { _ = engine.Close() })
	updates := make(chan FastScanEvent, 2)
	request, cancel := context.WithCancel(t.Context())
	defer cancel()
	started, err := engine.StartFastScan(request, placement.FastScanOptions{Root: root}, func(event FastScanEvent) {
		if event.Name == FastScanProgressEvent {
			_ = engine.CancelFastScan(event.ScanID)
		}
		updates <- event
	})
	if err != nil {
		t.Fatal(err)
	}
	cancel()
	deadline := time.After(5 * time.Second)
	for _, name := range []string{FastScanProgressEvent, FastScanDoneEvent} {
		select {
		case got := <-updates:
			if got.Name != name || got.ScanID != started.ScanID {
				t.Fatalf("扫描事件 = %+v，期望 %s %s", got, name, started.ScanID)
			}
		case <-deadline:
			t.Fatalf("未收到 %s", name)
		}
	}
	snapshot, err := engine.GetFastScan(started.ScanID)
	if err != nil || snapshot.Status != "cancelled" || snapshot.Result == nil || !snapshot.Result.Partial || !snapshot.Result.Cancelled || snapshot.Error == "" {
		t.Fatalf("扫描取消快照 = %+v，错误 = %v", snapshot, err)
	}
	if err := engine.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.GetFastScan(started.ScanID); err == nil {
		t.Fatal("引擎关闭后仍保留扫描会话")
	}
}

func TestFastScanRetainsBoundedFinishedSessions(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "sample.txt"), []byte("scan"), 0o600); err != nil {
		t.Fatal(err)
	}
	engine := &Engine{DataDir: root}
	t.Cleanup(func() { _ = engine.Close() })

	var lastID string
	for i := 0; i < 12; i++ {
		done := make(chan FastScanEvent, 1)
		started, err := engine.StartFastScan(t.Context(), placement.FastScanOptions{Root: root}, func(event FastScanEvent) {
			if event.Name == FastScanDoneEvent {
				done <- event
			}
		})
		if err != nil {
			t.Fatal(err)
		}
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatalf("scan %d did not finish", i)
		}
		lastID = started.ScanID
	}

	engine.fastScanMu.Lock()
	count := len(engine.fastScans)
	engine.fastScanMu.Unlock()
	if count > maxRetainedFastScans {
		t.Fatalf("retained fastScans = %d, want <= %d", count, maxRetainedFastScans)
	}
	snap, err := engine.GetFastScan(lastID)
	if err != nil || snap.Status != "completed" {
		t.Fatalf("latest completed scan %s query failed: snap=%+v err=%v", lastID, snap, err)
	}
}
