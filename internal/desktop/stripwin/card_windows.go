//go:build windows

package stripwin

import (
	"image"
	"math"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type CardEvents struct {
	Render        func(hover int, env Env) (*image.RGBA, []image.Rectangle)
	Select        func(hit int, rightClick bool, env Env) (keepOpen bool)
	IgnoreWindows func() []windows.HWND
	OnOpen        func()
	OnClose       func()
}

// CardWindow is a native layered popup window for the left-click monitor overview card.
// It never takes focus, installs low-level dismiss hooks only while open, and hosts no WebView.
type CardWindow struct {
	events CardEvents

	mu               sync.Mutex
	hwnd             windows.HWND
	ready            chan struct{}
	closed           bool
	openState        bool
	lastClosedAt     time.Time
	hasAnchor        bool
	anchor           Rect
	below            bool
	env              Env
	img              *image.RGBA
	rects            []image.Rectangle
	hover            int
	x, y             int
	fromY            int
	above            bool
	animStep         int
	animTotal        int
	closing          bool
	track            bool
	darkKnown        bool
	darkCached       bool
	keyboardHook     uintptr
	mouseHook        uintptr
	ignoreHWNDsCache []windows.HWND
}

var (
	cardClassOnce sync.Once
	cardClassName, _ = windows.UTF16PtrFromString("BerthMonitorCard")
	cardsMu          sync.Mutex
	cards            = map[windows.HWND]*CardWindow{}
	openCards        = map[uint32]*CardWindow{}
	cardKeyboardHook = syscall.NewCallback(cardKeyboardProc)
	cardMouseHook    = syscall.NewCallback(cardMouseProc)
)

const (
	wmAppCardOpen    = wmApp + 10
	wmAppCardRefresh = wmApp + 11
	wmAppCardClose   = wmApp + 12
	wmAppCardDestroy = wmApp + 13
)

// NewCard creates the native monitor overview card window on its own Win32 message thread.
func NewCard(events CardEvents) *CardWindow {
	c := &CardWindow{
		events: events,
		ready:  make(chan struct{}),
		hover:  -1,
	}
	go c.loop()
	<-c.ready
	return c
}

func (c *CardWindow) loop() {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	cardClassOnce.Do(func() {
		cursor, _, _ := pLoadCursor.Call(0, 32512)
		wc := wndClassEx{
			WndProc:   syscall.NewCallback(cardProc),
			Cursor:    windows.Handle(cursor),
			ClassName: cardClassName,
		}
		wc.Size = uint32(unsafe.Sizeof(wc))
		pRegisterClassEx.Call(uintptr(unsafe.Pointer(&wc)))
	})
	title, _ := windows.UTF16PtrFromString("Berth 设备监视")
	ex := uintptr(wsExLayered | wsExToolWindow | wsExNoActivate | wsExTopmost)
	created, _, _ := pCreateWindowEx.Call(ex, uintptr(unsafe.Pointer(cardClassName)), uintptr(unsafe.Pointer(title)), wsPopup, 0, 0, 1, 1, 0, 0, 0, 0)
	hwnd := windows.HWND(created)
	c.mu.Lock()
	if hwnd == 0 || c.closed {
		c.mu.Unlock()
		close(c.ready)
		if hwnd != 0 {
			pDestroyWindow.Call(created)
		}
		return
	}
	c.hwnd = hwnd
	c.mu.Unlock()

	cardsMu.Lock()
	cards[hwnd] = c
	cardsMu.Unlock()
	close(c.ready)

	var m msg
	for {
		got, _, _ := pGetMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(got) <= 0 {
			break
		}
		pTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		pDispatchMessage.Call(uintptr(unsafe.Pointer(&m)))
	}

	c.unhook()
	cardsMu.Lock()
	delete(cards, hwnd)
	cardsMu.Unlock()
	c.mu.Lock()
	c.hwnd = 0
	c.openState = false
	c.mu.Unlock()
}

func (c *CardWindow) post(message uint32) {
	c.mu.Lock()
	hwnd := c.hwnd
	closed := c.closed
	c.mu.Unlock()
	if hwnd != 0 && !closed {
		pPostMessage.Call(uintptr(hwnd), uintptr(message), 0, 0)
	}
}

func (c *CardWindow) Open(anchor *Rect, below bool) {
	c.mu.Lock()
	if anchor != nil {
		c.hasAnchor = true
		c.anchor = *anchor
	} else {
		c.hasAnchor = false
		c.anchor = Rect{}
	}
	c.below = below
	if c.events.IgnoreWindows != nil {
		c.ignoreHWNDsCache = c.events.IgnoreWindows()
	} else {
		c.ignoreHWNDsCache = nil
	}
	c.mu.Unlock()
	c.post(wmAppCardOpen)
}

func (c *CardWindow) Refresh() {
	c.mu.Lock()
	open := c.openState
	c.mu.Unlock()
	if open {
		c.post(wmAppCardRefresh)
	}
}

func (c *CardWindow) Close() {
	c.post(wmAppCardClose)
}

func (c *CardWindow) Destroy() {
	c.mu.Lock()
	c.closed = true
	hwnd := c.hwnd
	c.mu.Unlock()
	if hwnd != 0 {
		pPostMessage.Call(uintptr(hwnd), wmAppCardDestroy, 0, 0)
	}
}

func (c *CardWindow) IsOpen() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.openState
}

