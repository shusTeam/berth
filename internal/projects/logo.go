package projects

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	_ "image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	LogoStatusConfigured = "configured"
	LogoStatusDetected   = "detected"
	LogoStatusMissing    = "missing"
	LogoStatusDeclined   = "declined"

	maxLogoSourceBytes = 8 << 20   // 源文件上限 8 MiB（高清 appicon.png 常见几百 KB 到 2 MB）
	maxRawCacheBytes   = 512 << 10 // 非缩放格式（SVG/ICO/WebP）缓存上限 512 KiB
	logoThumbMaxDim    = 96        // 备份缩略图最大边长（适配高分屏 2x/3x 的 33px 图标槽）
)

type ProjectLogoInfo struct {
	Status    string `json:"logo_status,omitempty"`   // configured | detected | missing | declined
	Source    string `json:"logo_source,omitempty"`   // 相对项目根或配置的源路径
	DataURL   string `json:"logo_data_url,omitempty"` // data:<mime>;base64,...
	CachePath string `json:"-"`                       // 本机缓存备份文件绝对路径
}

type logoCacheMeta struct {
	SourcePath string `json:"source_path"`
	SourceRel  string `json:"source_rel"`
	Size       int64  `json:"size"`
	ModUnix    int64  `json:"mod_unix_nano"`
	MIME       string `json:"mime"`
	CachedFile string `json:"cached_file"`
	Status     string `json:"status"`
}

var (
	htmlLinkTagRe = regexp.MustCompile(`(?is)<link\b[^>]*>`)
	htmlAttrRe    = regexp.MustCompile(`(?is)([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))`)
	safeLogoIDRe  = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)
)

// ResolveProjectLogo 按优先级解析项目 Logo 并在 <dataDir>/cache/project-logos/ 中维护轻量备份：
// 1. 优先手动配置的 configuredLogo；
// 2. 自动探测项目内常见桌面/Web/移动/扩展 Logo（PNG/SVG/ICO/WebP/JPG）；
// 3. 命中后写入本机轻量备份（大位图缩放到 96x96 PNG），后续源未变直接复用，离线不裂图、切换不闪烁；
// 4. 均未命中时根据 declined 返回 declined 或 missing。
func ResolveProjectLogo(dataDir, projectID, projectDir, configuredLogo string, declined bool) ProjectLogoInfo {
	cacheDir := ""
	if strings.TrimSpace(dataDir) != "" {
		cacheDir = filepath.Join(dataDir, "cache", "project-logos")
	}
	safeID := sanitizeLogoKey(projectID)
	if safeID == "" {
		safeID = sanitizeLogoKey(filepath.Base(projectDir))
	}

	var srcAbs, srcRel, status string
	if cfg := strings.TrimSpace(configuredLogo); cfg != "" {
		cand := cfg
		if !filepath.IsAbs(cand) && projectDir != "" {
			cand = filepath.Join(projectDir, cand)
		}
		if isReadableLogoFile(cand) {
			srcAbs = filepath.Clean(cand)
			srcRel = relativeLogoLabel(projectDir, srcAbs)
			status = LogoStatusConfigured
		}
	}

	if srcAbs == "" && projectDir != "" {
		if detected := detectProjectLogoFile(projectDir); detected != "" {
			srcAbs = filepath.Clean(detected)
			srcRel = relativeLogoLabel(projectDir, srcAbs)
			status = LogoStatusDetected
		}
	}

	// 原目录离线或暂时未命中时，如果本机已有该项目的备份（且用户未显式标记 declined），优先复用备份防裂图。
	if srcAbs == "" {
		if !declined && cacheDir != "" && safeID != "" {
			if cached, ok := loadCachedLogo(cacheDir, safeID, "", 0, 0, true); ok {
				return cached
			}
		}
		if declined {
			return ProjectLogoInfo{Status: LogoStatusDeclined}
		}
		return ProjectLogoInfo{Status: LogoStatusMissing}
	}

	fi, err := os.Stat(srcAbs)
	if err != nil || fi.IsDir() || fi.Size() <= 0 || fi.Size() > maxLogoSourceBytes {
		if declined {
			return ProjectLogoInfo{Status: LogoStatusDeclined}
		}
		return ProjectLogoInfo{Status: LogoStatusMissing}
	}

	if cacheDir != "" && safeID != "" {
		if cached, ok := loadCachedLogo(cacheDir, safeID, srcAbs, fi.Size(), fi.ModTime().UnixNano(), false); ok {
			cached.Status = status
			cached.Source = srcRel
			return cached
		}
	}

	raw, err := os.ReadFile(srcAbs)
	if err != nil || len(raw) == 0 {
		return ProjectLogoInfo{Status: LogoStatusMissing}
	}

	payload, mime, ext, ok := normalizeLogoPayload(raw, filepath.Ext(srcAbs))
	if !ok {
		return ProjectLogoInfo{Status: LogoStatusMissing}
	}

	info := ProjectLogoInfo{
		Status:  status,
		Source:  srcRel,
		DataURL: "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(payload),
	}

	if cacheDir != "" && safeID != "" {
		if cachePath, err := saveCachedLogo(cacheDir, safeID, ext, payload, logoCacheMeta{
			SourcePath: srcAbs,
			SourceRel:  srcRel,
			Size:       fi.Size(),
			ModUnix:    fi.ModTime().UnixNano(),
			MIME:       mime,
			CachedFile: safeID + ext,
			Status:     status,
		}); err == nil {
			info.CachePath = cachePath
		}
	}

	return info
}

