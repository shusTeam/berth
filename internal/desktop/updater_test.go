package desktop

import (
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"berth/internal/core"
	"berth/internal/safety"
	"berth/internal/updaterext"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/updater"
)

func TestResolveEffectiveUpdaterChannel(t *testing.T) {
	if got := ResolveEffectiveUpdaterChannel("rc"); got != "rc" {
		t.Fatalf("expected rc, got %q", got)
	}
	if got := ResolveEffectiveUpdaterChannel("stable"); got != "stable" {
		t.Fatalf("expected stable, got %q", got)
	}
	auto := ResolveEffectiveUpdaterChannel("auto")
	if auto != "rc" && auto != "stable" {
		t.Fatalf("unexpected auto effective channel: %q", auto)
	}
}

func TestUpdaterPrefsPersistenceAndSkip(t *testing.T) {
	dataDir := t.TempDir()
	eng, err := core.NewEngine(core.EngineOptions{DataDir: dataDir, HomeDir: dataDir})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	t.Cleanup(func() { _ = eng.Close() })

	svc := NewService(eng)
	snap := svc.GetUpdaterSnapshot()
	if snap.Prefs.Channel != "auto" || !snap.Prefs.AutoCheck {
		t.Fatalf("expected default auto prefs, got %+v", snap.Prefs)
	}

	updated, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "rc", AutoCheck: false})
	if err != nil {
		t.Fatalf("SetUpdaterPrefs: %v", err)
	}
	if updated.Prefs.Channel != "rc" || updated.Prefs.AutoCheck || updated.EffectiveChannel != "rc" {
		t.Fatalf("unexpected updated prefs snapshot: %+v", updated)
	}

	skipped, err := svc.SkipAppUpdateVersion("0.2.0-rc.1")
	if err != nil {
		t.Fatalf("SkipAppUpdateVersion: %v", err)
	}
	if skipped.Prefs.SkippedVersion != "0.2.0-rc.1" {
		t.Fatalf("expected skipped version saved, got %+v", skipped.Prefs)
	}

	cleared, err := svc.ClearSkippedUpdateVersion()
	if err != nil {
		t.Fatalf("ClearSkippedUpdateVersion: %v", err)
	}
	if cleared.Prefs.SkippedVersion != "" {
		t.Fatalf("expected skipped version cleared, got %+v", cleared.Prefs)
	}

	// Unconfirmed write operations must be blocked by safety.RequireConfirmed
	if err := svc.DownloadAppUpdate("0.2.0-rc.1", false); err == nil {
		t.Fatal("expected unconfirmed DownloadAppUpdate to fail")
	}
	if err := svc.RestartToApplyUpdate(false); err == nil {
		t.Fatal("expected unconfirmed RestartToApplyUpdate to fail")
	}

	// Sandbox mode preflight blocks updates even when confirmed
	svc.sandbox = true
	err = svc.DownloadAppUpdate("0.2.0-rc.1", true)
	if err == nil || safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected sandbox DownloadAppUpdate to return ExitBlocked, got %v", err)
	}
}

func TestDecodeEventPayload(t *testing.T) {
	var rel updater.Release
	direct := &application.CustomEvent{Data: updater.Release{Version: "0.2.0-rc.1"}}
	if !decodeEventPayload(direct, &rel) || rel.Version != "0.2.0-rc.1" {
		t.Fatalf("failed to decode direct struct payload: %+v", rel)
	}

	rel = updater.Release{}
	ptr := &application.CustomEvent{Data: &updater.Release{Version: "0.2.0-rc.2"}}
	if !decodeEventPayload(ptr, &rel) || rel.Version != "0.2.0-rc.2" {
		t.Fatalf("failed to decode pointer payload: %+v", rel)
	}

	rel = updater.Release{}
	mapped := &application.CustomEvent{Data: map[string]any{"version": "0.2.0-rc.3"}}
	if !decodeEventPayload(mapped, &rel) || rel.Version != "0.2.0-rc.3" {
		t.Fatalf("failed to decode map payload: %+v", rel)
	}

	var prog updater.Progress
	sliced := &application.CustomEvent{Data: []any{updater.Progress{Written: 512, Total: 1024}}}
	if !decodeEventPayload(sliced, &prog) || prog.Written != 512 || prog.Total != 1024 {
		t.Fatalf("failed to decode single-element slice payload: %+v", prog)
	}
}

