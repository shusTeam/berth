package desktop

import (
	"sync"
	"testing"

	"berth/internal/core"
	"berth/internal/i18n"
)

func TestSaveAppearanceAndSetLocaleMergeAndPersistAcrossRestart(t *testing.T) {
	dataDir := t.TempDir()
	eng, err := core.NewEngine(core.EngineOptions{DataDir: dataDir, HomeDir: dataDir})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	svc := NewService(eng)
	t.Cleanup(func() {
		_ = eng.Close()
		i18n.SetPref(i18n.PrefSystem)
	})

	// Switch locale to en-US, then save visual fields with empty Locale (how visual queue submits).
	if err := svc.SetLocale(i18n.LocaleEnUS); err != nil {
		t.Fatalf("SetLocale: %v", err)
	}
	visualOnly := defaultAppearance()
	visualOnly.Locale = ""
	visualOnly.TextSize = 110
	visualOnly.CompactRows = true
	if err := svc.SaveAppearance(visualOnly); err != nil {
		t.Fatalf("SaveAppearance: %v", err)
	}

	got := svc.GetAppearance()
	if got.TextSize != 110 || !got.CompactRows || got.Locale != i18n.LocaleEnUS {
		t.Fatalf("expected merged visual + en-US locale, got %+v", got)
	}

	// Simulate app restart with fresh Service from same DataDir.
	_ = eng.Close()
	eng2, err := core.NewEngine(core.EngineOptions{DataDir: dataDir, HomeDir: dataDir})
	if err != nil {
		t.Fatalf("NewEngine restart: %v", err)
	}
	defer func() { _ = eng2.Close() }()
	svc2 := NewService(eng2)
	afterRestart := svc2.GetAppearance()
	if afterRestart.TextSize != 110 || !afterRestart.CompactRows || afterRestart.Locale != i18n.LocaleEnUS {
		t.Fatalf("expected state preserved after restart, got %+v", afterRestart)
	}
}

func TestSaveAppearanceAndSetLocaleConcurrentSerialization(t *testing.T) {
	dataDir := t.TempDir()
	eng, err := core.NewEngine(core.EngineOptions{DataDir: dataDir, HomeDir: dataDir})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	svc := NewService(eng)
	t.Cleanup(func() {
		_ = eng.Close()
		i18n.SetPref(i18n.PrefSystem)
	})

	if err := svc.SetLocale(i18n.LocaleEnUS); err != nil {
		t.Fatalf("SetLocale: %v", err)
	}

	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(3)
		go func(iter int) {
			defer wg.Done()
			p := defaultAppearance()
			p.Locale = ""
			if iter%2 == 0 {
				p.TextSize = 110
			} else {
				p.TextSize = 120
			}
			p.CompactRows = true
			if wErr := svc.SaveAppearance(p); wErr != nil {
				t.Errorf("SaveAppearance: %v", wErr)
			}
		}(i)
		go func() {
			defer wg.Done()
			if lErr := svc.SetLocale(i18n.LocaleEnUS); lErr != nil {
				t.Errorf("SetLocale: %v", lErr)
			}
		}()
		go func(iter int) {
			defer wg.Done()
			svc.SetStripPlace(iter % 2)
		}(i)
	}
	wg.Wait()

	final := svc.GetAppearance()
	if final.Locale != i18n.LocaleEnUS || !final.CompactRows {
		t.Fatalf("expected en-US locale and compact_rows preserved under concurrency, got %+v", final)
	}
}

func TestWindowRenderTierPersistsAcrossAppearanceWrites(t *testing.T) {
	dataDir := t.TempDir()
	eng, err := core.NewEngine(core.EngineOptions{DataDir: dataDir, HomeDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = eng.Close(); i18n.SetPref(i18n.PrefSystem) })
	svc := NewService(eng)
	if svc.GetAppearance().RenderTier != "" {
		t.Fatal("渲染档旧配置应允许为空")
	}
	for _, tier := range []string{"auto", "high", "low"} {
		if err := svc.SetWindowRenderTier(tier); err != nil {
			t.Fatal(err)
		}
		if got := NewService(eng).GetAppearance().RenderTier; got != tier {
			t.Fatalf("持久化渲染档 %q，期望 %q", got, tier)
		}
	}
	for _, invalid := range []string{"", "standard", " LOW "} {
		if err := svc.SetWindowRenderTier(invalid); err == nil {
			t.Fatalf("接受了无效渲染档 %q", invalid)
		}
	}
	prefs := defaultAppearance()
	prefs.TextSize = 110
	if err := svc.SaveAppearance(prefs); err != nil {
		t.Fatal(err)
	}
	if got := NewService(eng).GetAppearance(); got.RenderTier != "low" || got.TextSize != 110 {
		t.Fatalf("渲染档或外观字段丢失：%+v", got)
	}
}

func TestResolveRenderTier(t *testing.T) {
	for _, tt := range []struct {
		pref, normal, saver string
	}{
		{"", "high", "low"}, {"auto", "high", "low"},
		{"high", "high", "high"}, {"low", "low", "low"},
	} {
		if normal, saver := resolveRenderTier(tt.pref, false), resolveRenderTier(tt.pref, true); normal != tt.normal || saver != tt.saver {
			t.Errorf("%q：普通 %q，省电 %q", tt.pref, normal, saver)
		}
	}
}

func TestCheckPowerRenderTierDetectsSaverTransitions(t *testing.T) {
	dataDir := t.TempDir()
	eng, err := core.NewEngine(core.EngineOptions{DataDir: dataDir, HomeDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	origPower := powerStateFn
	t.Cleanup(func() {
		powerStateFn = origPower
		_ = eng.Close()
		i18n.SetPref(i18n.PrefSystem)
	})

	svc := NewService(eng)
	saver := false
	powerStateFn = func() core.PowerState { return core.PowerState{Saver: saver} }

	if err := svc.SetWindowRenderTier("auto"); err != nil {
		t.Fatal(err)
	}
	if svc.GetAppearance().EffectiveRenderTier != "high" {
		t.Fatalf("expected initial auto effective=high, got %+v", svc.GetAppearance())
	}
	if svc.checkPowerRenderTier() {
		t.Fatal("first baseline check must initialize without firing spurious transition")
	}

	saver = true
	if !svc.checkPowerRenderTier() {
		t.Fatal("expected auto mode to detect saver transition to low")
	}
	if svc.GetAppearance().EffectiveRenderTier != "low" {
		t.Fatalf("expected effective=low on battery saver, got %+v", svc.GetAppearance())
	}

	if err := svc.SetWindowRenderTier("high"); err != nil {
		t.Fatal(err)
	}
	saver = false
	if svc.checkPowerRenderTier() {
		t.Fatal("explicit high mode should not transition on saver change")
	}

	if err := svc.SetWindowRenderTier("auto"); err != nil {
		t.Fatal(err)
	}
	// Simulate saver toggling right before a secondary window opens (before polling tick).
	saver = true
	next := svc.effectiveRenderTier()
	svc.appearanceMu.Lock()
	prev := svc.lastEffectiveRenderTier
	svc.appearanceMu.Unlock()
	if prev != "high" || next != "low" {
		t.Fatalf("expected pre-tick saver change prev=high next=low, got prev=%q next=%q", prev, next)
	}
}
