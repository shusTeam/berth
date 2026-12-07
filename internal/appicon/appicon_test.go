package appicon

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

var fakePNG = mustPNG(IconSize, IconSize)

func mustPNG(w, h int) []byte {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	img.Set(0, 0, color.RGBA{R: 255, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		panic(err)
	}
	return buf.Bytes()
}

type fakeExtractor struct {
	calls atomic.Int32
	last  atomic.Value
	err   error
}

func (f *fakeExtractor) extract(_ context.Context, path string) ([]byte, error) {
	f.calls.Add(1)
	f.last.Store(path)
	if f.err != nil {
		return nil, f.err
	}
	return fakePNG, nil
}

func newTestService(t *testing.T, capacity int) (*Service, *fakeExtractor) {
	t.Helper()
	fx := &fakeExtractor{}
	return New(Options{Capacity: capacity, Extract: fx.extract}), fx
}

func iconURL(path string) string {
	return RoutePath + "?" + url.Values{QueryParam: {path}}.Encode()
}

func do(t *testing.T, h http.Handler, method, target string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, target, nil))
	return rec
}

func TestMissingExecutableReturns404(t *testing.T) {
	svc, fx := newTestService(t, 0)
	missing := filepath.Join(t.TempDir(), targetName("不存在"))
	rec := do(t, svc, http.MethodGet, iconURL(missing))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	if fx.calls.Load() != 0 {
		t.Fatalf("extractor called %d times for missing file", fx.calls.Load())
	}
}

func TestUnicodeAndSpacePathServesPNG(t *testing.T) {
	svc, fx := newTestService(t, 0)
	dir := filepath.Join(t.TempDir(), "图标 测试 dir")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	target := makeTarget(t, dir, "应用 程序 (x86)")
	rec := do(t, svc, http.MethodGet, iconURL(target))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	h := rec.Header()
	if h.Get("Content-Type") != "image/png" || h.Get("Cache-Control") != CacheControl || h.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("unexpected headers: %v", h)
	}
	if !bytes.Equal(rec.Body.Bytes(), fakePNG) {
		t.Fatal("body is not the extracted PNG")
	}
	want, _ := Normalize(target)
	if got := fx.last.Load(); got != want {
		t.Fatalf("extractor path = %q, want %q", got, want)
	}
}

func TestHeadOmitsBody(t *testing.T) {
	svc, _ := newTestService(t, 0)
	target := makeTarget(t, t.TempDir(), "head")
	rec := do(t, svc, http.MethodHead, iconURL(target))
	if rec.Code != http.StatusOK || rec.Body.Len() != 0 || rec.Header().Get("Content-Length") == "" {
		t.Fatalf("HEAD: status=%d body=%d headers=%v", rec.Code, rec.Body.Len(), rec.Header())
	}
}

func TestNonExecutableReturns404(t *testing.T) {
	svc, fx := newTestService(t, 0)
	dir := t.TempDir()
	plain := makePlainFile(t, dir, "readme")
	for _, p := range []string{plain, dir} {
		if rec := do(t, svc, http.MethodGet, iconURL(p)); rec.Code != http.StatusNotFound {
			t.Fatalf("%q: status = %d, want 404", p, rec.Code)
		}
	}
	if fx.calls.Load() != 0 {
		t.Fatalf("extractor called for non-executable targets")
	}
}

func TestExtractFailureReturns404AndIsNotCached(t *testing.T) {
	svc, fx := newTestService(t, 0)
	fx.err = errors.New("boom")
	target := makeTarget(t, t.TempDir(), "broken")
	for range 2 {
		if rec := do(t, svc, http.MethodGet, iconURL(target)); rec.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", rec.Code)
		}
	}
	if fx.calls.Load() != 2 || svc.cached() != 0 {
		t.Fatalf("calls=%d cached=%d, want 2/0", fx.calls.Load(), svc.cached())
	}
}

func TestEmptyExtractResultReturns404(t *testing.T) {
	svc := New(Options{Extract: func(context.Context, string) ([]byte, error) { return nil, nil }})
	target := makeTarget(t, t.TempDir(), "empty")
	if rec := do(t, svc, http.MethodGet, iconURL(target)); rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
}

func TestInvalidParams(t *testing.T) {
	svc, fx := newTestService(t, 0)
	target := makeTarget(t, t.TempDir(), "ok")
	cases := map[string]string{
		"missing":   RoutePath,
		"other key": RoutePath + "?path=" + url.QueryEscape(target),
		"duplicate": RoutePath + "?" + url.Values{QueryParam: {target, target}}.Encode(),
		"empty":     iconURL(""),
		"relative":  iconURL(targetName("rel")),
		"dot rel":   iconURL("." + string(filepath.Separator) + targetName("rel")),
		"nul":       iconURL(target + "\x00"),
		"too long":  iconURL(string(bytes.Repeat([]byte{'a'}, maxPathLen+1))),
	}
	for name, target := range cases {
		if rec := do(t, svc, http.MethodGet, target); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400", name, rec.Code)
		}
	}
	if rec := do(t, svc, http.MethodPost, iconURL(target)); rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") == "" {
		t.Errorf("POST: status = %d, want 405 with Allow", rec.Code)
	}
	if fx.calls.Load() != 0 {
		t.Fatalf("extractor called for invalid input")
	}
}

