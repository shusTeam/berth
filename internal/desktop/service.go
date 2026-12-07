package desktop

import (
	"context"
	"sync"

	"berth/internal/config"
	"berth/internal/core"
	"berth/internal/projects"
	"berth/internal/updaterext"

	"github.com/wailsapp/wails/v3/pkg/application"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
)

type HeaderSummary struct {
	Version        string             `json:"version"`
	Platform       string             `json:"platform"`
	RunningCount   int                `json:"running_count"`
	UnregCount     int                `json:"unreg_count"`
	ConflictCount  int                `json:"conflict_count"`
	HotFreeGB      float64            `json:"hot_free_gb"`
	MinFreeGB      float64            `json:"min_free_gb"`
	PlacementState string             `json:"placement_state"`
	SyncReady      bool               `json:"sync_ready"`
	SyncAhead      int                `json:"sync_ahead"`
	SyncBehind     int                `json:"sync_behind"`
	ConfigErrorCnt int                `json:"config_error_cnt"`
	HealthIssues   []core.HealthIssue `json:"health_issues"`
	PendingNav     string             `json:"pending_nav,omitempty"`
}

type FleetResponse struct {
	Projects  []projects.ProjectSummary `json:"projects"`
	Agents    []config.AgentCommandSpec `json:"agents"`
	ScanRoots []string                  `json:"scan_roots"`
}

type windowSamplingEntry struct {
	windowVisible   bool
	activeWorkspace string
	processPaused   bool
}

type Service struct {
	engine *core.Engine

	mu                sync.RWMutex
	demandSyncMu      sync.Mutex
	app               *application.App
	window            *application.WebviewWindow
	popover           *application.WebviewWindow
	strips            any
	lazy              lazyWindows
	appStarted        bool
	quitting          bool
	bridgeAudit       sync.Once
	pendingNav        string
	pendingDockBack   *DockBackPayload
	windowDemands     map[string]windowSamplingEntry
	popoverVisible    bool
	statusBarVisible  bool
	activityMu        sync.Mutex
	activityNotified  map[string]bool
	taskManagerOwners map[string]struct{}
	themeLoaded       bool
	themeDark         bool
	appearanceMu            sync.RWMutex
	appearanceWriteMu       sync.Mutex
	appearanceLoaded        bool
	appearanceCache         Appearance
	lastEffectiveRenderTier string
	pushWake                chan struct{}

	shellMu        sync.Mutex
	shellSeq       uint64
	shellAnimating bool
	shellHome      shellAnchor
	shellHomeValid bool
	shellLastFrame application.Rect
	// shellFrameSeq 是写入 shellLastFrame 的那次同步序号；shellSettledSeq 是隐藏前被直接落位的同步序号。
	shellFrameSeq   uint64
	shellSettledSeq uint64
	shellRailW      int
	shellPaneW      int

	onLocaleChange func()
	sandbox        bool

	updaterCheckMu            sync.Mutex // Serializes Wails updater Check calls and download handoff; always acquired before updaterMu.
	updaterMu                 sync.Mutex
	updaterState              UpdaterSnapshot
	updaterPrefs              UpdaterPrefs
	updaterCheckedChannel     string
	updaterGeneration         uint64
	updaterActiveCheck        bool
	updaterActiveCheckGen     uint64
	updaterActiveCheckChannel string
	updaterCheckSeq           uint64
	updaterCheckCancel        context.CancelFunc
	updaterPendingValid       bool
	updaterPendingVersion     string
	updaterPendingChannel     string
	updaterPendingGen         uint64
	updaterDownloadActive     bool
	updaterCancel             context.CancelFunc
	updaterCanceled           bool
	updaterStopAuto           chan struct{}
	updaterProvider           *updaterext.GitHubManifestProvider
	updaterClientOverride     updaterClient
	updaterPreflightOverride  func() updaterext.PreflightResult
}

func NewService(engine *core.Engine) *Service {
	s := &Service{
		engine:   engine,
		pushWake: make(chan struct{}, 1),
	}
	s.SyncLocaleFromAppearance()
	return s
}

func (s *Service) wakePushLoop() {
	if s == nil || s.pushWake == nil {
		return
	}
	select {
	case s.pushWake <- struct{}{}:
	default:
	}
}

func (s *Service) startFlow(ctx context.Context, flowName string, attrs ...attribute.KeyValue) (context.Context, trace.Span) {
	if s == nil || s.engine == nil || s.engine.Telemetry == nil {
		return ctx, nil
	}
	return s.engine.Telemetry.StartFlowSkip(ctx, 1, flowName, attrs...)
}