// ClearProjectLogoCache 清除指定项目的本机 Logo 缓存（用于用户清除或显式拒绝 Logo）。
func ClearProjectLogoCache(dataDir, projectID string) {
	if strings.TrimSpace(dataDir) == "" {
		return
	}
	safeID := sanitizeLogoKey(projectID)
	if safeID == "" {
		return
	}
	cacheDir := filepath.Join(dataDir, "cache", "project-logos")
	metaPath := filepath.Join(cacheDir, safeID+".meta.json")
	if raw, err := os.ReadFile(metaPath); err == nil {
		var meta logoCacheMeta
		if json.Unmarshal(raw, &meta) == nil && meta.CachedFile != "" {
			_ = os.Remove(filepath.Join(cacheDir, filepath.Base(meta.CachedFile)))
		}
	}
	_ = os.Remove(metaPath)
}

func sanitizeLogoKey(raw string) string {
	cleaned := safeLogoIDRe.ReplaceAllString(strings.TrimSpace(raw), "_")
	cleaned = strings.Trim(cleaned, "._-")
	if len(cleaned) > 80 {
		cleaned = cleaned[:80]
	}
	return cleaned
}

func relativeLogoLabel(projectDir, abs string) string {
	if projectDir == "" {
		return abs
	}
	if rel, err := filepath.Rel(projectDir, abs); err == nil && !strings.HasPrefix(rel, "..") {
		return filepath.ToSlash(rel)
	}
	return abs
}

func isSupportedLogoExt(ext string) bool {
	switch strings.ToLower(ext) {
	case ".png", ".svg", ".ico", ".webp", ".jpg", ".jpeg":
		return true
	default:
		return false
	}
}

func isReadableLogoFile(path string) bool {
	if !isSupportedLogoExt(filepath.Ext(path)) {
		return false
	}
	fi, err := os.Stat(path)
	return err == nil && !fi.IsDir() && fi.Size() > 0 && fi.Size() <= maxLogoSourceBytes
}

