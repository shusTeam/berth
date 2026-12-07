package main

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"

	"berth/internal/appicon"
	"berth/internal/buildinfo"
	"berth/internal/cli"
	"berth/internal/core"
	"berth/internal/desktop"
	"berth/internal/i18n"
	"berth/internal/ipc"
	"berth/internal/pluginrt"
	"berth/internal/safety"
	"berth/internal/updaterext"
	_ "berth/plugins/all"

	"github.com/shirou/gopsutil/v4/process"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"github.com/wailsapp/wails/v3/pkg/updater"
)

//go:embed all:assets/dist
var embeddedAssets embed.FS

//go:embed assets/appicon.png
var appIcon []byte

type pingIdentity struct {
	PID          int    `json:"pid"`
	ExePath      string `json:"exe_path"`
	BinarySHA256 string `json:"binary_sha256"`
}

// acquireSingleInstance 在启动新引擎和抢占 IPC 管道前获取目录独占实例锁：
// - 若拿到锁：检查是否存在未带 instance.lock 的遗留实例占用 IPC，优雅请求退位后再由本进程启动。
// - 若锁已被占用（绝不调用 StartIPC 删掉运行中实例的 socket）：
//   - 若已有实例为同构建 SHA-256：非静默模式唤醒其主窗口后返回 alreadyRunning=true 退出。
//   - 若为旧构建：通过 IPC 请求其退位并等待真正释放 instance.lock；超时仍未释放则返回错误拒绝双开。
// - 沙箱构建若探测到非沙箱守护进程：立即返回阻断错误并中止启动。
func acquireSingleInstance(dataDir string, trayOnly, headlessDaemon bool) (*safety.FileLock, bool, error) {
	_, selfHash := core.SelfBinaryIdentity()
	return acquireSingleInstanceWith(dataDir, trayOnly, headlessDaemon, selfHash, 1500*time.Millisecond, 6000*time.Millisecond)
}

func acquireSingleInstanceWith(
	dataDir string,
	trayOnly, headlessDaemon bool,
	selfHash string,
	pingWait, handoverWait time.Duration,
) (*safety.FileLock, bool, error) {
	lock, err := safety.AcquireInstanceLock(dataDir)
	if err == nil {
		// 兼容未写 instance.lock 的旧常驻进程占着 IPC：仅做一次探测交接
		peer, ok, pErr := pingRunningInstanceChecked(dataDir, 600*time.Millisecond)
		if pErr != nil {
			_ = lock.Release()
			return nil, false, pErr
		}
		if ok {
			handoverRunningInstance(dataDir, peer.PID, handoverWait)
			if lockErr := waitForIPCRelease(dataDir, handoverWait); lockErr != nil {
				_ = lock.Release()
				return nil, false, lockErr
			}
		}
		return lock, false, nil
	}
	if safety.ExitCodeOf(err) != safety.ExitBlocked {
		return nil, false, err
	}

	deadline := time.Now().Add(pingWait)
	for {
		if l, lErr := safety.AcquireInstanceLock(dataDir); lErr == nil {
			return l, false, nil
		}
		peer, ok, pErr := pingRunningInstanceChecked(dataDir, 450*time.Millisecond)
		if pErr != nil {
			return nil, false, pErr
		}
		if ok {
			if peer.BinarySHA256 != "" && selfHash != "" && strings.EqualFold(peer.BinarySHA256, selfHash) {
				if !trayOnly && !headlessDaemon {
					wakeRunningInstance(dataDir)
				}
				return nil, true, nil
			}
			handoverRunningInstance(dataDir, peer.PID, handoverWait)
			lockDeadline := time.Now().Add(handoverWait)
			for time.Now().Before(lockDeadline) {
				if l, lErr := safety.AcquireInstanceLock(dataDir); lErr == nil {
					return l, false, nil
				}
				time.Sleep(120 * time.Millisecond)
			}
			return nil, false, fmt.Errorf("已有另一个 Berth 实例正在运行且未能退出交接")
		}
		if !time.Now().Before(deadline) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}

	if l, lErr := safety.AcquireInstanceLock(dataDir); lErr == nil {
		return l, false, nil
	}
	if !trayOnly && !headlessDaemon {
		wakeRunningInstance(dataDir)
	}
	if trayOnly {
		return nil, true, nil
	}
	if pid := safety.ReadInstanceLockPID(dataDir); pid > 0 {
		return nil, false, fmt.Errorf("已有另一个 Berth 实例正在运行（PID %d）", pid)
	}
	return nil, false, fmt.Errorf("已有另一个 Berth 实例正在运行")
}

