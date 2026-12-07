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
	Supported      bool   `json:"supported"`
	Installed      bool   `json:"installed"`
	Path           string `json:"path,omitempty"`
	Target         string `json:"target,omitempty"`
	Candidate      string `json:"candidate,omitempty"`
	Conflict       bool   `json:"conflict,omitempty"`
	ConflictPath   string `json:"conflict_path,omitempty"`
	ConflictKind   string `json:"conflict_kind,omitempty"`
	ConflictTarget string `json:"conflict_target,omitempty"`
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

type updaterClient interface {
	State() updater.State
	Check(ctx context.Context) (*updater.Release, error)
	DownloadAndInstall(ctx context.Context) error
	SkipVersion(version string)
	Restart(ctx context.Context) error
}

func (s *Service) activeUpdater() updaterClient {
	s.updaterMu.Lock()
	override := s.updaterClientOverride
	s.updaterMu.Unlock()
	if override != nil {
		return override
	}
	s.mu.RLock()
	app := s.app
	s.mu.RUnlock()
	if app == nil || app.Updater == nil {
		return nil
	}
	return app.Updater
}

func (s *Service) updaterPreflight() updaterext.PreflightResult {
	s.updaterMu.Lock()
	override := s.updaterPreflightOverride
	s.updaterMu.Unlock()
	if override != nil {
		return override()
	}
	return updaterext.Preflight(s.sandbox)
}

func releaseAllowedForChannel(rel *UpdaterReleaseInfo, effectiveChannel string) bool {
	if rel == nil {
		return false
	}
	if normalizeUpdaterChannel(effectiveChannel) == "stable" {
		if strings.EqualFold(strings.TrimSpace(rel.Channel), "rc") || buildinfo.IsPrereleaseVersion(rel.Version) {
			return false
		}
	}
	return true
}

func isUpdaterBusyState(st updater.State) bool {
	return st == updater.StateDownloading ||
		st == updater.StateVerifying ||
		st == updater.StateInstalling ||
		st == updater.StateReady
}

func (s *Service) clearUpdaterPendingLocked() {
	s.updaterPendingValid = false
	s.updaterPendingVersion = ""
	s.updaterPendingChannel = ""
	s.updaterPendingGen = 0
}

func (s *Service) matchesUpdaterPendingLocked(version, effectiveChannel string, gen uint64) bool {
	return s.updaterPendingValid &&
		version != "" &&
		s.updaterPendingVersion == version &&
		s.updaterPendingChannel == effectiveChannel &&
		s.updaterPendingGen == gen
}