func detectProjectLogoFile(root string) string {
	// 1. 桌面 / 应用图标（高清晰度优先）
	desktopDirect := []string{
		"build/appicon.png",
		"assets/appicon.png",
		"appicon.png",
		"src-tauri/icons/128x128.png",
		"src-tauri/icons/icon.png",
		"resources/icon.png",
		"assets/icon.png",
		"icon.png",
	}
	for _, rel := range desktopDirect {
		cand := filepath.Join(root, filepath.FromSlash(rel))
		if isReadableLogoFile(cand) {
			return cand
		}
	}

	// cmd/*/assets/appicon.png（如 Wails 多二进制项目 cmd/berth-gui/assets/appicon.png）
	if matches, err := filepath.Glob(filepath.Join(root, "cmd", "*", "assets", "appicon.png")); err == nil {
		for _, m := range matches {
			if isReadableLogoFile(m) {
				return m
			}
		}
	}

	// 2. 前端 index.html 中显式声明的 <link rel="icon">
	htmlCandidates := []string{
		"index.html",
		"frontend/index.html",
		"web/index.html",
		"apps/web/index.html",
		"client/index.html",
	}
	for _, rel := range htmlCandidates {
		htmlPath := filepath.Join(root, filepath.FromSlash(rel))
		if found := detectLogoFromHTML(root, htmlPath); found != "" {
			return found
		}
	}

	// 3. 常见 Web / 通用项目约定路径（SVG / PNG / WebP 优先于 ICO）
	commonPaths := []string{
		"public/logo.svg", "public/logo.png", "public/logo.webp",
		"public/favicon.svg", "public/favicon.png", "public/apple-touch-icon.png", "public/favicon.ico",
		"frontend/public/logo.svg", "frontend/public/logo.png", "frontend/public/favicon.svg", "frontend/public/favicon.png", "frontend/public/favicon.ico",
		"web/public/logo.svg", "web/public/logo.png", "web/public/favicon.svg", "web/public/favicon.png", "web/public/favicon.ico",
		"app/icon.svg", "app/icon.png", "app/favicon.ico",
		"src/app/icon.svg", "src/app/icon.png", "src/app/favicon.ico",
		"src/assets/logo.svg", "src/assets/logo.png", "src/assets/logo.webp",
		"assets/logo.svg", "assets/logo.png", "assets/logo.webp",
		"docs/logo.svg", "docs/logo.png", "docs/logo.webp",
		"logo.svg", "logo.png", "logo.webp",
		"favicon.svg", "favicon.png", "favicon.ico",
	}
	for _, rel := range commonPaths {
		cand := filepath.Join(root, filepath.FromSlash(rel))
		if isReadableLogoFile(cand) {
			return cand
		}
	}

	// 4. 浏览器扩展 manifest.json / Expo app.json
	for _, rel := range []string{"manifest.json", "public/manifest.json"} {
		if found := detectLogoFromManifest(filepath.Join(root, filepath.FromSlash(rel))); found != "" {
			return found
		}
	}
	if found := detectLogoFromAppJSON(filepath.Join(root, "app.json")); found != "" {
		return found
	}

	// 5. 桌面 .ico 兜底
	if matches, err := filepath.Glob(filepath.Join(root, "cmd", "*", "assets", "appicon.ico")); err == nil {
		for _, m := range matches {
			if isReadableLogoFile(m) {
				return m
			}
		}
	}
	if cand := filepath.Join(root, "build", "appicon.ico"); isReadableLogoFile(cand) {
		return cand
	}

	return ""
}

func detectLogoFromHTML(projectRoot, htmlPath string) string {
	fi, err := os.Stat(htmlPath)
	if err != nil || fi.IsDir() || fi.Size() <= 0 || fi.Size() > 256<<10 {
		return ""
	}
	raw, err := os.ReadFile(htmlPath)
	if err != nil {
		return ""
	}
	htmlDir := filepath.Dir(htmlPath)
	for _, tag := range htmlLinkTagRe.FindAllString(string(raw), 20) {
		attrs := map[string]string{}
		for _, m := range htmlAttrRe.FindAllStringSubmatch(tag, -1) {
			k := strings.ToLower(m[1])
			v := m[2]
			if v == "" {
				v = m[3]
			}
			if v == "" {
				v = m[4]
			}
			attrs[k] = strings.TrimSpace(v)
		}
		rel := strings.ToLower(attrs["rel"])
		if !strings.Contains(rel, "icon") {
			continue
		}
		href := strings.TrimSpace(attrs["href"])
		if href == "" || strings.HasPrefix(href, "http://") || strings.HasPrefix(href, "https://") || strings.HasPrefix(href, "data:") {
			continue
		}
		if idx := strings.IndexAny(href, "?#"); idx >= 0 {
			href = href[:idx]
		}
		cleanHref := strings.TrimPrefix(href, "/")
		candidates := []string{
			filepath.Join(htmlDir, filepath.FromSlash(cleanHref)),
			filepath.Join(htmlDir, "public", filepath.FromSlash(cleanHref)),
			filepath.Join(projectRoot, filepath.FromSlash(cleanHref)),
		}
		for _, cand := range candidates {
			if isReadableLogoFile(cand) {
				return cand
			}
		}
	}
	return ""
}

