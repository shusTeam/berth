package updaterext

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/wailsapp/wails/v3/pkg/updater"
)

type stubUpdaterHost struct {
	emitted []string
}

func (h *stubUpdaterHost) Emit(name string, _ ...any) bool {
	h.emitted = append(h.emitted, name)
	return true
}
func (*stubUpdaterHost) OnEvent(string, func(any)) func()              { return func() {} }
func (*stubUpdaterHost) OpenWindow(updater.WindowOptions) updater.WindowHandle { return nil }
func (*stubUpdaterHost) Quit()                                         {}

func makeSingleFileZip(t *testing.T, filename string, data []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	fw, err := zw.Create(filename)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fw.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestGitHubManifestProviderSignedFlowAndChannels(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	zipPayload := makeSingleFileZip(t, "berth.exe", []byte("MZ-berth-new-binary"))
	sum512 := sha512.Sum512(zipPayload)
	sig, err := priv.Sign(nil, sum512[:], &ed25519.Options{Hash: crypto.SHA512})
	if err != nil {
		t.Fatal(err)
	}

	var cdnServer *httptest.Server
	var authSawOnCDN atomic.Bool
	cdnServer = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			authSawOnCDN.Store(true)
		}
		_, _ = w.Write(zipPayload)
	}))
	defer cdnServer.Close()

	var apiServer *httptest.Server
	apiServer = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/shusTeam/berth/releases/latest":
			_ = json.NewEncoder(w).Encode(apiRelease{
				TagName: "v0.1.0",
				Name:    "Berth 0.1.0",
				Body:    "Stable release notes",
				HTMLURL: "https://github.com/shusTeam/berth/releases/tag/v0.1.0",
				Assets: []apiAsset{
					{ID: 1, Name: "Berth-0.1.0-windows-amd64-setup.exe", URL: apiServer.URL + "/assets/1"},
					{ID: 2, Name: "Berth-0.1.0-windows-amd64.zip", Size: int64(len(zipPayload)), URL: apiServer.URL + "/assets/2"},
					{ID: 3, Name: "manifest.json", URL: apiServer.URL + "/assets/3"},
				},
			})
		case "/repos/shusTeam/berth/releases":
			_ = json.NewEncoder(w).Encode([]apiRelease{
				{
					TagName:    "v0.2.0-rc.1",
					Name:       "Berth 0.2.0-rc.1",
					Body:       "Draft should be skipped",
					Prerelease: true,
					Draft:      true,
				},
				{
					TagName:    "v0.1.1-rc.1",
					Name:       "Berth 0.1.1-rc.1",
					Body:       "Older RC",
					Prerelease: true,
					Assets: []apiAsset{
						{ID: 10, Name: "Berth-0.1.1-rc.1-windows-amd64.zip", Size: int64(len(zipPayload)), URL: apiServer.URL + "/assets/2"},
						{ID: 11, Name: "manifest.json", URL: apiServer.URL + "/assets/3"},
					},
				},
				{
					TagName:    "v0.1.1-rc.2",
					Name:       "Berth 0.1.1-rc.2",
					Body:       "Latest RC release notes",
					Prerelease: true,
					Assets: []apiAsset{
						{ID: 20, Name: "Berth-0.1.1-rc.2-windows-amd64-setup.exe", URL: apiServer.URL + "/assets/1"},
						{ID: 21, Name: "Berth-0.1.1-rc.2-windows-amd64.zip", Size: int64(len(zipPayload)), URL: apiServer.URL + "/assets/2"},
						{ID: 22, Name: "manifest.json", URL: apiServer.URL + "/assets/3"},
					},
				},
			})
		case "/assets/3":
			manifest := wailsManifest{
				SchemaVersion: 1,
				Version:       "0.1.1-rc.2",
				Artifacts: []manifestArtifact{
					{
						URL:           "Berth-0.1.1-rc.2-windows-amd64-setup.exe",
						Filename:      "Berth-0.1.1-rc.2-windows-amd64-setup.exe",
						Platform:      "windows",
						Arch:          "amd64",
						Size:          999,
						DigestAlgo:    "sha512",
						Digest:        base64.StdEncoding.EncodeToString(sum512[:]),
						SignatureAlgo: "ed25519ph",
						Signature:     base64.StdEncoding.EncodeToString(sig),
					},
					{
						URL:           "Berth-0.1.1-rc.2-windows-amd64.zip",
						Filename:      "Berth-0.1.1-rc.2-windows-amd64.zip",
						Platform:      "windows",
						Arch:          "amd64",
						Size:          int64(len(zipPayload)),
						DigestAlgo:    "sha512",
						Digest:        base64.StdEncoding.EncodeToString(sum512[:]),
						SignatureAlgo: "ed25519ph",
						Signature:     base64.StdEncoding.EncodeToString(sig),
					},
				},
			}
			_ = json.NewEncoder(w).Encode(manifest)
		case "/assets/2":
			http.Redirect(w, r, cdnServer.URL+"/payload.zip", http.StatusFound)
		default:
			http.NotFound(w, r)
		}
	}))
	defer apiServer.Close()

	channel := "rc"
	prov, err := NewGitHubManifestProvider(Config{
		Repository:  "shusTeam/berth",
		BaseURL:     apiServer.URL,
		ChannelFunc: func() string { return channel },
		TokenFunc:   func(context.Context) string { return "gho_secret_token" },
	})
	if err != nil {
		t.Fatal(err)
	}

	// Verify RC channel selects highest semver non-draft (v0.1.1-rc.2) and ignores setup.exe
	rel, err := prov.Check(context.Background(), updater.CheckRequest{
		CurrentVersion: "0.1.1-rc.1",
		Platform:       "windows",
		Arch:           "amd64",
	})
	if err != nil {
		t.Fatalf("Check failed: %v", err)
	}
	if rel == nil || rel.Version != "0.1.1-rc.2" {
		t.Fatalf("expected v0.1.1-rc.2, got %+v", rel)
	}
	if rel.Artifact.Filename != "Berth-0.1.1-rc.2-windows-amd64.zip" {
		t.Fatalf("expected zip payload, got %s", rel.Artifact.Filename)
	}

	// Verify stable channel uses /releases/latest and ignores RC
	channel = "stable"
	stableRel, err := prov.Check(context.Background(), updater.CheckRequest{
		CurrentVersion: "0.1.0",
		Platform:       "windows",
		Arch:           "amd64",
	})
	if err != nil {
		t.Fatalf("stable check failed: %v", err)
	}
	if stableRel != nil {
		t.Fatalf("expected no update on 0.1.0 stable, got %+v", stableRel)
	}

	// Verify download strips auth header on cross-host redirect and passes Wails updater verify
	var downloaded bytes.Buffer
	if err := prov.Download(context.Background(), rel, &downloaded, nil); err != nil {
		t.Fatalf("Download failed: %v", err)
	}
	if authSawOnCDN.Load() {
		t.Fatal("Authorization header leaked across hosts during redirect")
	}
	if !bytes.Equal(downloaded.Bytes(), zipPayload) {
		t.Fatal("downloaded payload bytes mismatch")
	}

	// End-to-end check with Wails v3 pkg/updater using pinned Ed25519 public key
	channel = "rc"
	u := updater.New(&stubUpdaterHost{})
	if err := u.Init(updater.Config{
		CurrentVersion: "0.1.1-rc.1",
		Providers:      []updater.Provider{prov},
		PublicKey:      pub,
		Platform:       "windows",
		Arch:           "amd64",
		Window:         updater.WindowNone,
	}); err != nil {
		t.Fatalf("updater.Init failed: %v", err)
	}
	checked, err := u.Check(context.Background())
	if err != nil || checked == nil || checked.Version != "0.1.1-rc.2" {
		t.Fatalf("updater.Check unexpected: rel=%+v err=%v", checked, err)
	}
}

