package desktop

import (
	"context"
	"encoding/json"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"berth/internal/buildinfo"
	"berth/internal/i18n"
	"berth/internal/safety"
	"berth/internal/telemetry"
	"berth/internal/updaterext"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/updater"
)

type UpdaterPrefs struct {
	Channel        string `json:"channel"` // auto | stable | rc
	AutoCheck      bool   `json:"auto_check"`
	SkippedVersion string `json:"skipped_version,omitempty"`
	LastCheckedAt  string `json:"last_checked_at,omitempty"`
}

type UpdaterReleaseInfo struct {
	Version     string `json:"version"`
	Channel     string `json:"channel,omitempty"`
	Name        string `json:"name,omitempty"`
	Notes       string `json:"notes,omitempty"`
	PublishedAt string `json:"published_at,omitempty"`
	Filename    string `json:"filename,omitempty"`
	Size        int64  `json:"size,omitempty"`
	ReleaseURL  string `json:"release_url,omitempty"`
	Source      string `json:"source,omitempty"`
	Verified    bool   `json:"verified"`
}

type UpdaterProgressInfo struct {
	Written int64   `json:"written"`
	Total   int64   `json:"total"`
	Rate    float64 `json:"rate"`
	Percent float64 `json:"percent"`
}

type MacCLISymlinkStatus struct {
	Supported bool   `json:"supported"`
	Installed bool   `json:"installed"`
	Path      string `json:"path,omitempty"`
	Target    string `json:"target,omitempty"`
	Candidate string `json:"candidate,omitempty"`
}

type UpdaterSnapshot struct {
	State              string                     `json:"state"`
	CurrentVersion     string                     `json:"current_version"`
	Commit             string                     `json:"commit"`
	Platform           string                     `json:"platform"`
	Arch               string                     `json:"arch"`
	Repository         string                     `json:"repository"`
	EffectiveChannel   string                     `json:"effective_channel"`
	HasPublicKey       bool                       `json:"has_public_key"`
	Prefs              UpdaterPrefs               `json:"prefs"`
	Preflight          updaterext.PreflightResult `json:"preflight"`
	Release            *UpdaterReleaseInfo        `json:"release,omitempty"`
	Progress           *UpdaterProgressInfo       `json:"progress,omitempty"`
	Error              string                     `json:"error,omitempty"`
	ErrorStage         string                     `json:"error_stage,omitempty"`
	ManagedServicesCnt int                        `json:"managed_services_count"`
	MacCLI             MacCLISymlinkStatus        `json:"mac_cli"`
}

func defaultUpdaterPrefs() UpdaterPrefs {
	return UpdaterPrefs{
		Channel:   "auto",
		AutoCheck: true,
	}
}

func normalizeUpdaterChannel(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "stable":
		return "stable"
	case "rc", "prerelease":
		return "rc"
	default:
		return "auto"
	}
}

// ResolveEffectiveUpdaterChannel turns "auto" into "rc" for prerelease builds and "stable" otherwise.
func ResolveEffectiveUpdaterChannel(prefChannel string) string {
	switch normalizeUpdaterChannel(prefChannel) {
	case "rc":
		return "rc"
	case "stable":
		return "stable"
	default:
		if buildinfo.IsPrereleaseVersion(buildinfo.Version) {
			return "rc"
		}
		return "stable"
	}
}

func (s *Service) updaterPrefsPath() string {
	return filepath.Join(s.engine.DataDir, "state", "updater.json")
}

func (s *Service) loadUpdaterPrefs() UpdaterPrefs {
	prefs := defaultUpdaterPrefs()
	if s.engine == nil || s.engine.DataDir == "" {
		return prefs
	}
	if err := safety.ReadJSON(s.updaterPrefsPath(), &prefs); err != nil {
		return defaultUpdaterPrefs()
	}
	prefs.Channel = normalizeUpdaterChannel(prefs.Channel)
	return prefs
}

