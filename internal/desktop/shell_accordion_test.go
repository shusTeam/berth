package desktop

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/wailsapp/wails/v3/pkg/application"
)

type shellSidesFixture struct {
	Schema int `json:"schema"`
	Cases  []struct {
		Name  string `json:"name"`
		Total int    `json:"total"`
		Rail  int    `json:"rail"`
		Pane  int    `json:"pane"`
		Want  struct {
			Rail int `json:"rail"`
			Pane int `json:"pane"`
			Main int `json:"main"`
		} `json:"want"`
	} `json:"cases"`
}

func TestResolveShellSidesSharedCases(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "shell_sides_cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fx shellSidesFixture
	if err := json.Unmarshal(raw, &fx); err != nil || fx.Schema != 1 || len(fx.Cases) == 0 {
		t.Fatalf("invalid fixture: %v", err)
	}
	for _, c := range fx.Cases {
		got := resolveShellSides(c.Total, c.Rail, c.Pane)
		if got.RailW != c.Want.Rail || got.PaneW != c.Want.Pane || got.MainW != c.Want.Main {
			t.Errorf("%s: resolveShellSides(%d,%d,%d) = %+v, want %+v", c.Name, c.Total, c.Rail, c.Pane, got, c.Want)
		}
	}
}

func mainScreenX(target application.Rect, layout ShellLayout) int { return target.X + layout.RailW }

func TestPlanShellAccordionKeepsMainAnchored(t *testing.T) {
	work := application.Rect{X: 0, Y: 0, Width: 1920, Height: 1040}

	// 展开侧栏：窗口向左长 118，主区屏幕位置不动。
	cur := application.Rect{X: 500, Y: 100, Width: 699, Height: 861}
	home := shellAnchor{MainX: 557, MainW: 642}
	target, layout := planShellAccordion(cur, work, home, 175, 0, false)
	if target != (application.Rect{X: 382, Y: 100, Width: 817, Height: 861}) || mainScreenX(target, layout) != 557 || layout.MainW != 642 {
		t.Fatalf("rail expand: target=%+v layout=%+v", target, layout)
	}

	// 打开右栏：窗口向右长，主区不动。
	target, layout = planShellAccordion(cur, work, home, 57, 521, false)
	if target != (application.Rect{X: 500, Y: 100, Width: 1220, Height: 861}) || mainScreenX(target, layout) != 557 {
		t.Fatalf("pane open: target=%+v layout=%+v", target, layout)
	}

	// 收起后锚点不变，窗口原路缩回。
	target, layout = planShellAccordion(target, work, home, 57, 0, false)
	if target != cur || layout.PaneW != 0 {
		t.Fatalf("pane close: target=%+v layout=%+v", target, layout)
	}
}

func TestPlanShellAccordionMinimalShiftAtEdges(t *testing.T) {
	work := application.Rect{X: 0, Y: 0, Width: 1920, Height: 1040}

	// 左边只剩 50px：向左长 50、向右长 68，主区右移 68。
	cur := application.Rect{X: 50, Y: 0, Width: 699, Height: 861}
	home := shellAnchor{MainX: 107, MainW: 642}
	target, layout := planShellAccordion(cur, work, home, 175, 0, false)
	if target.X != 0 || target.X+target.Width != cur.X+cur.Width+68 || mainScreenX(target, layout) != 175 {
		t.Fatalf("left edge: target=%+v layout=%+v", target, layout)
	}
	// 再收起侧栏：锚点仍是原位，主区回到 107。
	back, layout := planShellAccordion(target, work, home, 57, 0, false)
	if back != cur || mainScreenX(back, layout) != 107 {
		t.Fatalf("left edge restore: back=%+v layout=%+v", back, layout)
	}

	// 贴右缘打开右栏：只左推到刚好放下。
	cur = application.Rect{X: 1221, Y: 0, Width: 699, Height: 861}
	home = shellAnchor{MainX: 1278, MainW: 642}
	target, _ = planShellAccordion(cur, work, home, 57, 521, false)
	if target.X != 700 || target.X+target.Width != 1920 {
		t.Fatalf("right edge: target=%+v", target)
	}
	back, _ = planShellAccordion(target, work, home, 57, 0, false)
	if back != cur {
		t.Fatalf("right edge restore: back=%+v want %+v", back, cur)
	}
}

func TestPlanShellAccordionCompressesOnlyWhenScreenIsFull(t *testing.T) {
	work := application.Rect{X: 0, Y: 0, Width: 1280, Height: 1040}
	cur := application.Rect{X: 0, Y: 0, Width: 1280, Height: 861}
	home := shellAnchor{MainX: 175, MainW: 1105}

	target, layout := planShellAccordion(cur, work, home, 175, 521, false)
	if target != cur || layout != (ShellLayout{RailW: 175, PaneW: 463, MainW: 642}) {
		t.Fatalf("full width open: target=%+v layout=%+v", target, layout)
	}
	// 关闭右栏后主区按锚点恢复原宽。
	target, layout = planShellAccordion(target, work, home, 175, 0, false)
	if target != cur || layout.MainW != 1105 {
		t.Fatalf("full width close: target=%+v layout=%+v", target, layout)
	}

	// 屏幕只有 1100：右栏 381 时侧栏收为窄轨。
	narrow := application.Rect{X: 0, Y: 0, Width: 1100, Height: 1040}
	_, layout = planShellAccordion(application.Rect{Width: 1100, Height: 861}, narrow, shellAnchor{MainX: 175, MainW: 925}, 175, 521, false)
	if layout != (ShellLayout{RailW: 57, PaneW: 381, MainW: 662}) {
		t.Fatalf("narrow screen: layout=%+v", layout)
	}
}

