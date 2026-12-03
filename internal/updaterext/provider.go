package updaterext

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/wailsapp/wails/v3/pkg/updater"
	xsemver "golang.org/x/mod/semver"
)

const (
	defaultBaseURL       = "https://api.github.com"
	defaultManifestAsset = "manifest.json"
	defaultChecksumAsset = "SHA256SUMS.txt"
	githubMediaType      = "application/vnd.github+json"
	manifestSchemaMax    = 1
)

// Config configures GitHubManifestProvider.
type Config struct {
	Repository    string
	BaseURL       string
	ManifestAsset string
	ChecksumAsset string
	ChannelFunc   func() string
	TokenFunc     func(context.Context) string
	HTTPClient    *http.Client
}

// GitHubManifestProvider resolves updates from GitHub Releases, preferring
// Wails 3 signed manifest.json assets and falling back to strict update-zip
// matching + SHA256SUMS.txt.
type GitHubManifestProvider struct {
	cfg    Config
	base   string
	client *http.Client
}

// NewGitHubManifestProvider validates cfg and returns a provider instance.
func NewGitHubManifestProvider(cfg Config) (*GitHubManifestProvider, error) {
	if strings.TrimSpace(cfg.Repository) == "" || !strings.Contains(cfg.Repository, "/") {
		return nil, fmt.Errorf("updaterext: Repository must be in owner/repo form (got %q)", cfg.Repository)
	}
	base := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if base == "" {
		base = defaultBaseURL
	}
	if strings.TrimSpace(cfg.ManifestAsset) == "" {
		cfg.ManifestAsset = defaultManifestAsset
	}
	if strings.TrimSpace(cfg.ChecksumAsset) == "" {
		cfg.ChecksumAsset = defaultChecksumAsset
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	return &GitHubManifestProvider{
		cfg:    cfg,
		base:   base,
		client: client,
	}, nil
}

// Name implements updater.Provider.
func (p *GitHubManifestProvider) Name() string { return "github-manifest" }

// Check implements updater.Provider.
func (p *GitHubManifestProvider) Check(ctx context.Context, req updater.CheckRequest) (*updater.Release, error) {
	includePrerelease := p.isPrereleaseChannel()
	endpoint := p.base + "/repos/" + p.cfg.Repository + "/releases/latest"
	if includePrerelease {
		endpoint = p.base + "/repos/" + p.cfg.Repository + "/releases?per_page=20"
	}

	rel, err := p.fetchTargetRelease(ctx, endpoint, includePrerelease)
	if err != nil {
		return nil, err
	}
	if rel == nil {
		return nil, nil
	}
	if !isNewerSemver(rel.TagName, req.CurrentVersion) {
		return nil, nil
	}

	if manifestAsset := findAssetByName(rel.Assets, p.cfg.ManifestAsset); manifestAsset != nil {
		out, err := p.resolveFromManifest(ctx, req, rel, manifestAsset)
		if err != nil {
			return nil, err
		}
		return out, nil
	}

	return p.resolveFromAssets(ctx, req, rel)
}

// Download implements updater.Provider.
func (p *GitHubManifestProvider) Download(ctx context.Context, rel *updater.Release, dst io.Writer, onProgress func(written, total int64)) error {
	if rel == nil || rel.Metadata == nil {
		return errors.New("updaterext: release missing metadata")
	}
	urlStr, ok := rel.Metadata["github.asset.url"].(string)
	if !ok || strings.TrimSpace(urlStr) == "" {
		return errors.New("updaterext: release metadata missing asset URL")
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, urlStr, nil)
	if err != nil {
		return err
	}
	httpReq.Header.Set("Accept", "application/octet-stream")
	p.applyAuthIfSameHost(ctx, httpReq, urlStr)

	resp, err := p.doFollowStripAuth(httpReq)
	if err != nil {
		return fmt.Errorf("updaterext: download: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("updaterext: download HTTP %d", resp.StatusCode)
	}

	total := rel.Artifact.Size
	if total <= 0 && resp.ContentLength > 0 {
		total = resp.ContentLength
	}
	var written int64
	buf := make([]byte, 64*1024)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return werr
			}
			written += int64(n)
			if onProgress != nil {
				onProgress(written, total)
			}
		}
		if rerr == io.EOF {
			return nil
		}
		if rerr != nil {
			return rerr
		}
	}
}