func pingRunningInstance(dataDir string, timeout time.Duration) (pingIdentity, bool) {
	peer, ok, _ := pingRunningInstanceChecked(dataDir, timeout)
	return peer, ok
}

func pingRunningInstanceChecked(dataDir string, timeout time.Duration) (pingIdentity, bool, error) {
	client, err := ipc.NewClient(dataDir)
	if err != nil {
		return pingIdentity{}, false, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	raw, _, callErr := client.Call(ctx, "ping", nil)
	cancel()
	if callErr != nil {
		if safety.ExitCodeOf(callErr) == safety.ExitBlocked {
			return pingIdentity{}, false, callErr
		}
		return pingIdentity{}, false, nil
	}
	if err := sandboxVerifyPeerDaemon(client, dataDir); err != nil {
		return pingIdentity{}, false, err
	}
	var peer pingIdentity
	_ = json.Unmarshal(raw, &peer)
	return peer, true, nil
}

func wakeRunningInstance(dataDir string) {
	client, err := ipc.NewClient(dataDir)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 900*time.Millisecond)
	_, _, _ = client.Call(ctx, "daemon.show_window", nil)
	cancel()
}

func handoverRunningInstance(dataDir string, peerPID int, _ time.Duration) {
	client, err := ipc.NewClient(dataDir)
	if err == nil {
		hCtx, hCancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
		_, _, handoverErr := client.Call(hCtx, "daemon.handover", nil)
		hCancel()
		if handoverErr == nil {
			return
		}
	}
	terminateTargetPID(peerPID)
}

func waitForIPCRelease(dataDir string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, ok := pingRunningInstance(dataDir, 350*time.Millisecond); !ok {
			return nil
		}
		time.Sleep(120 * time.Millisecond)
	}
	return fmt.Errorf("已有旧版 Berth 实例未能退出交接")
}

func terminateTargetPID(pid int) {
	if pid <= 4 || pid == os.Getpid() {
		return
	}
	p, err := process.NewProcess(int32(pid))
	if err != nil {
		return
	}
	name, err := p.Name()
	if err != nil {
		return
	}
	low := strings.ToLower(strings.TrimSuffix(name, ".exe"))
	if low != "berth" {
		return
	}
	_ = p.Terminate()
}

func filterPlatformLaunchArgs(args []string) []string {
	if runtime.GOOS != "darwin" || len(args) == 0 {
		return args
	}
	out := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		a := args[i]
		if strings.HasPrefix(a, "-psn_") {
			continue
		}
		if strings.HasPrefix(a, "-NS") || strings.HasPrefix(a, "-Apple") {
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				i++
			}
			continue
		}
		out = append(out, a)
	}
	return out
}

