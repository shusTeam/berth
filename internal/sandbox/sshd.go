//go:build berth_sandbox

package sandbox

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"berth/internal/safety"
	"berth/internal/sshbroker/sshtest"

	toml "github.com/pelletier/go-toml/v2"
	gossh "golang.org/x/crypto/ssh"
)

var (
	sandboxSSHMu      sync.Mutex
	sandboxSSHServers []*sshtest.Server
)

type sandboxSSHHostEntry struct {
	ID             string `toml:"id"`
	Name           string `toml:"name"`
	Host           string `toml:"host"`
	Port           int    `toml:"port"`
	User           string `toml:"user"`
	AuthMode       string `toml:"auth_mode"`
	KeyPath        string `toml:"key_path,omitempty"`
	ProxyJump      string `toml:"proxy_jump,omitempty"`
	ProjectID      string `toml:"project_id,omitempty"`
	PanelURL       string `toml:"panel_url,omitempty"`
	Group          string `toml:"group,omitempty"`
	Starred        bool   `toml:"starred,omitempty"`
	EnvTag         string `toml:"env_tag,omitempty"`
	RequireConfirm bool   `toml:"require_confirm,omitempty"`
	Provider       string `toml:"provider,omitempty"`
	ExpiresAt      string `toml:"expires_at,omitempty"`
	BillingCycle   string `toml:"billing_cycle,omitempty"`
	RenewURL       string `toml:"renew_url,omitempty"`
	Note           string `toml:"note,omitempty"`
}

type sandboxSSHFile struct {
	Schema int                   `toml:"schema"`
	Hosts  []sandboxSSHHostEntry `toml:"hosts,omitempty"`
}

// ShutdownSSHServers stops active sandbox loopback SSH servers cleanly.
func ShutdownSSHServers() {
	sandboxSSHMu.Lock()
	srvs := sandboxSSHServers
	sandboxSSHServers = nil
	sandboxSSHMu.Unlock()
	for _, s := range srvs {
		_ = s.Close()
	}
}

func ensureSandboxSSH(p Paths, st *fixtureState) error {
	sandboxSSHMu.Lock()
	if len(sandboxSSHServers) >= 2 && st.SSHProdPort > 0 && st.SSHTargetPort > 0 {
		sandboxSSHMu.Unlock()
		return nil
	}
	sandboxSSHMu.Unlock()

	sshDir := filepath.Join(p.HomeDir, ".ssh")
	if err := os.MkdirAll(sshDir, 0o700); err != nil {
		return err
	}
	keyPath := filepath.Join(sshDir, "id_ed25519_sandbox")
	clientPub, err := ensureSandboxKeypair(keyPath)
	if err != nil {
		return err
	}

	prodRoot := filepath.Join(p.DataDir, "sandbox-remote", "prod")
	targetRoot := filepath.Join(p.DataDir, "sandbox-remote", "target")
	if err := seedSandboxRemoteRoot(prodRoot, "prod"); err != nil {
		return err
	}
	if err := seedSandboxRemoteRoot(targetRoot, "target"); err != nil {
		return err
	}

	prodHostSigner, err := ensureHostKeySigner(filepath.Join(p.StateDir, "ssh_prod_host_ed25519"))
	if err != nil {
		return err
	}
	targetHostSigner, err := ensureHostKeySigner(filepath.Join(p.StateDir, "ssh_target_host_ed25519"))
	if err != nil {
		return err
	}

	prodSrv, err := sshtest.Start(sshtest.Config{
		HostKeySigner: prodHostSigner,
		AcceptPubKey:  clientPub,
		RootDir:       prodRoot,
		HostName:      "sandbox-vps-prod",
		HostTag:       "prod",
		PrimaryIP:     "127.0.0.1",
	})
	if err != nil {
		return err
	}
	targetSrv, err := sshtest.Start(sshtest.Config{
		HostKeySigner: targetHostSigner,
		AcceptPubKey:  clientPub,
		RootDir:       targetRoot,
		HostName:      "sandbox-vps-target",
		HostTag:       "target",
		PrimaryIP:     "127.0.0.1",
	})
	if err != nil {
		_ = prodSrv.Close()
		return err
	}

	sandboxSSHMu.Lock()
	old := sandboxSSHServers
	sandboxSSHServers = []*sshtest.Server{prodSrv, targetSrv}
	sandboxSSHMu.Unlock()
	for _, s := range old {
		_ = s.Close()
	}

	if err := writeSandboxKnownHosts(filepath.Join(sshDir, "known_hosts"), prodSrv.KnownHostsLine(), targetSrv.KnownHostsLine()); err != nil {
		return err
	}
	if err := writeSandboxManagedSSH(p.DataDir, keyPath, prodSrv.Port, targetSrv.Port); err != nil {
		return err
	}

	st.SSHProdPort = prodSrv.Port
	st.SSHTargetPort = targetSrv.Port
	return saveFixtureState(p, *st)
}

