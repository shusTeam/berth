package placement

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func writeFastScanFixture(t *testing.T, path string, size int) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	data := make([]byte, size)
	for i := range data {
		data[i] = byte(i%251 + 1)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestFastScanTreeAndLimits(t *testing.T) {
	root := t.TempDir()
	writeFastScanFixture(t, filepath.Join(root, "large", "nested", "data"), 128*1024)
	writeFastScanFixture(t, filepath.Join(root, "small", "data"), 16*1024)
	writeFastScanFixture(t, filepath.Join(root, "單檔.txt"), 12*1024)
	writeFastScanFixture(t, filepath.Join(root, "empty"), 0)

	result, err := FastScan(t.Context(), FastScanOptions{Root: root})
	if err != nil || result.Partial {
		t.Fatalf("scan: %+v, %v", result, err)
	}
	tree := result.Tree
	if tree.Path != root || !tree.IsDir || tree.LogicalBytes != 156*1024 || tree.FileCount != 4 || tree.DirCount != 4 {
		t.Fatalf("tree: %+v", tree)
	}
	if len(tree.Children) != 4 {
		t.Fatalf("children: %d", len(tree.Children))
	}
	large, empty := tree.Children[0], tree.Children[3]
	if large.Name != "large" || large.LogicalBytes != 128*1024 || large.ExclusiveBytes <= 0 ||
		len(large.Children) != 1 || large.Children[0].Name != "nested" || empty.Name != "empty" {
		t.Fatalf("large=%+v empty=%+v", large, empty)
	}
	var allocated int64
	for i, child := range tree.Children {
		allocated += child.ExclusiveBytes
		if i > 0 && child.ExclusiveBytes > tree.Children[i-1].ExclusiveBytes {
			t.Fatalf("out of order: %+v", child)
		}
	}
	if allocated != tree.ExclusiveBytes {
		t.Fatalf("allocated: got %d from children, root %d", allocated, tree.ExclusiveBytes)
	}
	t.Logf("tree totals: logical=%d allocated=%d files=%d dirs=%d", tree.LogicalBytes, tree.ExclusiveBytes, tree.FileCount, tree.DirCount)

	limited, err := FastScan(t.Context(), FastScanOptions{Root: root, MaxDepth: 1, TopN: 1})
	if err != nil || limited.Partial {
		t.Fatalf("limited scan: %+v, %v", limited, err)
	}
	if limited.Tree.LogicalBytes != tree.LogicalBytes || limited.Tree.ExclusiveBytes != tree.ExclusiveBytes ||
		limited.Tree.FileCount != tree.FileCount || len(limited.Tree.Children) != 1 {
		t.Fatalf("limited tree: %+v", limited.Tree)
	}
	limitedLarge := limited.Tree.Children[0]
	if limitedLarge.Name != large.Name || limitedLarge.FileCount != 1 || limitedLarge.DirCount != 2 ||
		limitedLarge.LogicalBytes != large.LogicalBytes || len(limitedLarge.Children) != 0 {
		t.Fatalf("limited child: %+v", limitedLarge)
	}
}

func TestFastScanDirectoryLink(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "target")
	link := filepath.Join(root, "link")
	writeFastScanFixture(t, filepath.Join(target, "file"), 4096)
	if runtime.GOOS == "windows" {
		if output, err := exec.CommandContext(t.Context(), "cmd.exe", "/d", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
			t.Fatalf("create junction: %v: %s", err, output)
		}
	} else if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	result, err := FastScan(t.Context(), FastScanOptions{Root: root})
	if err != nil || result.Partial || result.Tree.LogicalBytes != 4096 || len(result.Tree.Children) != 2 {
		t.Fatalf("scan: %+v, %v", result, err)
	}
	targetNode, linkNode := result.Tree.Children[0], result.Tree.Children[1]
	if targetNode.Name != "target" || linkNode.Name != "link" || linkNode.LogicalBytes != 0 ||
		linkNode.ExclusiveBytes != 0 || len(linkNode.Children) != 0 ||
		result.Tree.ExclusiveBytes != targetNode.ExclusiveBytes || result.SkippedCloudCount != 0 {
		t.Fatalf("link=%+v, target=%+v, result=%+v", linkNode, targetNode, result)
	}
	rootLink, err := FastScan(t.Context(), FastScanOptions{Root: link})
	if err != nil || rootLink.Partial || len(rootLink.Tree.Children) != 0 || rootLink.Tree.LogicalBytes != 0 {
		t.Fatalf("scan with link as root: %+v, %v", rootLink, err)
	}
}

