//go:build windows

package stripwin

import (
	"image"
	"math"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The panel is the strip's own menu: a second layered window drawn by Berth.
// It never takes focus. Input hooks are installed only while it is open.
type panel struct {
	hwnd                    windows.HWND
	img                     *image.RGBA
	rects                   []image.Rectangle
	hover                   int
	x, y                    int
	fromY                   int
	animStep, animTotal     int
	closing                 bool
	open                    bool
	track                   bool
	keyboardHook, mouseHook uintptr
}

var (
	panelClassOnce       sync.Once
	panelClassName, _    = windows.UTF16PtrFromString("BerthMonitorPanel")
	pSetWindowsHookEx    = user32.NewProc("SetWindowsHookExW")
	pUnhookWindowsHookEx = user32.NewProc("UnhookWindowsHookEx")
	pCallNextHookEx      = user32.NewProc("CallNextHookEx")
	panelsMu             sync.Mutex
	panels               = map[windows.HWND]*Strip{}
	openPanels           = map[uint32]*Strip{}
	panelKeyboardHook    = syscall.NewCallback(panelKeyboardProc)
	panelMouseHook       = syscall.NewCallback(panelMouseProc)
)

const (
	whKeyboardLL      = 13
	whMouseLL         = 14
	wmKeyDown         = 0x0100
	wmSysKeyDown      = 0x0104
	wmRButtonDown     = 0x0204
	wmMButtonDown     = 0x0207
	wmAppPanelDismiss = wmApp + 5
)

func (s *Strip) openPanel() {
	if s.events.MenuRender == nil {
		return
	}
	if s.events.BeforeMenuOpen != nil {
		s.events.BeforeMenuOpen()
	}
	if s.panel == nil {
		panelClassOnce.Do(func() {
			cursor, _, _ := pLoadCursor.Call(0, 32512)
			wc := wndClassEx{WndProc: syscall.NewCallback(panelProc), Cursor: windows.Handle(cursor), ClassName: panelClassName}
			wc.Size = uint32(unsafe.Sizeof(wc))
			pRegisterClassEx.Call(uintptr(unsafe.Pointer(&wc)))
		})
		ex := uintptr(wsExLayered | wsExToolWindow | wsExNoActivate | wsExTopmost)
		hwnd, _, _ := pCreateWindowEx.Call(ex, uintptr(unsafe.Pointer(panelClassName)), 0, wsPopup, 0, 0, 1, 1, 0, 0, 0, 0)
		if hwnd == 0 {
			return
		}
		s.panel = &panel{hwnd: windows.HWND(hwnd)}
		panelsMu.Lock()
		panels[windows.HWND(hwnd)] = s
		panelsMu.Unlock()
	}
	p := s.panel
	if p.open {
		s.closePanel()
		return
	}
	p.hover, p.open, p.closing = -1, true, false
	img := s.renderPanel()
	if img == nil {
		p.open = false
		return
	}
	p.img = img
	s.mu.Lock()
	at, scale := s.rect, s.env.Scale
	s.mu.Unlock()
	if scale <= 0 {
		scale = 1
	}
	width, height, gap := img.Bounds().Dx(), img.Bounds().Dy(), int(7*scale)
	work := workArea(s.hwnd)
	p.x = max(int(work.Left)+gap, min(at.X+at.W-width, int(work.Right)-width-gap))
	p.y = at.Y - height - gap
	above := true
	if p.y < int(work.Top) {
		p.y = min(at.Y+at.H+gap, int(work.Bottom)-height-gap)
		above = false
	}
	if clientAnimationsEnabled() {
		slide := int(math.Round(5 * scale))
		if above {
			p.fromY = p.y + slide
		} else {
			p.fromY = p.y - slide
		}
		p.animStep, p.animTotal = 1, 10
		present(p.hwnd, img, p.x, p.fromY, 36, false)
		pSetTimer.Call(uintptr(p.hwnd), 2, 15, 0)
	} else {
		p.animStep, p.animTotal = 0, 0
		present(p.hwnd, img, p.x, p.y, 255, false)
	}
	pSetWindowPos.Call(uintptr(p.hwnd), ^uintptr(0), 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate)
	panelsMu.Lock()
	openPanels[windows.GetCurrentThreadId()] = s
	panelsMu.Unlock()
	var module windows.Handle
	_ = windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, nil, &module)
	p.keyboardHook, _, _ = pSetWindowsHookEx.Call(whKeyboardLL, panelKeyboardHook, uintptr(module), 0)
	p.mouseHook, _, _ = pSetWindowsHookEx.Call(whMouseLL, panelMouseHook, uintptr(module), 0)
}

func (s *Strip) renderPanel() *image.RGBA {
	s.mu.Lock()
	env := s.env
	s.mu.Unlock()
	img, rects := s.events.MenuRender(s.panel.hover, env)
	s.panel.rects = rects
	return img
}

func (s *Strip) closePanel() {
	if s.panel == nil || !s.panel.open {
		return
	}
	p := s.panel
	p.open = false
	panelsMu.Lock()
	delete(openPanels, windows.GetCurrentThreadId())
	panelsMu.Unlock()
	for _, hook := range []uintptr{p.keyboardHook, p.mouseHook} {
		if hook != 0 {
			pUnhookWindowsHookEx.Call(hook)
		}
	}
	p.keyboardHook, p.mouseHook = 0, 0
	if p.hwnd != 0 && p.img != nil && clientAnimationsEnabled() {
		p.closing = true
		p.animStep, p.animTotal = 1, 7
		pSetTimer.Call(uintptr(p.hwnd), 2, 15, 0)
		return
	}
	if p.animStep > 0 && p.hwnd != 0 {
		pKillTimer.Call(uintptr(p.hwnd), 2)
		p.animStep, p.animTotal = 0, 0
	}
	p.closing = false
	pShowWindow.Call(uintptr(p.hwnd), swHide)
}