func TestWindowsInstallerNSISUninstallSafe(t *testing.T) {
	nsiPath := filepath.Join("..", "..", "build", "windows", "installer.nsi")
	raw, err := os.ReadFile(nsiPath)
	if err != nil {
		t.Fatalf("ReadFile(%s): %v", nsiPath, err)
	}
	script := string(raw)

	forbidden := []string{
		`RMDir /r`,
		`Delete "$INSTDIR\*.bak"`,
		`Delete "$INSTDIR\*.old.*"`,
	}
	for _, needle := range forbidden {
		if strings.Contains(script, needle) {
			t.Fatalf("installer.nsi must not contain destructive uninstall instruction %q", needle)
		}
	}

	required := []string{
		`Delete "$INSTDIR\berth.exe"`,
		`Delete "$INSTDIR\berth.com"`,
		`Delete "$INSTDIR\uninstall.exe"`,
		`Delete "$INSTDIR\berth.exe.old.*"`,
		`Delete "$INSTDIR\berth.exe.bak"`,
		`Delete "$INSTDIR\berth.com.old.*"`,
		`Delete "$INSTDIR\berth.com.bak"`,
		`RMDir "$INSTDIR"`,
		`WriteRegDWORD HKCU "${UNINST_REG_KEY}" "PathAdded"`,
	}
	for _, needle := range required {
		if !strings.Contains(script, needle) {
			t.Fatalf("installer.nsi missing required uninstall guard %q", needle)
		}
	}
}

type fakeUpdaterHost struct{}

func (fakeUpdaterHost) Emit(string, ...any) bool         { return true }
func (fakeUpdaterHost) OnEvent(string, func(any)) func() { return func() {} }
func (fakeUpdaterHost) OpenWindow(updater.WindowOptions) updater.WindowHandle {
	return nil
}
func (fakeUpdaterHost) Quit() {}

type channelFakeProvider struct {
	mu            sync.Mutex
	channelFn     func() string
	rcRelease     *updater.Release
	stableRelease *updater.Release
	checkHook     func(channel string)
	checkHookCtx  func(ctx context.Context, channel string) error
	downloadCalls []string
}

func (p *channelFakeProvider) Name() string { return "channel-fake" }

