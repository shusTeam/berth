package placement

import (
	"cmp"
	"container/heap"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// FastScanOptions controls the returned tree and synchronous progress reports.
type FastScanOptions struct {
	Root     string
	MaxDepth int // Root depth is 0. Zero leaves the display depth unlimited.
	TopN     int // Maximum children per node. Zero leaves the list unlimited.

	SkipCloudPlaceholders    bool // Enabled by default, and takes precedence over IncludeCloudPlaceholders.
	IncludeCloudPlaceholders bool // Count cloud files as normal entries using metadata only. Cloud directories always stop traversal.
	OnProgress               func(FastScanProgress)
}

// FastScanProgress reports entries visited so far. Phase is scanning, completed,
// cancelled or failed. Counts include the root and any observed cloud placeholders.
type FastScanProgress struct {
	Phase             string
	ScannedFiles      int64
	ScannedDirs       int64
	LogicalBytes      int64
	ExclusiveBytes    int64
	SkippedCloudCount int64
	SkippedCloudBytes int64
	CurrentPath       string
}

// FastScanNode totals include the node itself and all visited descendants, even
// when Children is limited. LogicalBytes counts each visible file name and the
// nominal size of skipped cloud items. ExclusiveBytes counts file allocation once
// per identity, attributed to the first occurrence visited in this scan.
type FastScanNode struct {
	Name              string
	Path              string
	IsDir             bool
	LogicalBytes      int64
	ExclusiveBytes    int64
	FileCount         int64
	DirCount          int64
	SkippedCloudCount int64
	SkippedCloudBytes int64
	Children          []*FastScanNode
}

// FastScanResult retains observed data when a subtree fails or the scan is cancelled.
type FastScanResult struct {
	Tree                   *FastScanNode
	DurationMs             int64
	Cancelled              bool
	SkippedCloudCount      int64
	SkippedCloudBytes      int64
	Partial                bool
	SkippedPermissionCount int64
	SkippedErrorCount      int64 // Collects the remaining filesystem errors.
}

type fastScanFileID struct {
	volume uint64
	low    uint64
	high   uint64
}

type fastScanEntry struct {
	name      string
	isDir     bool
	boundary  bool // Link, mount or other entry whose target is outside this traversal.
	cloud     bool
	logical   int64
	allocated int64
	id        fastScanFileID
	err       error
}

const fastScanProgressInterval = 100 * time.Millisecond

// FastScan walks filesystem metadata without reading file contents. Cancellation
// stops traversal between native calls and returns the collected tree with ctx.Err().
// Progress is called on the caller's goroutine and can cancel the scan directly.
func FastScan(ctx context.Context, opts FastScanOptions) (result FastScanResult, err error) {
	started := time.Now()
	scan := fastScanner{ctx: ctx, opts: opts}
	defer func() {
		result.DurationMs = time.Since(started).Milliseconds()
		phase := "completed"
		if ctx.Err() != nil {
			result.Cancelled = true
			result.Partial = true
			err = ctx.Err()
			phase = "cancelled"
		} else if err != nil {
			phase = "failed"
		}
		result.SkippedCloudCount = scan.progress.SkippedCloudCount
		result.SkippedCloudBytes = scan.progress.SkippedCloudBytes
		result.SkippedPermissionCount = scan.permissionErrors
		result.SkippedErrorCount = scan.otherErrors
		result.Partial = result.Partial || scan.permissionErrors != 0 || scan.otherErrors != 0
		scan.emit(phase)
	}()
	if err = ctx.Err(); err != nil {
		return result, err
	}
	if opts.Root == "" || strings.IndexByte(opts.Root, 0) >= 0 || opts.MaxDepth < 0 || opts.TopN < 0 {
		return result, fmt.Errorf("fast scan: invalid root, display depth or child limit: %w", fs.ErrInvalid)
	}
	root, err := filepath.Abs(opts.Root)
	if err != nil {
		return result, err
	}
	scan.progress.CurrentPath = root
	entry, err := scan.platform.root(root)
	if err != nil {
		scan.recordError(err)
		return result, &fs.PathError{Op: "fast scan", Path: root, Err: err}
	}
	scan.seenFiles = make(map[fastScanFileID]struct{})
	result.Tree = new(FastScanNode)
	scan.walk(entry, root, 0, result.Tree)
	if scan.lastProgress.IsZero() && ctx.Err() == nil {
		scan.report(root)
	}
	return result, nil
}

type fastScanner struct {
	ctx              context.Context
	opts             FastScanOptions
	platform         fastScanFS
	seenFiles        map[fastScanFileID]struct{}
	progress         FastScanProgress
	lastProgress     time.Time
	permissionErrors int64
	otherErrors      int64
}

func (s *fastScanner) walk(entry fastScanEntry, path string, depth int, node *FastScanNode) {
	s.measure(entry, node)
	node.Name, node.Path = entry.name, path
	if !entry.isDir || entry.boundary || entry.cloud || s.ctx.Err() != nil {
		return
	}

	var dirs []fastScanEntry
	var children fastScanChildren
	showChildren := s.opts.MaxDepth == 0 || depth < s.opts.MaxDepth
	if depth != 0 {
		s.report(path)
	}
	if s.ctx.Err() != nil {
		return
	}
	err := s.platform.readDir(s.ctx, path, func(child fastScanEntry) {
		if child.name == "." || child.name == ".." {
			return
		}
		if child.isDir && !child.boundary && !child.cloud {
			dirs = append(dirs, child)
		} else {
			var leaf FastScanNode
			s.measure(child, &leaf)
			addFastScanTotals(node, &leaf)
			if showChildren {
				leaf.Name, leaf.Path = child.name, filepath.Join(path, child.name)
				children.add(leaf, s.opts.TopN)
			}
		}
		if s.opts.OnProgress != nil && time.Since(s.lastProgress) >= fastScanProgressInterval {
			s.report(filepath.Join(path, child.name))
		}
	})
	if err != nil && s.ctx.Err() == nil {
		s.recordError(err)
	}
	// Close the enumeration handle before recursing. Each scan keeps only one
	// native buffer and directory stream open, irrespective of depth.
	for _, child := range dirs {
		if s.ctx.Err() != nil {
			break
		}
		var branch FastScanNode
		s.walk(child, filepath.Join(path, child.name), depth+1, &branch)
		addFastScanTotals(node, &branch)
		if showChildren {
			children.add(branch, s.opts.TopN)
		}
	}
	slices.SortFunc(children, compareFastScanNodes)
	node.Children = children
}

func (s *fastScanner) measure(entry fastScanEntry, node *FastScanNode) {
	if entry.err != nil {
		s.recordError(entry.err)
	}
	node.IsDir = entry.isDir
	if entry.isDir {
		node.DirCount = 1
	} else {
		node.FileCount = 1
	}
	node.LogicalBytes = max(entry.logical, 0)
	if entry.cloud && (entry.isDir || s.opts.SkipCloudPlaceholders || !s.opts.IncludeCloudPlaceholders) {
		node.SkippedCloudCount = 1
		node.SkippedCloudBytes = node.LogicalBytes
	} else if !entry.boundary && !entry.isDir {
		_, duplicate := s.seenFiles[entry.id]
		node.ExclusiveBytes = computeExclusiveBytes(entry.allocated, duplicate)
		if node.ExclusiveBytes > 0 && (entry.id.low != 0 || entry.id.high != 0) {
			s.seenFiles[entry.id] = struct{}{}
		}
	}
	s.progress.ScannedFiles += node.FileCount
	s.progress.ScannedDirs += node.DirCount
	s.progress.LogicalBytes += node.LogicalBytes
	s.progress.ExclusiveBytes += node.ExclusiveBytes
	s.progress.SkippedCloudCount += node.SkippedCloudCount
	s.progress.SkippedCloudBytes += node.SkippedCloudBytes
}

func (s *fastScanner) report(path string) {
	if s.opts.OnProgress == nil || time.Since(s.lastProgress) < fastScanProgressInterval {
		return
	}
	s.lastProgress = time.Now()
	s.progress.CurrentPath = path
	s.emit("scanning")
}

func (s *fastScanner) emit(phase string) {
	if s.opts.OnProgress != nil {
		s.progress.Phase = phase
		s.opts.OnProgress(s.progress)
	}
}

func (s *fastScanner) recordError(err error) {
	if errors.Is(err, fs.ErrPermission) {
		s.permissionErrors++
	} else {
		s.otherErrors++
	}
}

func addFastScanTotals(parent, child *FastScanNode) {
	parent.LogicalBytes += child.LogicalBytes
	parent.ExclusiveBytes += child.ExclusiveBytes
	parent.FileCount += child.FileCount
	parent.DirCount += child.DirCount
	parent.SkippedCloudCount += child.SkippedCloudCount
	parent.SkippedCloudBytes += child.SkippedCloudBytes
}

func computeExclusiveBytes(allocated int64, duplicate bool) int64 {
	if duplicate {
		return 0
	}
	return max(allocated, 0)
}

// Cloud tags reserve bits 12–15 for the provider variants CLOUD_1–CLOUD_F.
// Keep this predicate platform-independent so its full table can run anywhere.
func isWindowsCloudPlaceholder(attrs, reparseTag uint32) bool {
	const recallOrOffline = 0x00400000 | 0x00040000 | 0x00001000
	return attrs&recallOrOffline != 0 || reparseTag&0xffff0fff == 0x9000001a ||
		reparseTag == 0x8000001a || reparseTag == 0x80000021 || reparseTag == 0x80000015
}

func compareFastScanNodes(a, b *FastScanNode) int {
	if bySize := cmp.Compare(b.ExclusiveBytes, a.ExclusiveBytes); bySize != 0 {
		return bySize
	}
	return cmp.Compare(a.Name, b.Name)
}

// The least useful retained child sits at the head of a bounded heap.
type fastScanChildren []*FastScanNode

func (c fastScanChildren) Len() int           { return len(c) }
func (c fastScanChildren) Less(i, j int) bool { return compareFastScanNodes(c[i], c[j]) > 0 }
func (c fastScanChildren) Swap(i, j int)      { c[i], c[j] = c[j], c[i] }
func (c *fastScanChildren) Push(x any)        { *c = append(*c, x.(*FastScanNode)) }
func (c *fastScanChildren) Pop() any {
	last := len(*c) - 1
	node := (*c)[last]
	(*c)[last] = nil
	*c = (*c)[:last]
	return node
}

func (c *fastScanChildren) add(node FastScanNode, limit int) {
	if limit == 0 {
		*c = append(*c, &node)
	} else if len(*c) < limit {
		heap.Push(c, &node)
	} else if compareFastScanNodes(&node, (*c)[0]) < 0 {
		*(*c)[0] = node
		heap.Fix(c, 0)
	}
}