func (p *panel) entryAt(x, y int) int {
	for index, r := range p.rects {
		if !r.Empty() && image.Pt(x, y).In(r) {
			return index
		}
	}
	return -1
}

func threadPanel() *Strip {
	panelsMu.Lock()
	defer panelsMu.Unlock()
	return openPanels[windows.GetCurrentThreadId()]
}

// 低级钩子回调的 lParam 本身就是 Windows 传入的指针（KBDLLHOOKSTRUCT / MSLLHOOKSTRUCT，
// 由系统在本进程地址空间分配，非 Go 堆内存），签名直接声明为 unsafe.Pointer，
// 避免 uintptr 跨语句持有指针导致的 GC 安全隐患与 vet 告警。
func panelKeyboardProc(code, message uintptr, data unsafe.Pointer) uintptr {
	if int32(code) == 0 && (message == wmKeyDown || message == wmSysKeyDown) && *(*uint32)(data) == 0x1b {
		if s := threadPanel(); s != nil {
			pPostMessage.Call(uintptr(s.panel.hwnd), wmAppPanelDismiss, 0, 0)
		}
	}
	ret, _, _ := pCallNextHookEx.Call(0, code, message, uintptr(data))
	return ret
}

func panelMouseProc(code, message uintptr, data unsafe.Pointer) uintptr {
	if int32(code) == 0 && (message == wmLButtonDown || message == wmRButtonDown || message == wmMButtonDown) {
		if s := threadPanel(); s != nil {
			p := *(*point)(data)
			if !windowContains(s.panel.hwnd, p) && !windowContains(s.hwnd, p) {
				pPostMessage.Call(uintptr(s.panel.hwnd), wmAppPanelDismiss, 0, 0)
			}
		}
	}
	ret, _, _ := pCallNextHookEx.Call(0, code, message, uintptr(data))
	return ret
}

func windowContains(hwnd windows.HWND, p point) bool {
	bounds, ok := windowRect(hwnd)
	return ok && p.X >= bounds.Left && p.X < bounds.Right && p.Y >= bounds.Top && p.Y < bounds.Bottom
}

func panelProc(hwnd windows.HWND, message uint32, wParam, lParam uintptr) uintptr {
	panelsMu.Lock()
	s := panels[hwnd]
	panelsMu.Unlock()
	if s == nil || s.panel == nil {
		ret, _, _ := pDefWindowProc.Call(uintptr(hwnd), uintptr(message), wParam, lParam)
		return ret
	}
	p := s.panel
	x, y := int(int16(lParam)), int(int16(lParam>>16))
	switch message {
	case wmMouseActivate:
		return maNoActivate
	case wmTimer:
		if wParam == 2 && p.animStep > 0 && p.img != nil {
			p.animStep++
			if p.closing {
				if p.animStep >= p.animTotal {
					pKillTimer.Call(uintptr(hwnd), 2)
					p.animStep, p.animTotal, p.closing = 0, 0, false
					pShowWindow.Call(uintptr(hwnd), swHide)
				} else {
					t := easeOutCubic(float64(p.animStep) / float64(max(1, p.animTotal)))
					curY := p.y + int(math.Round(float64(p.fromY-p.y)*t))
					curAlpha := byte(max(8, 255-int(math.Round(240*t))))
					present(hwnd, p.img, p.x, curY, curAlpha, false)
				}
				return 0
			}
			if p.animStep >= p.animTotal {
				pKillTimer.Call(uintptr(hwnd), 2)
				p.animStep, p.animTotal = 0, 0
				present(hwnd, p.img, p.x, p.y, 255, false)
			} else {
				t := easeOutCubic(float64(p.animStep) / float64(max(1, p.animTotal)))
				curY := p.fromY + int(math.Round(float64(p.y-p.fromY)*t))
				curAlpha := byte(36 + int(math.Round(float64(255-36)*t)))
				present(hwnd, p.img, p.x, curY, curAlpha, false)
			}
		}
		return 0
	case wmMouseMove:
		if !p.track {
			p.track = true
			track := trackMouseEvent{Flags: 2, Hwnd: hwnd}
			track.Size = uint32(unsafe.Sizeof(track))
			pTrackMouseEvent.Call(uintptr(unsafe.Pointer(&track)))
		}
		if hover := p.entryAt(x, y); hover != p.hover {
			p.hover = hover
			if img := s.renderPanel(); img != nil {
				p.img = img
				if p.animStep == 0 {
					present(hwnd, img, p.x, p.y, 255, false)
				}
			}
		}
		return 0
	case wmMouseLeave:
		p.track = false
		if p.hover != -1 && p.open {
			p.hover = -1
			if img := s.renderPanel(); img != nil {
				p.img = img
				if p.animStep == 0 {
					present(hwnd, img, p.x, p.y, 255, false)
				}
			}
		}
		return 0
	case wmLButtonUp:
		index := p.entryAt(x, y)
		if index < 0 || s.events.MenuSelect == nil {
			return 0
		}
		s.mu.Lock()
		env := s.env
		s.mu.Unlock()
		if s.events.MenuSelect(index, env) {
			if img := s.renderPanel(); img != nil {
				p.img = img
				present(hwnd, img, p.x, p.y, 255, false)
			}
		} else {
			s.closePanel()
		}
		return 0
	case wmAppPanelDismiss:
		s.closePanel()
		return 0
	}
	ret, _, _ := pDefWindowProc.Call(uintptr(hwnd), uintptr(message), wParam, lParam)
	return ret
}
