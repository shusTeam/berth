package core

import (
	"testing"
	"time"

	"berth/internal/placement"
)

func TestVolumeCategoryCacheRoundTripAndRefreshRules(t *testing.T) {
	dataDir := t.TempDir()
	disks := []placement.DiskGauge{
		{Mount: `C:\`, TotalBytes: 500 << 30, FreeBytes: 200 << 30},
	}

	// 空缓存需要刷新
	empty := loadVolumeCategoryCache(dataDir)
	if !volumeCategoryCacheNeedsRefresh(empty, disks, time.Now()) {
		t.Fatalf("expected empty cache to need refresh")
	}

	// 聚合写入只保留大类汇总
	rawUsage := []placement.VolumeUsage{
		{Mount: `C:\`, Source: `C:\Program Files`, Category: "applications", Bytes: 20 << 30, Status: "complete"},
		{Mount: `C:\`, Source: `C:\Program Files (x86)`, Category: "applications", Bytes: 10 << 30, Status: "complete"},
		{Mount: `C:\`, Source: `C:\Windows`, Category: "system", Bytes: 40 << 30, Status: "complete"},
	}
	aggregateUsageToCategoryCache(dataDir, disks, rawUsage, true)

	loaded := loadVolumeCategoryCache(dataDir)
	if volumeCategoryCacheNeedsRefresh(loaded, disks, time.Now()) {
		t.Fatalf("expected fresh complete cache not to need refresh")
	}

	asUsage := cachedCategoriesAsVolumeUsage(loaded, disks)
	byCat := map[string]uint64{}
	for _, u := range asUsage {
		byCat[u.Category] += u.Bytes
	}
	if byCat["applications"] != 30<<30 {
		t.Fatalf("applications bytes = %d, want %d", byCat["applications"], uint64(30<<30))
	}
	if byCat["system"] != 40<<30 {
		t.Fatalf("system bytes = %d, want %d", byCat["system"], uint64(40<<30))
	}

	// 已用空间变化超过 1 GiB 应触发后台刷新
	changedDisks := []placement.DiskGauge{
		{Mount: `C:\`, TotalBytes: 500 << 30, FreeBytes: 198 << 30},
	}
	if !volumeCategoryCacheNeedsRefresh(loaded, changedDisks, time.Now()) {
		t.Fatalf("expected >1GiB used delta to trigger refresh")
	}

	// 超过 12 小时应触发后台刷新
	if !volumeCategoryCacheNeedsRefresh(loaded, disks, time.Now().Add(13*time.Hour)) {
		t.Fatalf("expected stale cache (>12h) to trigger refresh")
	}
}
