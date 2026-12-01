package cli

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

// 回归：CLI 输出契约本来就是单份 JSON Envelope；--json 作为全局习惯性开关应在所有子命令一致接受。
func TestJSONFlagAcceptedConsistently(t *testing.T) {
	cases := []struct {
		name   string
		sub    string
		args   []string
		method string
	}{
		{"docker control", "docker", []string{"stop", "--id", "preview", "--confirmed", "--json"}, "docker.control"},
		{"up", "up", []string{"plain-app", "--confirmed", "--json"}, "service.start"},
		{"gate check", "gate", []string{"check", "C:/proj", "--json"}, "gate.check"},
		{"project list", "project", []string{"list", "--json"}, "projects.fleet"},
		{"placement audit", "placement", []string{"audit", "--json"}, "placement.audit"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			method, _, err := buildRPCRequest(tc.sub, tc.args)
			if err != nil {
				t.Fatalf("buildRPCRequest(%s %v) rejected --json: %v", tc.sub, tc.args, err)
			}
			if method != tc.method {
				t.Fatalf("method = %s, want %s", method, tc.method)
			}
		})
	}
}

// ssh exec 中第一个 -- 之后是远程命令本体，全局 --json 兼容剥离不能吃掉远程命令参数。
func TestJSONFlagAfterDashDashIsRemoteCommandPayload(t *testing.T) {
	method, params, err := buildRPCRequest("ssh", []string{"exec", "host1", "--", "echo", "--json"})
	if err != nil {
		t.Fatalf("ssh exec parse: %v", err)
	}
	if method != "ssh.exec" {
		t.Fatalf("method = %s", method)
	}
	p := params.(map[string]any)
	if p["command"] != "echo --json" {
		t.Fatalf("remote command corrupted: %#v", p["command"])
	}
}

func TestSkillJSONSelectsEnvelopeWithoutBreakingPlainGuide(t *testing.T) {
	t.Setenv("BERTH_DATA_DIR", t.TempDir())
	var plain, wrapped bytes.Buffer
	if code := RunWithIO([]string{"skill"}, &plain, &bytes.Buffer{}); code != 0 {
		t.Fatalf("plain skill exit = %d", code)
	}
	if !strings.Contains(plain.String(), "[berth:skill] end of guide") || strings.HasPrefix(strings.TrimSpace(plain.String()), "{") {
		t.Fatalf("plain skill should remain readable guide text")
	}
	if code := RunWithIO([]string{"skill", "--json"}, &wrapped, &bytes.Buffer{}); code != 0 {
		t.Fatalf("skill --json exit = %d", code)
	}
	var env Envelope
	if err := json.Unmarshal(wrapped.Bytes(), &env); err != nil || !env.OK {
		t.Fatalf("skill --json did not return JSON envelope: %v ok=%v", err, env.OK)
	}
}