func (p *channelFakeProvider) Check(ctx context.Context, _ updater.CheckRequest) (*updater.Release, error) {
	ch := p.channelFn()
	if p.checkHookCtx != nil {
		if err := p.checkHookCtx(ctx, ch); err != nil {
			return nil, err
		}
	}
	if p.checkHook != nil {
		p.checkHook(ch)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if ch == "rc" {
		return p.rcRelease, nil
	}
	return p.stableRelease, nil
}

func (p *channelFakeProvider) Download(_ context.Context, rel *updater.Release, dst io.Writer, _ func(int64, int64)) error {
	p.mu.Lock()
	if rel != nil {
		p.downloadCalls = append(p.downloadCalls, rel.Version)
	}
	p.mu.Unlock()
	_, err := dst.Write([]byte("fake-payload"))
	return err
}

func makeFakeRelease(version, channel string) *updater.Release {
	sum := sha256.Sum256([]byte("fake-payload"))
	return &updater.Release{
		Version:  version,
		Channel:  channel,
		Artifact: updater.Artifact{Filename: "Berth-" + version + ".zip", Size: 12},
		Verification: &updater.Verification{
			DigestAlgo: "sha256",
			Digest:     sum[:],
		},
	}
}

func TestUpdaterChannelSwitchInvalidatesOldReleaseAndBlocksCrossChannelDownload(t *testing.T) {
	dataDir := t.TempDir()
	eng, err := core.NewEngine(core.EngineOptions{DataDir: dataDir, HomeDir: dataDir})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	t.Cleanup(func() { _ = eng.Close() })

	svc := NewService(eng)
	prov := &channelFakeProvider{
		channelFn: svc.EffectiveUpdaterChannel,
		rcRelease: makeFakeRelease("99.0.0-rc.1", "rc"),
	}
	u := updater.New(fakeUpdaterHost{})
	if err := u.Init(updater.Config{
		CurrentVersion: "0.1.0",
		Providers:      []updater.Provider{prov},
		Window:         updater.WindowNone,
	}); err != nil {
		t.Fatalf("updater.Init: %v", err)
	}
	svc.updaterClientOverride = u
	svc.updaterPreflightOverride = func() updaterext.PreflightResult {
		return updaterext.PreflightResult{CanUpdate: true}
	}

	// 1. Check under RC channel -> 99.0.0-rc.1 available
	if _, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "rc", AutoCheck: false}); err != nil {
		t.Fatalf("SetUpdaterPrefs(rc): %v", err)
	}
	snapRC, err := svc.CheckForAppUpdate(false)
	if err != nil || snapRC.State != string(updater.StateAvailable) || snapRC.Release == nil || snapRC.Release.Version != "99.0.0-rc.1" {
		t.Fatalf("expected RC release available, got %+v err=%v", snapRC, err)
	}

	// 2. Switch to stable (no stable release available) -> must immediately invalidate RC release & reject DownloadAppUpdate
	snapStable, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "stable", AutoCheck: false})
	if err != nil {
		t.Fatalf("SetUpdaterPrefs(stable): %v", err)
	}
	if snapStable.EffectiveChannel != "stable" || snapStable.Release != nil || snapStable.State != string(updater.StateIdle) {
		t.Fatalf("expected switching channel to clear stale RC release and reset to idle, got %+v", snapStable)
	}
	dlErr := svc.DownloadAppUpdate("99.0.0-rc.1", true)
	if dlErr == nil || safety.ExitCodeOf(dlErr) != safety.ExitBlocked {
		t.Fatalf("expected stale RC download to be blocked after switching to stable, got %v", dlErr)
	}
	if len(prov.downloadCalls) != 0 {
		t.Fatalf("expected zero downloads of stale RC, got %+v", prov.downloadCalls)
	}

	// 3. Re-check on RC, switch to stable when stable 98.0.0 exists -> stale RC call blocked with version_mismatch; matching stable version proceeds
	if _, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "rc", AutoCheck: false}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CheckForAppUpdate(false); err != nil {
		t.Fatal(err)
	}
	prov.stableRelease = makeFakeRelease("98.0.0", "stable")
	if _, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "stable", AutoCheck: false}); err != nil {
		t.Fatal(err)
	}
	dlErr = svc.DownloadAppUpdate("99.0.0-rc.1", true)
	if dlErr == nil || safety.ExitCodeOf(dlErr) != safety.ExitBlocked {
		t.Fatalf("expected old RC expectedVersion rejected with ExitBlocked, got %v", dlErr)
	}
	if len(prov.downloadCalls) != 0 {
		t.Fatalf("expected zero downloads for mismatched version, got %+v", prov.downloadCalls)
	}
	if err := svc.DownloadAppUpdate("98.0.0", true); err != nil {
		t.Fatalf("expected matching stable download to start, got %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		prov.mu.Lock()
		n := len(prov.downloadCalls)
		prov.mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	prov.mu.Lock()
	dlCalls := append([]string(nil), prov.downloadCalls...)
	prov.mu.Unlock()
	if len(dlCalls) != 1 || dlCalls[0] != "98.0.0" {
		t.Fatalf("expected stable 98.0.0 downloaded, got %+v", dlCalls)
	}
	svc.CancelAppUpdateDownload()
	waitUntilUpdaterDownloadIdle(t, svc)

	// 4. Switch channel mid-check (RC -> stable): stale RC check result must be discarded
	prov2 := &channelFakeProvider{
		channelFn: svc.EffectiveUpdaterChannel,
		rcRelease: makeFakeRelease("99.0.0-rc.2", "rc"),
	}
	prov2.checkHook = func(ch string) {
		if ch == "rc" {
			_, _ = svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "stable", AutoCheck: false})
		}
	}
	u2 := updater.New(fakeUpdaterHost{})
	if err := u2.Init(updater.Config{CurrentVersion: "0.1.0", Providers: []updater.Provider{prov2}, Window: updater.WindowNone}); err != nil {
		t.Fatal(err)
	}
	svc.updaterClientOverride = u2
	if _, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "rc", AutoCheck: false}); err != nil {
		t.Fatal(err)
	}
	midSnap, err := svc.CheckForAppUpdate(false)
	if err != nil {
		t.Fatalf("CheckForAppUpdate: %v", err)
	}
	if midSnap.EffectiveChannel != "stable" || midSnap.Release != nil || midSnap.State != string(updater.StateIdle) {
		t.Fatalf("expected stale RC result from mid-flight channel switch discarded, got %+v", midSnap)
	}
}

