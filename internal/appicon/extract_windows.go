//go:build windows

package appicon

import (
	"context"
	"fmt"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Windows 提取走 IShellItemImageFactory::GetImage(SIIGBF_ICONONLY)：与资源管理器同源，
// 直接按 32x32 取带 alpha 的位图，exe 无图标资源时也会得到系统默认程序图标。
// Shell COM 对象要求 STA 线程，因此由固定数量、锁 OS 线程并 CoInitializeEx 的工作协程串行处理。

const (
	extractWorkers    = 2
	maxExtractWorkers = 6
	siigbfIconOnly    = 0x4
	biRGB             = 0
	dibRGBColors      = 0
	sizeofBitmapObj   = int32(unsafe.Sizeof(bitmapObj{}))
)

var (
	modShell32 = windows.NewLazySystemDLL("shell32.dll")
	modGdi32   = windows.NewLazySystemDLL("gdi32.dll")
	modUser32  = windows.NewLazySystemDLL("user32.dll")

	procSHCreateItemFromParsingName = modShell32.NewProc("SHCreateItemFromParsingName")
	procGetObjectW                  = modGdi32.NewProc("GetObjectW")
	procGetDIBits                   = modGdi32.NewProc("GetDIBits")
	procDeleteObject                = modGdi32.NewProc("DeleteObject")
	procGetDC                       = modUser32.NewProc("GetDC")
	procReleaseDC                   = modUser32.NewProc("ReleaseDC")

	iidShellItemImageFactory = windows.GUID{
		Data1: 0xbcc18b79, Data2: 0xba16, Data3: 0x442f,
		Data4: [8]byte{0x80, 0xc4, 0x8a, 0x59, 0xc3, 0x0c, 0x46, 0x3b},
	}
)

type bitmapObj struct {
	Type       int32
	Width      int32
	Height     int32
	WidthBytes int32
	Planes     uint16
	BitsPixel  uint16
	Bits       uintptr
}

type bitmapInfoHeader struct {
	Size          uint32
	Width         int32
	Height        int32
	Planes        uint16
	BitCount      uint16
	Compression   uint32
	SizeImage     uint32
	XPelsPerMeter int32
	YPelsPerMeter int32
	ClrUsed       uint32
	ClrImportant  uint32
}

type bitmapInfo struct {
	Header bitmapInfoHeader
	Colors [1]uint32
}

type extractJob struct {
	path  string
	reply chan extractResult
}

type extractResult struct {
	png []byte
	err error
}

var (
	workersOnce sync.Once
	jobs        = make(chan extractJob)
	// liveWorkers 统计已启动的工作协程；请求超时说明可能有 worker 卡在 Shell 扩展里，
	// 按需补位直到 maxExtractWorkers，避免卡死的 worker 让后续图标全部排队超时。
	liveWorkers atomic.Int32
)

func spawnWorker() {
	for {
		n := liveWorkers.Load()
		if n >= maxExtractWorkers {
			return
		}
		if liveWorkers.CompareAndSwap(n, n+1) {
			go shellWorker()
			return
		}
	}
}

func platformExtract(ctx context.Context, path string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	workersOnce.Do(func() {
		for range extractWorkers {
			spawnWorker()
		}
	})
	job := extractJob{path: path, reply: make(chan extractResult, 1)}
	select {
	case jobs <- job:
	case <-ctx.Done():
		spawnWorker()
		return nil, ctx.Err()
	}
	select {
	case res := <-job.reply:
		return res.png, res.err
	case <-ctx.Done():
		spawnWorker()
		return nil, ctx.Err()
	}
}

func shellWorker() {
	runtime.LockOSThread()
	// x/sys 把 S_FALSE（线程已初始化 COM）也当错误返回，这里视为成功。
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED|windows.COINIT_DISABLE_OLE1DDE); err != nil && err != syscall.Errno(1) {
		// 线程已被初始化为其他套间模式等：退出本 worker（随线程一起退出），不占用任务队列。
		liveWorkers.Add(-1)
		runtime.Goexit()
	}
	for job := range jobs {
		png, err := shellIconPNG(job.path)
		job.reply <- extractResult{png: png, err: err}
	}
}

