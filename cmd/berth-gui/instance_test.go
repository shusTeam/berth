package main

import (
	"context"
	"encoding/json"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"berth/internal/ipc"
	"berth/internal/safety"
	"berth/internal/telemetry"
)

func TestAcquireSingleInstanceSameHashWakesWithoutStealingSocket(t *testing.T) {
	dataDir := t.TempDir()
	lock, err := safety.AcquireInstanceLock(dataDir)
	if err != nil {
		t.Fatalf("AcquireInstanceLock failed: %v", err)
	}
	defer func() { _ = lock.Release() }()

	tel, err := telemetry.NewManager(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer tel.Shutdown(context.Background())

	var woke atomic.Bool
	srv, err := ipc.StartServer(dataDir, tel, func(ctx context.Context, method string, params json.RawMessage) (any, error) {
		switch method {
		case "ping":
			return map[string]any{"pid": os.Getpid(), "binary_sha256": "same-hash"}, nil
		case "daemon.show_window":
			woke.Store(true)
			return map[string]any{"ok": true}, nil
		}
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	gotLock, alreadyRunning, err := acquireSingleInstanceWith(dataDir, false, false, "same-hash", 400*time.Millisecond, 500*time.Millisecond)
	if err != nil || !alreadyRunning || gotLock != nil {
		t.Fatalf("got (%v, %v, %v), want (nil, true, nil)", gotLock, alreadyRunning, err)
	}
	if !woke.Load() {
		t.Fatal("expected daemon.show_window to be called")
	}

	// Verify existing IPC socket is still intact and serving the first instance.
	client, err := ipc.NewClient(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := client.Call(context.Background(), "ping", nil); err != nil {
		t.Fatalf("expected first instance socket to remain intact, got %v", err)
	}
}

func TestAcquireSingleInstanceHandoverSuccessAndFailure(t *testing.T) {
	t.Run("handover succeeds after peer releases lock", func(t *testing.T) {
		dataDir := t.TempDir()
		lock, err := safety.AcquireInstanceLock(dataDir)
		if err != nil {
			t.Fatal(err)
		}

		tel, err := telemetry.NewManager(dataDir)
		if err != nil {
			t.Fatal(err)
		}
		defer tel.Shutdown(context.Background())

		var srv *ipc.Server
		srv, err = ipc.StartServer(dataDir, tel, func(ctx context.Context, method string, params json.RawMessage) (any, error) {
			switch method {
			case "ping":
				return map[string]any{"pid": os.Getpid(), "binary_sha256": "old-hash"}, nil
			case "daemon.handover":
				go func() {
					time.Sleep(50 * time.Millisecond)
					_ = srv.Close()
					_ = lock.Release()
				}()
				return map[string]any{"ok": true}, nil
			}
			return nil, nil
		})
		if err != nil {
			_ = lock.Release()
			t.Fatal(err)
		}

		newLock, alreadyRunning, err := acquireSingleInstanceWith(dataDir, false, false, "new-hash", 400*time.Millisecond, time.Second)
		if err != nil || alreadyRunning || newLock == nil {
			if newLock != nil {
				_ = newLock.Release()
			}
			t.Fatalf("expected clean handover acquisition, got (%v, %v, %v)", newLock, alreadyRunning, err)
		}
		_ = newLock.Release()
	})

	t.Run("handover timeout refuses duplicate launch", func(t *testing.T) {
		dataDir := t.TempDir()
		lock, err := safety.AcquireInstanceLock(dataDir)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = lock.Release() }()

		tel, err := telemetry.NewManager(dataDir)
		if err != nil {
			t.Fatal(err)
		}
		defer tel.Shutdown(context.Background())

		srv, err := ipc.StartServer(dataDir, tel, func(ctx context.Context, method string, params json.RawMessage) (any, error) {
			switch method {
			case "ping":
				return map[string]any{"pid": os.Getpid(), "binary_sha256": "old-hash"}, nil
			case "daemon.handover":
				// Peer refuses/fails to release instance.lock in time
				return map[string]any{"ok": true}, nil
			}
			return nil, nil
		})
		if err != nil {
			t.Fatal(err)
		}
		defer srv.Close()

		gotLock, alreadyRunning, err := acquireSingleInstanceWith(dataDir, false, false, "new-hash", 400*time.Millisecond, 300*time.Millisecond)
		if err == nil || alreadyRunning || gotLock != nil {
			if gotLock != nil {
				_ = gotLock.Release()
			}
			t.Fatalf("expected error on stalled handover, got (%v, %v, %v)", gotLock, alreadyRunning, err)
		}
	})
}