func TestFastScanHardLinks(t *testing.T) {
	root := t.TempDir()
	original := filepath.Join(root, "first", "file")
	alias := filepath.Join(root, "second", "alias")
	const size = 13000
	writeFastScanFixture(t, original, size)
	if err := os.Mkdir(filepath.Dir(alias), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(original, alias); err != nil {
		t.Fatal(err)
	}
	single, err := FastScan(t.Context(), FastScanOptions{Root: original})
	if err != nil || single.Partial || single.Tree.ExclusiveBytes <= 0 {
		t.Fatalf("single path scan: %+v, %v", single, err)
	}
	result, err := FastScan(t.Context(), FastScanOptions{Root: root})
	if err != nil || result.Partial {
		t.Fatalf("scan: %+v, %v", result, err)
	}
	tree := result.Tree
	if tree.ExclusiveBytes != single.Tree.ExclusiveBytes || tree.LogicalBytes != size*2 || tree.FileCount != 2 ||
		len(tree.Children) != 2 || tree.Children[1].ExclusiveBytes != 0 {
		t.Fatalf("tree: %+v, single file: %+v", tree, single.Tree)
	}
	t.Logf("hard-link totals: logical=%d allocated=%d", tree.LogicalBytes, tree.ExclusiveBytes)
}

func TestFastScanSparseAllocation(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "sparse")
	writeFastScanFixture(t, path, 8192)
	if runtime.GOOS == "windows" {
		if output, err := exec.CommandContext(t.Context(), "fsutil.exe", "sparse", "setflag", path).CombinedOutput(); err != nil {
			t.Skipf("sparse fixture unavailable: %v: %s", err, output)
		}
	}
	const logical = int64(16 * 1024 * 1024)
	if err := os.Truncate(path, logical); err != nil {
		t.Fatal(err)
	}
	result, err := FastScan(t.Context(), FastScanOptions{Root: root})
	if err != nil || result.Partial || result.Tree.LogicalBytes != logical ||
		result.Tree.ExclusiveBytes <= 0 || result.Tree.ExclusiveBytes >= logical {
		t.Fatalf("sparse scan: result=%+v tree=%+v err=%v", result, result.Tree, err)
	}
	t.Logf("sparse totals: logical=%d allocated=%d", result.Tree.LogicalBytes, result.Tree.ExclusiveBytes)
}

func TestFastScanWindowsFallback(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows directory enumeration")
	}
	root := t.TempDir()
	path := filepath.Join(root, "first")
	writeFastScanFixture(t, path, 13000)
	if err := os.Link(path, filepath.Join(root, "alias")); err != nil {
		t.Fatal(err)
	}
	platform := new(fastScanFS)
	fallback := any(platform).(interface {
		findDir(context.Context, string, func(fastScanEntry)) error
	})
	scanner := fastScanner{seenFiles: make(map[fastScanFileID]struct{})}
	var totals FastScanNode
	err := fallback.findDir(t.Context(), root, func(entry fastScanEntry) {
		if entry.isDir {
			return
		}
		if entry.err != nil || entry.id.low == 0 || entry.allocated <= 0 {
			t.Errorf("fallback entry: %+v", entry)
		}
		var leaf FastScanNode
		scanner.measure(entry, &leaf)
		addFastScanTotals(&totals, &leaf)
	})
	native, nativeErr := FastScan(t.Context(), FastScanOptions{Root: root})
	if err != nil || nativeErr != nil || native.Partial || totals.FileCount != 2 || totals.LogicalBytes != 26000 ||
		totals.ExclusiveBytes == 0 || totals.ExclusiveBytes != native.Tree.ExclusiveBytes {
		t.Fatalf("fallback files=%d logical=%d allocated=%d err=%v, native=%+v err=%v",
			totals.FileCount, totals.LogicalBytes, totals.ExclusiveBytes, err, native.Tree, nativeErr)
	}
	t.Logf("FindFirstFileExW totals: logical=%d allocated=%d", totals.LogicalBytes, totals.ExclusiveBytes)
}

