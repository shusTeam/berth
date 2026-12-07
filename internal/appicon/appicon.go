// Package appicon 通过 Wails 内置资源服务中间件提供本机可执行文件 / .app 包的图标。
//
// 路由为只读 GET /_berth/icon?p=<urlEncoded 绝对路径>，返回 32x32 PNG。前端直接用
// <img src> 加载并复用浏览器图片缓存；不经 IPC、不在 DTO 内嵌 base64、不开任何 TCP 端口。
// 路径先按平台规则校验与规范化（拒绝相对路径、UNC、设备路径、NUL 等），
// 再确认目标存在且是可执行文件（Windows: .exe；macOS: .app 包或带执行位的文件），
// 最后按规范化路径做内存 LRU 缓存（文件大小或修改时间变化时重新提取）。
package appicon

import (
	"container/list"
	"context"
	"errors"
	"net/http"
	"os"
	"strconv"
	"sync"
	"time"
)

const (
	// RoutePath 是图标路由，前端以 RoutePath + "?p=" + encodeURIComponent(path) 引用。
	RoutePath = "/_berth/icon"
	// QueryParam 是携带路径的查询参数名。
	QueryParam = "p"
	// IconSize 是输出 PNG 的边长（像素）。
	IconSize = 32
	// CacheControl 是成功响应的缓存头：同一路径一天内由浏览器直接复用。
	CacheControl = "public, max-age=86400, immutable"

	defaultCapacity       = 512
	defaultExtractTimeout = 5 * time.Second
	maxPathLen            = 4096
)

var (
	// ErrInvalidPath 表示输入不是可接受的规范绝对路径（对应 400）。
	ErrInvalidPath = errors.New("appicon: invalid path")
	// ErrNotTarget 表示路径不存在或不是可执行目标（对应 404）。
	ErrNotTarget = errors.New("appicon: not an executable target")
	// ErrUnsupported 表示当前平台或构建不支持提取图标（对应 404）。
	ErrUnsupported = errors.New("appicon: icon extraction unsupported on this platform")
)

// Extractor 把已校验的目标路径转成 IconSize x IconSize 的 PNG 字节。
type Extractor func(ctx context.Context, path string) ([]byte, error)

// Options 配置 Service；零值字段使用默认值。
type Options struct {
	Capacity       int
	ExtractTimeout time.Duration
	// Extract 仅供测试替换平台提取器。
	Extract Extractor
}

// Service 持有 LRU 缓存与提取器，并以 Middleware 接入 Wails AssetServer。
type Service struct {
	extract Extractor
	timeout time.Duration

	mu    sync.Mutex
	cap   int
	order *list.List
	items map[string]*list.Element
}

type cacheEntry struct {
	key   string
	size  int64
	mtime time.Time
	png   []byte
}

// New 构造 Service。
func New(opts Options) *Service {
	s := &Service{
		extract: opts.Extract,
		timeout: opts.ExtractTimeout,
		cap:     opts.Capacity,
		order:   list.New(),
		items:   map[string]*list.Element{},
	}
	if s.extract == nil {
		s.extract = platformExtract
	}
	if s.timeout <= 0 {
		s.timeout = defaultExtractTimeout
	}
	if s.cap <= 0 {
		s.cap = defaultCapacity
	}
	return s
}

// Middleware 拦截 RoutePath，其余请求原样交给 next。
func (s *Service) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != RoutePath {
			next.ServeHTTP(w, r)
			return
		}
		s.ServeHTTP(w, r)
	})
}

// ServeHTTP 处理图标请求。
func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		fail(w, http.StatusMethodNotAllowed)
		return
	}
	values, ok := r.URL.Query()[QueryParam]
	if !ok || len(values) != 1 {
		fail(w, http.StatusBadRequest)
		return
	}
	png, err := s.Icon(r.Context(), values[0])
	switch {
	case errors.Is(err, ErrInvalidPath):
		fail(w, http.StatusBadRequest)
		return
	case err != nil:
		fail(w, http.StatusNotFound)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "image/png")
	h.Set("Cache-Control", CacheControl)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Length", strconv.Itoa(len(png)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write(png)
	}
}

// Icon 校验并规范化 raw，返回目标图标 PNG；缓存命中时不再调用提取器。
func (s *Service) Icon(ctx context.Context, raw string) ([]byte, error) {
	path, err := Normalize(raw)
	if err != nil {
		return nil, err
	}
	if !localVolume(path) {
		return nil, ErrNotTarget
	}
	info, err := os.Stat(path)
	if err != nil || !isTarget(path, info) {
		return nil, ErrNotTarget
	}
	key := cacheKey(path)
	if png, ok := s.lookup(key, info); ok {
		return png, nil
	}
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	png, err := s.extract(ctx, path)
	if err != nil {
		return nil, err
	}
	if len(png) == 0 {
		return nil, ErrUnsupported
	}
	s.store(key, info, png)
	return png, nil
}

func (s *Service) lookup(key string, info os.FileInfo) ([]byte, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	el, ok := s.items[key]
	if !ok {
		return nil, false
	}
	e := el.Value.(*cacheEntry)
	if e.size != info.Size() || !e.mtime.Equal(info.ModTime()) {
		s.order.Remove(el)
		delete(s.items, key)
		return nil, false
	}
	s.order.MoveToFront(el)
	return e.png, true
}

func (s *Service) store(key string, info os.FileInfo, png []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if el, ok := s.items[key]; ok {
		s.order.Remove(el)
	}
	s.items[key] = s.order.PushFront(&cacheEntry{key: key, size: info.Size(), mtime: info.ModTime(), png: png})
	for s.order.Len() > s.cap {
		last := s.order.Back()
		s.order.Remove(last)
		delete(s.items, last.Value.(*cacheEntry).key)
	}
}

// cached 返回当前缓存条目数（测试用）。
func (s *Service) cached() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.order.Len()
}

func fail(w http.ResponseWriter, code int) {
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
}