func (s *Service) saveUpdaterPrefsLocked(prefs UpdaterPrefs) error {
	prefs.Channel = normalizeUpdaterChannel(prefs.Channel)
	s.updaterPrefs = prefs
	if s.engine == nil || s.engine.DataDir == "" {
		return nil
	}
	return safety.WriteJSONAtomic(s.updaterPrefsPath(), prefs)
}

func (s *Service) EffectiveUpdaterChannel() string {
	s.updaterMu.Lock()
	ch := s.updaterPrefs.Channel
	if ch == "" {
		s.updaterMu.Unlock()
		ch = s.loadUpdaterPrefs().Channel
	} else {
		s.updaterMu.Unlock()
	}
	return ResolveEffectiveUpdaterChannel(ch)
}

func (s *Service) countRunningManagedServices() int {
	if s.engine == nil || s.engine.Supervisor == nil {
		return 0
	}
	cnt := 0
	for _, st := range s.engine.Supervisor.ServiceStates(context.Background()) {
		if st.Status == "running" {
			cnt++
		}
	}
	return cnt
}

func (s *Service) initBaseUpdaterSnapshotLocked() {
	if s.updaterPrefs.Channel == "" {
		s.updaterPrefs = s.loadUpdaterPrefs()
	}
	if s.updaterState.State == "" {
		s.updaterState.State = string(updater.StateIdle)
	}
	s.updaterState.CurrentVersion = buildinfo.Version
	s.updaterState.Commit = buildinfo.Commit
	s.updaterState.Platform = runtime.GOOS
	s.updaterState.Arch = runtime.GOARCH
	s.updaterState.Repository = buildinfo.ReleaseRepo
	s.updaterState.EffectiveChannel = ResolveEffectiveUpdaterChannel(s.updaterPrefs.Channel)
	s.updaterState.HasPublicKey = len(buildinfo.DecodeUpdaterPublicKey()) > 0
	s.updaterState.Prefs = s.updaterPrefs
	s.updaterState.Preflight = updaterext.Preflight(s.sandbox)
	s.updaterState.ManagedServicesCnt = s.countRunningManagedServices()
	s.updaterState.MacCLI = inspectMacCLISymlink()
}

func releaseInfoFromWails(rel *updater.Release) *UpdaterReleaseInfo {
	if rel == nil {
		return nil
	}
	releaseURL := buildinfo.RepositoryURL + "/releases"
	source := ""
	if rel.Metadata != nil {
		if u, ok := rel.Metadata["github.release.htmlURL"].(string); ok && u != "" {
			releaseURL = u
		}
		if src, ok := rel.Metadata["github.source"].(string); ok {
			source = src
		}
	}
	published := ""
	if !rel.PublishedAt.IsZero() {
		published = rel.PublishedAt.UTC().Format(time.RFC3339)
	}
	verified := rel.Verification != nil && (len(rel.Verification.Signature) > 0 || len(rel.Verification.Digest) > 0)
	return &UpdaterReleaseInfo{
		Version:     rel.Version,
		Channel:     rel.Channel,
		Name:        rel.Name,
		Notes:       rel.Notes,
		PublishedAt: published,
		Filename:    rel.Artifact.Filename,
		Size:        rel.Artifact.Size,
		ReleaseURL:  releaseURL,
		Source:      source,
		Verified:    verified,
	}
}

func decodeEventPayload[T any](e *application.CustomEvent, dst *T) bool {
	if e == nil || e.Data == nil {
		return false
	}
	payload := e.Data
	if slice, ok := payload.([]any); ok {
		if len(slice) != 1 || slice[0] == nil {
			return false
		}
		payload = slice[0]
	}
	switch v := payload.(type) {
	case T:
		*dst = v
		return true
	case *T:
		if v == nil {
			return false
		}
		*dst = *v
		return true
	default:
		raw, err := json.Marshal(payload)
		if err != nil {
			return false
		}
		return json.Unmarshal(raw, dst) == nil
	}
}