func detectLogoFromManifest(manifestPath string) string {
	raw, err := os.ReadFile(manifestPath)
	if err != nil || len(raw) == 0 || len(raw) > 256<<10 {
		return ""
	}
	var doc struct {
		Icons any `json:"icons"`
	}
	if json.Unmarshal(raw, &doc) != nil || doc.Icons == nil {
		return ""
	}
	baseDir := filepath.Dir(manifestPath)
	switch icons := doc.Icons.(type) {
	case map[string]any:
		for _, sizeKey := range []string{"128", "256", "96", "64", "48", "32"} {
			if rel, ok := icons[sizeKey].(string); ok {
				cand := filepath.Join(baseDir, filepath.FromSlash(strings.TrimPrefix(rel, "/")))
				if isReadableLogoFile(cand) {
					return cand
				}
			}
		}
	case []any:
		for _, entry := range icons {
			if m, ok := entry.(map[string]any); ok {
				if src, ok := m["src"].(string); ok {
					cand := filepath.Join(baseDir, filepath.FromSlash(strings.TrimPrefix(src, "/")))
					if isReadableLogoFile(cand) {
						return cand
					}
				}
			}
		}
	}
	return ""
}

func detectLogoFromAppJSON(appJSONPath string) string {
	raw, err := os.ReadFile(appJSONPath)
	if err != nil || len(raw) == 0 || len(raw) > 256<<10 {
		return ""
	}
	var doc struct {
		Expo struct {
			Icon string `json:"icon"`
		} `json:"expo"`
	}
	if json.Unmarshal(raw, &doc) != nil || strings.TrimSpace(doc.Expo.Icon) == "" {
		return ""
	}
	cand := filepath.Join(filepath.Dir(appJSONPath), filepath.FromSlash(strings.TrimPrefix(doc.Expo.Icon, "./")))
	if isReadableLogoFile(cand) {
		return cand
	}
	return ""
}

func loadCachedLogo(cacheDir, safeID, srcAbs string, size, modUnix int64, allowOffline bool) (ProjectLogoInfo, bool) {
	metaPath := filepath.Join(cacheDir, safeID+".meta.json")
	rawMeta, err := os.ReadFile(metaPath)
	if err != nil {
		return ProjectLogoInfo{}, false
	}
	var meta logoCacheMeta
	if json.Unmarshal(rawMeta, &meta) != nil || meta.CachedFile == "" || meta.MIME == "" {
		return ProjectLogoInfo{}, false
	}
	if !allowOffline {
		if !strings.EqualFold(meta.SourcePath, srcAbs) || meta.Size != size || meta.ModUnix != modUnix {
			return ProjectLogoInfo{}, false
		}
	}
	cacheFile := filepath.Join(cacheDir, filepath.Base(meta.CachedFile))
	payload, err := os.ReadFile(cacheFile)
	if err != nil || len(payload) == 0 {
		return ProjectLogoInfo{}, false
	}
	status := meta.Status
	if status == "" {
		status = LogoStatusDetected
	}
	return ProjectLogoInfo{
		Status:    status,
		Source:    meta.SourceRel,
		DataURL:   "data:" + meta.MIME + ";base64," + base64.StdEncoding.EncodeToString(payload),
		CachePath: cacheFile,
	}, true
}

func saveCachedLogo(cacheDir, safeID, ext string, payload []byte, meta logoCacheMeta) (string, error) {
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		return "", err
	}
	cacheFile := filepath.Join(cacheDir, safeID+ext)
	if err := os.WriteFile(cacheFile, payload, 0o600); err != nil {
		return "", err
	}
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		return cacheFile, err
	}
	if err := os.WriteFile(filepath.Join(cacheDir, safeID+".meta.json"), metaBytes, 0o600); err != nil {
		return cacheFile, err
	}
	return cacheFile, nil
}