func waitUntilUpdaterDownloadIdle(t *testing.T, svc *Service) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		svc.updaterMu.Lock()
		active := svc.updaterDownloadActive
		svc.updaterMu.Unlock()
		if !active {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for updater download goroutine to finish")
}

func waitForDownloadCalls(t *testing.T, prov *channelFakeProvider, minCount int) []string {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		prov.mu.Lock()
		if len(prov.downloadCalls) >= minCount {
			out := append([]string(nil), prov.downloadCalls...)
			prov.mu.Unlock()
			return out
		}
		prov.mu.Unlock()
		time.Sleep(15 * time.Millisecond)
	}
	prov.mu.Lock()
	out := append([]string(nil), prov.downloadCalls...)
	prov.mu.Unlock()
	t.Fatalf("timed out waiting for %d download calls, got %+v", minCount, out)
	return nil
}

func newTestUpdaterService(t *testing.T, prov *channelFakeProvider) *Service {
	t.Helper()
	dataDir := t.TempDir()
	eng, err := core.NewEngine(core.EngineOptions{DataDir: dataDir, HomeDir: dataDir})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	t.Cleanup(func() { _ = eng.Close() })

	svc := NewService(eng)
	prov.channelFn = svc.EffectiveUpdaterChannel
	u := updater.New(fakeUpdaterHost{})
	if err := u.Init(updater.Config{
		CurrentVersion: "0.1.0",
		Providers:      []updater.Provider{prov},
		Window:         updater.WindowNone,
	}); err != nil {
		t.Fatalf("updater.Init: %v", err)
	}
	svc.updaterClientOverride = u
	svc.updaterPreflightOverride = func() updaterext.PreflightResult {
		return updaterext.PreflightResult{CanUpdate: true}
	}
	return svc
}