// AttachUpdater initializes Wails 3 app.Updater in headless/custom-window mode and wires event listeners.
func (s *Service) AttachUpdater(app *application.App, provider *updaterext.GitHubManifestProvider, sandbox bool) error {
	s.mu.Lock()
	s.sandbox = sandbox
	s.mu.Unlock()

	s.updaterMu.Lock()
	s.updaterProvider = provider
	s.updaterPrefs = s.loadUpdaterPrefs()
	s.initBaseUpdaterSnapshotLocked()
	skipped := s.updaterPrefs.SkippedVersion
	s.updaterMu.Unlock()

	if app == nil || app.Updater == nil || provider == nil {
		return nil
	}

	if err := app.Updater.Init(updater.Config{
		CurrentVersion: buildinfo.Version,
		Providers:      []updater.Provider{provider},
		PublicKey:      buildinfo.DecodeUpdaterPublicKey(),
		Window:         updater.WindowNone,
	}); err != nil {
		return err
	}
	if skipped != "" {
		app.Updater.SkipVersion(skipped)
	}

	app.Event.On(updater.EventCheckStarted, func(*application.CustomEvent) {
		s.updaterMu.Lock()
		s.initBaseUpdaterSnapshotLocked()
		s.updaterState.State = string(updater.StateChecking)
		s.updaterState.Error = ""
		s.updaterState.ErrorStage = ""
		s.updaterState.Progress = nil
		snap := s.updaterState
		s.updaterMu.Unlock()
		s.emitAlways("updater:state", snap)
	})

	app.Event.On(updater.EventUpdateAvailable, func(e *application.CustomEvent) {
		var rel updater.Release
		if !decodeEventPayload(e, &rel) {
			return
		}
		s.updaterMu.Lock()
		s.updaterPrefs.LastCheckedAt = time.Now().UTC().Format(time.RFC3339)
		_ = s.saveUpdaterPrefsLocked(s.updaterPrefs)
		s.initBaseUpdaterSnapshotLocked()
		s.updaterState.State = string(updater.StateAvailable)
		s.updaterState.Release = releaseInfoFromWails(&rel)
		s.updaterState.Progress = nil
		s.updaterState.Error = ""
		s.updaterState.ErrorStage = ""
		snap := s.updaterState
		s.updaterMu.Unlock()
		s.emitAlways("updater:state", snap)
	})

	app.Event.On(updater.EventNoUpdate, func(*application.CustomEvent) {
		s.updaterMu.Lock()
		s.updaterPrefs.LastCheckedAt = time.Now().UTC().Format(time.RFC3339)
		_ = s.saveUpdaterPrefsLocked(s.updaterPrefs)
		s.initBaseUpdaterSnapshotLocked()
		s.updaterState.State = string(updater.StateUpToDate)
		s.updaterState.Release = nil
		s.updaterState.Progress = nil
		s.updaterState.Error = ""
		s.updaterState.ErrorStage = ""
		snap := s.updaterState
		s.updaterMu.Unlock()
		s.emitAlways("updater:state", snap)
	})

	app.Event.On(updater.EventDownloadStarted, func(e *application.CustomEvent) {
		var rel updater.Release
		_ = decodeEventPayload(e, &rel)
		s.updaterMu.Lock()
		s.initBaseUpdaterSnapshotLocked()
		s.updaterState.State = string(updater.StateDownloading)
		if rel.Version != "" {
			s.updaterState.Release = releaseInfoFromWails(&rel)
		}
		total := rel.Artifact.Size
		s.updaterState.Progress = &UpdaterProgressInfo{Total: total}
		s.updaterState.Error = ""
		s.updaterState.ErrorStage = ""
		snap := s.updaterState
		s.updaterMu.Unlock()
		s.emitAlways("updater:state", snap)
	})

	app.Event.On(updater.EventDownloadProgress, func(e *application.CustomEvent) {
		var p updater.Progress
		if !decodeEventPayload(e, &p) {
			return
		}
		pct := 0.0
		if p.Total > 0 {
			pct = (float64(p.Written) / float64(p.Total)) * 100
			if pct > 100 {
				pct = 100
			}
		}
		s.updaterMu.Lock()
		s.updaterState.State = string(updater.StateDownloading)
		s.updaterState.Progress = &UpdaterProgressInfo{
			Written: p.Written,
			Total:   p.Total,
			Rate:    p.Rate,
			Percent: pct,
		}
		snap := s.updaterState
		s.updaterMu.Unlock()
		s.emitAlways("updater:state", snap)
	})

	app.Event.On(updater.EventDownloadComplete, func(*application.CustomEvent) {
		s.updaterMu.Lock()
		if s.updaterState.Progress != nil {
			s.updaterState.Progress.Percent = 100
		}
		snap := s.updaterState
		s.updaterMu.Unlock()
		s.emitAlways("updater:state", snap)
	})

	app.Event.On(updater.EventVerifying, func(*application.CustomEvent) {
		s.updaterMu.Lock()
		s.initBaseUpdaterSnapshotLocked()
		s.updaterState.State = string(updater.StateVerifying)
		snap := s.updaterState
		s.updaterMu.Unlock()
		s.emitAlways("updater:state", snap)
	})

	app.Event.On(updater.EventInstalling, func(*application.CustomEvent) {
		s.updaterMu.Lock()
		s.initBaseUpdaterSnapshotLocked()
		s.updaterState.State = string(updater.StateInstalling)
		snap := s.updaterState
		s.updaterMu.Unlock()
		s.emitAlways("updater:state", snap)
	})

	app.Event.On(updater.EventUpdateReady, func(e *application.CustomEvent) {
		var rel updater.Release
		_ = decodeEventPayload(e, &rel)
		s.updaterMu.Lock()
		s.initBaseUpdaterSnapshotLocked()
		s.updaterState.State = string(updater.StateReady)
		if rel.Version != "" {
			s.updaterState.Release = releaseInfoFromWails(&rel)
		}
		s.updaterState.Error = ""
		s.updaterState.ErrorStage = ""
		snap := s.updaterState
		s.updaterMu.Unlock()
		s.emitAlways("updater:state", snap)
	})

	app.Event.On(updater.EventError, func(e *application.CustomEvent) {
		var info updater.ErrorInfo
		_ = decodeEventPayload(e, &info)
		s.updaterMu.Lock()
		canceled := s.updaterCanceled
		s.updaterCanceled = false
		s.initBaseUpdaterSnapshotLocked()
		if canceled && s.updaterState.Release != nil {
			s.updaterState.State = string(updater.StateAvailable)
			s.updaterState.Progress = nil
			s.updaterState.Error = ""
			s.updaterState.ErrorStage = ""
		} else {
			s.updaterState.State = string(updater.StateError)
			s.updaterState.ErrorStage = string(info.Stage)
			s.updaterState.Error = info.Message
			if info.Stage == updater.StageCheck {
				s.updaterPrefs.LastCheckedAt = time.Now().UTC().Format(time.RFC3339)
				_ = s.saveUpdaterPrefsLocked(s.updaterPrefs)
			}
		}
		snap := s.updaterState
		s.updaterMu.Unlock()
		s.emitAlways("updater:state", snap)
	})

	s.updaterMu.Lock()
	if s.updaterStopAuto == nil {
		stop := make(chan struct{})
		s.updaterStopAuto = stop
		go s.runUpdaterAutoLoop(stop)
	}
	s.updaterMu.Unlock()
	return nil
}

