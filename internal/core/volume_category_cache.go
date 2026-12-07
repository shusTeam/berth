package core

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"berth/internal/placement"
)

const (
	volumeCategoryCacheMaxAge     = 12 * time.Hour
	volumeCategoryUsedDeltaBytes  = 1 << 30 // 卷已用空间变动超过 1 GiB 触发后台静默重扫
	volumeProgressiveScanTimeout  = 4 * time.Minute
)

type cachedCategoryItem struct {
	Category string `json:"category"`
	Bytes    uint64 `json:"bytes"`
}

type cachedVolumeCategories struct {
	Mount      string               `json:"mount"`
	ScannedAt  string               `json:"scanned_at"`
	UsedBytes  uint64               `json:"used_bytes"`
	Complete   bool                 `json:"complete"`
	Categories []cachedCategoryItem `json:"categories"`
}

type volumeCategoryCacheDoc struct {
	Schema  int                               `json:"schema"`
	Volumes map[string]cachedVolumeCategories `json:"volumes"`
}

func volumeCategoryCachePath(dataDir string) string {
	return filepath.Join(dataDir, "cache", "volume-categories.json")
}

func normalizeVolumeKey(mount string) string {
	m := strings.TrimSpace(mount)
	if m == "" {
		return ""
	}
	if runtime.GOOS == "windows" {
		return strings.ToUpper(strings.TrimRight(m, `/\`)) + `\`
	}
	return filepath.Clean(m)
}

func loadVolumeCategoryCache(dataDir string) volumeCategoryCacheDoc {
	doc := volumeCategoryCacheDoc{Schema: 1, Volumes: map[string]cachedVolumeCategories{}}
	if strings.TrimSpace(dataDir) == "" {
		return doc
	}
	raw, err := os.ReadFile(volumeCategoryCachePath(dataDir))
	if err != nil || len(raw) == 0 {
		return doc
	}
	var parsed volumeCategoryCacheDoc
	if json.Unmarshal(raw, &parsed) != nil || parsed.Volumes == nil {
		return doc
	}
	return parsed
}

func saveVolumeCategoryCache(dataDir string, doc volumeCategoryCacheDoc) {
	if strings.TrimSpace(dataDir) == "" {
		return
	}
	doc.Schema = 1
	if doc.Volumes == nil {
		doc.Volumes = map[string]cachedVolumeCategories{}
	}
	path := volumeCategoryCachePath(dataDir)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return
	}
	tmp := path + ".tmp"
	if os.WriteFile(tmp, raw, 0o600) == nil {
		_ = os.Rename(tmp, path)
	}
}

// aggregateUsageToCategoryCache 只聚合保存每个卷的大类汇总字节数，不落盘单文件明细。
func aggregateUsageToCategoryCache(dataDir string, disks []placement.DiskGauge, usage []placement.VolumeUsage, complete bool) {
	if strings.TrimSpace(dataDir) == "" || len(usage) == 0 {
		return
	}
	diskUsed := map[string]uint64{}
	diskDisplay := map[string]string{}
	for _, d := range disks {
		k := normalizeVolumeKey(d.Mount)
		if k == "" {
			continue
		}
		if d.TotalBytes >= d.FreeBytes {
			diskUsed[k] = d.TotalBytes - d.FreeBytes
		}
		diskDisplay[k] = d.Mount
	}

	byVol := map[string]map[string]uint64{}
	for _, u := range usage {
		if u.Bytes == 0 || u.Category == "" {
			continue
		}
		k := normalizeVolumeKey(u.Mount)
		if k == "" {
			continue
		}
		if byVol[k] == nil {
			byVol[k] = map[string]uint64{}
		}
		byVol[k][u.Category] += u.Bytes
		if diskDisplay[k] == "" {
			diskDisplay[k] = u.Mount
		}
	}

	doc := loadVolumeCategoryCache(dataDir)
	nowStr := time.Now().UTC().Format(time.RFC3339)
	for k, cats := range byVol {
		items := make([]cachedCategoryItem, 0, len(cats))
		for cat, b := range cats {
			items = append(items, cachedCategoryItem{Category: cat, Bytes: b})
		}
		sort.Slice(items, func(i, j int) bool { return items[i].Category < items[j].Category })
		doc.Volumes[k] = cachedVolumeCategories{
			Mount:      diskDisplay[k],
			ScannedAt:  nowStr,
			UsedBytes:  diskUsed[k],
			Complete:   complete,
			Categories: items,
		}
	}
	saveVolumeCategoryCache(dataDir, doc)
}

func cachedCategoriesAsVolumeUsage(doc volumeCategoryCacheDoc, disks []placement.DiskGauge) []placement.VolumeUsage {
	if len(doc.Volumes) == 0 {
		return nil
	}
	diskDisplay := map[string]string{}
	for _, d := range disks {
		if k := normalizeVolumeKey(d.Mount); k != "" {
			diskDisplay[k] = d.Mount
		}
	}
	var out []placement.VolumeUsage
	for k, entry := range doc.Volumes {
		mount := diskDisplay[k]
		if mount == "" {
			mount = entry.Mount
		}
		status := "complete"
		if !entry.Complete {
			status = "partial"
		}
		for _, item := range entry.Categories {
			if item.Bytes == 0 {
				continue
			}
			out = append(out, placement.VolumeUsage{
				Mount:    mount,
				Category: item.Category,
				Bytes:    item.Bytes,
				Status:   status,
			})
		}
	}
	return out
}

func volumeCategoryCacheNeedsRefresh(doc volumeCategoryCacheDoc, disks []placement.DiskGauge, now time.Time) bool {
	if len(disks) == 0 {
		return false
	}
	for _, d := range disks {
		k := normalizeVolumeKey(d.Mount)
		if k == "" {
			continue
		}
		entry, ok := doc.Volumes[k]
		if !ok || !entry.Complete || len(entry.Categories) == 0 {
			return true
		}
		ts, err := time.Parse(time.RFC3339, entry.ScannedAt)
		if err != nil || now.Sub(ts) > volumeCategoryCacheMaxAge {
			return true
		}
		if d.TotalBytes >= d.FreeBytes {
			curUsed := d.TotalBytes - d.FreeBytes
			var diff uint64
			if curUsed >= entry.UsedBytes {
				diff = curUsed - entry.UsedBytes
			} else {
				diff = entry.UsedBytes - curUsed
			}
			if diff > volumeCategoryUsedDeltaBytes {
				return true
			}
		}
	}
	return false
}

// maybeStartProgressiveVolumeScan 在后台低速渐进扫描所有大类根（防重入），每扫完一个根即更新大类缓存并通知前端。
func (e *Engine) maybeStartProgressiveVolumeScan(disks []placement.DiskGauge, roots []placement.UsageRoot, dockerFallbackBytes uint64) {
	if len(roots) == 0 || e.DataDir == "" {
		return
	}
	if !e.volScanRunning.CompareAndSwap(false, true) {
		return
	}
	disksCopy := append([]placement.DiskGauge(nil), disks...)
	rootsCopy := append([]placement.UsageRoot(nil), roots...)

	go func() {
		defer e.volScanRunning.Store(false)
		ctx, cancel := context.WithTimeout(context.Background(), volumeProgressiveScanTimeout)
		defer cancel()

		extra := append(detectDockerDiskUsage(disksCopy, dockerFallbackBytes), measureSpecialSystemFiles(disksCopy)...)
		var lastNotify time.Time
		finalUsage := placement.MeasureVolumeUsageProgressive(ctx, rootsCopy, func(soFar []placement.VolumeUsage) {
			combined := append(soFar, extra...)
			aggregateUsageToCategoryCache(e.DataDir, disksCopy, combined, false)
			if time.Since(lastNotify) >= 2*time.Second {
				lastNotify = time.Now()
				if e.Sampler != nil {
					e.Sampler.Invalidate("storage")
				}
			}
		})
		combined := append(finalUsage, extra...)
		aggregateUsageToCategoryCache(e.DataDir, disksCopy, combined, ctx.Err() == nil)
		if e.Sampler != nil {
			e.Sampler.Invalidate("storage")
		}
	}()
}
