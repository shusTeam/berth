package placement

import (
	"context"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
)

type UsageRoot struct{ Path, Category string }

type fileIdentity struct {
	Vol  uint32
	High uint32
	Low  uint32
}

type VolumeUsage struct {
	Mount    string `json:"mount"`
	Source   string `json:"source"`
	Category string `json:"category"`
	Bytes    uint64 `json:"bytes"`
	Status   string `json:"status,omitempty"` // complete | timeout | limit | permission
	Skipped  int    `json:"skipped,omitempty"`
}

// 快速档总预算。每个根动态分到「剩余预算 / 剩余根数」，下限 fastMinPerRoot：
// 深层小目录很快扫完，把时间让给排在后面的浅层大根（用户目录、系统目录），
// 不再因为前面的根用光预算而把后面的根整个丢掉。
const (
	fastTotalBudget = 1400 * time.Millisecond
	fastMinPerRoot  = 120 * time.Millisecond
)

func MeasureVolumeUsage(ctx context.Context, roots []UsageRoot) []VolumeUsage {
	return measureVolumeUsageWithLimit(ctx, roots, 16000, fastTotalBudget)
}

func MeasureVolumeUsageDeep(ctx context.Context, roots []UsageRoot) []VolumeUsage {
	return measureVolumeUsageWithLimit(ctx, roots, 0, 0)
}

// MeasureVolumeUsageProgressive 用于后台低速渐进扫描（仿 macOS 储存空间慢慢归类）：
// 不设 1.4s / 16000 文件硬上限，使用高速遍历且轻度节流不抢 IO，每完成一个根即回调 onStep 增量推送大类汇总。
func MeasureVolumeUsageProgressive(ctx context.Context, roots []UsageRoot, onStep func(soFar []VolumeUsage)) []VolumeUsage {
	return measureVolumeUsageProgressive(ctx, roots, onStep)
}

func sameOrChildPath(parent, child string) bool {
	p := filepath.Clean(parent)
	c := filepath.Clean(child)
	if runtime.GOOS == "windows" {
		p = strings.ToLower(p)
		c = strings.ToLower(c)
	}
	if p == c {
		return true
	}
	rel, err := filepath.Rel(p, c)
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// measureVolumeUsageWithLimit processes deepest roots first, deduplicating hardlinks
// and skipping already-classified child subtrees while keeping accumulated bytes on partial scans.
// budget > 0 splits the remaining budget across the remaining roots (at least fastMinPerRoot each);
// a root that runs out of time reports status "timeout" with the bytes counted so far instead of being dropped.
func measureVolumeUsageWithLimit(ctx context.Context, roots []UsageRoot, maxEntries int, budget time.Duration) []VolumeUsage {
	deadline := time.Now().Add(budget)
	type candidate struct {
		UsageRoot
		original string
	}
	var resolved []candidate
	for _, root := range roots {
		if root.Path == "" {
			continue
		}
		real, err := filepath.EvalSymlinks(root.Path)
		if err == nil && filepath.IsAbs(real) {
			resolved = append(resolved, candidate{UsageRoot{real, root.Category}, root.Path})
		}
	}
	sort.Slice(resolved, func(i, j int) bool {
		if len(resolved[i].Path) != len(resolved[j].Path) {
			return len(resolved[i].Path) > len(resolved[j].Path)
		}
		if resolved[i].Path != resolved[j].Path {
			return resolved[i].Path < resolved[j].Path
		}
		return resolved[i].Category < resolved[j].Category
	})

	var claimedDirs []string
	seenFiles := map[fileIdentity]struct{}{}
	var out []VolumeUsage

	for idx, root := range resolved {
		if ctx.Err() != nil {
			break
		}
		exactDup := false
		var excluded []string
		for _, deeper := range claimedDirs {
			pClean := filepath.Clean(root.Path)
			dClean := filepath.Clean(deeper)
			if runtime.GOOS == "windows" {
				pClean = strings.ToLower(pClean)
				dClean = strings.ToLower(dClean)
			}
			if pClean == dClean {
				exactDup = true
				break
			}
			if sameOrChildPath(root.Path, deeper) {
				excluded = append(excluded, deeper)
			}
		}
		if exactDup {
			continue
		}
		claimedDirs = append(claimedDirs, root.Path)
		rctx, cancel := ctx, context.CancelFunc(func() {})
		if budget > 0 {
			slice := time.Until(deadline) / time.Duration(len(resolved)-idx)
			if slice < fastMinPerRoot {
				slice = fastMinPerRoot
			}
			rctx, cancel = context.WithTimeout(ctx, slice)
		}
		usage, ok := allocatedVolumeUsage(rctx, root.UsageRoot, excluded, seenFiles, maxEntries)
		cancel()
		if ok {
			usage.Source = root.original
			out = append(out, usage)
		}
	}
	return out
}

func measureVolumeUsageProgressive(ctx context.Context, roots []UsageRoot, onStep func(soFar []VolumeUsage)) []VolumeUsage {
	type candidate struct {
		UsageRoot
		original string
	}
	var resolved []candidate
	for _, root := range roots {
		if root.Path == "" {
			continue
		}
		real, err := filepath.EvalSymlinks(root.Path)
		if err == nil && filepath.IsAbs(real) {
			resolved = append(resolved, candidate{UsageRoot{real, root.Category}, root.Path})
		}
	}
	sort.Slice(resolved, func(i, j int) bool {
		if len(resolved[i].Path) != len(resolved[j].Path) {
			return len(resolved[i].Path) > len(resolved[j].Path)
		}
		if resolved[i].Path != resolved[j].Path {
			return resolved[i].Path < resolved[j].Path
		}
		return resolved[i].Category < resolved[j].Category
	})

	var claimedDirs []string
	var out []VolumeUsage

	for _, root := range resolved {
		if ctx.Err() != nil {
			break
		}
		exactDup := false
		var excluded []string
		for _, deeper := range claimedDirs {
			pClean := filepath.Clean(root.Path)
			dClean := filepath.Clean(deeper)
			if runtime.GOOS == "windows" {
				pClean = strings.ToLower(pClean)
				dClean = strings.ToLower(dClean)
			}
			if pClean == dClean {
				exactDup = true
				break
			}
			if sameOrChildPath(root.Path, deeper) {
				excluded = append(excluded, deeper)
			}
		}
		if exactDup {
			continue
		}
		claimedDirs = append(claimedDirs, root.Path)
		usage, ok := fastCategoryVolumeUsage(ctx, root.UsageRoot, excluded)
		if ok {
			usage.Source = root.original
			out = append(out, usage)
			if onStep != nil {
				snap := make([]VolumeUsage, len(out))
				copy(snap, out)
				onStep(snap)
			}
		}
	}
	return out
}