func (s *Service) stopUpdaterLoop() {
	s.updaterMu.Lock()
	cancel := s.updaterCancel
	s.updaterCancel = nil
	stop := s.updaterStopAuto
	s.updaterStopAuto = nil
	s.updaterMu.Unlock()
	if cancel != nil {
		cancel()
	}
	if stop != nil {
		close(stop)
	}
}

func (s *Service) runUpdaterAutoLoop(stop <-chan struct{}) {
	bootDelay := time.NewTimer(15 * time.Second)
	defer bootDelay.Stop()
	select {
	case <-stop:
		return
	case <-bootDelay.C:
		s.maybeAutoCheck()
	}
	ticker := time.NewTicker(6 * time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			s.maybeAutoCheck()
		}
	}
}

func (s *Service) maybeAutoCheck() {
	if s.IsQuitting() {
		return
	}
	s.updaterMu.Lock()
	autoCheck := s.updaterPrefs.AutoCheck
	state := s.updaterState.State
	s.updaterMu.Unlock()
	if !autoCheck {
		return
	}
	switch state {
	case string(updater.StateChecking), string(updater.StateDownloading), string(updater.StateVerifying), string(updater.StateInstalling), string(updater.StateReady):
		return
	}
	_, _ = s.CheckForAppUpdate(false)
}