func (s *Service) isUpdaterWindowOpen() bool {
	regMu.Lock()
	tool := toolWindows["updater"]
	open := tool != nil && !tool.closing && tool.window != nil
	regMu.Unlock()
	return open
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
	if s.updaterPreflightOverride != nil {
		s.updaterState.Preflight = s.updaterPreflightOverride()
	} else {
		s.updaterState.Preflight = updaterext.Preflight(s.sandbox)
	}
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

	// Check outcomes (available / up-to-date / check error) are committed only by the
	// serialized CheckForAppUpdate / DownloadAppUpdate return path. Wails queues these
	// events asynchronously per listener, so a late EventUpdateAvailable / EventNoUpdate /
	// StageCheck EventError could otherwise clear a candidate that was already committed
	// and verified. Only the visual "checking" transition is taken from events.
	app.Event.On(updater.EventCheckStarted, func(*application.CustomEvent) {
		s.onUpdaterCheckStarted()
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
		s.onUpdaterDownloadProgress(p)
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
		s.onUpdaterError(info)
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
	checkCancel := s.updaterCheckCancel
	s.updaterCheckCancel = nil
	stop := s.updaterStopAuto
	s.updaterStopAuto = nil
	s.updaterMu.Unlock()
	if checkCancel != nil {
		checkCancel()
	}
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
	var checkCancel context.CancelFunc
	s.updaterMu.Lock()
	cur := s.loadUpdaterPrefs()
	prevEffective := ResolveEffectiveUpdaterChannel(cur.Channel)
	cur.Channel = normalizeUpdaterChannel(prefs.Channel)
	cur.AutoCheck = prefs.AutoCheck
	nextEffective := ResolveEffectiveUpdaterChannel(cur.Channel)
	channelChanged := prevEffective != nextEffective
	err := s.saveUpdaterPrefsLocked(cur)
	if channelChanged {
		s.updaterGeneration++
		s.updaterCheckedChannel = ""
		s.updaterActiveCheck = false
		s.updaterActiveCheckGen = 0
		s.updaterActiveCheckChannel = ""
		s.clearUpdaterPendingLocked()
		checkCancel = s.updaterCheckCancel
		s.updaterCheckCancel = nil
		switch s.updaterState.State {
		case string(updater.StateDownloading), string(updater.StateVerifying), string(updater.StateInstalling), string(updater.StateReady):
		default:
			s.updaterState.State = string(updater.StateIdle)
			s.updaterState.Release = nil
			s.updaterState.Progress = nil
			s.updaterState.Error = ""
			s.updaterState.ErrorStage = ""
		}
	}
	s.initBaseUpdaterSnapshotLocked()
	snap := s.updaterState
	s.updaterMu.Unlock()
	if checkCancel != nil {
		checkCancel()
	}
	if err != nil {
		return snap, err
	}
	s.emitAlways("updater:state", snap)
	if channelChanged && s.activeUpdater() != nil && s.isUpdaterWindowOpen() {
		go func() {
			_, _ = s.CheckForAppUpdate(false)
		}()
	}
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

// onUpdaterCheckStarted shows "checking" only while a Berth-owned check of the
// current generation is in flight; a late event after the RPC committed its
// terminal state is ignored.
func (s *Service) onUpdaterCheckStarted() {
	s.updaterMu.Lock()
	if !s.updaterActiveCheck || s.updaterActiveCheckGen != s.updaterGeneration {
		s.updaterMu.Unlock()
		return
	}
	s.initBaseUpdaterSnapshotLocked()
	s.updaterState.State = string(updater.StateChecking)
	s.updaterState.Error = ""
	s.updaterState.ErrorStage = ""
	s.updaterState.Progress = nil
	snap := s.updaterState
	s.updaterMu.Unlock()
	s.emitAlways("updater:state", snap)
}

// onUpdaterDownloadProgress applies progress only while a download is still the
// current phase. Wails queues listeners independently, so a progress event can be
// delivered after EventVerifying / EventUpdateReady / EventError; it must not pull
// the snapshot back to "downloading".
func (s *Service) onUpdaterDownloadProgress(p updater.Progress) {
	pct := 0.0
	if p.Total > 0 {
		pct = (float64(p.Written) / float64(p.Total)) * 100
		if pct > 100 {
			pct = 100
		}
	}
	s.updaterMu.Lock()
	switch s.updaterState.State {
	case string(updater.StateVerifying), string(updater.StateInstalling), string(updater.StateReady), string(updater.StateError):
		s.updaterMu.Unlock()
		return
	}
	if !s.updaterDownloadActive {
		s.updaterMu.Unlock()
		return
	}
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
}

// onUpdaterError records download / verify / install failures. Check-stage errors
// are committed by the serialized check RPC itself (see CheckForAppUpdate and the
// re-check inside DownloadAppUpdate), so the async StageCheck event is ignored.
func (s *Service) onUpdaterError(info updater.ErrorInfo) {
	if info.Stage == updater.StageCheck {
		return
	}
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
	}
	snap := s.updaterState
	s.updaterMu.Unlock()
	s.emitAlways("updater:state", snap)
}

func (s *Service) CheckForAppUpdate(openWindow bool) (UpdaterSnapshot, error) {
	if openWindow {
		_ = s.OpenUpdaterWindow()
	}
	u := s.activeUpdater()
	if u == nil {
		s.updaterMu.Lock()
		s.initBaseUpdaterSnapshotLocked()
		s.updaterState.State = string(updater.StateError)
		s.updaterState.ErrorStage = string(updater.StageCheck)
		s.updaterState.Error = i18n.T("updater.err.not_configured")
		snap := s.updaterState
		s.updaterMu.Unlock()
		return snap, nil
	}

	// Serialize all Wails updater.Check calls so an older/slower check can never
	// complete after a newer check and overwrite Wails's internal pending release.
	s.updaterCheckMu.Lock()
	defer s.updaterCheckMu.Unlock()

	if isUpdaterBusyState(u.State()) {
		return s.GetUpdaterSnapshot(), nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	s.updaterMu.Lock()
	if s.updaterDownloadActive {
		s.initBaseUpdaterSnapshotLocked()
		snap := s.updaterState
		s.updaterMu.Unlock()
		return snap, nil
	}
	s.initBaseUpdaterSnapshotLocked()
	checkGen := s.updaterGeneration
	checkChannel := s.updaterState.EffectiveChannel
	s.updaterCheckSeq++
	checkSeq := s.updaterCheckSeq
	s.updaterCheckCancel = cancel
	s.updaterActiveCheck = true
	s.updaterActiveCheckGen = checkGen
	s.updaterActiveCheckChannel = checkChannel
	s.updaterMu.Unlock()

	rel, err := u.Check(ctx)
	if err != nil {
		s.updaterMu.Lock()
		if s.updaterCheckSeq == checkSeq {
			s.updaterCheckCancel = nil
		}
		if s.updaterActiveCheckGen == checkGen {
			s.updaterActiveCheck = false
		}
		s.clearUpdaterPendingLocked()
		if s.updaterGeneration != checkGen || ResolveEffectiveUpdaterChannel(s.updaterPrefs.Channel) != checkChannel {
			snap := s.updaterState
			s.updaterMu.Unlock()
			return snap, nil
		}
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

	info := releaseInfoFromWails(rel)
	if info != nil && info.Channel == "" {
		info.Channel = checkChannel
	}

	s.updaterMu.Lock()
	if s.updaterCheckSeq == checkSeq {
		s.updaterCheckCancel = nil
	}
	if s.updaterActiveCheckGen == checkGen {
		s.updaterActiveCheck = false
	}
	if s.updaterGeneration != checkGen || ResolveEffectiveUpdaterChannel(s.updaterPrefs.Channel) != checkChannel {
		// Wails's internal pending release may now hold this stale result; invalidate
		// Berth's tracker so DownloadAppUpdate will always re-check before downloading.
		s.clearUpdaterPendingLocked()
		snap := s.updaterState
		s.updaterMu.Unlock()
		return snap, nil
	}
	s.updaterPrefs.LastCheckedAt = time.Now().UTC().Format(time.RFC3339)
	_ = s.saveUpdaterPrefsLocked(s.updaterPrefs)
	s.initBaseUpdaterSnapshotLocked()
	if info == nil {
		s.updaterState.State = string(updater.StateUpToDate)
		s.updaterState.Release = nil
		s.updaterCheckedChannel = checkChannel
		s.clearUpdaterPendingLocked()
	} else if !releaseAllowedForChannel(info, checkChannel) {
		s.updaterState.State = string(updater.StateIdle)
		s.updaterState.Release = nil
		s.updaterCheckedChannel = ""
		s.clearUpdaterPendingLocked()
	} else {
		s.updaterState.State = string(updater.StateAvailable)
		s.updaterState.Release = info
		s.updaterCheckedChannel = checkChannel
		s.updaterPendingValid = true
		s.updaterPendingVersion = info.Version
		s.updaterPendingChannel = checkChannel
		s.updaterPendingGen = checkGen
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
	pf := s.updaterPreflight()
	if !pf.CanUpdate {
		return safety.NewBlockedError(pf.ReasonCode, pf.Message)
	}
	u := s.activeUpdater()
	if u == nil {
		return safety.NewInvalidError(i18n.T("updater.err.not_configured"))
	}

	// Share updaterCheckMu with CheckForAppUpdate so Wails's internal pending
	// release is strictly ordered from check through download activation.
	s.updaterCheckMu.Lock()
	defer s.updaterCheckMu.Unlock()

	uState := u.State()
	if isUpdaterBusyState(uState) {
		return safety.NewBlockedError("download_in_progress", i18n.T("updater.err.no_pending"))
	}

	var checkCtx context.Context
	var checkCancel context.CancelFunc
	var checkSeq uint64

	s.updaterMu.Lock()
	if s.updaterDownloadActive {
		s.updaterMu.Unlock()
		return safety.NewBlockedError("download_in_progress", i18n.T("updater.err.no_pending"))
	}
	s.initBaseUpdaterSnapshotLocked()
	startGen := s.updaterGeneration
	effectiveChannel := s.updaterState.EffectiveChannel
	checkedChannel := s.updaterCheckedChannel
	curRelease := s.updaterState.Release
	cachedValid := s.updaterState.State == string(updater.StateAvailable) &&
		curRelease != nil &&
		checkedChannel != "" &&
		checkedChannel == effectiveChannel &&
		releaseAllowedForChannel(curRelease, effectiveChannel) &&
		s.matchesUpdaterPendingLocked(curRelease.Version, effectiveChannel, startGen) &&
		uState == updater.StateAvailable
	if !cachedValid {
		checkCtx, checkCancel = context.WithTimeout(context.Background(), 30*time.Second)
		s.updaterCheckSeq++
		checkSeq = s.updaterCheckSeq
		s.updaterCheckCancel = checkCancel
		s.updaterActiveCheck = true
		s.updaterActiveCheckGen = startGen
		s.updaterActiveCheckChannel = effectiveChannel
	}
	s.updaterMu.Unlock()

	if !cachedValid {
		rel, err := u.Check(checkCtx)
		checkCancel()
		if err != nil {
			s.updaterMu.Lock()
			if s.updaterCheckSeq == checkSeq {
				s.updaterCheckCancel = nil
			}
			if s.updaterActiveCheckGen == startGen {
				s.updaterActiveCheck = false
			}
			s.clearUpdaterPendingLocked()
			if s.updaterGeneration != startGen || ResolveEffectiveUpdaterChannel(s.updaterPrefs.Channel) != effectiveChannel {
				s.updaterMu.Unlock()
				return err
			}
			// Commit the terminal check failure for this generation so the snapshot never
			// stays at "checking" (the async StageCheck event is intentionally ignored).
			s.updaterPrefs.LastCheckedAt = time.Now().UTC().Format(time.RFC3339)
			_ = s.saveUpdaterPrefsLocked(s.updaterPrefs)
			s.initBaseUpdaterSnapshotLocked()
			s.updaterState.State = string(updater.StateError)
			s.updaterState.ErrorStage = string(updater.StageCheck)
			s.updaterState.Error = err.Error()
			s.updaterState.Progress = nil
			snap := s.updaterState
			s.updaterMu.Unlock()
			s.emitAlways("updater:state", snap)
			return err
		}

		rechecked := releaseInfoFromWails(rel)
		if rechecked != nil && rechecked.Channel == "" {
			rechecked.Channel = effectiveChannel
		}

		s.updaterMu.Lock()
		if s.updaterCheckSeq == checkSeq {
			s.updaterCheckCancel = nil
		}
		if s.updaterActiveCheckGen == startGen {
			s.updaterActiveCheck = false
		}
		if s.updaterGeneration != startGen || ResolveEffectiveUpdaterChannel(s.updaterPrefs.Channel) != effectiveChannel {
			s.clearUpdaterPendingLocked()
			s.updaterMu.Unlock()
			return safety.NewBlockedError("channel_changed", i18n.T("updater.err.channel_changed"))
		}
		s.updaterPrefs.LastCheckedAt = time.Now().UTC().Format(time.RFC3339)
		_ = s.saveUpdaterPrefsLocked(s.updaterPrefs)
		s.initBaseUpdaterSnapshotLocked()
		if rechecked == nil {
			s.updaterState.State = string(updater.StateUpToDate)
			s.updaterState.Release = nil
			s.updaterCheckedChannel = effectiveChannel
			s.clearUpdaterPendingLocked()
			snap := s.updaterState
			s.updaterMu.Unlock()
			s.emitAlways("updater:state", snap)
			return safety.NewBlockedError("no_pending_release", i18n.T("updater.err.no_pending"))
		}
		if !releaseAllowedForChannel(rechecked, effectiveChannel) {
			s.updaterState.State = string(updater.StateIdle)
			s.updaterState.Release = nil
			s.updaterCheckedChannel = ""
			s.clearUpdaterPendingLocked()
			snap := s.updaterState
			s.updaterMu.Unlock()
			s.emitAlways("updater:state", snap)
			return safety.NewBlockedError("channel_changed", i18n.T("updater.err.channel_changed"))
		}
		s.updaterState.State = string(updater.StateAvailable)
		s.updaterState.Release = rechecked
		s.updaterCheckedChannel = effectiveChannel
		s.updaterPendingValid = true
		s.updaterPendingVersion = rechecked.Version
		s.updaterPendingChannel = effectiveChannel
		s.updaterPendingGen = startGen
		curRelease = rechecked
		snap := s.updaterState
		s.updaterMu.Unlock()
		s.emitAlways("updater:state", snap)
	}

	if expectedVersion != "" && curRelease != nil && curRelease.Version != expectedVersion {
		return safety.NewBlockedError("version_mismatch", i18n.T("updater.err.version_mismatch", expectedVersion, curRelease.Version))
	}

	targetVer := expectedVersion
	if targetVer == "" && curRelease != nil {
		targetVer = curRelease.Version
	}

	dlCtx, dlCancel := context.WithTimeout(context.Background(), 15*time.Minute)
	s.updaterMu.Lock()
	if s.updaterGeneration != startGen ||
		ResolveEffectiveUpdaterChannel(s.updaterPrefs.Channel) != effectiveChannel ||
		!s.matchesUpdaterPendingLocked(targetVer, effectiveChannel, startGen) {
		s.updaterMu.Unlock()
		dlCancel()
		return safety.NewBlockedError("channel_changed", i18n.T("updater.err.channel_changed"))
	}
	if s.updaterCancel != nil {
		s.updaterCancel()
	}
	s.updaterCancel = dlCancel
	s.updaterCanceled = false
	s.updaterDownloadActive = true
	s.updaterMu.Unlock()

	go func() {
		defer func() {
			dlCancel()
			s.updaterMu.Lock()
			s.updaterCancel = nil
			s.updaterDownloadActive = false
			s.updaterMu.Unlock()
		}()
		_, err := safety.RunJournaled(dlCtx, s.engine.DataDir, "下载并校验 Berth 更新", telemetry.TraceIDFromContext(dlCtx), tok, []safety.TxStep{{
			Kind:    "app_update_stage",
			Target:  targetVer,
			Summary: "下载并校验 Berth 更新包",
			Apply: func(applyCtx context.Context) error {
				s.updaterMu.Lock()
				stillValid := s.updaterGeneration == startGen &&
					ResolveEffectiveUpdaterChannel(s.updaterPrefs.Channel) == effectiveChannel &&
					s.updaterCheckedChannel == effectiveChannel &&
					s.updaterState.Release != nil &&
					s.updaterState.Release.Version == targetVer &&
					releaseAllowedForChannel(s.updaterState.Release, effectiveChannel) &&
					s.matchesUpdaterPendingLocked(targetVer, effectiveChannel, startGen)
				s.updaterMu.Unlock()
				if !stillValid {
					return safety.NewBlockedError("channel_changed", i18n.T("updater.err.channel_changed"))
				}
				return u.DownloadAndInstall(applyCtx)
			},
		}})
		if err != nil {
			s.updaterMu.Lock()
			canceled := s.updaterCanceled
			curState := s.updaterState.State
			sameGen := s.updaterGeneration == startGen
			if sameGen && !canceled && curState != string(updater.StateError) && curState != string(updater.StateReady) {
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
	if u := s.activeUpdater(); u != nil && v != "" {
		u.SkipVersion(v)
	}
	s.updaterMu.Lock()
	prefs := s.loadUpdaterPrefs()
	prefs.SkippedVersion = v
	err := s.saveUpdaterPrefsLocked(prefs)
	s.initBaseUpdaterSnapshotLocked()
	if v != "" {
		s.updaterState.State = string(updater.StateUpToDate)
		s.updaterState.Release = nil
		s.updaterCheckedChannel = ""
		s.clearUpdaterPendingLocked()
	}
	snap := s.updaterState
	s.updaterMu.Unlock()
	s.emitAlways("updater:state", snap)
	return snap, err
}

func (s *Service) ClearSkippedUpdateVersion() (UpdaterSnapshot, error) {
	if u := s.activeUpdater(); u != nil {
		u.SkipVersion("")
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
	pf := s.updaterPreflight()
	if !pf.CanUpdate {
		return safety.NewBlockedError(pf.ReasonCode, pf.Message)
	}
	u := s.activeUpdater()
	if u == nil {
		return safety.NewInvalidError(i18n.T("updater.err.not_configured"))
	}
	if u.State() != updater.StateReady {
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
			if rErr := u.Restart(applyCtx); rErr != nil {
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
