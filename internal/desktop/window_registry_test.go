package desktop

import (
	"net/url"
	"testing"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func TestClampToolWindowSize(t *testing.T) {
	// 4K / 2K screen: keeps full requested odd dimensions
	w, h := clampToolWindowSize(1261, 821, 2560, 1400)
	if w != 1261 || h != 821 {
		t.Fatalf("expected 1261x821 on 2K screen, got %dx%d", w, h)
	}

	// Small laptop screen (1366x728 work area): clamps to 85% and stays odd
	w, h = clampToolWindowSize(1261, 821, 1366, 728)
	if w > 1161 || h > 619 || w%2 == 0 || h%2 == 0 {
		t.Fatalf("expected odd clamped dimensions <= 1161x619, got %dx%d", w, h)
	}

	// Zero defaults
	w, h = clampToolWindowSize(0, 0, 0, 0)
	if w != 561 || h != 621 {
		t.Fatalf("expected default 561x621, got %dx%d", w, h)
	}
}

func TestProjectWindowURLBuilders(t *testing.T) {
	raw := buildProjectWindowURL("berth", "git", "Berth")
	parsed, err := url.ParseRequestURI(raw)
	if err != nil {
		t.Fatalf("parse project url: %v", err)
	}
	q := parsed.Query()
	if q.Get("view") != "project" || q.Get("id") != "berth" || q.Get("tab") != "git" || q.Get("title") != "Berth" {
		t.Fatalf("unexpected query: %v", q)
	}

	gitRaw := buildGitWorkbenchWindowURL("berth", `C:\workspace\berth`, "main", "Berth")
	gitParsed, err := url.ParseRequestURI(gitRaw)
	if err != nil {
		t.Fatalf("parse git url: %v", err)
	}
	if gitParsed.Query().Get("view") != "git-workbench" || gitParsed.Query().Get("dir") != `C:\workspace\berth` {
		t.Fatalf("unexpected git query: %v", gitParsed.Query())
	}

	dbRaw := buildProjectDBWindowURL("berth", `C:\workspace\berth`, "Berth")
	dbParsed, err := url.ParseRequestURI(dbRaw)
	if err != nil {
		t.Fatalf("parse db url: %v", err)
	}
	if dbParsed.Query().Get("view") != "project-db" || dbParsed.Query().Get("dir") != `C:\workspace\berth` {
		t.Fatalf("unexpected db query: %v", dbParsed.Query())
	}
}

func TestResolveMainWindowMinWidth(t *testing.T) {
	if got := resolveMainWindowMinWidth(false, 1920); got != 699 {
		t.Fatalf("expected closed min width 699 on 1920 work area, got %d", got)
	}
	if got := resolveMainWindowMinWidth(true, 1920); got != 1079 {
		t.Fatalf("expected expanded min width 1079 on 1920 work area, got %d", got)
	}
	if got := resolveMainWindowMinWidth(true, 1024); got != 1023 || got%2 == 0 {
		t.Fatalf("expected odd clamped min width 1023 on 1024 work area, got %d", got)
	}
	if got := resolveMainWindowMinWidth(false, 1024); got != 699 {
		t.Fatalf("expected closed min width 699 on 1024 work area, got %d", got)
	}
}

func TestPlanRightPaneAccordionOpenAndClose(t *testing.T) {
	work := application.Rect{X: 0, Y: 0, Width: 1920, Height: 1080}

	t.Run("compact user window expands outward by paneWidth and collapses symmetrically", func(t *testing.T) {
		work3K := application.Rect{X: 0, Y: 0, Width: 3072, Height: 1680}
		cur := application.Rect{X: 555, Y: 341, Width: 699, Height: 1012}
		plan := planRightPaneAccordionOpen(cur, work3K, 521)
		if !plan.Changed || plan.DeltaW != 521 || plan.ShiftX != 0 {
			t.Fatalf("unexpected compact accordion open plan: %+v", plan)
		}
		if plan.Target != (application.Rect{X: 555, Y: 341, Width: 1220, Height: 1012}) {
			t.Fatalf("unexpected open target: %+v", plan.Target)
		}

		anchor := windowGeometry{X: cur.X, Y: cur.Y, Width: cur.Width, Height: cur.Height}
		closedTarget, closedChanged := planRightPaneAccordionClose(plan.Target, work3K, anchor, plan.DeltaW, plan.ShiftX)
		if !closedChanged || closedTarget != cur {
			t.Fatalf("expected symmetric close back to %+v, got changed=%v target=%+v", cur, closedChanged, closedTarget)
		}
	})

	t.Run("wide window also expands outward and collapses cleanly back", func(t *testing.T) {
		cur := application.Rect{X: 100, Y: 80, Width: 1200, Height: 821}
		plan := planRightPaneAccordionOpen(cur, work, 521)
		if !plan.Changed || plan.DeltaW != 521 || plan.ShiftX != 0 {
			t.Fatalf("unexpected wide open plan: %+v", plan)
		}
		if plan.Target != (application.Rect{X: 100, Y: 80, Width: 1721, Height: 821}) {
			t.Fatalf("unexpected wide target: %+v", plan.Target)
		}

		anchor := windowGeometry{X: cur.X, Y: cur.Y, Width: cur.Width, Height: cur.Height}
		closedTarget, closedChanged := planRightPaneAccordionClose(plan.Target, work, anchor, plan.DeltaW, plan.ShiftX)
		if !closedChanged || closedTarget != cur {
			t.Fatalf("expected wide window close back to %+v, got changed=%v target=%+v", cur, closedChanged, closedTarget)
		}
	})

	t.Run("near screen right edge shifts left on open and shifts right symmetrically on close", func(t *testing.T) {
		cur := application.Rect{X: 1200, Y: 80, Width: 699, Height: 821}
		plan := planRightPaneAccordionOpen(cur, work, 521)
		if !plan.Changed || plan.DeltaW != 521 || plan.ShiftX != 500 {
			t.Fatalf("unexpected near-right plan: %+v", plan)
		}
		// 1920 - 1220 = 700, ShiftX = 1200 - 700 = 500
		if plan.Target != (application.Rect{X: 700, Y: 80, Width: 1220, Height: 821}) {
			t.Fatalf("unexpected shifted target: %+v", plan.Target)
		}

		anchor := windowGeometry{X: cur.X, Y: cur.Y, Width: cur.Width, Height: cur.Height}
		closedTarget, closedChanged := planRightPaneAccordionClose(plan.Target, work, anchor, plan.DeltaW, plan.ShiftX)
		if !closedChanged || closedTarget != cur {
			t.Fatalf("expected close to restore X=1200 Width=699, got changed=%v target=%+v", closedChanged, closedTarget)
		}
	})

	t.Run("manual window resize while open preserves user delta on close", func(t *testing.T) {
		cur := application.Rect{X: 555, Y: 341, Width: 699, Height: 1012}
		plan := planRightPaneAccordionOpen(cur, work, 521)
		anchor := windowGeometry{X: cur.X, Y: cur.Y, Width: cur.Width, Height: cur.Height}
		userResized := application.Rect{X: 555, Y: 341, Width: 1320, Height: 1012} // +100px wider
		closedTarget, closedChanged := planRightPaneAccordionClose(userResized, work, anchor, plan.DeltaW, plan.ShiftX)
		if !closedChanged || closedTarget.Width != 799 || closedTarget.X != 555 {
			t.Fatalf("expected user +100px delta preserved -> Width=799, got changed=%v target=%+v", closedChanged, closedTarget)
		}
	})

	t.Run("clamps deltaW to available screen work area and closes accurately", func(t *testing.T) {
		smallWork := application.Rect{X: 0, Y: 0, Width: 1120, Height: 720}
		cur := application.Rect{X: 50, Y: 40, Width: 821, Height: 650}
		plan := planRightPaneAccordionOpen(cur, smallWork, 521)
		if !plan.Changed || plan.DeltaW != 299 || plan.ShiftX != 50 {
			t.Fatalf("unexpected clamped plan: %+v", plan)
		}
		if plan.Target != (application.Rect{X: 0, Y: 40, Width: 1120, Height: 650}) {
			t.Fatalf("expected clamped work width target, got %+v", plan.Target)
		}

		anchor := windowGeometry{X: cur.X, Y: cur.Y, Width: cur.Width, Height: cur.Height}
		closedTarget, closedChanged := planRightPaneAccordionClose(plan.Target, smallWork, anchor, plan.DeltaW, plan.ShiftX)
		if !closedChanged || closedTarget != cur {
			t.Fatalf("expected clamped close back to %+v, got changed=%v target=%+v", cur, closedChanged, closedTarget)
		}
	})

	t.Run("paneWidth defaults for <=0 and clamps below 381", func(t *testing.T) {
		cur := application.Rect{X: 100, Y: 80, Width: 821, Height: 821}
		planDefault := planRightPaneAccordionOpen(cur, work, 0)
		if !planDefault.Changed || planDefault.DeltaW != 521 || planDefault.Target.Width != 1342 {
			t.Fatalf("expected default +521 -> 1342, got %+v", planDefault)
		}

		planMin := planRightPaneAccordionOpen(cur, work, 200)
		if !planMin.Changed || planMin.DeltaW != 381 || planMin.Target.Width != 1202 {
			t.Fatalf("expected min +381 -> 1202, got %+v", planMin)
		}
	})
}

func TestNormalizeMainWindowGeometryForSave(t *testing.T) {
	svc := &Service{}
	plain := svc.normalizeMainWindowGeometryForSave(555, 341, 699, 1012)
	if plain != (windowGeometry{X: 555, Y: 341, Width: 699, Height: 1012}) {
		t.Fatalf("expected unexpanded geometry unchanged, got %+v", plain)
	}

	svc.rightPaneExpanded = true
	svc.rightPaneDeltaW = 521
	svc.rightPaneShiftX = 200
	base := svc.normalizeMainWindowGeometryForSave(355, 341, 1220, 1012)
	if base != (windowGeometry{X: 555, Y: 341, Width: 699, Height: 1012}) {
		t.Fatalf("expected normalized base geometry {555, 341, 699, 1012}, got %+v", base)
	}
}

func TestInterpolateRect(t *testing.T) {
	from := application.Rect{X: 555, Y: 341, Width: 699, Height: 1012}
	to := application.Rect{X: 555, Y: 341, Width: 1220, Height: 1012}

	if got := interpolateRect(from, to, 0); got != from {
		t.Fatalf("expected t=0 exact from %+v, got %+v", from, got)
	}
	if got := interpolateRect(from, to, 1); got != to {
		t.Fatalf("expected t=1 exact to %+v, got %+v", to, got)
	}
	mid := interpolateRect(from, to, 0.5)
	if mid.Width <= from.Width || mid.Width >= to.Width {
		t.Fatalf("expected monotonic mid width between %d and %d, got %d", from.Width, to.Width, mid.Width)
	}
}

func TestSyncMainWindowRightPaneHeadless(t *testing.T) {
	svc := &Service{}
	if err := svc.SyncMainWindowRightPane(true, 521); err != nil {
		t.Fatalf("expected nil error in headless open, got %v", err)
	}
	if err := svc.SyncMainWindowRightPane(false, 0); err != nil {
		t.Fatalf("expected nil error in headless close, got %v", err)
	}
}

func TestHostAndToolWindowURLBuilders(t *testing.T) {
	hostRaw := buildHostWindowURL("prod-hk-1", "docker", "香港生产节点")
	hostParsed, err := url.ParseRequestURI(hostRaw)
	if err != nil {
		t.Fatalf("parse host url: %v", err)
	}
	hq := hostParsed.Query()
	if hq.Get("view") != "host" || hq.Get("id") != "prod-hk-1" || hq.Get("tab") != "docker" || hq.Get("title") != "香港生产节点" {
		t.Fatalf("unexpected host query: %v", hq)
	}

	backupRaw := buildSSHBackupWindowURL("prod-hk-1")
	backupParsed, err := url.ParseRequestURI(backupRaw)
	if err != nil || backupParsed.Query().Get("view") != "ssh-backup" || backupParsed.Query().Get("host") != "prod-hk-1" {
		t.Fatalf("unexpected backup url: %q (%v)", backupRaw, err)
	}

	netRaw := buildSSHNetworkWindowURL("prod-hk-1")
	netParsed, err := url.ParseRequestURI(netRaw)
	if err != nil || netParsed.Query().Get("view") != "ssh-network" || netParsed.Query().Get("host") != "prod-hk-1" {
		t.Fatalf("unexpected network url: %q (%v)", netRaw, err)
	}

	spaceRaw := buildSpaceWindowURL("recycle")
	spaceParsed, err := url.ParseRequestURI(spaceRaw)
	if err != nil || spaceParsed.Query().Get("view") != "space" || spaceParsed.Query().Get("tab") != "recycle" {
		t.Fatalf("unexpected space url: %q (%v)", spaceRaw, err)
	}
}

func TestConsumePendingDockBack(t *testing.T) {
	svc := &Service{
		pendingDockBack: &DockBackPayload{
			Workspace:  "hosts",
			EntityType: "host",
			EntityID:   "hk-1",
			Tab:        "docker",
			Title:      "HK-1",
		},
	}
	first := svc.ConsumePendingDockBack()
	if first == nil || first.EntityID != "hk-1" || first.Tab != "docker" {
		t.Fatalf("expected pending dock-back payload on first consume, got %+v", first)
	}
	if second := svc.ConsumePendingDockBack(); second != nil {
		t.Fatalf("expected pendingDockBack to be cleared after consume, got %+v", second)
	}
}
