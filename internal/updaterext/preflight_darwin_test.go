//go:build darwin

package updaterext

import "testing"

func TestPreflightDarwinEdgeCases(t *testing.T) {
	url := "https://github.com/shusTeam/berth/releases"

	tr := preflightDarwinPath("/private/var/folders/xx/AppTranslocation/ABC/d/Berth.app/Contents/MacOS/Berth", url, func(string) bool { return true })
	if tr.CanUpdate || tr.ReasonCode != "darwin_translocated" {
		t.Fatalf("expected darwin_translocated, got %+v", tr)
	}

	vol := preflightDarwinPath("/Volumes/Berth/Berth.app/Contents/MacOS/Berth", url, func(string) bool { return true })
	if vol.CanUpdate || vol.ReasonCode != "darwin_readonly_volume" {
		t.Fatalf("expected darwin_readonly_volume, got %+v", vol)
	}

	raw := preflightDarwinPath("/usr/local/bin/berth", url, func(string) bool { return true })
	if raw.CanUpdate || raw.ReasonCode != "darwin_not_bundle" {
		t.Fatalf("expected darwin_not_bundle, got %+v", raw)
	}

	ro := preflightDarwinPath("/Applications/Berth.app/Contents/MacOS/Berth", url, func(string) bool { return false })
	if ro.CanUpdate || ro.ReasonCode != "not_writable" {
		t.Fatalf("expected not_writable, got %+v", ro)
	}

	ok := preflightDarwinPath("/Applications/Berth.app/Contents/MacOS/Berth", url, func(string) bool { return true })
	if !ok.CanUpdate || ok.TargetPath != "/Applications/Berth.app" {
		t.Fatalf("expected writable .app target, got %+v", ok)
	}
}