func shellIconPNG(path string) ([]byte, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, ErrInvalidPath
	}
	var factory *comObject
	hr, _, _ := procSHCreateItemFromParsingName.Call(
		uintptr(unsafe.Pointer(p)), 0,
		uintptr(unsafe.Pointer(&iidShellItemImageFactory)),
		uintptr(unsafe.Pointer(&factory)),
	)
	if failed(hr) || factory == nil {
		return nil, fmt.Errorf("appicon: SHCreateItemFromParsingName: 0x%08x", uint32(hr))
	}
	defer factory.release()

	// unsafe.Pointer 转 uintptr 必须写在 SyscallN 实参表达式里（unsafe 规则 4），否则栈搬迁后指针失效。
	var hbm uintptr
	side := uintptr(IconSize)
	if unsafe.Sizeof(uintptr(0)) == 8 {
		// x64 / arm64 ABI：8 字节的 SIZE 结构按值放进一个整数寄存器（cx 低 32 位、cy 高 32 位）。
		hr, _, _ = syscall.SyscallN(factory.method(3), uintptr(unsafe.Pointer(factory)),
			side|side<<(4*unsafe.Sizeof(uintptr(0))), siigbfIconOnly, uintptr(unsafe.Pointer(&hbm)))
	} else {
		hr, _, _ = syscall.SyscallN(factory.method(3), uintptr(unsafe.Pointer(factory)),
			side, side, siigbfIconOnly, uintptr(unsafe.Pointer(&hbm)))
	}
	if failed(hr) || hbm == 0 {
		return nil, fmt.Errorf("appicon: IShellItemImageFactory.GetImage: 0x%08x", uint32(hr))
	}
	defer procDeleteObject.Call(hbm)
	return bitmapPNG(hbm)
}

func bitmapPNG(hbm uintptr) ([]byte, error) {
	var bm bitmapObj
	if r, _, _ := procGetObjectW.Call(hbm, uintptr(sizeofBitmapObj), uintptr(unsafe.Pointer(&bm))); r == 0 {
		return nil, fmt.Errorf("appicon: GetObjectW failed")
	}
	w, h := int(bm.Width), int(bm.Height)
	if h < 0 {
		h = -h
	}
	if w <= 0 || h <= 0 || w > 1024 || h > 1024 {
		return nil, fmt.Errorf("appicon: unexpected bitmap size %dx%d", w, h)
	}
	bi := bitmapInfo{Header: bitmapInfoHeader{
		Width: int32(w), Height: -int32(h), // 负高度：要求自上而下的行序
		Planes: 1, BitCount: 32, Compression: biRGB,
	}}
	bi.Header.Size = uint32(unsafe.Sizeof(bi.Header))
	bits := make([]byte, w*h*4)
	hdc, _, _ := procGetDC.Call(0)
	if hdc == 0 {
		return nil, fmt.Errorf("appicon: GetDC failed")
	}
	lines, _, _ := procGetDIBits.Call(hdc, hbm, 0, uintptr(h),
		uintptr(unsafe.Pointer(&bits[0])), uintptr(unsafe.Pointer(&bi)), dibRGBColors)
	procReleaseDC.Call(0, hdc)
	if int(lines) != h {
		return nil, fmt.Errorf("appicon: GetDIBits copied %d/%d lines", lines, h)
	}
	return encodeIconPNG(rgbaFromPremulBGRA(bits, w, h))
}

// comObject 是任意 COM 接口指针：首字段指向虚表。
type comObject struct{ vtbl *[8]uintptr }

func (o *comObject) method(i int) uintptr { return o.vtbl[i] }

func (o *comObject) release() {
	_, _, _ = syscall.SyscallN(o.method(2), uintptr(unsafe.Pointer(o)))
}

func failed(hr uintptr) bool { return int32(uint32(hr)) < 0 }