func TestFastScanProgressAndCancellation(t *testing.T) {
	root := t.TempDir()
	const count = 900
	const size = 512
	for i := range count {
		writeFastScanFixture(t, filepath.Join(root, fmt.Sprintf("entry-%04d.txt", i)), size)
	}
	t.Run("completed", func(t *testing.T) {
		var progress []FastScanProgress
		result, err := FastScan(t.Context(), FastScanOptions{Root: root, TopN: 3, OnProgress: func(event FastScanProgress) {
			progress = append(progress, event)
		}})
		if err != nil || result.Partial || result.Tree.FileCount != count ||
			result.Tree.LogicalBytes != count*size || len(result.Tree.Children) != 3 {
			t.Fatalf("scan: %+v, %v", result, err)
		}
		if len(progress) < 2 || progress[0].Phase != "scanning" || progress[0].ScannedFiles == 0 {
			t.Fatalf("progress: %+v", progress)
		}
		last := progress[len(progress)-1]
		if last.Phase != "completed" || last.ScannedFiles != count || last.ScannedDirs != 1 ||
			last.LogicalBytes != result.Tree.LogicalBytes || last.ExclusiveBytes != result.Tree.ExclusiveBytes ||
			last.CurrentPath == "" {
			t.Fatalf("final progress: %+v", last)
		}
		for i := 1; i < len(progress); i++ {
			if progress[i].ScannedFiles < progress[i-1].ScannedFiles {
				t.Fatalf("progress regressed: %+v", progress)
			}
		}
		t.Logf("scanned %d files across native batches with %d progress events", last.ScannedFiles, len(progress))
	})
	t.Run("pre-cancelled", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		var phases []string
		result, err := FastScan(ctx, FastScanOptions{Root: root, OnProgress: func(event FastScanProgress) {
			phases = append(phases, event.Phase)
		}})
		if !errors.Is(err, context.Canceled) || !result.Cancelled || !result.Partial || result.Tree != nil ||
			len(phases) != 1 || phases[0] != "cancelled" {
			t.Fatalf("scan: %+v, %v, phases %v", result, err, phases)
		}
	})
	t.Run("cancelled-in-callback", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var progress []FastScanProgress
		var cancelAt time.Time
		result, err := FastScan(ctx, FastScanOptions{Root: root, OnProgress: func(event FastScanProgress) {
			progress = append(progress, event)
			if event.Phase == "scanning" {
				cancelAt = time.Now()
				cancel()
			}
		}})
		if !errors.Is(err, context.Canceled) || !result.Cancelled || !result.Partial || result.Tree == nil {
			t.Fatalf("scan: %+v, %v", result, err)
		}
		if cancelAt.IsZero() || time.Since(cancelAt) > 2*time.Second || result.Tree.FileCount != 1 || len(progress) != 2 ||
			progress[1].Phase != "cancelled" || progress[1].ScannedFiles != result.Tree.FileCount ||
			progress[1].ExclusiveBytes != result.Tree.ExclusiveBytes {
			t.Fatalf("cancelled progress: %+v, tree: %+v", progress, result.Tree)
		}
		// Moving the scanned directory also exercises cleanup on Windows.
		renamed := filepath.Join(t.TempDir(), "moved")
		if err := os.Rename(root, renamed); err != nil {
			t.Fatalf("rename after cancellation: %v", err)
		}
		t.Logf("retained %d file after callback cancellation", result.Tree.FileCount)
	})
}

func TestFastScanValidation(t *testing.T) {
	root := t.TempDir()
	for _, options := range []FastScanOptions{{}, {Root: "bad\x00root"}, {Root: root, MaxDepth: -1}, {Root: root, TopN: -1}} {
		if result, err := FastScan(t.Context(), options); !errors.Is(err, fs.ErrInvalid) || result.Tree != nil {
			t.Errorf("options %+v: result=%+v, err=%v", options, result, err)
		}
	}
}

