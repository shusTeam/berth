package core

import (
	"sync"
	"testing"
	"time"
)

func TestMarkStaleCoalescesNotifications(t *testing.T) {
	orig := staleNotifyWindow
	staleNotifyWindow = 30 * time.Millisecond
	t.Cleanup(func() { staleNotifyWindow = orig })

	sc := &SamplingCoordinator{stopCh: make(chan struct{})}
	sc.fleetAt = time.Now()

	var mu sync.Mutex
	var pushes [][]string
	sc.OnWorkspaceInvalidated(func(scopes []string) {
		mu.Lock()
		pushes = append(pushes, append([]string(nil), scopes...))
		mu.Unlock()
	})

	for i := 0; i < 50; i++ {
		sc.MarkStale("fleet")
	}
	if !sc.fleetAt.IsZero() {
		t.Fatal("MarkStale 应把 fleet 标记为过期")
	}

	time.Sleep(150 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if len(pushes) != 1 {
		t.Fatalf("窗口内 50 次标记应合并为 1 次推送，实际 %d 次", len(pushes))
	}
	if len(pushes[0]) != 1 || pushes[0][0] != "fleet" {
		t.Fatalf("推送范围 = %v，期望 [fleet]", pushes[0])
	}
}

func TestMarkStaleDoesNotTouchEngine(t *testing.T) {
	// eng 为 nil：MarkStale 若像 Invalidate 那样去清产物缓存就会 panic。
	orig := staleNotifyWindow
	staleNotifyWindow = 10 * time.Millisecond
	t.Cleanup(func() { staleNotifyWindow = orig })

	sc := &SamplingCoordinator{stopCh: make(chan struct{})}
	sc.MarkStale("fleet", "storage")
	time.Sleep(50 * time.Millisecond)
}

func TestMarkStaleSkipsPushAfterClose(t *testing.T) {
	orig := staleNotifyWindow
	staleNotifyWindow = 20 * time.Millisecond
	t.Cleanup(func() { staleNotifyWindow = orig })

	sc := &SamplingCoordinator{stopCh: make(chan struct{})}
	var mu sync.Mutex
	pushed := 0
	sc.OnWorkspaceInvalidated(func([]string) {
		mu.Lock()
		pushed++
		mu.Unlock()
	})
	sc.MarkStale("fleet")
	close(sc.stopCh)
	time.Sleep(80 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if pushed != 0 {
		t.Fatalf("关闭后不应再推送，实际 %d 次", pushed)
	}
}
