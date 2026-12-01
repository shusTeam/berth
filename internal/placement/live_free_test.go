package placement

import (
	"context"
	"os"
	"testing"

	"berth/internal/config"
	"berth/internal/telemetry"
)

// 缓存命中时磁盘剩余量必须现读：Berth 之外的删改不能等 24h 缓存过期才反映出来。
func TestAuditCacheHitRefreshesFreeSpace(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	tel, _ := telemetry.NewManager(dataDir)
	defer tel.Shutdown(ctx)
	cfg, err := config.NewStore(dataDir, tel)
	if err != nil {
		t.Fatal(err)
	}
	defer cfg.Close()

	const staleFree = 0.3 // 写进缓存的“旧”剩余量，真实卷不可能恰好是这个值
	mgr := NewManager(dataDir, cfg, tel, newMemEnvStore(), stubMedia{freeGB: staleFree})
	if _, err := mgr.Audit(ctx, true); err != nil {
		t.Fatal(err)
	}

	cached, err := mgr.Audit(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	if !cached.Cached {
		t.Fatalf("expected second audit to hit cache")
	}
	if len(cached.Disks) == 0 {
		t.Fatalf("expected disks in cached audit")
	}
	if cached.Disks[0].FreeGB == staleFree || cached.Disks[0].FreeBytes == 0 {
		t.Fatalf("expected live free space on cache hit, still stale: %+v", cached.Disks[0])
	}
	if cached.Disks[0].Media != "ssd" {
		t.Fatalf("expected cached media type to be preserved, got %q", cached.Disks[0].Media)
	}
	if cached.HotFreeGB == staleFree {
		t.Fatalf("expected live hot_free_gb on cache hit, got stale %v", cached.HotFreeGB)
	}
}

func TestLiveFreeGBWalksUpToExistingAncestor(t *testing.T) {
	missing := t.TempDir() + string(os.PathSeparator) + "not" + string(os.PathSeparator) + "yet"
	if v, ok := LiveFreeGB(missing); !ok || v <= 0 {
		t.Fatalf("expected live free space for missing path via ancestor, got %v %v", v, ok)
	}
	if _, ok := LiveFreeGB(""); ok {
		t.Fatalf("expected empty path to report unknown")
	}
}