func (p *GitHubManifestProvider) isPrereleaseChannel() bool {
	if p.cfg.ChannelFunc == nil {
		return false
	}
	ch := strings.ToLower(strings.TrimSpace(p.cfg.ChannelFunc()))
	return ch == "rc" || ch == "prerelease"
}

func (p *GitHubManifestProvider) fetchTargetRelease(ctx context.Context, endpoint string, listMode bool) (*apiRelease, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", githubMediaType)
	p.applyAuth(ctx, req)

	resp, err := p.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("updaterext: github api: %w", err)
	}
	defer resp.Body.Close()

	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound:
		return nil, nil
	default:
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("updaterext: github api HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	if !listMode {
		var rel apiRelease
		if err := json.NewDecoder(resp.Body).Decode(&rel); err != nil {
			return nil, fmt.Errorf("updaterext: decode release: %w", err)
		}
		if rel.Draft {
			return nil, nil
		}
		return &rel, nil
	}

	var list []apiRelease
	if err := json.NewDecoder(resp.Body).Decode(&list); err != nil {
		return nil, fmt.Errorf("updaterext: decode releases list: %w", err)
	}
	var best *apiRelease
	for i := range list {
		item := &list[i]
		if item.Draft {
			continue
		}
		if best == nil || compareSemver(item.TagName, best.TagName) > 0 {
			best = item
		}
	}
	return best, nil
}

func (p *GitHubManifestProvider) resolveFromManifest(ctx context.Context, req updater.CheckRequest, rel *apiRelease, asset *apiAsset) (*updater.Release, error) {
	raw, err := p.fetchAssetBytes(ctx, asset.URL, 8*1024*1024)
	if err != nil {
		return nil, fmt.Errorf("updaterext: fetch manifest: %w", err)
	}
	var m wailsManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("updaterext: decode manifest: %w", err)
	}
	if m.SchemaVersion > manifestSchemaMax {
		return nil, fmt.Errorf("updaterext: manifest schemaVersion %d > supported %d", m.SchemaVersion, manifestSchemaMax)
	}
	if strings.TrimSpace(m.Version) == "" {
		return nil, errors.New("updaterext: manifest missing version")
	}

	art, ok := pickManifestArtifact(m.Artifacts, req.Platform, req.Arch)
	if !ok {
		return nil, fmt.Errorf("updaterext: manifest %s has no update payload for %s/%s", m.Version, req.Platform, req.Arch)
	}

	verif, err := buildVerification(art)
	if err != nil {
		return nil, fmt.Errorf("updaterext: manifest verification: %w", err)
	}

	filename := art.Filename
	if filename == "" {
		filename = filenameFromRef(art.URL)
	}
	downloadURL := art.URL
	var assetID int64
	contentType := ""
	if sibling := findAssetByName(rel.Assets, filename); sibling != nil {
		downloadURL = sibling.URL
		assetID = sibling.ID
		contentType = sibling.ContentType
	} else {
		parsed, pErr := url.Parse(art.URL)
		if pErr != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
			return nil, fmt.Errorf("updaterext: manifest artifact %q not found in release assets", filename)
		}
	}

	notes := strings.TrimSpace(rel.Body)
	if notes == "" {
		notes = strings.TrimSpace(m.Notes)
	}
	channel := "stable"
	if rel.Prerelease || strings.Contains(trimV(rel.TagName), "-") {
		channel = "rc"
	} else if m.Channel != "" {
		channel = m.Channel
	}
	published := rel.PublishedAt
	if published.IsZero() && m.PublishedAt != "" {
		if t, err := time.Parse(time.RFC3339, m.PublishedAt); err == nil {
			published = t
		}
	}
	name := strings.TrimSpace(rel.Name)
	if name == "" {
		name = m.Name
	}

	return &updater.Release{
		Version:     trimV(rel.TagName),
		Channel:     channel,
		Name:        name,
		Notes:       notes,
		PublishedAt: published,
		Artifact: updater.Artifact{
			Filename: filename,
			Filetype: filetypeOf(filename),
			Size:     art.Size,
			Platform: req.Platform,
			Arch:     req.Arch,
		},
		Verification: verif,
		Metadata: map[string]any{
			"github.asset.id":          assetID,
			"github.asset.contentType": contentType,
			"github.asset.url":         downloadURL,
			"github.release.tag":       rel.TagName,
			"github.release.htmlURL":   rel.HTMLURL,
			"github.channel":           channel,
			"github.source":            "manifest",
		},
	}, nil
}