func main() {
	// Must run BEFORE single-instance handoff so Wails update helper does not exit on SHA-256 match.
	updater.HandleHelperMode()
	syncBundledCLI()

	if err := sandboxPrepareEnv(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	args := filterPlatformLaunchArgs(os.Args[1:])
	trayOnly := false
	headlessDaemon := false
	for _, a := range args {
		switch a {
		case "--tray":
			trayOnly = true
		case "--daemon":
			headlessDaemon = true
		}
	}

	if runtime.GOOS == "darwin" && len(args) > 0 && !trayOnly && !headlessDaemon {
		os.Exit(cli.Run(args))
	}
	core.HydratePlatformEnv()

	if err := sandboxSetupDaemon(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	opts, err := engineOptions()
	if err != nil {
		sandboxShutdown()
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	dataDir := opts.DataDir
	if dataDir == "" {
		dataDir, err = buildinfo.DataDir()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}

	instanceLock, alreadyRunning, instErr := acquireSingleInstance(dataDir, trayOnly, headlessDaemon)
	if instErr != nil {
		fmt.Fprintln(os.Stderr, instErr)
		os.Exit(1)
	}
	if alreadyRunning {
		os.Exit(0)
	}
	defer func() { _ = instanceLock.Release() }()

	engine, err := core.NewEngine(opts)
	if err != nil {
		sandboxShutdown()
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if err := validateSandboxEngine(engine); err != nil {
		_ = engine.Close()
		sandboxShutdown()
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	if headlessDaemon {
		if err := engine.StartIPC(); err != nil {
			_ = engine.Close()
			sandboxShutdown()
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		_, span := engine.Telemetry.StartFlow(context.Background(), "托盘常驻")
		span.End()
		handoverCh := make(chan struct{}, 1)
		engine.SetWindowHooks(nil, func() {
			select {
			case handoverCh <- struct{}{}:
			default:
			}
		})
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
		select {
		case <-sigCh:
		case <-handoverCh:
		}
		_ = engine.Close()
		_ = instanceLock.Release()
		sandboxShutdown()
		return
	}

	distFS, err := fs.Sub(embeddedAssets, "assets/dist")
	if err != nil {
		_ = engine.Close()
		sandboxShutdown()
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	svc := desktop.NewService(engine)
	engine.SetWindowHooks(svc.ShowMainWindowTarget, svc.RequestQuit)
	registerSandboxHooks(engine, svc)
	engine.StartPlugins(pluginrt.Registered())

	macOpts := application.MacOptions{}
	if runtime.GOOS == "darwin" && trayOnly {
		macOpts.ActivationPolicy = application.ActivationPolicyAccessory
	}

	iconSvc := appicon.New(appicon.Options{})
	app := application.New(application.Options{
		Name:        "Berth",
		Description: i18n.T("app.description"),
		Icon:        appIcon,
		Mac:         macOpts,
		Windows:     windowsAppOptions(engine.DataDir),
		Assets: application.AssetOptions{
			Handler:        application.BundledAssetFileServer(distFS),
			DisableLogging: true,
			Middleware: func(next http.Handler) http.Handler {
				next = iconSvc.Middleware(next)
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path == "/wails/custom.js" {
						w.WriteHeader(http.StatusNoContent)
						return
					}
					next.ServeHTTP(w, r)
				})
			},
		},
		OnShutdown: func() {
			svc.Shutdown()
			_ = engine.Close()
			_ = instanceLock.Release()
		},
	})

	if ghProv, pErr := updaterext.NewGitHubManifestProvider(updaterext.Config{
		Repository:  buildinfo.ReleaseRepo,
		ChannelFunc: svc.EffectiveUpdaterChannel,
		TokenFunc:   func(ctx context.Context) string { return engine.Sync.GitHubToken(ctx) },
	}); pErr == nil {
		_ = svc.AttachUpdater(app, ghProv, isSandboxBuild)
	}

	app.RegisterService(application.NewService(svc))

	winOpts := application.WebviewWindowOptions{
		Name:               "main",
		Title:              "Berth",
		Width:              1381,
		Height:             821,
		MinWidth:           699,
		MinHeight:          581,
		Hidden:             trayOnly,
		Frameless:          runtime.GOOS != "darwin",
		BackgroundColour:   svc.WindowBackgroundColour(),
		UseApplicationMenu: false,
	}
	if runtime.GOOS == "darwin" {
		winOpts.Mac.TitleBar = application.MacTitleBarHiddenInset
	} else if runtime.GOOS == "windows" {
		winOpts.Windows.NonClientRegionSupport = true
	}
	popOpts := application.WebviewWindowOptions{
		Name:               "popover",
		Title:              i18n.T("win.popover"),
		URL:                "/?view=tray",
		Width:              405,
		Height:             345,
		DisableResize:      true,
		Frameless:          true,
		AlwaysOnTop:        true,
		Hidden:             true,
		BackgroundColour:   application.NewRGB(24, 24, 29),
		UseApplicationMenu: false,
		Windows: application.WindowsWindow{
			HiddenOnTaskbar: true,
		},
	}
	if runtime.GOOS == "darwin" {
		popOpts.Mac.WindowClass = application.MacWindowClassPanel
		popOpts.Mac.PanelPreferences.NonActivating = true
		popOpts.Mac.WindowLevel = application.MacWindowLevelPopUpMenu
		popOpts.Mac.CollectionBehavior = application.MacWindowCollectionBehaviorCanJoinAllSpaces |
			application.MacWindowCollectionBehaviorFullScreenAuxiliary |
			application.MacWindowCollectionBehaviorTransient |
			application.MacWindowCollectionBehaviorIgnoresCycle
	}
	var newCard func() *application.WebviewWindow
	if runtime.GOOS != "windows" {
		newCard = func() *application.WebviewWindow {
			opts := popOpts
			opts.BackgroundColour = svc.WindowBackgroundColour()
			return app.Window.NewWithOptions(opts)
		}
	}
	svc.AttachWails(app,
		func() *application.WebviewWindow {
			opts := winOpts
			opts.Hidden = true
			opts.BackgroundColour = svc.WindowBackgroundColour()
			return app.Window.NewWithOptions(opts)
		},
		newCard)
	if err := engine.StartIPC(); err != nil {
		_ = engine.Close()
		_ = instanceLock.Release()
		sandboxShutdown()
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	svc.StartMonitorSurfaces()
	svc.SetSamplingDemand(false, "overview", false)
	app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		svc.MarkApplicationStarted()
		if !trayOnly {
			svc.ShowMainWindow()
		}
	})
	if runtime.GOOS == "darwin" {
		app.Event.OnApplicationEvent(events.Mac.ApplicationShouldHandleReopen, func(*application.ApplicationEvent) {
			svc.ShowMainWindow()
		})
	}

	// macOS draws its own menu bar item; a Wails tray there would be a second one.
	if runtime.GOOS != "darwin" {
		tray := app.SystemTray.New()
		tray.SetIcon(desktop.RenderTrayIconPNG(false))
		tray.SetDarkModeIcon(desktop.RenderTrayIconPNG(true))
		tray.OnClick(func() { svc.ToggleCard(nil) })
		tray.OnDoubleClick(svc.ShowMainWindow)

		buildTrayMenu := func() *application.Menu {
			m := app.NewMenu()
			m.Add(i18n.T("tray.open_console")).OnClick(func(*application.Context) {
				svc.ShowMainWindow()
			})
			m.Add(i18n.T("tray.rescan")).OnClick(func(*application.Context) {
				engine.Sampler.Invalidate("all")
				go func() {
					_, _ = engine.Sampler.GetRuntime(context.Background(), true)
				}()
			})
			m.Add(i18n.T("tray.check_update")).OnClick(func(*application.Context) {
				svc.OpenUpdaterAndCheck()
			})
			if runtime.GOOS == "windows" {
				m.AddSeparator()
				for index, key := range []string{"tray.strip_taskbar", "tray.strip_float", "tray.strip_hidden"} {
					idx := index
					m.Add(i18n.T(key)).OnClick(func(*application.Context) { svc.SetStripPlace(idx) })
				}
			}
			m.AddSeparator()
			m.Add(i18n.T("tray.quit")).OnClick(func(*application.Context) {
				svc.RequestQuit()
			})
			return m
		}
		tray.SetMenu(buildTrayMenu())
		svc.SetOnLocaleChange(func() {
			application.InvokeSync(func() {
				tray.SetMenu(buildTrayMenu())
			})
		})
		engine.Sampler.SetTrayUpdater(func(primary, secondary, combined string, visible bool) {
			tray.SetTooltip(i18n.T("tray.tooltip", combined))
		})
	}

	_, traySpan := engine.Telemetry.StartFlow(context.Background(), "托盘常驻")
	traySpan.End()

	if err := app.Run(); err != nil {
		svc.Shutdown()
		_ = engine.Close()
		sandboxShutdown()
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	_ = engine.Close()
	sandboxShutdown()
}