func (c *CardWindow) RecentlyClosed(within time.Duration) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return !c.lastClosedAt.IsZero() && time.Since(c.lastClosedAt) < within
}

func (c *CardWindow) currentEnv() Env {
	if !c.darkKnown {
		c.darkCached = taskbarDark()
		c.darkKnown = true
	}
	scale := dpiScale(c.hwnd)
	c.mu.Lock()
	hasAnchor := c.hasAnchor
	anchor := c.anchor
	c.mu.Unlock()
	if !hasAnchor {
		if tb := findWindow(0, "Shell_TrayWnd"); tb != 0 {
			if s := dpiScale(tb); s > 0 {
				scale = s
			}
		}
	} else {
		if tb := findWindow(0, "Shell_TrayWnd"); tb != 0 {
			if s := dpiScale(tb); s > 0 {
				scale = s
			}
		}
		_ = anchor
	}
	if scale <= 0 {
		scale = 1
	}
	env := Env{Scale: scale, Dark: c.darkCached, Attached: true}
	c.mu.Lock()
	c.env = env
	c.mu.Unlock()
	return env
}

func (c *CardWindow) computePosition(width, height int, scale float64) (int, int, bool) {
	c.mu.Lock()
	hasAnchor := c.hasAnchor
	anchor := c.anchor
	below := c.below
	c.mu.Unlock()

	gap := int(math.Round(7 * scale))
	var work rect
	if hasAnchor {
		if w, ok := workAreaForPoint(anchor.X+anchor.W/2, anchor.Y+anchor.H/2); ok {
			work = w
		} else {
			work = workArea(c.hwnd)
		}
	} else {
		work = workArea(c.hwnd)
	}

	var x, y int
	above := true
	if hasAnchor {
		x = anchor.X + anchor.W - width
		y = anchor.Y - height - gap
		if below || y < int(work.Top) {
			y = anchor.Y + anchor.H + gap
			above = false
		}
	} else {
		x = int(work.Right) - width - gap
		y = int(work.Bottom) - height - gap
	}
	x = max(int(work.Left)+gap, min(x, int(work.Right)-width-gap))
	y = max(int(work.Top)+gap, min(y, int(work.Bottom)-height-gap))
	return x, y, above
}

func (c *CardWindow) hitAt(x, y int) int {
	pt := image.Pt(x, y)
	for i, r := range c.rects {
		if !r.Empty() && pt.In(r) {
			return i
		}
	}
	return -1
}

func (c *CardWindow) render(env Env) *image.RGBA {
	if c.events.Render == nil {
		return nil
	}
	img, rects := c.events.Render(c.hover, env)
	c.rects = rects
	return img
}