func (p *GitHubManifestProvider) resolveFromAssets(ctx context.Context, req updater.CheckRequest, rel *apiRelease) (*updater.Release, error) {
	picked := matchUpdateAsset(req.Platform, req.Arch, rel.Assets)
	if picked == nil {
		return nil, fmt.Errorf("updaterext: release %s has no update archive for %s/%s", rel.TagName, req.Platform, req.Arch)
	}

	var verif *updater.Verification
	if checksumAsset := findAssetByName(rel.Assets, p.cfg.ChecksumAsset); checksumAsset != nil {
		raw, err := p.fetchAssetBytes(ctx, checksumAsset.URL, 1*1024*1024)
		if err != nil {
			return nil, fmt.Errorf("updaterext: fetch checksum asset: %w", err)
		}
		digest, err := parseChecksumLine(string(raw), picked.Name)
		if err != nil {
			return nil, fmt.Errorf("updaterext: parse checksum: %w", err)
		}
		if len(digest) > 0 {
			verif = &updater.Verification{
				DigestAlgo: "sha256",
				Digest:     digest,
			}
		}
	}

	channel := "stable"
	if rel.Prerelease || strings.Contains(trimV(rel.TagName), "-") {
		channel = "rc"
	}

	return &updater.Release{
		Version:     trimV(rel.TagName),
		Channel:     channel,
		Name:        rel.Name,
		Notes:       strings.TrimSpace(rel.Body),
		PublishedAt: rel.PublishedAt,
		Artifact: updater.Artifact{
			Filename: picked.Name,
			Filetype: filetypeOf(picked.Name),
			Size:     picked.Size,
			Platform: req.Platform,
			Arch:     req.Arch,
		},
		Verification: verif,
		Metadata: map[string]any{
			"github.asset.id":          picked.ID,
			"github.asset.contentType": picked.ContentType,
			"github.asset.url":         picked.URL,
			"github.release.tag":       rel.TagName,
			"github.release.htmlURL":   rel.HTMLURL,
			"github.channel":           channel,
			"github.source":            "asset",
		},
	}, nil
}

func (p *GitHubManifestProvider) fetchAssetBytes(ctx context.Context, urlStr string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, urlStr, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/octet-stream")
	p.applyAuthIfSameHost(ctx, req, urlStr)

	resp, err := p.doFollowStripAuth(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, limit))
}

func (p *GitHubManifestProvider) applyAuth(ctx context.Context, req *http.Request) {
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	if p.cfg.TokenFunc != nil {
		if tok := strings.TrimSpace(p.cfg.TokenFunc(ctx)); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
}

func (p *GitHubManifestProvider) applyAuthIfSameHost(ctx context.Context, req *http.Request, targetURL string) {
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	baseU, err1 := url.Parse(p.base)
	targU, err2 := url.Parse(targetURL)
	if err1 != nil || err2 != nil || !strings.EqualFold(baseU.Host, targU.Host) {
		return
	}
	if p.cfg.TokenFunc != nil {
		if tok := strings.TrimSpace(p.cfg.TokenFunc(ctx)); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
}

func (p *GitHubManifestProvider) doFollowStripAuth(req *http.Request) (*http.Response, error) {
	client := *p.client
	prev := client.CheckRedirect
	client.CheckRedirect = func(r *http.Request, via []*http.Request) error {
		if len(via) > 0 && !strings.EqualFold(via[len(via)-1].URL.Host, r.URL.Host) {
			r.Header.Del("Authorization")
		}
		if prev != nil {
			return prev(r, via)
		}
		if len(via) >= 10 {
			return errors.New("stopped after 10 redirects")
		}
		return nil
	}
	return client.Do(req)
}

func trimV(tag string) string {
	return strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(tag), "v"), "V")
}

func canonicalSemver(raw string) string {
	t := trimV(raw)
	if t == "" {
		return ""
	}
	return "v" + t
}