func TestFastScanCloudPlaceholderTags(t *testing.T) {
	type testCase struct {
		name       string
		attrs, tag uint32
		cloud      bool
	}
	cases := []testCase{
		{"regular", 0x80, 0, false},
		{"sparse", 0x200, 0, false},
		{"compressed", 0x800, 0, false},
		{"recall on open", 0x40000, 0, true},
		{"recall on data access", 0x400000, 0, true},
		{"offline", 0x1000, 0, true},
		{"legacy cloud", 0x400, 0x8000001a, true},
		{"OneDrive", 0x400, 0x80000021, true},
		{"legacy file placeholder", 0x400, 0x80000015, true},
		{"same high bits as a cloud variant", 0x400, 0x9000102a, false},
		{"junction", 0x410, 0xa0000003, false},
		{"symlink", 0x400, 0xa000000c, false},
		{"cloud junction", 0x400410, 0xa0000003, true},
	}
	for variant := uint32(0); variant < 16; variant++ {
		cases = append(cases, testCase{fmt.Sprintf("cloud_%x", variant), 0x400, 0x9000001a | variant<<12, true})
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := isWindowsCloudPlaceholder(c.attrs, c.tag); got != c.cloud {
				t.Errorf("attributes=%#x, tag=%#x: got %t, want %t", c.attrs, c.tag, got, c.cloud)
			}
		})
	}
}

func TestFastScanCloudAccounting(t *testing.T) {
	cloudFile := fastScanEntry{cloud: true, logical: 16000, allocated: 4096, id: fastScanFileID{low: 1}}
	cloudDir := fastScanEntry{cloud: true, isDir: true, logical: 128}
	scanner := fastScanner{ctx: t.Context(), seenFiles: make(map[fastScanFileID]struct{})}
	var file, dir FastScanNode
	scanner.measure(cloudFile, &file)
	scanner.walk(cloudDir, "unopened", 0, &dir)
	if file.LogicalBytes != 16000 || file.ExclusiveBytes != 0 || file.SkippedCloudCount != 1 ||
		file.SkippedCloudBytes != 16000 || dir.DirCount != 1 || dir.SkippedCloudCount != 1 ||
		len(dir.Children) != 0 || scanner.progress.SkippedCloudCount != 2 || scanner.progress.SkippedCloudBytes != 16128 {
		t.Fatalf("cloud accounting: file=%+v dir=%+v progress=%+v", file, dir, scanner.progress)
	}
	scanner.opts.IncludeCloudPlaceholders = true
	file = FastScanNode{}
	scanner.measure(cloudFile, &file)
	if file.ExclusiveBytes != 4096 || file.SkippedCloudCount != 0 || file.SkippedCloudBytes != 0 {
		t.Fatalf("include metadata for cloud file: %+v", file)
	}
}

func TestFastScanExclusiveIdentity(t *testing.T) {
	scanner := fastScanner{seenFiles: make(map[fastScanFileID]struct{})}
	entries := []struct {
		id              fastScanFileID
		allocated, want int64
	}{
		{fastScanFileID{volume: 9, low: 2, high: 6}, 0, 0},
		{fastScanFileID{volume: 9, low: 2, high: 6}, 4096, 4096},
		{fastScanFileID{volume: 9, low: 2, high: 6}, 4096, 0},
		{fastScanFileID{volume: 9, low: 2, high: 7}, 4096, 4096},
		{fastScanFileID{volume: 10, low: 2, high: 6}, 4096, 4096},
		{fastScanFileID{volume: 10}, 4096, 4096},
		{fastScanFileID{volume: 10}, 4096, 4096},
		{fastScanFileID{volume: 10}, -1, 0},
	}
	for _, entry := range entries {
		var leaf FastScanNode
		scanner.measure(fastScanEntry{allocated: entry.allocated, id: entry.id}, &leaf)
		if leaf.ExclusiveBytes != entry.want {
			t.Errorf("entry %+v: allocated=%d", entry, leaf.ExclusiveBytes)
		}
	}
}