func (s *Service) GetUpdaterSnapshot() UpdaterSnapshot {
	s.updaterMu.Lock()
	s.initBaseUpdaterSnapshotLocked()
	snap := s.updaterState
	s.updaterMu.Unlock()
	return snap
}

func (s *Service) SetUpdaterPrefs(prefs UpdaterPrefs) (UpdaterSnapshot, error) {
	s.updaterMu.Lock()
	cur := s.loadUpdaterPrefs()
	cur.Channel = normalizeUpdaterChannel(prefs.Channel)
	cur.AutoCheck = prefs.AutoCheck
	err := s.saveUpdaterPrefsLocked(cur)
	s.initBaseUpdaterSnapshotLocked()
	snap := s.updaterState
	s.updaterMu.Unlock()
	if err != nil {
		return snap, err
	}
	s.emitAlways("updater:state", snap)
	return snap, nil
}

func (s *Service) OpenUpdaterWindow() error {
	snap := s.GetUpdaterSnapshot()
	w, h := 349, 195
	switch snap.State {
	case string(updater.StateAvailable), string(updater.StateDownloading), string(updater.StateVerifying), string(updater.StateInstalling), string(updater.StateReady):
		w, h = 521, 541
	}
	return s.OpenToolWindow("updater", "/?view=updater", i18n.T("win.updater"), w, h, true)
}

// OpenUpdaterAndCheck opens the Berth-styled updater window and initiates a check if idle.
func (s *Service) OpenUpdaterAndCheck() {
	_ = s.OpenUpdaterWindow()
	s.updaterMu.Lock()
	state := s.updaterState.State
	s.updaterMu.Unlock()
	switch state {
	case string(updater.StateChecking), string(updater.StateDownloading), string(updater.StateVerifying), string(updater.StateInstalling), string(updater.StateReady):
		return
	}
	go func() {
		_, _ = s.CheckForAppUpdate(false)
	}()
}

func (s *Service) ResizeUpdaterWindow(width, height int) {
	if width < 349 {
		width = 349
	} else if width > 761 {
		width = 761
	}
	if width%2 == 0 {
		width++
	}
	if height < 161 {
		height = 161
	} else if height > 721 {
		height = 721
	}
	if height%2 == 0 {
		height++
	}
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app == nil || s.IsQuitting() {
		return
	}
	application.InvokeSync(func() {
		regMu.Lock()
		tool := toolWindows["updater"]
		if tool == nil || tool.closing || tool.window == nil {
			regMu.Unlock()
			return
		}
		win := tool.window
		regMu.Unlock()
		curW, curH := win.Size()
		if curW == width && curH == height {
			return
		}
		x, y := win.Position()
		cx := x + curW/2
		cy := y + curH/2
		nx := cx - width/2
		ny := cy - height/2
		screen := application.ScreenNearestDipRect(application.Rect{X: x, Y: y, Width: max(1, curW), Height: max(1, curH)})
		if screen == nil {
			screen = app.Screen.GetPrimary()
		}
		if screen != nil {
			work := screen.WorkArea
			nx = max(work.X, min(nx, work.X+work.Width-width))
			ny = max(work.Y, min(ny, work.Y+work.Height-height))
		}
		win.SetSize(width, height)
		win.SetPosition(nx, ny)
	})
}