func compareSemver(a, b string) int {
	ca, cb := canonicalSemver(a), canonicalSemver(b)
	if !xsemver.IsValid(ca) || !xsemver.IsValid(cb) {
		if ca == cb {
			return 0
		}
		if ca < cb {
			return -1
		}
		return 1
	}
	return xsemver.Compare(ca, cb)
}

func isNewerSemver(candidate, current string) bool {
	if trimV(candidate) == "" {
		return false
	}
	if trimV(current) == "" {
		return true
	}
	return compareSemver(candidate, current) > 0
}

func isDisallowedInstallerName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return true
	}
	for _, ext := range []string{".dmg", ".pkg", ".msi", ".msix", ".sig", ".asc", ".json", ".sha256", ".sha512", ".txt", ".md"} {
		if strings.HasSuffix(lower, ext) {
			return true
		}
	}
	if strings.Contains(lower, "-setup.") || strings.Contains(lower, "_setup.") ||
		strings.Contains(lower, "-installer.") || strings.Contains(lower, "_installer.") ||
		lower == "installer.exe" || lower == "setup.exe" {
		return true
	}
	return isChecksumFile(lower)
}

func isChecksumFile(lower string) bool {
	for _, tok := range []string{"checksums", "sha256sums", "sha512sums"} {
		if lower == tok || strings.HasPrefix(lower, tok+".") {
			return true
		}
	}
	return false
}

func platformMatches(published, want string) bool {
	p := strings.ToLower(strings.TrimSpace(published))
	w := strings.ToLower(strings.TrimSpace(want))
	if p == "" || w == "" || p == w {
		return true
	}
	switch w {
	case "darwin":
		return p == "macos" || p == "mac" || p == "osx"
	case "windows":
		return p == "win" || p == "win64" || p == "win32"
	}
	return false
}

func archMatches(published, want string) bool {
	p := strings.ToLower(strings.TrimSpace(published))
	w := strings.ToLower(strings.TrimSpace(want))
	if p == "" || w == "" || p == w || p == "universal" {
		return true
	}
	switch w {
	case "amd64":
		return p == "x86_64" || p == "x64"
	case "arm64":
		return p == "aarch64"
	}
	return false
}

func filenameContainsPlatform(lowerName, plat string) bool {
	p := strings.ToLower(strings.TrimSpace(plat))
	if p == "" {
		return true
	}
	if strings.Contains(lowerName, p) {
		return true
	}
	switch p {
	case "darwin":
		return strings.Contains(lowerName, "macos") || strings.Contains(lowerName, "osx") || strings.Contains(lowerName, "mac")
	case "windows":
		return strings.Contains(lowerName, "win64") || strings.Contains(lowerName, "win32") || strings.Contains(lowerName, "-win-") || strings.Contains(lowerName, "_win_")
	}
	return false
}

func filenameContainsArch(lowerName, arch string) bool {
	a := strings.ToLower(strings.TrimSpace(arch))
	if a == "" {
		return true
	}
	if strings.Contains(lowerName, a) || strings.Contains(lowerName, "universal") {
		return true
	}
	switch a {
	case "amd64":
		return strings.Contains(lowerName, "x86_64") || strings.Contains(lowerName, "x64")
	case "arm64":
		return strings.Contains(lowerName, "aarch64")
	}
	return false
}

func pickManifestArtifact(arts []manifestArtifact, platform, arch string) (*manifestArtifact, bool) {
	// Pass 1: exact non-installer archive (.zip / .tar.gz / .tgz)
	for pass := 0; pass < 2; pass++ {
		for i := range arts {
			a := &arts[i]
			name := a.Filename
			if name == "" {
				name = filenameFromRef(a.URL)
			}
			if isDisallowedInstallerName(name) {
				continue
			}
			if !platformMatches(a.Platform, platform) {
				continue
			}
			if !archMatches(a.Arch, arch) {
				continue
			}
			lower := strings.ToLower(name)
			isArchive := strings.HasSuffix(lower, ".zip") || strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz")
			if pass == 0 && !isArchive {
				continue
			}
			return a, true
		}
	}
	return nil, false
}