func TestCacheHitSkipsExtractor(t *testing.T) {
	svc, fx := newTestService(t, 0)
	target := makeTarget(t, t.TempDir(), "cached")
	for range 3 {
		if rec := do(t, svc, http.MethodGet, iconURL(target)); rec.Code != http.StatusOK {
			t.Fatalf("status = %d", rec.Code)
		}
	}
	// 未规范化写法（带 `..`）命中同一缓存槽。
	dir, base := filepath.Split(target)
	alias := filepath.Join(dir, "sub") + string(filepath.Separator) + ".." + string(filepath.Separator) + base
	if rec := do(t, svc, http.MethodGet, iconURL(alias)); rec.Code != http.StatusOK {
		t.Fatalf("alias status = %d", rec.Code)
	}
	if fx.calls.Load() != 1 {
		t.Fatalf("extractor calls = %d, want 1 (cache hit)", fx.calls.Load())
	}
	// 文件变化（修改时间）后重新提取。
	future := time.Now().Add(time.Hour)
	if err := os.Chtimes(target, future, future); err != nil {
		t.Fatal(err)
	}
	do(t, svc, http.MethodGet, iconURL(target))
	if fx.calls.Load() != 2 || svc.cached() != 1 {
		t.Fatalf("after mtime change: calls=%d cached=%d, want 2/1", fx.calls.Load(), svc.cached())
	}
}

func TestCacheEvictsLeastRecentlyUsed(t *testing.T) {
	svc, fx := newTestService(t, 2)
	dir := t.TempDir()
	a, b, c := makeTarget(t, dir, "a"), makeTarget(t, dir, "b"), makeTarget(t, dir, "c")
	for _, p := range []string{a, b, a, c} { // c 挤掉最久未用的 b
		do(t, svc, http.MethodGet, iconURL(p))
	}
	if svc.cached() != 2 || fx.calls.Load() != 3 {
		t.Fatalf("cached=%d calls=%d, want 2/3", svc.cached(), fx.calls.Load())
	}
	do(t, svc, http.MethodGet, iconURL(a))
	if fx.calls.Load() != 3 {
		t.Fatalf("a should still be cached")
	}
	do(t, svc, http.MethodGet, iconURL(b))
	if fx.calls.Load() != 4 {
		t.Fatalf("b should have been evicted")
	}
}

func TestMiddlewarePassesOtherPaths(t *testing.T) {
	svc, _ := newTestService(t, 0)
	var hit bool
	h := svc.Middleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hit = true
		w.WriteHeader(http.StatusTeapot)
	}))
	if rec := do(t, h, http.MethodGet, "/index.html"); rec.Code != http.StatusTeapot || !hit {
		t.Fatalf("pass-through failed: %d", rec.Code)
	}
	hit = false
	if rec := do(t, h, http.MethodGet, RoutePath); rec.Code != http.StatusBadRequest || hit {
		t.Fatalf("route not intercepted: %d", rec.Code)
	}
	if rec := do(t, h, http.MethodGet, RoutePath+"/x"); rec.Code != http.StatusTeapot {
		t.Fatalf("sub path should pass through: %d", rec.Code)
	}
}

func TestBundleRoot(t *testing.T) {
	cases := map[string]string{
		"/Applications/Foo.app/Contents/MacOS/Foo":                           "/Applications/Foo.app",
		"/Applications/Foo.app":                                              "/Applications/Foo.app",
		"/Applications/Foo Bar 应用.app/Contents/MacOS/x":                      "/Applications/Foo Bar 应用.app",
		"/Applications/Foo.app/Contents/Frameworks/Bar.app/Contents/MacOS/b": "/Applications/Foo.app",
		"/opt/.app/Foo.app/Contents/MacOS/Foo":                               "/opt/.app/Foo.app",
		"/usr/local/bin/node":                                                "",
		"/opt/.app/bin/x":                                                    "",
		"/opt/my.application/bin/x":                                          "",
		"/opt/x.apps/bin/x":                                                  "",
	}
	for in, want := range cases {
		if got := bundleRoot(in); got != want {
			t.Errorf("bundleRoot(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestRGBAFromPremulBGRA(t *testing.T) {
	// 两像素：半透明红（预乘）+ 脏像素（颜色 > alpha）。
	img := rgbaFromPremulBGRA([]byte{0, 0, 128, 128, 200, 0, 0, 100}, 2, 1)
	if got := img.RGBAAt(0, 0); got != (color.RGBA{R: 128, A: 128}) {
		t.Fatalf("pixel0 = %v", got)
	}
	if got := img.RGBAAt(1, 0); got != (color.RGBA{B: 100, A: 100}) {
		t.Fatalf("pixel1 not clamped: %v", got)
	}
	// 全 alpha=0 视为不透明位图。
	img = rgbaFromPremulBGRA([]byte{10, 20, 30, 0}, 1, 1)
	if got := img.RGBAAt(0, 0); got != (color.RGBA{R: 30, G: 20, B: 10, A: 255}) {
		t.Fatalf("opaque fallback = %v", got)
	}
	// 缓冲不足时返回空白图而非越界。
	if img = rgbaFromPremulBGRA([]byte{1, 2}, 4, 4); img.Bounds().Dx() != 4 {
		t.Fatal("short buffer")
	}
}

func TestEncodeIconPNGScalesToIconSize(t *testing.T) {
	for _, sz := range [][2]int{{IconSize, IconSize}, {48, 48}, {64, 16}, {16, 64}} {
		data, err := encodeIconPNG(image.NewRGBA(image.Rect(0, 0, sz[0], sz[1])))
		if err != nil {
			t.Fatal(err)
		}
		cfg, err := png.DecodeConfig(bytes.NewReader(data))
		if err != nil || cfg.Width != IconSize || cfg.Height != IconSize {
			t.Fatalf("%v: got %dx%d err=%v", sz, cfg.Width, cfg.Height, err)
		}
	}
	if _, err := encodeIconPNG(image.NewRGBA(image.Rect(0, 0, 0, 0))); err == nil {
		t.Fatal("empty image should fail")
	}
}