func normalizeLogoPayload(raw []byte, ext string) ([]byte, string, string, bool) {
	low := strings.ToLower(ext)
	switch low {
	case ".svg":
		if len(raw) > maxRawCacheBytes {
			return nil, "", "", false
		}
		return raw, "image/svg+xml", ".svg", true
	case ".ico":
		if len(raw) > maxRawCacheBytes {
			return nil, "", "", false
		}
		return raw, "image/x-icon", ".ico", true
	case ".webp":
		if len(raw) > maxRawCacheBytes {
			return nil, "", "", false
		}
		return raw, "image/webp", ".webp", true
	case ".png", ".jpg", ".jpeg":
		img, _, err := image.Decode(bytes.NewReader(raw))
		if err != nil {
			if len(raw) <= maxRawCacheBytes {
				mime := "image/png"
				outExt := ".png"
				if low != ".png" {
					mime = "image/jpeg"
					outExt = ".jpg"
				}
				return raw, mime, outExt, true
			}
			return nil, "", "", false
		}
		b := img.Bounds()
		if b.Dx() <= logoThumbMaxDim && b.Dy() <= logoThumbMaxDim && len(raw) <= 64<<10 && low == ".png" {
			return raw, "image/png", ".png", true
		}
		thumb := scaleImageBilinear(img, logoThumbMaxDim)
		var buf bytes.Buffer
		enc := png.Encoder{CompressionLevel: png.BestCompression}
		if err := enc.Encode(&buf, thumb); err != nil {
			return nil, "", "", false
		}
		return buf.Bytes(), "image/png", ".png", true
	default:
		return nil, "", "", false
	}
}

func scaleImageBilinear(src image.Image, maxDim int) *image.NRGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if sw <= 0 || sh <= 0 {
		return image.NewNRGBA(image.Rect(0, 0, 1, 1))
	}
	dw, dh := sw, sh
	if sw > maxDim || sh > maxDim {
		if sw >= sh {
			dw = maxDim
			dh = max(1, (sh*maxDim+sw/2)/sw)
		} else {
			dh = maxDim
			dw = max(1, (sw*maxDim+sh/2)/sh)
		}
	}
	dst := image.NewNRGBA(image.Rect(0, 0, dw, dh))
	nrgba := toNRGBA(src)
	for y := 0; y < dh; y++ {
		sy := (float64(y)+0.5)*float64(sh)/float64(dh) - 0.5
		y0 := int(sy)
		if sy < 0 {
			y0 = 0
		}
		y1 := min(y0+1, sh-1)
		fy := sy - float64(y0)
		if fy < 0 {
			fy = 0
		}
		for x := 0; x < dw; x++ {
			sx := (float64(x)+0.5)*float64(sw)/float64(dw) - 0.5
			x0 := int(sx)
			if sx < 0 {
				x0 = 0
			}
			x1 := min(x0+1, sw-1)
			fx := sx - float64(x0)
			if fx < 0 {
				fx = 0
			}
			c00 := nrgba.NRGBAAt(x0, y0)
			c10 := nrgba.NRGBAAt(x1, y0)
			c01 := nrgba.NRGBAAt(x0, y1)
			c11 := nrgba.NRGBAAt(x1, y1)
			dst.SetNRGBA(x, y, color.NRGBA{
				R: bilerpByte(c00.R, c10.R, c01.R, c11.R, fx, fy),
				G: bilerpByte(c00.G, c10.G, c01.G, c11.G, fx, fy),
				B: bilerpByte(c00.B, c10.B, c01.B, c11.B, fx, fy),
				A: bilerpByte(c00.A, c10.A, c01.A, c11.A, fx, fy),
			})
		}
	}
	return dst
}

func toNRGBA(src image.Image) *image.NRGBA {
	if existing, ok := src.(*image.NRGBA); ok && existing.Bounds().Min == (image.Point{}) {
		return existing
	}
	b := src.Bounds()
	out := image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	for y := 0; y < b.Dy(); y++ {
		for x := 0; x < b.Dx(); x++ {
			out.Set(x, y, src.At(b.Min.X+x, b.Min.Y+y))
		}
	}
	return out
}

func bilerpByte(v00, v10, v01, v11 uint8, fx, fy float64) uint8 {
	top := float64(v00)*(1-fx) + float64(v10)*fx
	bot := float64(v01)*(1-fx) + float64(v11)*fx
	v := top*(1-fy) + bot*fy + 0.5
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return uint8(v)
}