func matchUpdateAsset(platform, arch string, assets []apiAsset) *apiAsset {
	for pass := 0; pass < 2; pass++ {
		for i := range assets {
			a := &assets[i]
			lower := strings.ToLower(a.Name)
			if isDisallowedInstallerName(lower) {
				continue
			}
			if !filenameContainsPlatform(lower, platform) {
				continue
			}
			if !filenameContainsArch(lower, arch) {
				continue
			}
			isArchive := strings.HasSuffix(lower, ".zip") || strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz")
			if strings.EqualFold(platform, "darwin") && !isArchive {
				continue
			}
			if pass == 0 && !isArchive {
				continue
			}
			return a
		}
	}
	return nil
}

func findAssetByName(assets []apiAsset, name string) *apiAsset {
	target := strings.TrimSpace(name)
	for i := range assets {
		if strings.EqualFold(assets[i].Name, target) {
			return &assets[i]
		}
	}
	return nil
}

func buildVerification(a *manifestArtifact) (*updater.Verification, error) {
	if a.Digest == "" && a.Signature == "" {
		return nil, nil
	}
	v := &updater.Verification{}
	if a.Digest != "" {
		d := decodeB64(a.Digest)
		if d == nil {
			return nil, errors.New("invalid base64 digest")
		}
		v.DigestAlgo = strings.ToLower(a.DigestAlgo)
		v.Digest = d
	}
	if a.Signature != "" {
		if a.SignatureAlgo == "" {
			return nil, errors.New("signature present without signatureAlgo")
		}
		s := decodeB64(a.Signature)
		if s == nil {
			return nil, errors.New("invalid base64 signature")
		}
		v.SignatureAlgo = strings.ToLower(a.SignatureAlgo)
		v.Signature = s
	}
	return v, nil
}

func decodeB64(s string) []byte {
	if b, err := base64.StdEncoding.DecodeString(s); err == nil {
		return b
	}
	if b, err := base64.RawStdEncoding.DecodeString(s); err == nil {
		return b
	}
	return nil
}

func parseChecksumLine(body, target string) ([]byte, error) {
	for _, line := range strings.Split(body, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		name := strings.TrimPrefix(strings.TrimPrefix(fields[len(fields)-1], "*"), "./")
		if name != target {
			continue
		}
		digest, err := hex.DecodeString(fields[0])
		if err != nil {
			return nil, fmt.Errorf("malformed hex digest for %s: %w", target, err)
		}
		return digest, nil
	}
	return nil, nil
}

func filenameFromRef(raw string) string {
	noQuery := strings.SplitN(raw, "?", 2)[0]
	return path.Base(strings.ReplaceAll(noQuery, `\`, "/"))
}

func filetypeOf(name string) string {
	if idx := strings.LastIndex(name, "."); idx >= 0 && idx+1 < len(name) {
		return strings.ToLower(name[idx+1:])
	}
	return ""
}

type apiRelease struct {
	TagName     string     `json:"tag_name"`
	Name        string     `json:"name"`
	Body        string     `json:"body"`
	Prerelease  bool       `json:"prerelease"`
	Draft       bool       `json:"draft"`
	PublishedAt time.Time  `json:"published_at"`
	HTMLURL     string     `json:"html_url"`
	Assets      []apiAsset `json:"assets"`
}

type apiAsset struct {
	ID          int64  `json:"id"`
	Name        string `json:"name"`
	ContentType string `json:"content_type"`
	Size        int64  `json:"size"`
	URL         string `json:"url"`
}

type wailsManifest struct {
	SchemaVersion int                `json:"schemaVersion"`
	Version       string             `json:"version"`
	Channel       string             `json:"channel"`
	Name          string             `json:"name"`
	Notes         string             `json:"notes"`
	PublishedAt   string             `json:"publishedAt"`
	Artifacts     []manifestArtifact `json:"artifacts"`
}

type manifestArtifact struct {
	URL           string `json:"url"`
	Filename      string `json:"filename"`
	Filetype      string `json:"filetype"`
	Size          int64  `json:"size"`
	Platform      string `json:"platform"`
	Arch          string `json:"arch"`
	DigestAlgo    string `json:"digestAlgo"`
	Digest        string `json:"digest"`
	SignatureAlgo string `json:"signatureAlgo"`
	Signature     string `json:"signature"`
}
