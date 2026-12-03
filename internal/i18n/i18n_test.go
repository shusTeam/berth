package i18n

import (
	"strings"
	"testing"
)

func TestCatalogCompletenessAndPlaceholders(t *testing.T) {
	zh := catalog[LocaleZhCN]
	en := catalog[LocaleEnUS]
	if len(zh) == 0 || len(en) == 0 {
		t.Fatal("catalogs must not be empty")
	}
	for k, zhVal := range zh {
		enVal, ok := en[k]
		if !ok {
			t.Fatalf("missing key %q in en-US catalog", k)
		}
		if strings.Count(zhVal, "%s") != strings.Count(enVal, "%s") {
			t.Fatalf("placeholder mismatch for key %q: zh=%q en=%q", k, zhVal, enVal)
		}
	}
	for k := range en {
		if _, ok := zh[k]; !ok {
			t.Fatalf("extra key %q in en-US catalog missing from zh-CN", k)
		}
	}
}

func TestNormalizeAndSetPref(t *testing.T) {
	cases := map[string]string{
		"":        PrefSystem,
		"system":  PrefSystem,
		"auto":    PrefSystem,
		"zh":      LocaleZhCN,
		"zh-CN":   LocaleZhCN,
		"zh_CN":   LocaleZhCN,
		"zh-Hans": LocaleZhCN,
		"en":      LocaleEnUS,
		"en-US":   LocaleEnUS,
		"en_GB":   LocaleEnUS,
		"unknown": PrefSystem,
	}
	for raw, want := range cases {
		if got := NormalizePref(raw); got != want {
			t.Fatalf("NormalizePref(%q) = %q, want %q", raw, got, want)
		}
	}

	orig := CurrentPref()
	t.Cleanup(func() { SetPref(orig) })

	if got := SetPref("en-US"); got != LocaleEnUS {
		t.Fatalf("SetPref(en-US) = %q, want en-US", got)
	}
	if T("statusbar.open") != "Open Berth" {
		t.Fatalf("expected English translation, got %q", T("statusbar.open"))
	}
	if got := SetPref("zh-CN"); got != LocaleZhCN {
		t.Fatalf("SetPref(zh-CN) = %q, want zh-CN", got)
	}
	if T("statusbar.open") != "打开 Berth" {
		t.Fatalf("expected Chinese translation, got %q", T("statusbar.open"))
	}
}

func TestDetectSystemLocaleWithOverride(t *testing.T) {
	t.Setenv("BERTH_LOCALE", "en-US")
	if got := DetectSystemLocale(); got != LocaleEnUS {
		t.Fatalf("expected en-US with BERTH_LOCALE override, got %q", got)
	}
	t.Setenv("BERTH_LOCALE", "zh-CN")
	if got := DetectSystemLocale(); got != LocaleZhCN {
		t.Fatalf("expected zh-CN with BERTH_LOCALE override, got %q", got)
	}
}