func (c *CardWindow) open() {
	if c.events.Render == nil || c.hwnd == 0 {
		return
	}
	c.hover = -1
	c.closing = false
	env := c.currentEnv()
	img := c.render(env)
	if img == nil {
		return
	}
	c.img = img
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	x, y, above := c.computePosition(w, h, env.Scale)
	c.x, c.y, c.above = x, y, above

	c.mu.Lock()
	wasOpen := c.openState
	c.openState = true
	c.mu.Unlock()

	if !wasOpen && clientAnimationsEnabled() {
		slide := int(math.Round(6 * env.Scale))
		if above {
			c.fromY = y + slide
		} else {
			c.fromY = y - slide
		}
		c.animStep, c.animTotal = 1, 9
		present(c.hwnd, img, x, c.fromY, 40, false)
		pSetTimer.Call(uintptr(c.hwnd), 2, 15, 0)
	} else {
		c.animStep, c.animTotal = 0, 0
		present(c.hwnd, img, x, y, 255, false)
	}
	pSetWindowPos.Call(uintptr(c.hwnd), ^uintptr(0), 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate)

	if !wasOpen {
		c.installHooks()
		if c.events.OnOpen != nil {
			go c.events.OnOpen()
		}
	}
}

func (c *CardWindow) refresh() {
	c.mu.Lock()
	open := c.openState
	c.mu.Unlock()
	if !open || c.hwnd == 0 || c.closing {
		return
	}
	env := c.currentEnv()
	img := c.render(env)
	if img == nil {
		return
	}
	c.img = img
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	x, y, above := c.computePosition(w, h, env.Scale)
	c.x, c.y, c.above = x, y, above
	if c.animStep == 0 {
		present(c.hwnd, img, x, y, 255, false)
	}
}

func (c *CardWindow) close() {
	c.mu.Lock()
	wasOpen := c.openState
	c.openState = false
	if wasOpen {
		c.lastClosedAt = time.Now()
	}
	c.mu.Unlock()

	c.unhook()
	if wasOpen && c.events.OnClose != nil {
		go c.events.OnClose()
	}
	if !wasOpen {
		return
	}
	if c.hwnd != 0 && c.img != nil && clientAnimationsEnabled() {
		c.closing = true
		c.animStep, c.animTotal = 1, 7
		pSetTimer.Call(uintptr(c.hwnd), 2, 15, 0)
		return
	}
	if c.animStep > 0 && c.hwnd != 0 {
		pKillTimer.Call(uintptr(c.hwnd), 2)
		c.animStep, c.animTotal = 0, 0
	}
	c.closing = false
	if c.hwnd != 0 {
		pShowWindow.Call(uintptr(c.hwnd), swHide)
	}
}

func (c *CardWindow) installHooks() {
	c.unhook()
	cardsMu.Lock()
	openCards[windows.GetCurrentThreadId()] = c
	cardsMu.Unlock()
	var module windows.Handle
	_ = windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, nil, &module)
	c.keyboardHook, _, _ = pSetWindowsHookEx.Call(whKeyboardLL, cardKeyboardHook, uintptr(module), 0)
	c.mouseHook, _, _ = pSetWindowsHookEx.Call(whMouseLL, cardMouseHook, uintptr(module), 0)
}

func (c *CardWindow) unhook() {
	cardsMu.Lock()
	delete(openCards, windows.GetCurrentThreadId())
	cardsMu.Unlock()
	for _, hook := range []uintptr{c.keyboardHook, c.mouseHook} {
		if hook != 0 {
			pUnhookWindowsHookEx.Call(hook)
		}
	}
	c.keyboardHook, c.mouseHook = 0, 0
}

func threadCard() *CardWindow {
	cardsMu.Lock()
	defer cardsMu.Unlock()
	return openCards[windows.GetCurrentThreadId()]
}

func cardKeyboardProc(code, message uintptr, data unsafe.Pointer) uintptr {
	if int32(code) == 0 && (message == wmKeyDown || message == wmSysKeyDown) && *(*uint32)(data) == 0x1b {
		if c := threadCard(); c != nil {
			pPostMessage.Call(uintptr(c.hwnd), wmAppCardClose, 0, 0)
		}
	}
	ret, _, _ := pCallNextHookEx.Call(0, code, message, uintptr(data))
	return ret
}

func cardMouseProc(code, message uintptr, data unsafe.Pointer) uintptr {
	if int32(code) == 0 && (message == wmLButtonDown || message == wmRButtonDown || message == wmMButtonDown) {
		if c := threadCard(); c != nil {
			pt := *(*point)(data)
			inside := windowContains(c.hwnd, pt)
			if !inside {
				c.mu.Lock()
				ignores := append([]windows.HWND(nil), c.ignoreHWNDsCache...)
				c.mu.Unlock()
				for _, ih := range ignores {
					if ih != 0 && windowContains(ih, pt) {
						inside = true
						break
					}
				}
			}
			if !inside {
				pPostMessage.Call(uintptr(c.hwnd), wmAppCardClose, 0, 0)
			}
		}
	}
	ret, _, _ := pCallNextHookEx.Call(0, code, message, uintptr(data))
	return ret
}