// TestUpdaterConcurrentCrossChannelCheckCannotPoisonWailsPending verifies that
// even when an in-flight RC check ignores ctx cancellation and returns slowly,
// switching to stable and checking stable cannot let the slow RC check finish
// after the stable check and overwrite Wails's internal pending release.
func TestUpdaterConcurrentCrossChannelCheckCannotPoisonWailsPending(t *testing.T) {
	rcEntered := make(chan struct{})
	releaseRC := make(chan struct{})
	var rcOnce sync.Once

	prov := &channelFakeProvider{
		rcRelease:     makeFakeRelease("3.0.0-rc.1", "rc"),
		stableRelease: makeFakeRelease("2.0.0", "stable"),
		checkHookCtx: func(_ context.Context, ch string) error {
			if ch == "rc" {
				rcOnce.Do(func() { close(rcEntered) })
				// Deliberately ignore ctx.Done() to test worst-case slow provider ordering.
				<-releaseRC
			}
			return nil
		},
	}
	svc := newTestUpdaterService(t, prov)

	if _, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "rc", AutoCheck: false}); err != nil {
		t.Fatal(err)
	}

	rcDone := make(chan UpdaterSnapshot, 1)
	go func() {
		snap, err := svc.CheckForAppUpdate(false)
		if err != nil {
			t.Errorf("slow RC CheckForAppUpdate: %v", err)
		}
		rcDone <- snap
	}()

	select {
	case <-rcEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for slow RC check to enter provider")
	}

	// Switch to stable while slow RC check is still in flight.
	switched, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "stable", AutoCheck: false})
	if err != nil {
		t.Fatal(err)
	}
	if switched.EffectiveChannel != "stable" || switched.State != string(updater.StateIdle) || switched.Release != nil {
		t.Fatalf("expected immediate reset to idle on stable switch, got %+v", switched)
	}

	// Launch concurrent stable check (same path as updater window recheck / manual check).
	stableDone := make(chan UpdaterSnapshot, 1)
	go func() {
		snap, err := svc.CheckForAppUpdate(false)
		if err != nil {
			t.Errorf("stable CheckForAppUpdate: %v", err)
		}
		stableDone <- snap
	}()

	// Let stable check queue behind updaterCheckMu, then allow the slow RC check to finish.
	time.Sleep(40 * time.Millisecond)
	close(releaseRC)

	select {
	case <-rcDone:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for slow RC check to exit")
	}

	var stableSnap UpdaterSnapshot
	select {
	case stableSnap = <-stableDone:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stable check to finish")
	}
	if stableSnap.EffectiveChannel != "stable" || stableSnap.State != string(updater.StateAvailable) || stableSnap.Release == nil || stableSnap.Release.Version != "2.0.0" {
		t.Fatalf("expected stable 2.0.0 available, got %+v", stableSnap)
	}

	// Old RC version must be rejected; confirmed stable version must be what Wails downloads.
	if err := svc.DownloadAppUpdate("3.0.0-rc.1", true); err == nil || safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected stale RC download rejected with ExitBlocked, got %v", err)
	}
	if err := svc.DownloadAppUpdate("2.0.0", true); err != nil {
		t.Fatalf("expected confirmed stable 2.0.0 download to start, got %v", err)
	}
	dlCalls := waitForDownloadCalls(t, prov, 1)
	if len(dlCalls) != 1 || dlCalls[0] != "2.0.0" {
		t.Fatalf("expected Wails to download confirmed stable 2.0.0 only, got %+v", dlCalls)
	}
	svc.CancelAppUpdateDownload()
	waitUntilUpdaterDownloadIdle(t, svc)
}

// TestUpdaterChannelSwitchCancelsInflightCheckContext verifies that switching
// channels immediately cancels an in-flight provider.Check context without
// surfacing a stale check error on the new channel.
func TestUpdaterChannelSwitchCancelsInflightCheckContext(t *testing.T) {
	rcEntered := make(chan struct{})
	var rcOnce sync.Once

	prov := &channelFakeProvider{
		rcRelease:     makeFakeRelease("3.0.0-rc.1", "rc"),
		stableRelease: makeFakeRelease("2.0.0", "stable"),
		checkHookCtx: func(ctx context.Context, ch string) error {
			if ch == "rc" {
				rcOnce.Do(func() { close(rcEntered) })
				<-ctx.Done()
				return ctx.Err()
			}
			return nil
		},
	}
	svc := newTestUpdaterService(t, prov)

	if _, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "rc", AutoCheck: false}); err != nil {
		t.Fatal(err)
	}

	rcDone := make(chan UpdaterSnapshot, 1)
	go func() {
		snap, err := svc.CheckForAppUpdate(false)
		if err != nil {
			t.Errorf("CheckForAppUpdate: %v", err)
		}
		rcDone <- snap
	}()

	select {
	case <-rcEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for RC check to start")
	}

	if _, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "stable", AutoCheck: false}); err != nil {
		t.Fatal(err)
	}

	select {
	case snap := <-rcDone:
		if snap.State != string(updater.StateIdle) || snap.Error != "" || snap.EffectiveChannel != "stable" {
			t.Fatalf("expected canceled RC check to leave new stable channel idle without error, got %+v", snap)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("expected SetUpdaterPrefs channel switch to cancel in-flight check context promptly")
	}

	stableSnap, err := svc.CheckForAppUpdate(false)
	if err != nil || stableSnap.Release == nil || stableSnap.Release.Version != "2.0.0" {
		t.Fatalf("expected stable 2.0.0 after switching channel, got %+v err=%v", stableSnap, err)
	}
}

