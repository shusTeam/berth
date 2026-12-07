//go:build windows

// Package stripwin shows the monitor strip in a native layered window: owned
// by the taskbar so it always sits on it, or floating on the desktop. It never
// takes focus and holds no web view.
package stripwin

import (
	"image"
	"math"
	"runtime"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

type Mode int

const (
	Taskbar Mode = iota
	Float
)

type Events struct {
	Click       func(image.Point)
	DoubleClick func()
	// BeforeMenuOpen fires just before the right-click panel opens.
	BeforeMenuOpen func()
	// MenuRender draws the panel for the hovered entry and returns one hit
	// rectangle per target; MenuSelect reports whether the panel stays open.
	MenuRender func(hover int, env Env) (*image.RGBA, []image.Rectangle)
	MenuSelect func(hit int, env Env) (keepOpen bool)
	// Moved reports where the user left the floating strip.
	Moved func(x, y int)
	// Environment fires when scale, height or theme changed and the strip
	// must be drawn again.
	Environment func()
}

type Env struct {
	Scale          float64
	Height         int
	AvailableWidth int
	Dark           bool
	Attached       bool
	Reason         string
}

type Rect struct{ X, Y, W, H int }

type Strip struct {
	mode   Mode
	events Events

	mu            sync.Mutex
	hwnd          windows.HWND
	img           *image.RGBA
	hoverImg      *image.RGBA
	visible       bool
	leftSide      bool
	env           Env
	x, y          int
	placed        bool
	rect          Rect
	hidden        bool // tucked against a screen edge
	hovered       bool // pointer currently over the floating strip
	edge          int  // 0 none, 1 left, 2 right
	pressed       bool
	pressAt       point
	tracking      bool
	closed        bool
	ready         chan struct{}
	panel         *panel      // window thread only
	taskbarOrigin image.Point // window thread only
	shown         bool        // window thread only
	timerOn       bool        // window thread only
	darkKnown     bool        // window thread only
	darkCached    bool        // window thread only
	presentedImg  *image.RGBA // window thread only
	presentedX    int         // window thread only
	presentedY    int         // window thread only
	lastActiveImg *image.RGBA // window thread only
	animFromImg   *image.RGBA // window thread only
	animToImg     *image.RGBA // window thread only
	animStep      int         // window thread only
	animTotal     int         // window thread only
	animFromX     int         // window thread only
	animFromY     int         // window thread only
	animTargetX   int         // window thread only
	animTargetY   int         // window thread only
	animFromAlpha byte        // window thread only
}

type point struct{ X, Y int32 }
type rect struct{ Left, Top, Right, Bottom int32 }
type size struct{ CX, CY int32 }
type msg struct {
	Hwnd    windows.HWND
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      point
}
type wndClassEx struct {
	Size                   uint32
	Style                  uint32
	WndProc                uintptr
	ClsExtra, WndExtra     int32
	Instance, Icon, Cursor windows.Handle
	Background             windows.Handle
	MenuName, ClassName    *uint16
	IconSm                 windows.Handle
}
type bitmapInfoHeader struct {
	Size                         uint32
	Width, Height                int32
	Planes, BitCount             uint16
	Compression, SizeImage       uint32
	XPelsPerMeter, YPelsPerMeter int32
	ClrUsed, ClrImportant        uint32
}
type blendFunction struct{ Op, Flags, Alpha, Format byte }
type trackMouseEvent struct {
	Size  uint32
	Flags uint32
	Hwnd  windows.HWND
	Hover uint32
}

var (
	user32  = windows.NewLazySystemDLL("user32.dll")
	gdi32   = windows.NewLazySystemDLL("gdi32.dll")
	shell32 = windows.NewLazySystemDLL("shell32.dll")

	pRegisterClassEx     = user32.NewProc("RegisterClassExW")
	pCreateWindowEx      = user32.NewProc("CreateWindowExW")
	pDefWindowProc       = user32.NewProc("DefWindowProcW")
	pDestroyWindow       = user32.NewProc("DestroyWindow")
	pGetMessage          = user32.NewProc("GetMessageW")
	pTranslateMessage    = user32.NewProc("TranslateMessage")
	pDispatchMessage     = user32.NewProc("DispatchMessageW")
	pPostMessage         = user32.NewProc("PostMessageW")
	pPostQuitMessage     = user32.NewProc("PostQuitMessage")
	pFindWindow          = user32.NewProc("FindWindowW")
	pFindWindowEx        = user32.NewProc("FindWindowExW")
	pGetWindowRect       = user32.NewProc("GetWindowRect")
	pSetWindowLongPtr    = user32.NewProc("SetWindowLongPtrW")
	pShowWindow          = user32.NewProc("ShowWindow")
	pSetWindowPos        = user32.NewProc("SetWindowPos")
	pUpdateLayeredWindow = user32.NewProc("UpdateLayeredWindow")
	pGetDC               = user32.NewProc("GetDC")
	pReleaseDC           = user32.NewProc("ReleaseDC")
	pSetTimer            = user32.NewProc("SetTimer")
	pKillTimer           = user32.NewProc("KillTimer")
	pLoadCursor          = user32.NewProc("LoadCursorW")
	pGetDpiForWindow     = user32.NewProc("GetDpiForWindow")
	pRegisterWindowMsg   = user32.NewProc("RegisterWindowMessageW")
	pCreatePopupMenu     = user32.NewProc("CreatePopupMenu")
	pAppendMenu          = user32.NewProc("AppendMenuW")
	pTrackPopupMenu      = user32.NewProc("TrackPopupMenu")
	pDestroyMenu         = user32.NewProc("DestroyMenu")
	pSetForegroundWindow = user32.NewProc("SetForegroundWindow")
	pGetCursorPos        = user32.NewProc("GetCursorPos")
	pReleaseCapture      = user32.NewProc("ReleaseCapture")
	pSetCapture          = user32.NewProc("SetCapture")
	pSendMessage         = user32.NewProc("SendMessageW")
	pSystemParametersInf = user32.NewProc("SystemParametersInfoW")
	pTrackMouseEvent     = user32.NewProc("TrackMouseEvent")
	pMonitorFromWindow   = user32.NewProc("MonitorFromWindow")
	pMonitorFromPoint    = user32.NewProc("MonitorFromPoint")
	pGetMonitorInfo      = user32.NewProc("GetMonitorInfoW")
	pCreateCompatibleDC  = gdi32.NewProc("CreateCompatibleDC")
	pCreateDIBSection    = gdi32.NewProc("CreateDIBSection")
	pSelectObject        = gdi32.NewProc("SelectObject")
	pDeleteObject        = gdi32.NewProc("DeleteObject")
	pDeleteDC            = gdi32.NewProc("DeleteDC")
	pQueryNotifyState    = shell32.NewProc("SHQueryUserNotificationState")

	classOnce      sync.Once
	className, _   = windows.UTF16PtrFromString("BerthMonitorStrip")
	taskbarCreated uint32
	stripsMu       sync.Mutex
	strips         = map[windows.HWND]*Strip{}
)

const (
	wsPopup         = 0x80000000
	wsExLayered     = 0x00080000
	wsExToolWindow  = 0x00000080
	wsExNoActivate  = 0x08000000
	wsExTopmost     = 0x00000008
	csDblClks       = 0x0008
	wmDestroy       = 0x0002
	wmSettingChange = 0x001A
	wmMouseActivate = 0x0021
	wmTimer         = 0x0113
	wmMouseMove     = 0x0200
	wmLButtonDown   = 0x0201
	wmLButtonUp     = 0x0202
	wmLButtonDbl    = 0x0203
	wmRButtonUp     = 0x0205
	wmNCLButtonDown = 0x00A1
	wmExitSizeMove  = 0x0232
	wmMouseLeave    = 0x02A3
	wmDpiChanged    = 0x02E0
	wmApp           = 0x8000
	wmAppRedraw     = wmApp + 1
	wmAppClose      = wmApp + 2
	wmAppVisibility = wmApp + 3
	wmAppPlace      = wmApp + 4
	htCaption       = 2
	maNoActivate    = 3
	swHide          = 0
	swShowNA        = 8
	swpNoSize       = 0x0001
	swpNoMove       = 0x0002
	swpNoZOrder     = 0x0004
	swpNoActivate   = 0x0010
	gwlpHwndParent  = ^uintptr(7) // -8
	snapDistance    = 23
)

func registerClass() {
	classOnce.Do(func() {
		cursor, _, _ := pLoadCursor.Call(0, 32512)
		wc := wndClassEx{Style: csDblClks, WndProc: syscall.NewCallback(wndProc), Cursor: windows.Handle(cursor), ClassName: className}
		wc.Size = uint32(unsafe.Sizeof(wc))
		pRegisterClassEx.Call(uintptr(unsafe.Pointer(&wc)))
		name, _ := windows.UTF16PtrFromString("TaskbarCreated")
		id, _, _ := pRegisterWindowMsg.Call(uintptr(unsafe.Pointer(name)))
		taskbarCreated = uint32(id)
	})
}

// New creates the window on its own message thread. It stays hidden until
// Show is called and an image was set.
func New(mode Mode, events Events) *Strip {
	s := &Strip{mode: mode, events: events, ready: make(chan struct{})}
	go s.loop()
	<-s.ready
	return s
}

func (s *Strip) loop() {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	registerClass()
	first := true
	for {
		hwnd := s.createWindow()
		if first {
			close(s.ready)
			first = false
		}
		if hwnd == 0 {
			return
		}
		s.runWindow(hwnd)
		s.mu.Lock()
		closed := s.closed
		s.mu.Unlock()
		if closed {
			return
		}
		// The shell can destroy an owned popup along with the taskbar.
		// Recreate it so it can see the new taskbar on the next shell message.
	}
}

func (s *Strip) createWindow() windows.HWND {
	title, _ := windows.UTF16PtrFromString("Berth 监视条")
	ex := uintptr(wsExLayered | wsExToolWindow | wsExNoActivate | wsExTopmost)
	created, _, _ := pCreateWindowEx.Call(ex, uintptr(unsafe.Pointer(className)), uintptr(unsafe.Pointer(title)), wsPopup, 0, 0, 1, 1, 0, 0, 0, 0)
	hwnd := windows.HWND(created)
	s.mu.Lock()
	if hwnd == 0 {
		s.env.Reason = "无法创建监视条窗口"
		s.mu.Unlock()
		return 0
	}
	if s.closed {
		s.mu.Unlock()
		pDestroyWindow.Call(created)
		return 0
	}
	s.hwnd = hwnd
	s.mu.Unlock()
	stripsMu.Lock()
	strips[hwnd] = s
	stripsMu.Unlock()
	s.redraw()
	return hwnd
}

func (s *Strip) syncTimer(active bool) {
	if s.hwnd == 0 || s.timerOn == active {
		return
	}
	if active {
		pSetTimer.Call(uintptr(s.hwnd), 1, 2000, 0)
	} else {
		pKillTimer.Call(uintptr(s.hwnd), 1)
	}
	s.timerOn = active
}

func (s *Strip) cachedDark() bool {
	if !s.darkKnown {
		s.darkCached = taskbarDark()
		s.darkKnown = true
	}
	return s.darkCached
}

func (s *Strip) runWindow(hwnd windows.HWND) {
	var m msg
	for {
		got, _, _ := pGetMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(got) <= 0 {
			break
		}
		pTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		pDispatchMessage.Call(uintptr(unsafe.Pointer(&m)))
	}
	if s.panel != nil {
		s.closePanel()
		pDestroyWindow.Call(uintptr(s.panel.hwnd))
		panelsMu.Lock()
		delete(panels, s.panel.hwnd)
		panelsMu.Unlock()
		s.panel = nil
	}
	stripsMu.Lock()
	delete(strips, hwnd)
	stripsMu.Unlock()
	s.mu.Lock()
	s.hwnd = 0
	s.pressed, s.tracking = false, false
	s.mu.Unlock()
	s.timerOn = false
	s.presentedImg = nil
}

func findWindow(parent windows.HWND, class string) windows.HWND {
	name, _ := windows.UTF16PtrFromString(class)
	var found uintptr
	if parent == 0 {
		found, _, _ = pFindWindow.Call(uintptr(unsafe.Pointer(name)), 0)
	} else {
		found, _, _ = pFindWindowEx.Call(uintptr(parent), 0, uintptr(unsafe.Pointer(name)), 0)
	}
	return windows.HWND(found)
}

func windowRect(hwnd windows.HWND) (rect, bool) {
	var r rect
	ok, _, _ := pGetWindowRect.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&r)))
	return r, ok != 0
}