func TestPlanShellAccordionDragGrowsRightThenStops(t *testing.T) {
	work := application.Rect{X: 0, Y: 0, Width: 1920, Height: 1040}
	cur := application.Rect{X: 500, Y: 0, Width: 1220, Height: 861}
	home := shellAnchor{MainX: 557, MainW: 642}

	target, layout := planShellAccordion(cur, work, home, 57, 721, true)
	if target != (application.Rect{X: 500, Y: 0, Width: 1420, Height: 861}) || layout.MainW != 642 {
		t.Fatalf("drag within room: target=%+v layout=%+v", target, layout)
	}
	// 右边到顶：窗口不左移，主区让到 641 后右栏不再变宽。
	target, layout = planShellAccordion(target, work, home, 57, 1001, true)
	if target.X != 500 || target.X+target.Width != 1920 || layout != (ShellLayout{RailW: 57, PaneW: 721, MainW: 642}) {
		t.Fatalf("drag at edge: target=%+v layout=%+v", target, layout)
	}
	// 拖窄：窗口从右侧对称缩回。
	target, _ = planShellAccordion(target, work, home, 57, 521, true)
	if target != cur {
		t.Fatalf("drag narrower: target=%+v want %+v", target, cur)
	}
}

func TestNormalizeMainWindowGeometryForSave(t *testing.T) {
	svc := &Service{}
	if got := svc.normalizeMainWindowGeometryForSave(555, 341, 699, 1012); got != (windowGeometry{X: 555, Y: 341, Width: 699, Height: 1012}) {
		t.Fatalf("closed pane geometry must be unchanged, got %+v", got)
	}

	// 外框停在手风琴落点：按锚点还原不含右栏的基础几何（含左推回位）。
	svc.shellHomeValid = true
	svc.shellHome = shellAnchor{MainX: 1278, MainW: 642}
	svc.shellLastFrame = application.Rect{X: 700, Y: 341, Width: 1220, Height: 1012}
	svc.shellRailW, svc.shellPaneW = 57, 521
	if got := svc.normalizeMainWindowGeometryForSave(700, 341, 1220, 1012); got != (windowGeometry{X: 1221, Y: 341, Width: 699, Height: 1012}) {
		t.Fatalf("anchored save: got %+v", got)
	}

	// 用户手动拉宽过：按当前宽度扣除右栏。
	if got := svc.normalizeMainWindowGeometryForSave(600, 341, 1500, 1012); got != (windowGeometry{X: 600, Y: 341, Width: 979, Height: 1012}) {
		t.Fatalf("manual resize save: got %+v", got)
	}
}

func TestSyncMainWindowShellHeadless(t *testing.T) {
	svc := &Service{}
	layout, err := svc.SyncMainWindowShell(ShellSyncRequest{RailW: 100, PaneW: 382, CurRailW: 57})
	if err != nil || layout.RailW != 175 || layout.PaneW != 381 || layout.Resized || !layout.Applied {
		t.Fatalf("headless sync: layout=%+v err=%v", layout, err)
	}
}

// 隐藏前落位只认在途同步自己写入的目标：目标尚未发布时不能重放上一次的外框（R2-02）。
func TestShellSettleOnlyLandsCurrentSeqTarget(t *testing.T) {
	svc := &Service{}

	// 在途同步序号 5 尚未写入目标，shellLastFrame 仍是序号 4 的旧外框。
	svc.shellSeq, svc.shellAnimating = 5, true
	svc.shellFrameSeq, svc.shellLastFrame = 4, application.Rect{X: 10, Y: 10, Width: 900, Height: 700}
	svc.settleShellAnimationState()
	if svc.shellSettledSeq != 0 || svc.isShellSeqLanded(5) || svc.shellAnimating {
		t.Fatalf("stale target must not be landed: settled=%d animating=%v", svc.shellSettledSeq, svc.shellAnimating)
	}

	// 序号 7 已写入目标：落位后该序号视为已同步，序号前进使后续帧失效。
	svc.shellSeq, svc.shellAnimating = 7, true
	svc.shellFrameSeq = 7
	if target, ok := svc.settleShellAnimationState(); !ok || target != svc.shellLastFrame {
		t.Fatalf("current target must be landed: ok=%v target=%+v", ok, target)
	}
	if !svc.isShellSeqLanded(7) || svc.shellSeq != 8 {
		t.Fatalf("landed seq: settled=%d seq=%d", svc.shellSettledSeq, svc.shellSeq)
	}
}