// TestUpdaterStaleSlowCheckWithoutRecheckCannotPoisonDownload verifies that if
// a slow RC check finishes after switching to stable (mutating Wails's internal
// pending release) without a subsequent CheckForAppUpdate, DownloadAppUpdate
// still detects the invalid pending state, re-checks on stable, and downloads
// only the stable release.
func TestUpdaterStaleSlowCheckWithoutRecheckCannotPoisonDownload(t *testing.T) {
	rcEntered := make(chan struct{})
	releaseRC := make(chan struct{})
	var rcOnce sync.Once

	prov := &channelFakeProvider{
		rcRelease:     makeFakeRelease("3.0.0-rc.1", "rc"),
		stableRelease: makeFakeRelease("2.0.0", "stable"),
		checkHookCtx: func(_ context.Context, ch string) error {
			if ch == "rc" {
				rcOnce.Do(func() { close(rcEntered) })
				<-releaseRC
			}
			return nil
		},
	}
	svc := newTestUpdaterService(t, prov)

	if _, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "rc", AutoCheck: false}); err != nil {
		t.Fatal(err)
	}

	rcDone := make(chan struct{})
	go func() {
		defer close(rcDone)
		_, _ = svc.CheckForAppUpdate(false)
	}()

	select {
	case <-rcEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for slow RC check")
	}

	if _, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "stable", AutoCheck: false}); err != nil {
		t.Fatal(err)
	}
	close(releaseRC)

	select {
	case <-rcDone:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for slow RC check to finish")
	}

	// Even though Wails's internal pending was overwritten with 3.0.0-rc.1, Berth
	// must keep idle, reject 3.0.0-rc.1, and re-check to download 2.0.0.
	snap := svc.GetUpdaterSnapshot()
	if snap.State != string(updater.StateIdle) || snap.Release != nil {
		t.Fatalf("expected Berth snapshot to remain idle after stale RC completion, got %+v", snap)
	}
	if err := svc.DownloadAppUpdate("3.0.0-rc.1", true); err == nil || safety.ExitCodeOf(err) != safety.ExitBlocked {
		t.Fatalf("expected stale RC rejected with ExitBlocked, got %v", err)
	}
	if err := svc.DownloadAppUpdate("2.0.0", true); err != nil {
		t.Fatalf("expected stable 2.0.0 download after recheck, got %v", err)
	}
	dlCalls := waitForDownloadCalls(t, prov, 1)
	if len(dlCalls) != 1 || dlCalls[0] != "2.0.0" {
		t.Fatalf("expected only stable 2.0.0 downloaded, got %+v", dlCalls)
	}
	svc.CancelAppUpdateDownload()
	waitUntilUpdaterDownloadIdle(t, svc)
}