func ensureSandboxKeypair(privPath string) (gossh.PublicKey, error) {
	if raw, err := os.ReadFile(privPath); err == nil {
		if signer, sErr := gossh.ParsePrivateKey(raw); sErr == nil {
			return signer.PublicKey(), nil
		}
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	block, err := gossh.MarshalPrivateKey(priv, "berth-sandbox")
	if err != nil {
		return nil, err
	}
	if err := safety.WriteFileAtomic(privPath, pem.EncodeToMemory(block), 0o600); err != nil {
		return nil, err
	}
	sshPub, err := gossh.NewPublicKey(pub)
	if err != nil {
		return nil, err
	}
	_ = safety.WriteFileAtomic(privPath+".pub", gossh.MarshalAuthorizedKey(sshPub), 0o644)
	return sshPub, nil
}

func ensureHostKeySigner(path string) (gossh.Signer, error) {
	if raw, err := os.ReadFile(path); err == nil {
		if signer, sErr := gossh.ParsePrivateKey(raw); sErr == nil {
			return signer, nil
		}
	}
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	block, err := gossh.MarshalPrivateKey(priv, "berth-sandbox-host")
	if err != nil {
		return nil, err
	}
	if err := safety.WriteFileAtomic(path, pem.EncodeToMemory(block), 0o600); err != nil {
		return nil, err
	}
	return gossh.NewSignerFromKey(priv)
}

func seedSandboxRemoteRoot(rootDir, tag string) error {
	dirs := []string{
		filepath.Join(rootDir, "etc", "nginx"),
		filepath.Join(rootDir, "srv", "stacks", "web"),
		filepath.Join(rootDir, "var", "log"),
		filepath.Join(rootDir, "tmp"),
	}
	for _, d := range dirs {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return err
		}
	}
	composePath := filepath.Join(rootDir, "srv", "stacks", "web", "docker-compose.yml")
	if _, err := os.Stat(composePath); os.IsNotExist(err) {
		body := fmt.Sprintf("services:\n  web:\n    image: nginx:alpine\n    ports:\n      - \"8080:80\"\n    labels:\n      berth.sandbox: %s\n", tag)
		if err := os.WriteFile(composePath, []byte(body), 0o644); err != nil {
			return err
		}
	}
	envPath := filepath.Join(rootDir, "srv", "stacks", "web", ".env")
	if _, err := os.Stat(envPath); os.IsNotExist(err) {
		if err := os.WriteFile(envPath, []byte("APP_ENV="+tag+"\nPORT=8080\n"), 0o644); err != nil {
			return err
		}
	}
	nginxPath := filepath.Join(rootDir, "etc", "nginx", "nginx.conf")
	if _, err := os.Stat(nginxPath); os.IsNotExist(err) {
		if err := os.WriteFile(nginxPath, []byte("worker_processes auto;\n# sandbox "+tag+"\n"), 0o644); err != nil {
			return err
		}
	}
	return nil
}

func writeSandboxKnownHosts(khPath string, entries ...string) error {
	existing, _ := os.ReadFile(khPath)
	var kept []string
	for _, line := range strings.Split(strings.ReplaceAll(string(existing), "\r\n", "\n"), "\n") {
		tr := strings.TrimSpace(line)
		if tr == "" || strings.HasPrefix(tr, "[127.0.0.1]:") {
			continue
		}
		kept = append(kept, tr)
	}
	for _, e := range entries {
		if strings.TrimSpace(e) != "" {
			kept = append(kept, strings.TrimSpace(e))
		}
	}
	return safety.WriteFileAtomic(khPath, []byte(strings.Join(kept, "\n")+"\n"), 0o600)
}

func writeSandboxManagedSSH(dataDir, keyPath string, prodPort, targetPort int) error {
	tomlPath := filepath.Join(dataDir, "managed", "ssh.toml")
	var parsed sandboxSSHFile
	if raw, err := os.ReadFile(tomlPath); err == nil {
		dec := toml.NewDecoder(bytes.NewReader(raw))
		_ = dec.Decode(&parsed)
	}
	parsed.Schema = 1

	var others []sandboxSSHHostEntry
	for _, h := range parsed.Hosts {
		if h.ID == "sandbox-vps-prod" || h.ID == "sandbox-vps-target" {
			continue
		}
		others = append(others, h)
	}

	seeds := []sandboxSSHHostEntry{
		{
			ID:             "sandbox-vps-prod",
			Name:           "沙箱生产节点 (prod)",
			Host:           "127.0.0.1",
			Port:           prodPort,
			User:           "root",
			AuthMode:       "key",
			KeyPath:        keyPath,
			Group:          "沙箱节点",
			Starred:        true,
			EnvTag:         "prod",
			RequireConfirm: true,
			Provider:       "Berth Sandbox",
			Note:           "预置生产回环节点（强制确认拦截）",
		},
		{
			ID:             "sandbox-vps-target",
			Name:           "沙箱预发节点 (target)",
			Host:           "127.0.0.1",
			Port:           targetPort,
			User:           "root",
			AuthMode:       "key",
			KeyPath:        keyPath,
			Group:          "沙箱节点",
			Starred:        false,
			EnvTag:         "staging",
			RequireConfirm: false,
			Provider:       "Berth Sandbox",
			Note:           "预置迁移/联调目标节点",
		},
	}
	parsed.Hosts = append(seeds, others...)
	out, err := toml.Marshal(parsed)
	if err != nil {
		return err
	}
	return safety.WriteFileAtomic(tomlPath, out, 0o600)
}