func TestGitHubManifestProviderAssetFallbackFiltersInstallers(t *testing.T) {
	darwinZip := makeSingleFileZip(t, "Berth.app/Contents/MacOS/Berth", []byte("macho"))
	sum := sha256.Sum256(darwinZip)
	sumsTxt := fmt.Sprintf("%s  Berth-0.1.0-rc.2-darwin-arm64.zip\n", hex.EncodeToString(sum[:]))

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/shusTeam/berth/releases":
			_ = json.NewEncoder(w).Encode([]apiRelease{
				{
					TagName:    "v0.1.0-rc.2",
					Prerelease: true,
					Body:       "macOS RC",
					Assets: []apiAsset{
						{ID: 1, Name: "Berth-0.1.0-rc.2-darwin-arm64.dmg", URL: srv.URL + "/dmg"},
						{ID: 2, Name: "Berth-0.1.0-rc.2-darwin-arm64.zip", Size: int64(len(darwinZip)), URL: srv.URL + "/zip"},
						{ID: 3, Name: "SHA256SUMS.txt", URL: srv.URL + "/sums"},
					},
				},
			})
		case "/sums":
			_, _ = w.Write([]byte(sumsTxt))
		case "/zip":
			_, _ = w.Write(darwinZip)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	prov, err := NewGitHubManifestProvider(Config{
		Repository:  "shusTeam/berth",
		BaseURL:     srv.URL,
		ChannelFunc: func() string { return "rc" },
	})
	if err != nil {
		t.Fatal(err)
	}

	rel, err := prov.Check(context.Background(), updater.CheckRequest{
		CurrentVersion: "0.1.0-rc.1",
		Platform:       "darwin",
		Arch:           "arm64",
	})
	if err != nil {
		t.Fatalf("Check failed: %v", err)
	}
	if rel == nil || !strings.HasSuffix(rel.Artifact.Filename, ".zip") {
		t.Fatalf("expected darwin .zip payload (not .dmg), got %+v", rel)
	}
	if rel.Verification == nil || rel.Verification.DigestAlgo != "sha256" || !bytes.Equal(rel.Verification.Digest, sum[:]) {
		t.Fatalf("expected sha256 verification from SHA256SUMS.txt, got %+v", rel.Verification)
	}
}

func TestPreflightSandboxBlocked(t *testing.T) {
	res := Preflight(true)
	if res.CanUpdate || res.ReasonCode != "sandbox" {
		t.Fatalf("expected sandbox preflight block, got %+v", res)
	}
}