// TestUpdaterLateCheckEventsCannotClearCommittedCandidate covers R1-01: the
// serialized check RPC alone commits the candidate, so a StageCheck error or
// check-started event that Wails delivers late must not invalidate it.
func TestUpdaterLateCheckEventsCannotClearCommittedCandidate(t *testing.T) {
	var checks atomic.Int32
	prov := &channelFakeProvider{
		rcRelease:     makeFakeRelease("3.0.0-rc.1", "rc"),
		stableRelease: makeFakeRelease("2.0.0", "stable"),
		// Any re-check after the committed one fails: if a late event cleared the
		// candidate, DownloadAppUpdate would re-check and be refused.
		checkHookCtx: func(context.Context, string) error {
			if checks.Add(1) > 1 {
				return errors.New("unexpected re-check")
			}
			return nil
		},
	}
	svc := newTestUpdaterService(t, prov)
	if _, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "stable", AutoCheck: false}); err != nil {
		t.Fatal(err)
	}
	snap, err := svc.CheckForAppUpdate(false)
	if err != nil || snap.State != string(updater.StateAvailable) {
		t.Fatalf("expected available after check, got %+v err=%v", snap, err)
	}

	svc.onUpdaterCheckStarted()
	svc.onUpdaterError(updater.ErrorInfo{Stage: updater.StageCheck, Message: "late"})

	after := svc.GetUpdaterSnapshot()
	if after.State != string(updater.StateAvailable) || after.Release == nil || after.Release.Version != "2.0.0" {
		t.Fatalf("late check events must not change committed candidate, got %+v", after)
	}
	if err := svc.DownloadAppUpdate("2.0.0", true); err != nil {
		t.Fatalf("expected download of committed candidate, got %v", err)
	}
	dlCalls := waitForDownloadCalls(t, prov, 1)
	if len(dlCalls) != 1 || dlCalls[0] != "2.0.0" {
		t.Fatalf("expected 2.0.0 downloaded, got %+v", dlCalls)
	}
	svc.CancelAppUpdateDownload()
	waitUntilUpdaterDownloadIdle(t, svc)
}

// TestUpdaterDownloadRecheckFailureCommitsErrorState covers R1-02: when the
// re-check inside DownloadAppUpdate fails after "checking" was shown, the RPC
// itself must publish the error terminal state instead of leaving "checking".
func TestUpdaterDownloadRecheckFailureCommitsErrorState(t *testing.T) {
	var svc *Service
	prov := &channelFakeProvider{
		stableRelease: makeFakeRelease("2.0.0", "stable"),
		checkHookCtx: func(_ context.Context, _ string) error {
			svc.onUpdaterCheckStarted()
			return errors.New("network down")
		},
	}
	svc = newTestUpdaterService(t, prov)
	if _, err := svc.SetUpdaterPrefs(UpdaterPrefs{Channel: "stable", AutoCheck: false}); err != nil {
		t.Fatal(err)
	}
	if err := svc.DownloadAppUpdate("2.0.0", true); err == nil {
		t.Fatal("expected re-check failure to be returned")
	}
	snap := svc.GetUpdaterSnapshot()
	if snap.State != string(updater.StateError) || snap.ErrorStage != string(updater.StageCheck) {
		t.Fatalf("expected check error terminal state, got %+v", snap)
	}
	// A late StageCheck event is ignored and cannot flip the state back.
	svc.onUpdaterCheckStarted()
	if got := svc.GetUpdaterSnapshot().State; got != string(updater.StateError) {
		t.Fatalf("late check-started must be ignored after commit, got %s", got)
	}
}

// TestUpdaterLateProgressCannotOverrideReady covers R1-03.
func TestUpdaterLateProgressCannotOverrideReady(t *testing.T) {
	prov := &channelFakeProvider{stableRelease: makeFakeRelease("2.0.0", "stable")}
	svc := newTestUpdaterService(t, prov)
	svc.updaterMu.Lock()
	svc.initBaseUpdaterSnapshotLocked()
	svc.updaterState.State = string(updater.StateReady)
	svc.updaterDownloadActive = true
	svc.updaterMu.Unlock()

	svc.onUpdaterDownloadProgress(updater.Progress{Written: 6, Total: 12})
	if got := svc.GetUpdaterSnapshot().State; got != string(updater.StateReady) {
		t.Fatalf("late progress must not override ready, got %s", got)
	}
}