func (s *Service) CheckForAppUpdate(openWindow bool) (UpdaterSnapshot, error) {
	if openWindow {
		_ = s.OpenUpdaterWindow()
	}
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app == nil || app.Updater == nil {
		s.updaterMu.Lock()
		s.initBaseUpdaterSnapshotLocked()
		s.updaterState.State = string(updater.StateError)
		s.updaterState.ErrorStage = string(updater.StageCheck)
		s.updaterState.Error = i18n.T("updater.err.not_configured")
		snap := s.updaterState
		s.updaterMu.Unlock()
		return snap, nil
	}

	curState := app.Updater.State()
	if curState == updater.StateDownloading || curState == updater.StateVerifying || curState == updater.StateInstalling || curState == updater.StateReady {
		return s.GetUpdaterSnapshot(), nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	rel, err := app.Updater.Check(ctx)
	if err != nil {
		s.updaterMu.Lock()
		s.updaterPrefs.LastCheckedAt = time.Now().UTC().Format(time.RFC3339)
		_ = s.saveUpdaterPrefsLocked(s.updaterPrefs)
		s.initBaseUpdaterSnapshotLocked()
		s.updaterState.State = string(updater.StateError)
		s.updaterState.ErrorStage = string(updater.StageCheck)
		s.updaterState.Error = err.Error()
		snap := s.updaterState
		s.updaterMu.Unlock()
		s.emitAlways("updater:state", snap)
		return snap, nil
	}
	s.updaterMu.Lock()
	s.updaterPrefs.LastCheckedAt = time.Now().UTC().Format(time.RFC3339)
	_ = s.saveUpdaterPrefsLocked(s.updaterPrefs)
	s.initBaseUpdaterSnapshotLocked()
	if rel == nil {
		s.updaterState.State = string(updater.StateUpToDate)
		s.updaterState.Release = nil
	} else {
		s.updaterState.State = string(updater.StateAvailable)
		s.updaterState.Release = releaseInfoFromWails(rel)
	}
	s.updaterState.Error = ""
	s.updaterState.ErrorStage = ""
	snap := s.updaterState
	s.updaterMu.Unlock()
	s.emitAlways("updater:state", snap)
	return snap, nil
}

func (s *Service) DownloadAppUpdate(expectedVersion string, confirmed bool) error {
	tok := safety.ConfirmToken{Confirmed: confirmed}
	if err := safety.RequireConfirmed(tok, "下载并校验 Berth 应用更新"); err != nil {
		return err
	}
	pf := updaterext.Preflight(s.sandbox)
	if !pf.CanUpdate {
		return safety.NewBlockedError(pf.ReasonCode, pf.Message)
	}
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app == nil || app.Updater == nil {
		return safety.NewInvalidError(i18n.T("updater.err.not_configured"))
	}

	s.updaterMu.Lock()
	curRelease := s.updaterState.Release
	curState := app.Updater.State()
	s.updaterMu.Unlock()

	if curState != updater.StateAvailable || curRelease == nil {
		checkCtx, checkCancel := context.WithTimeout(context.Background(), 30*time.Second)
		rel, err := app.Updater.Check(checkCtx)
		checkCancel()
		if err != nil {
			return err
		}
		if rel == nil {
			return safety.NewBlockedError("no_pending_release", i18n.T("updater.err.no_pending"))
		}
		curRelease = releaseInfoFromWails(rel)
	}
	if expectedVersion != "" && curRelease != nil && curRelease.Version != expectedVersion {
		return safety.NewBlockedError("version_mismatch", i18n.T("updater.err.version_mismatch", expectedVersion, curRelease.Version))
	}

	dlCtx, dlCancel := context.WithTimeout(context.Background(), 15*time.Minute)
	s.updaterMu.Lock()
	if s.updaterCancel != nil {
		s.updaterCancel()
	}
	s.updaterCancel = dlCancel
	s.updaterCanceled = false
	s.updaterMu.Unlock()

	targetVer := expectedVersion
	if targetVer == "" && curRelease != nil {
		targetVer = curRelease.Version
	}

	go func() {
		defer func() {
			dlCancel()
			s.updaterMu.Lock()
			s.updaterCancel = nil
			s.updaterMu.Unlock()
		}()
		_, err := safety.RunJournaled(dlCtx, s.engine.DataDir, "下载并校验 Berth 更新", telemetry.TraceIDFromContext(dlCtx), tok, []safety.TxStep{{
			Kind:    "app_update_stage",
			Target:  targetVer,
			Summary: "下载并校验 Berth 更新包",
			Apply:   app.Updater.DownloadAndInstall,
		}})
		if err != nil {
			s.updaterMu.Lock()
			canceled := s.updaterCanceled
			curState := s.updaterState.State
			if !canceled && curState != string(updater.StateError) && curState != string(updater.StateReady) {
				s.initBaseUpdaterSnapshotLocked()
				s.updaterState.State = string(updater.StateError)
				s.updaterState.ErrorStage = string(updater.StageDownload)
				s.updaterState.Error = err.Error()
				snap := s.updaterState
				s.updaterMu.Unlock()
				s.emitAlways("updater:state", snap)
				return
			}
			s.updaterMu.Unlock()
		}
	}()
	return nil
}

func (s *Service) CancelAppUpdateDownload() {
	s.updaterMu.Lock()
	s.updaterCanceled = true
	cancel := s.updaterCancel
	s.updaterMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (s *Service) SkipAppUpdateVersion(version string) (UpdaterSnapshot, error) {
	v := strings.TrimSpace(version)
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app != nil && app.Updater != nil && v != "" {
		app.Updater.SkipVersion(v)
	}
	s.updaterMu.Lock()
	prefs := s.loadUpdaterPrefs()
	prefs.SkippedVersion = v
	err := s.saveUpdaterPrefsLocked(prefs)
	s.initBaseUpdaterSnapshotLocked()
	if v != "" {
		s.updaterState.State = string(updater.StateUpToDate)
		s.updaterState.Release = nil
	}
	snap := s.updaterState
	s.updaterMu.Unlock()
	s.emitAlways("updater:state", snap)
	return snap, err
}

func (s *Service) ClearSkippedUpdateVersion() (UpdaterSnapshot, error) {
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app != nil && app.Updater != nil {
		app.Updater.SkipVersion("")
	}
	s.updaterMu.Lock()
	prefs := s.loadUpdaterPrefs()
	prefs.SkippedVersion = ""
	err := s.saveUpdaterPrefsLocked(prefs)
	s.initBaseUpdaterSnapshotLocked()
	snap := s.updaterState
	s.updaterMu.Unlock()
	s.emitAlways("updater:state", snap)
	return snap, err
}

func (s *Service) RestartToApplyUpdate(confirmed bool) error {
	tok := safety.ConfirmToken{Confirmed: confirmed}
	if err := safety.RequireConfirmed(tok, "重启并应用 Berth 更新"); err != nil {
		return err
	}
	pf := updaterext.Preflight(s.sandbox)
	if !pf.CanUpdate {
		return safety.NewBlockedError(pf.ReasonCode, pf.Message)
	}
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app == nil || app.Updater == nil {
		return safety.NewInvalidError(i18n.T("updater.err.not_configured"))
	}
	if app.Updater.State() != updater.StateReady {
		return safety.NewBlockedError("updater_not_ready", i18n.T("updater.err.no_pending"))
	}

	target := ""
	s.updaterMu.Lock()
	if s.updaterState.Release != nil {
		target = s.updaterState.Release.Version
	}
	s.updaterMu.Unlock()

	ctx := context.Background()
	_, err := safety.RunJournaled(ctx, s.engine.DataDir, "重启并应用 Berth 更新", telemetry.TraceIDFromContext(ctx), tok, []safety.TxStep{{
		Kind:    "app_update_restart",
		Target:  target,
		Summary: "退出旧版并由 Wails 更新助手替换重启",
		Apply: func(applyCtx context.Context) error {
			// Mark quitting BEFORE app.Updater.Restart calls app.Quit(), so WindowClosing hooks do not veto exit.
			s.MarkQuitting()
			if rErr := app.Updater.Restart(applyCtx); rErr != nil {
				s.mu.Lock()
				s.quitting = false
				s.mu.Unlock()
				return rErr
			}
			return nil
		},
	}})
	return err
}