func TestSSHCLISubcommandRoutingAndWindowsDriveSafeCopy(t *testing.T) {
	cases := []struct {
		name   string
		args   []string
		method string
		check  func(t *testing.T, params map[string]any)
	}{
		{
			name:   "inspect with probe",
			args:   []string{"inspect", "prod-web", "--probe"},
			method: "ssh.inspect",
			check: func(t *testing.T, p map[string]any) {
				if p["id"] != "prod-web" || p["probe"] != true {
					t.Fatalf("unexpected inspect params: %#v", p)
				}
			},
		},
		{
			name:   "exec request approval on prod",
			args:   []string{"exec", "prod-web", "--request-approval", "--reason", "check nginx", "--", "nginx", "-t"},
			method: "ssh.exec",
			check: func(t *testing.T, p map[string]any) {
				if p["host"] != "prod-web" || p["request_approval"] != true || p["reason"] != "check nginx" || p["command"] != "nginx -t" {
					t.Fatalf("unexpected exec params: %#v", p)
				}
			},
		},
		{
			name:   "recipe rollback with params",
			args:   []string{"recipe", "rollback", "prod-web", "reload-nginx", "--param", "site=main", "--confirmed"},
			method: "ssh.recipe.rollback",
			check: func(t *testing.T, p map[string]any) {
				paramsMap, _ := p["params"].(map[string]string)
				if p["host_id"] != "prod-web" || p["recipe_id"] != "reload-nginx" || paramsMap["site"] != "main" {
					t.Fatalf("unexpected recipe rollback params: %#v", p)
				}
			},
		},
		{
			name:   "cp upload from Windows drive path",
			args:   []string{"cp", `C:\build\dist.tar.gz`, "prod-web:/opt/releases/dist.tar.gz", "--confirmed"},
			method: "ssh.sftp.upload",
			check: func(t *testing.T, p map[string]any) {
				if p["id"] != "prod-web" || p["local_path"] != `C:\build\dist.tar.gz` || p["remote_path"] != "/opt/releases/dist.tar.gz" {
					t.Fatalf("Windows drive letter misparsed in ssh cp upload: %#v", p)
				}
			},
		},
		{
			name:   "cp download to Windows drive path",
			args:   []string{"cp", "prod-web:/var/log/app.log", `D:/logs/app.log`, "--confirmed"},
			method: "ssh.sftp.download",
			check: func(t *testing.T, p map[string]any) {
				if p["id"] != "prod-web" || p["remote_path"] != "/var/log/app.log" || p["local_path"] != `D:/logs/app.log` {
					t.Fatalf("Windows drive letter misparsed in ssh cp download: %#v", p)
				}
			},
		},
		{
			name:   "session grant host scope",
			args:   []string{"session", "grant", "--host", "prod-web", "--minutes", "45", "--confirmed"},
			method: "ssh.session.grant",
			check: func(t *testing.T, p map[string]any) {
				if p["scope"] != "host:prod-web" || p["minutes"] != 45 {
					t.Fatalf("unexpected session grant params: %#v", p)
				}
			},
		},
		{
			name:   "exec stateful shell",
			args:   []string{"exec", "dev-box", "--stateful", "--", "cd /var/log && pwd"},
			method: "ssh.exec",
			check: func(t *testing.T, p map[string]any) {
				if p["host"] != "dev-box" || p["stateful"] != true || p["command"] != "cd /var/log && pwd" {
					t.Fatalf("unexpected stateful exec params: %#v", p)
				}
			},
		},
		{
			name:   "harden apply with high port",
			args:   []string{"harden", "prod-web", "--port", "51822", "--confirmed"},
			method: "ssh.harden.apply",
			check: func(t *testing.T, p map[string]any) {
				if p["host_id"] != "prod-web" || p["new_port"] != 51822 || p["disable_password"] != true {
					t.Fatalf("unexpected harden apply params: %#v", p)
				}
			},
		},
		{
			name:   "tunnel start loopback",
			args:   []string{"tunnel", "start", "prod-web", "--remote-port", "5432", "--local-port", "15432", "--confirmed"},
			method: "ssh.tunnel.start",
			check: func(t *testing.T, p map[string]any) {
				if p["host_id"] != "prod-web" || p["remote_port"] != 5432 || p["local_port"] != 15432 {
					t.Fatalf("unexpected tunnel start params: %#v", p)
				}
			},
		},
		{
			name:   "sftp mkdir and chmod",
			args:   []string{"chmod", "dev-box", "0755", "/opt/app/run.sh", "--confirmed"},
			method: "ssh.sftp.chmod",
			check: func(t *testing.T, p map[string]any) {
				if p["id"] != "dev-box" || p["mode"] != "0755" || p["path"] != "/opt/app/run.sh" {
					t.Fatalf("unexpected chmod params: %#v", p)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			method, rawParams, err := buildRPCRequest("ssh", tc.args)
			if err != nil {
				t.Fatalf("buildRPCRequest(ssh %v) error: %v", tc.args, err)
			}
			if method != tc.method {
				t.Fatalf("method = %q, want %q", method, tc.method)
			}
			p, ok := rawParams.(map[string]any)
			if !ok {
				t.Fatalf("expected map[string]any params, got %T", rawParams)
			}
			tc.check(t, p)
		})
	}
}
