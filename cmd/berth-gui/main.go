package main

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"berth/internal/buildinfo"
	"berth/internal/cli"
	"berth/internal/core"
	"berth/internal/desktop"
	"berth/internal/i18n"
	"berth/internal/ipc"
	"berth/internal/pluginrt"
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

// coordinateExistingInstance 在启动新引擎与抢占 IPC 管道前探测现有本机常驻实例：
// - 若常驻实例与当前二进制 SHA-256 一致：非静默托盘启动时唤醒主窗口并返回 true（当前进程立即退出 0）。
// - 若常驻实例为旧构建（SHA-256 不同或旧版未带指纹）：通过已鉴权 IPC 请求旧实例优雅退位并等待释放后返回 false，由新二进制接管。
func coordinateExistingInstance(trayOnly, headlessDaemon bool) bool {
	dataDir, err := buildinfo.DataDir()
	if err != nil || dataDir == "" {
		return false
	}
	client, err := ipc.NewClient(dataDir)
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 900*time.Millisecond)
	raw, _, callErr := client.Call(ctx, "ping", nil)
	cancel()
	if callErr != nil {
		return false
	}

	var peer pingIdentity
	_ = json.Unmarshal(raw, &peer)
	selfExe, selfHash := core.SelfBinaryIdentity()

	if peer.BinarySHA256 != "" && selfHash != "" && strings.EqualFold(peer.BinarySHA256, selfHash) {
		if !trayOnly && !headlessDaemon {
			sCtx, sCancel := context.WithTimeout(context.Background(), 900*time.Millisecond)
			_, _, _ = client.Call(sCtx, "daemon.show_window", nil)
			sCancel()
		}
		return true
	}

	// 已通过本机 ipc.token 鉴权确认存在旧构建守护进程，发起平滑交接
	hCtx, hCancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
	_, _, handoverErr := client.Call(hCtx, "daemon.handover", nil)
	hCancel()
	if handoverErr != nil {
		retireLegacyPredecessor(selfExe)
	}

	deadline := time.Now().Add(4500 * time.Millisecond)
	for time.Now().Before(deadline) {
		time.Sleep(120 * time.Millisecond)
		pCtx, pCancel := context.WithTimeout(context.Background(), 350*time.Millisecond)
		_, _, pErr := client.Call(pCtx, "ping", nil)
		pCancel()
		if pErr != nil {
			break
		}
	}
	return false
}

func retireLegacyPredecessor(selfExe string) {
	selfPID := int32(os.Getpid())
	cleanSelf := strings.ToLower(filepath.Clean(selfExe))
	procs, err := process.Processes()
	if err != nil {
		return
	}
	for _, p := range procs {
		if p.Pid == selfPID || p.Pid <= 4 {
			continue
		}
		name, err := p.Name()
		if err != nil {
			continue
		}
		low := strings.ToLower(strings.TrimSuffix(name, ".exe"))
		if low != "berth" {
			continue
		}
		exe, _ := p.Exe()
		if exe != "" && cleanSelf != "" && strings.EqualFold(filepath.Clean(exe), cleanSelf) {
			continue
		}
		_ = p.Terminate()
	}
}

func filterDarwinLaunchArgs(args []string) []string {
	out := make([]string, 0, len(args))
	for _, a := range args {
		if strings.HasPrefix(a, "-psn_") {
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

	if err := sandboxSetup(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	args := filterDarwinLaunchArgs(os.Args[1:])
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

	if coordinateExistingInstance(trayOnly, headlessDaemon) {
		os.Exit(0)
	}

	opts, err := engineOptions()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	engine, err := core.NewEngine(opts)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if err := validateSandboxEngine(engine); err != nil {
		_ = engine.Close()
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if err := engine.StartIPC(); err != nil {
		_ = engine.Close()
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	if headlessDaemon {
		_, span := engine.Telemetry.StartFlow(context.Background(), "托盘常驻")
		span.End()
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
		<-sigCh
		_ = engine.Close()
		return
	}

	distFS, err := fs.Sub(embeddedAssets, "assets/dist")
	if err != nil {
		_ = engine.Close()
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	svc := desktop.NewService(engine)
	engine.SetWindowHooks(svc.ShowMainWindowTarget, svc.RequestQuit)
	engine.StartPlugins(pluginrt.Registered())
	sum := sha256.Sum256([]byte(strings.ToLower(engine.DataDir)))
	uniqueID := "com.shusfun.berth." + hex.EncodeToString(sum[:6])

	app := application.New(application.Options{
		Name:        "Berth",
		Description: i18n.T("app.description"),
		Icon:        appIcon,
		Windows:     windowsAppOptions(engine.DataDir),
		SingleInstance: &application.SingleInstanceOptions{
			UniqueID: uniqueID,
			ExitCode: 0,
			OnSecondInstanceLaunch: func(data application.SecondInstanceData) {
				for _, a := range data.Args {
					if a == "--tray" {
						return
					}
				}
				svc.ShowMainWindow()
			},
		},
		Assets: application.AssetOptions{
			Handler:        application.BundledAssetFileServer(distFS),
			DisableLogging: true,
		},
		OnShutdown: func() {
			svc.Shutdown()
			_ = engine.Close()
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
	svc.AttachWails(app,
		func() *application.WebviewWindow {
			opts := winOpts
			opts.Hidden = true
			opts.BackgroundColour = svc.WindowBackgroundColour()
			return app.Window.NewWithOptions(opts)
		},
		func() *application.WebviewWindow {
			opts := popOpts
			opts.BackgroundColour = svc.WindowBackgroundColour()
			return app.Window.NewWithOptions(opts)
		})
	svc.StartMonitorSurfaces()
	svc.SetSamplingDemand(false, "overview", false)
	if !trayOnly {
		app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) { svc.ShowMainWindow() })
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
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