func cardProc(hwnd windows.HWND, message uint32, wParam, lParam uintptr) uintptr {
	cardsMu.Lock()
	c := cards[hwnd]
	cardsMu.Unlock()
	if c == nil {
		ret, _, _ := pDefWindowProc.Call(uintptr(hwnd), uintptr(message), wParam, lParam)
		return ret
	}
	x, y := int(int16(lParam)), int(int16(lParam>>16))
	switch message {
	case wmMouseActivate:
		return maNoActivate
	case wmAppCardOpen:
		c.open()
		return 0
	case wmAppCardRefresh:
		c.refresh()
		return 0
	case wmAppCardClose:
		c.close()
		return 0
	case wmAppCardDestroy:
		c.unhook()
		pDestroyWindow.Call(uintptr(hwnd))
		return 0
	case wmDestroy:
		pPostQuitMessage.Call(0)
		return 0
	case wmSettingChange, wmDpiChanged:
		c.darkKnown = false
		c.refresh()
		return 0
	case wmTimer:
		if wParam == 2 && c.animStep > 0 && c.img != nil {
			c.animStep++
			if c.closing {
				if c.animStep >= c.animTotal {
					pKillTimer.Call(uintptr(hwnd), 2)
					c.animStep, c.animTotal, c.closing = 0, 0, false
					pShowWindow.Call(uintptr(hwnd), swHide)
				} else {
					t := easeOutCubic(float64(c.animStep) / float64(max(1, c.animTotal)))
					curY := c.y + int(math.Round(float64(c.fromY-c.y)*t))
					curAlpha := byte(max(8, 255-int(math.Round(240*t))))
					present(hwnd, c.img, c.x, curY, curAlpha, false)
				}
				return 0
			}
			if c.animStep >= c.animTotal {
				pKillTimer.Call(uintptr(hwnd), 2)
				c.animStep, c.animTotal = 0, 0
				present(hwnd, c.img, c.x, c.y, 255, false)
			} else {
				t := easeOutCubic(float64(c.animStep) / float64(max(1, c.animTotal)))
				curY := c.fromY + int(math.Round(float64(c.y-c.fromY)*t))
				curAlpha := byte(40 + int(math.Round(float64(255-40)*t)))
				present(hwnd, c.img, c.x, curY, curAlpha, false)
			}
		}
		return 0
	case wmMouseMove:
		if !c.track {
			c.track = true
			track := trackMouseEvent{Flags: 2, Hwnd: hwnd}
			track.Size = uint32(unsafe.Sizeof(track))
			pTrackMouseEvent.Call(uintptr(unsafe.Pointer(&track)))
		}
		if hover := c.hitAt(x, y); hover != c.hover {
			c.hover = hover
			c.mu.Lock()
			env := c.env
			c.mu.Unlock()
			if img := c.render(env); img != nil {
				c.img = img
				if c.animStep == 0 {
					present(hwnd, img, c.x, c.y, 255, false)
				}
			}
		}
		return 0
	case wmMouseLeave:
		c.track = false
		c.mu.Lock()
		open := c.openState
		env := c.env
		c.mu.Unlock()
		if c.hover != -1 && open {
			c.hover = -1
			if img := c.render(env); img != nil {
				c.img = img
				if c.animStep == 0 {
					present(hwnd, img, c.x, c.y, 255, false)
				}
			}
		}
		return 0
	case wmLButtonUp, wmRButtonUp:
		index := c.hitAt(x, y)
		if index < 0 || c.events.Select == nil {
			return 0
		}
		c.mu.Lock()
		env := c.env
		c.mu.Unlock()
		if c.events.Select(index, message == wmRButtonUp, env) {
			c.refresh()
		} else {
			c.close()
		}
		return 0
	}
	ret, _, _ := pDefWindowProc.Call(uintptr(hwnd), uintptr(message), wParam, lParam)
	return ret
}