func dpiScale(hwnd windows.HWND) float64 {
	if pGetDpiForWindow.Find() != nil {
		return 1
	}
	dpi, _, _ := pGetDpiForWindow.Call(uintptr(hwnd))
	if dpi == 0 {
		return 1
	}
	return float64(dpi) / 96
}

func taskbarDark() bool {
	key, err := registry.OpenKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`, registry.QUERY_VALUE)
	if err != nil {
		return true
	}
	defer key.Close()
	light, _, err := key.GetIntegerValue("SystemUsesLightTheme")
	return err != nil || light == 0
}

// attach makes the taskbar the owner, which keeps the strip above it and
// lets it follow the taskbar behind full screen windows. Runs on the window thread.
func (s *Strip) attach(img *image.RGBA, leftSide bool) Env {
	env := Env{Scale: dpiScale(s.hwnd), Dark: s.cachedDark(), Attached: true}
	if s.mode == Taskbar {
		taskbar := findWindow(0, "Shell_TrayWnd")
		bounds, ok := windowRect(taskbar)
		switch {
		case taskbar == 0 || !ok:
			env.Attached, env.Reason = false, "没有找到系统任务栏"
		case bounds.Right-bounds.Left < bounds.Bottom-bounds.Top:
			env.Attached, env.Reason = false, "任务栏是竖向的，暂不支持"
		default:
			pSetWindowLongPtr.Call(uintptr(s.hwnd), gwlpHwndParent, uintptr(taskbar))
			env.Scale = dpiScale(taskbar)
			env.Height = int(bounds.Bottom - bounds.Top)
			width := 0
			if img != nil {
				width = img.Bounds().Dx()
			}
			origin, available := taskbarSlot(taskbar, bounds, width, env.Scale, leftSide)
			env.AvailableWidth = available
			if img != nil {
				s.taskbarOrigin = origin
				if width > available {
					env.Attached, env.Reason = false, "任务栏没有足够的空位"
				}
			}
		}
	}
	s.mu.Lock()
	changed := s.env != env
	s.env = env
	s.mu.Unlock()
	if changed && s.events.Environment != nil {
		go s.events.Environment()
	}
	return env
}

func workAreaForPoint(x, y int) (rect, bool) {
	type monitorInfo struct {
		Size          uint32
		Monitor, Work rect
		Flags         uint32
	}
	var monitor uintptr
	if unsafe.Sizeof(uintptr(0)) == 8 {
		pt := uintptr(uint32(int32(x))) | (uintptr(uint32(int32(y))) << 32)
		monitor, _, _ = pMonitorFromPoint.Call(pt, 2)
	} else {
		monitor, _, _ = pMonitorFromPoint.Call(uintptr(uint32(int32(x))), uintptr(uint32(int32(y))), 2)
	}
	if monitor == 0 {
		return rect{}, false
	}
	info := monitorInfo{}
	info.Size = uint32(unsafe.Sizeof(info))
	if ok, _, _ := pGetMonitorInfo.Call(monitor, uintptr(unsafe.Pointer(&info))); ok != 0 {
		return info.Work, true
	}
	return rect{}, false
}

func workArea(hwnd windows.HWND) rect {
	type monitorInfo struct {
		Size          uint32
		Monitor, Work rect
		Flags         uint32
	}
	monitor, _, _ := pMonitorFromWindow.Call(uintptr(hwnd), 2)
	info := monitorInfo{}
	info.Size = uint32(unsafe.Sizeof(info))
	if ok, _, _ := pGetMonitorInfo.Call(monitor, uintptr(unsafe.Pointer(&info))); ok != 0 {
		return info.Work
	}
	var r rect
	pSystemParametersInf.Call(0x0030, 0, uintptr(unsafe.Pointer(&r)), 0)
	return r
}

func taskbarSlot(taskbar windows.HWND, bounds rect, width int, scale float64, leftSide bool) (image.Point, int) {
	apps, _ := windowRect(findWindow(taskbar, "ReBarWindow32"))
	start, _ := windowRect(findWindow(taskbar, "Start"))
	search, _ := windowRect(findWindow(taskbar, "TrayDummySearchControl"))
	notify, _ := windowRect(findWindow(taskbar, "TrayNotifyWnd"))
	// Windows 11 draws Widgets within a compositor window spanning the bar.
	// Keep its expanded button area clear when apps are centered.
	leading := int(bounds.Left)
	if findWindow(taskbar, "Windows.UI.Composition.DesktopWindowContentBridge") != 0 && start.Left > bounds.Left {
		leading += int(160 * scale)
	}
	return taskbarBounds(toRect(bounds), toRect(notify), []Rect{toRect(start), toRect(search), toRect(apps)}, leading, width, int(5*scale), leftSide)
}

func taskbarPosition(taskbar, notify Rect, occupied []Rect, leading, width, margin int, leftSide bool) (image.Point, bool) {
	point, available := taskbarBounds(taskbar, notify, occupied, leading, width, margin, leftSide)
	return point, available > 0 && width <= available
}

func taskbarBounds(taskbar, notify Rect, occupied []Rect, leading, width, margin int, leftSide bool) (image.Point, int) {
	if notify.W <= 0 || notify.X <= taskbar.X || notify.X >= taskbar.X+taskbar.W {
		return image.Point{}, 0
	}
	first, last := notify.X, taskbar.X
	for _, item := range occupied {
		if item.W > 0 && item.X < notify.X && item.X+item.W > taskbar.X {
			first = min(first, item.X)
			last = max(last, item.X+item.W)
		}
	}
	if first == notify.X {
		return image.Point{}, 0
	}
	if leftSide {
		x := leading + margin
		return image.Pt(x, taskbar.Y), max(0, first-x-margin)
	}
	x := notify.X - width - margin
	return image.Pt(x, taskbar.Y), max(0, notify.X-last-2*margin)
}

func toRect(r rect) Rect {
	return Rect{int(r.Left), int(r.Top), int(r.Right - r.Left), int(r.Bottom - r.Top)}
}

// position resolves the window origin for the current image. Window thread only.
func (s *Strip) position(width, height, baseW, baseH int) (int, int) {
	s.mu.Lock()
	scale, x, y, placed, edge, hidden := s.env.Scale, s.x, s.y, s.placed, s.edge, s.hidden
	s.mu.Unlock()
	if s.mode == Taskbar {
		return s.taskbarOrigin.X, s.taskbarOrigin.Y
	}
	var work rect
	if placed {
		if w, ok := workAreaForPoint(x, y); ok {
			work = w
		} else {
			work = workArea(s.hwnd)
		}
	} else {
		work = workArea(s.hwnd)
	}
	if scale <= 0 {
		scale = 1
	}
	if baseW <= 0 {
		baseW = width
	}
	if baseH <= 0 {
		baseH = height
	}
	if !placed {
		x, y = int(work.Right)-baseW-int(23*scale), int(work.Bottom)-baseH-int(23*scale)
	}
	// Anchor expanded hover image inward when near right or bottom screen edges, preserving base anchor.
	if width > baseW && x+width > int(work.Right)-int(7*scale) {
		x = x + baseW - width
	}
	if height > baseH && y+height > int(work.Bottom)-int(7*scale) {
		y = y + baseH - height
	}
	x = max(int(work.Left), min(x, int(work.Right)-width))
	y = max(int(work.Top), min(y, int(work.Bottom)-height))
	if hidden && edge == 1 {
		x = int(work.Left) - width*2/3
	}
	if hidden && edge == 2 {
		x = int(work.Right) - width/3
	}
	return x, y
}

func clientAnimationsEnabled() bool {
	var enabled uint32 = 1
	pSystemParametersInf.Call(0x1042, 0, uintptr(unsafe.Pointer(&enabled)), 0)
	return enabled != 0
}

func easeOutCubic(t float64) float64 {
	if t <= 0 {
		return 0
	}
	if t >= 1 {
		return 1
	}
	inv := 1 - t
	return 1 - inv*inv*inv
}

func (s *Strip) stopAnim() {
	if s.animStep > 0 && s.hwnd != 0 {
		pKillTimer.Call(uintptr(s.hwnd), 2)
	}
	s.animStep, s.animTotal = 0, 0
	s.animFromImg, s.animToImg = nil, nil
}

func (s *Strip) startAnim(fromX, fromY, toX, toY int, fromAlpha byte, frames int) {
	s.animFromImg, s.animToImg = nil, nil
	s.animFromX, s.animFromY = fromX, fromY
	s.animTargetX, s.animTargetY = toX, toY
	s.animFromAlpha = fromAlpha
	s.animStep = 1
	s.animTotal = frames
	s.renderAnimFrame()
	pSetTimer.Call(uintptr(s.hwnd), 2, 15, 0)
}

func (s *Strip) startMorphAnim(fromImg, toImg *image.RGBA, fromX, fromY, toX, toY int, frames int) {
	s.animFromImg, s.animToImg = fromImg, toImg
	s.animFromX, s.animFromY = fromX, fromY
	s.animTargetX, s.animTargetY = toX, toY
	s.animFromAlpha = 255
	s.animStep = 1
	s.animTotal = frames
	s.renderAnimFrame()
	pSetTimer.Call(uintptr(s.hwnd), 2, 15, 0)
}

// blendMorphFrame smoothly interpolates bounds and cross-blends premultiplied pixels between collapsed and hover capsules.
func blendMorphFrame(fromImg, toImg *image.RGBA, t float64) *image.RGBA {
	fw, fh := fromImg.Bounds().Dx(), fromImg.Bounds().Dy()
	tw, th := toImg.Bounds().Dx(), toImg.Bounds().Dy()
	cw := max(1, fw+int(math.Round(float64(tw-fw)*t)))
	ch := max(1, fh+int(math.Round(float64(th-fh)*t)))
	out := image.NewRGBA(image.Rect(0, 0, cw, ch))
	wFrom := uint32(math.Round((1 - t) * 256))
	wTo := uint32(256 - wFrom)
	for y := 0; y < ch; y++ {
		syF := min(fh-1, y*fh/ch)
		syT := min(th-1, y*th/ch)
		dstRow := out.Pix[y*out.Stride : y*out.Stride+cw*4]
		fromRow := fromImg.Pix[syF*fromImg.Stride:]
		toRow := toImg.Pix[syT*toImg.Stride:]
		for x := 0; x < cw; x++ {
			sxF := min(fw-1, x*fw/cw) * 4
			sxT := min(tw-1, x*tw/cw) * 4
			di := x * 4
			dstRow[di+0] = byte((uint32(fromRow[sxF+0])*wFrom + uint32(toRow[sxT+0])*wTo) >> 8)
			dstRow[di+1] = byte((uint32(fromRow[sxF+1])*wFrom + uint32(toRow[sxT+1])*wTo) >> 8)
			dstRow[di+2] = byte((uint32(fromRow[sxF+2])*wFrom + uint32(toRow[sxT+2])*wTo) >> 8)
			dstRow[di+3] = byte((uint32(fromRow[sxF+3])*wFrom + uint32(toRow[sxT+3])*wTo) >> 8)
		}
	}
	return out
}

func (s *Strip) activeImage() (*image.RGBA, *image.RGBA) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.mode == Float && s.hovered && !s.hidden && !s.pressed && s.hoverImg != nil {
		return s.hoverImg, s.img
	}
	return s.img, s.img
}

func (s *Strip) renderAnimFrame() {
	active, _ := s.activeImage()
	if active == nil || s.hwnd == 0 {
		s.stopAnim()
		return
	}
	t := easeOutCubic(float64(s.animStep) / float64(max(1, s.animTotal)))
	curX := s.animFromX + int(math.Round(float64(s.animTargetX-s.animFromX)*t))
	curY := s.animFromY + int(math.Round(float64(s.animTargetY-s.animFromY)*t))
	if s.animFromImg != nil && s.animToImg != nil {
		frame := blendMorphFrame(s.animFromImg, s.animToImg, t)
		present(s.hwnd, frame, curX, curY, 255, true)
		return
	}
	curAlpha := byte(int(s.animFromAlpha) + int(math.Round(float64(255-int(s.animFromAlpha))*t)))
	present(s.hwnd, active, curX, curY, curAlpha, true)
}

func (s *Strip) stepAnim() {
	if s.animStep <= 0 {
		return
	}
	s.animStep++
	if s.animStep >= s.animTotal {
		active, _ := s.activeImage()
		tx, ty := s.animTargetX, s.animTargetY
		s.stopAnim()
		if active != nil && s.hwnd != 0 {
			present(s.hwnd, active, tx, ty, 255, true)
		}
		return
	}
	s.renderAnimFrame()
}

// redraw pushes the current image to the layered window. Window thread only.
func (s *Strip) redraw() {
	s.mu.Lock()
	visible, leftSide := s.visible, s.leftSide
	s.mu.Unlock()
	if !visible {
		s.syncTimer(false)
		s.stopAnim()
		s.shown = false
		s.lastActiveImg = nil
		s.presentedImg = nil
		pShowWindow.Call(uintptr(s.hwnd), swHide)
		return
	}
	img, baseImg := s.activeImage()
	env := s.attach(img, leftSide)
	if img == nil || !env.Attached || fullScreenBusy(s.mode) {
		s.syncTimer(env.Attached && img != nil)
		s.stopAnim()
		s.shown = false
		s.lastActiveImg = nil
		s.presentedImg = nil
		pShowWindow.Call(uintptr(s.hwnd), swHide)
		return
	}
	s.syncTimer(true)
	width, height := img.Bounds().Dx(), img.Bounds().Dy()
	baseW, baseH := width, height
	if baseImg != nil {
		baseW, baseH = baseImg.Bounds().Dx(), baseImg.Bounds().Dy()
	}
	x, y := s.position(width, height, baseW, baseH)
	s.mu.Lock()
	prevRect := s.rect
	s.rect = Rect{x, y, width, height}
	s.mu.Unlock()
	prevImg := s.lastActiveImg
	s.lastActiveImg = img

	if !s.shown {
		s.shown = true
		if clientAnimationsEnabled() {
			scale := env.Scale
			if scale <= 0 {
				scale = 1
			}
			if s.mode == Taskbar {
				dx := int(math.Round(6 * scale))
				if leftSide {
					dx = -dx
				}
				s.startAnim(x+dx, y, x, y, 24, 12)
			} else {
				dy := int(math.Round(7 * scale))
				s.startAnim(x, y+dy, x, y, 24, 12)
			}
			return
		}
	} else if s.mode == Float && prevImg != nil && (prevRect.W != width || prevRect.H != height) && clientAnimationsEnabled() {
		s.startMorphAnim(prevImg, img, prevRect.X, prevRect.Y, x, y, 10)
		return
	} else if s.mode == Float && prevRect.W > 0 && s.animStep == 0 && prevRect.Y == y {
		deltaX := prevRect.X - x
		if deltaX < 0 {
			deltaX = -deltaX
		}
		if deltaX >= int(math.Round(15*max(1.0, env.Scale))) && clientAnimationsEnabled() {
			s.startAnim(prevRect.X, y, x, y, 255, 11)
			return
		}
	}

	if s.animStep > 0 {
		if s.animToImg != nil {
			s.animToImg = img
		}
		s.animTargetX, s.animTargetY = x, y
		s.renderAnimFrame()
		s.presentedImg = nil
		return
	}
	if s.shown && s.presentedImg == img && s.presentedX == x && s.presentedY == y {
		return
	}
	present(s.hwnd, img, x, y, 255, true)
	s.presentedImg, s.presentedX, s.presentedY = img, x, y
}

// present pushes a premultiplied image to a layered window without activating it.
func present(hwnd windows.HWND, img *image.RGBA, x, y int, alpha byte, clickable bool) {
	width, height := img.Bounds().Dx(), img.Bounds().Dy()
	screen, _, _ := pGetDC.Call(0)
	defer pReleaseDC.Call(0, screen)
	mem, _, _ := pCreateCompatibleDC.Call(screen)
	defer pDeleteDC.Call(mem)
	header := bitmapInfoHeader{Width: int32(width), Height: -int32(height), Planes: 1, BitCount: 32}
	header.Size = uint32(unsafe.Sizeof(header))
	var bits unsafe.Pointer
	bitmap, _, _ := pCreateDIBSection.Call(mem, uintptr(unsafe.Pointer(&header)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if bitmap == 0 || bits == nil {
		return
	}
	defer pDeleteObject.Call(bitmap)
	pixels := unsafe.Slice((*byte)(bits), width*height*4)
	for row := 0; row < height; row++ {
		src := img.Pix[row*img.Stride : row*img.Stride+width*4]
		dst := pixels[row*width*4 : (row+1)*width*4]
		for i := 0; i < len(src); i += 4 {
			// Alpha 0 lets clicks fall through; an invisible alpha of 1
			// keeps the whole strip clickable.
			if clickable && src[i+3] == 0 {
				dst[i], dst[i+1], dst[i+2], dst[i+3] = 0, 0, 0, 1
				continue
			}
			dst[i], dst[i+1], dst[i+2], dst[i+3] = src[i+2], src[i+1], src[i], src[i+3]
		}
	}
	previous, _, _ := pSelectObject.Call(mem, bitmap)
	origin, extent, source := point{int32(x), int32(y)}, size{int32(width), int32(height)}, point{}
	blend := blendFunction{0, 0, alpha, 1}
	pUpdateLayeredWindow.Call(uintptr(hwnd), screen, uintptr(unsafe.Pointer(&origin)), uintptr(unsafe.Pointer(&extent)),
		mem, uintptr(unsafe.Pointer(&source)), 0, uintptr(unsafe.Pointer(&blend)), 2)
	pSelectObject.Call(mem, previous)
	pShowWindow.Call(uintptr(hwnd), swShowNA)
}

func fullScreenBusy(mode Mode) bool {
	if mode != Float {
		return false
	}
	var state uint32
	if hr, _, _ := pQueryNotifyState.Call(uintptr(unsafe.Pointer(&state))); hr != 0 {
		return false
	}
	return state == 2 || state == 3 || state == 4
}

func (s *Strip) post(message uint32) {
	s.mu.Lock()
	hwnd := s.hwnd
	s.mu.Unlock()
	if hwnd != 0 {
		pPostMessage.Call(uintptr(hwnd), uintptr(message), 0, 0)
	}
}

// SetImage replaces what the strip shows; the image must be premultiplied RGBA.
func (s *Strip) SetImage(img *image.RGBA) {
	s.mu.Lock()
	s.img = img
	s.hoverImg = nil
	s.mu.Unlock()
	s.post(wmAppRedraw)
}

// SetImages sets both the collapsed capsule and the hover-expanded capsule for Float mode.
func (s *Strip) SetImages(collapsed, expanded *image.RGBA) {
	s.mu.Lock()
	s.img = collapsed
	s.hoverImg = expanded
	s.mu.Unlock()
	s.post(wmAppRedraw)
}

func (s *Strip) SetVisible(visible bool) {
	s.mu.Lock()
	s.visible = visible
	s.mu.Unlock()
	s.post(wmAppRedraw)
}

// SetLeftSide moves a taskbar strip to the taskbar's left end.
func (s *Strip) SetLeftSide(left bool) {
	s.mu.Lock()
	s.leftSide = left
	s.mu.Unlock()
	s.post(wmAppRedraw)
}

// SetPosition restores where the user left a floating strip.
func (s *Strip) SetPosition(x, y int) {
	s.mu.Lock()
	s.x, s.y, s.placed = x, y, true
	s.mu.Unlock()
	s.post(wmAppPlace)
}

func (s *Strip) ResetPosition() {
	s.mu.Lock()
	s.placed, s.hidden, s.edge = false, false, 0
	s.mu.Unlock()
	s.post(wmAppPlace)
}

func (s *Strip) Env() Env {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.env
}

// Rect is the strip's last screen rectangle, for placing the card beside it.
func (s *Strip) Rect() Rect {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.rect
}

func (s *Strip) Close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.post(wmAppClose)
}

// ClosePanel dismisses the right-click menu panel if currently open.
func (s *Strip) ClosePanel() {
	s.post(wmAppPanelDismiss)
}

// HWND returns the underlying native window handle (for hit-exclusion in popups).
func (s *Strip) HWND() windows.HWND {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.hwnd
}

func (s *Strip) snap() {
	bounds, ok := windowRect(s.hwnd)
	if !ok {
		return
	}
	work := workArea(s.hwnd)
	x, y, width := int(bounds.Left), int(bounds.Top), int(bounds.Right-bounds.Left)
	edge := 0
	if x-int(work.Left) < snapDistance {
		x, edge = int(work.Left), 1
	} else if int(work.Right)-width-x < snapDistance {
		x, edge = int(work.Right)-width, 2
	}
	s.mu.Lock()
	s.x, s.y, s.placed, s.edge, s.hidden = x, y, true, edge, false
	s.mu.Unlock()
	s.redraw()
	if s.events.Moved != nil {
		go s.events.Moved(x, y)
	}
}

func wndProc(hwnd windows.HWND, message uint32, wParam, lParam uintptr) uintptr {
	stripsMu.Lock()
	s := strips[hwnd]
	stripsMu.Unlock()
	if s == nil {
		ret, _, _ := pDefWindowProc.Call(uintptr(hwnd), uintptr(message), wParam, lParam)
		return ret
	}
	switch message {
	case wmMouseActivate:
		return maNoActivate
	case wmAppRedraw, wmAppPlace:
		s.redraw()
		return 0
	case wmAppPanelDismiss:
		s.closePanel()
		return 0
	case wmAppClose:
		pDestroyWindow.Call(uintptr(hwnd))
		return 0
	case wmDestroy:
		pPostQuitMessage.Call(0)
		return 0
	case wmTimer:
		if wParam == 2 {
			s.stepAnim()
			return 0
		}
		s.redraw()
		return 0
	case wmSettingChange, wmDpiChanged:
		if message == wmSettingChange {
			s.darkKnown = false
		}
		s.presentedImg = nil
		s.redraw()
		return 0
	case wmLButtonDown:
		s.mu.Lock()
		s.pressed = true
		s.pressAt = point{int32(int16(lParam)), int32(int16(lParam >> 16))}
		s.mu.Unlock()
		pSetCapture.Call(uintptr(hwnd))
		return 0
	case wmMouseMove:
		s.mu.Lock()
		pressed, at, tracking, wasHidden, wasHovered, hasHover := s.pressed, s.pressAt, s.tracking, s.hidden, s.hovered, s.hoverImg != nil
		s.tracking, s.hidden = true, false
		nowHovered := s.mode == Float && !pressed && hasHover && (s.panel == nil || !s.panel.open)
		s.hovered = nowHovered
		s.mu.Unlock()
		if !tracking {
			track := trackMouseEvent{Flags: 2, Hwnd: hwnd}
			track.Size = uint32(unsafe.Sizeof(track))
			pTrackMouseEvent.Call(uintptr(unsafe.Pointer(&track)))
		}
		if wasHidden || wasHovered != nowHovered {
			s.redraw()
		}
		dx, dy := int32(int16(lParam))-at.X, int32(int16(lParam>>16))-at.Y
		if pressed && s.mode == Float && dx*dx+dy*dy > 25 {
			s.mu.Lock()
			s.pressed = false
			s.hovered = false
			s.mu.Unlock()
			s.redraw()
			pReleaseCapture.Call()
			pSendMessage.Call(uintptr(hwnd), wmNCLButtonDown, htCaption, 0)
		}
		return 0
	case wmMouseLeave:
		s.mu.Lock()
		wasHovered := s.hovered
		s.tracking = false
		s.hovered = false
		tuck := s.mode == Float && s.edge != 0 && !s.pressed
		s.hidden = tuck
		s.mu.Unlock()
		if tuck || wasHovered {
			s.redraw()
		}
		return 0
	case wmExitSizeMove:
		s.snap()
		return 0
	case wmLButtonUp:
		s.mu.Lock()
		pressed := s.pressed
		s.pressed = false
		s.mu.Unlock()
		pReleaseCapture.Call()
		s.closePanel()
		if pressed && s.events.Click != nil {
			point := image.Pt(int(int16(lParam)), int(int16(lParam>>16)))
			go s.events.Click(point)
		}
		return 0
	case wmLButtonDbl:
		if s.events.DoubleClick != nil {
			go s.events.DoubleClick()
		}
		return 0
	case wmRButtonUp:
		s.openPanel()
		return 0
	}
	if message == taskbarCreated && taskbarCreated != 0 {
		s.redraw()
		return 0
	}
	ret, _, _ := pDefWindowProc.Call(uintptr(hwnd), uintptr(message), wParam, lParam)
	return ret
}
