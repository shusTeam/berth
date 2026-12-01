//go:build windows

package placement

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestVolumeUsageCountsNestedAndEnclosingWithoutDoubleCounting(t *testing.T) {
	root := t.TempDir()
	nested := filepath.Join(root, "project", "dist")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	outerFile := filepath.Join(root, "outer.bin")
	innerFile := filepath.Join(nested, "inner.bin")
	for _, name := range []string{outerFile, innerFile} {
		if err := os.WriteFile(name, make([]byte, 64<<10), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Hardlink to innerFile inside root must be deduplicated in favor of deeper nested category
	_ = os.Link(innerFile, filepath.Join(root, "hardlink-inner.bin"))

	usage := MeasureVolumeUsage(context.Background(), []UsageRoot{
		{Path: root, Category: "personal"},
		{Path: nested, Category: "artifact"},
		{Path: filepath.Join(root, "missing"), Category: "cache"},
	})
	if len(usage) == 0 {
		t.Skip("temporary directory is not on a measurable volume")
	}
	byCat := map[string]VolumeUsage{}
	for _, u := range usage {
		byCat[u.Category] = u
	}
	if byCat["artifact"].Bytes < 64<<10 || byCat["artifact"].Bytes >= 128<<10 {
		t.Fatalf("expected nested artifact ~64KB, got %+v", byCat["artifact"])
	}
	if byCat["personal"].Bytes < 64<<10 || byCat["personal"].Bytes >= 128<<10 {
		t.Fatalf("expected enclosing personal ~64KB (outer.bin only, hardlink deduplicated), got %+v", byCat["personal"])
	}
}

// 总预算用光时，排在后面的浅层根（用户目录、系统目录）也要有结果，不能被静默丢弃。
func TestVolumeUsageKeepsShallowRootsWhenBudgetExhausted(t *testing.T) {
	base := t.TempDir()
	var roots []UsageRoot
	for _, name := range []string{"a", "b", "c", "d"} {
		dir := filepath.Join(base, "deep", "nested", name)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "f.bin"), make([]byte, 16<<10), 0o600); err != nil {
			t.Fatal(err)
		}
		roots = append(roots, UsageRoot{Path: dir, Category: "artifact"})
	}
	shallow := filepath.Join(base, "home")
	if err := os.MkdirAll(shallow, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shallow, "doc.bin"), make([]byte, 32<<10), 0o600); err != nil {
		t.Fatal(err)
	}
	roots = append(roots, UsageRoot{Path: shallow, Category: "personal"})

	// 预算几乎为零：每个根只能拿到下限时间片，但仍然要逐个扫到。
	usage := measureVolumeUsageWithLimit(context.Background(), roots, 16000, 1)
	if len(usage) == 0 {
		t.Skip("temporary directory is not on a measurable volume")
	}
	var personal *VolumeUsage
	for i := range usage {
		if usage[i].Category == "personal" {
			personal = &usage[i]
		}
	}
	if personal == nil {
		t.Fatalf("expected shallow personal root to be reported, got %+v", usage)
	}
	if personal.Bytes < 32<<10 {
		t.Fatalf("expected personal root bytes >= 32KB, got %+v", *personal)
	}
}
