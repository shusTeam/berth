package sshbroker

import (
	"context"
	"fmt"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

type RemoteSiteItem struct {
	Domain       string `json:"domain"`
	Engine       string `json:"engine"` // caddy | nginx | 1panel | bt-panel | custom
	ConfigPath   string `json:"config_path"`
	Target       string `json:"target"` // reverse_proxy upstream or static webroot
	Kind         string `json:"kind"`   // proxy | static
	TLSEnabled   bool   `json:"tls_enabled"`
	CertPath     string `json:"cert_path,omitempty"`
	KeyPath      string `json:"key_path,omitempty"`
	CertDaysLeft *int   `json:"cert_days_left,omitempty"`
}

type RemoteSitesOverview struct {
	Gateways []string         `json:"gateways"` // caddy, nginx, 1panel, bt-panel
	Sites    []RemoteSiteItem `json:"sites"`
}

type ReverseProxySiteSpec struct {
	Domain           string `json:"domain"`
	Upstream         string `json:"upstream"`
	Engine           string `json:"engine,omitempty"` // auto | caddy | nginx | 1panel | bt-panel
	AutoInstallCaddy bool   `json:"auto_install_caddy,omitempty"`
	EnableWebSocket  bool   `json:"enable_websocket,omitempty"`
}

type RemoteCronItem struct {
	Index    int    `json:"index"`
	Schedule string `json:"schedule"`
	Command  string `json:"command"`
	Title    string `json:"title,omitempty"`
	Source   string `json:"source"` // crontab | bt-panel
	Enabled  bool   `json:"enabled"`
}

var safeDomainRe = regexp.MustCompile(`^[a-zA-Z0-9*][a-zA-Z0-9.*-]{0,251}$`)

func (m *Manager) ListRemoteSites(ctx context.Context, idOrName string) (RemoteSitesOverview, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return RemoteSitesOverview{}, err
	}
	assets, _ := m.GetHostAssets(h.ID)
	probe := m.CachedProbe(h.ID)
	base1Panel := "/opt/1panel"
	if probe.Panel != nil && probe.Panel.Kind == "1panel" && probe.Panel.BaseDir != "" {
		base1Panel = probe.Panel.BaseDir
	}

	var siteGlobs []string
	seen := map[string]bool{}
	for _, ad := range m.effectiveAdapters() {
		for _, g := range ad.SiteGlobs {
			g = strings.ReplaceAll(strings.TrimSpace(g), "{base_dir}", base1Panel)
			if g != "" && !seen[g] && !strings.ContainsAny(g, ";|&$`\"'\\\n\r") {
				seen[g] = true
				siteGlobs = append(siteGlobs, g)
			}
		}
	}
	for _, extra := range assets.ExtraSiteFiles {
		extra = strings.TrimSpace(extra)
		if extra != "" && !seen[extra] && !strings.ContainsAny(extra, ";|&$`\"'\\\n\r") {
			seen[extra] = true
			siteGlobs = append(siteGlobs, extra)
		}
	}

	script := fmt.Sprintf(`sh -c '
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/www/server/nginx/sbin:$PATH"
gws=""
command -v caddy >/dev/null 2>&1 && gws="$gws caddy"
command -v nginx >/dev/null 2>&1 && gws="$gws nginx"
[ -x /www/server/nginx/sbin/nginx ] && gws="$gws bt-panel"
[ -d %s/apps/openresty ] && gws="$gws 1panel"
printf "GWS\t%%s\n" "$gws"
for f in %s; do
  [ -f "$f" ] || continue
  case "$f" in
    *Caddyfile*|*.caddy)
      awk -v cf="$f" "
        /^[a-zA-Z0-9*.-]+[[:space:]]*\{/{
          dom=\$1; gsub(/https?:\/\//,\"\",dom); up=\"\"; root=\"\";
        }
        /reverse_proxy[[:space:]]+/{up=\$2}
        /root[[:space:]]+\*[[:space:]]+/{root=\$3}
        /^\}/{
          if(dom!=\"\" && dom!~/:80$/){
            printf \"SITE\tcaddy\t%%s\t%%s\t%%s\t%%s\t1\t\t\t\n\",dom,cf,up,root
          }
          dom=\"\"
        }
      " "$f" 2>/dev/null
      ;;
    *)
      eng="nginx"
      case "$f" in *1panel*) eng="1panel";; */www/server/panel/*) eng="bt-panel";; esac
      dom=$(awk "/^[[:space:]]*server_name[[:space:]]+/{gsub(/;/,\"\"); for(i=2;i<=NF;i++) if(\$i!=\"_\" && \$i!=\"localhost\"){print \$i; exit}}" "$f" 2>/dev/null)
      [ -z "$dom" ] && dom=$(basename "$f" .conf)
      up=$(awk "/^[[:space:]]*proxy_pass[[:space:]]+/{gsub(/;/,\"\",\$2); print \$2; exit}" "$f" 2>/dev/null)
      rt=$(awk "/^[[:space:]]*root[[:space:]]+/{gsub(/;/,\"\",\$2); print \$2; exit}" "$f" 2>/dev/null)
      cert=$(awk "/^[[:space:]]*ssl_certificate[[:space:]]+/{gsub(/;/,\"\",\$2); print \$2; exit}" "$f" 2>/dev/null)
      ckey=$(awk "/^[[:space:]]*ssl_certificate_key[[:space:]]+/{gsub(/;/,\"\",\$2); print \$2; exit}" "$f" 2>/dev/null)
      tls=0; days=""
      if [ -n "$cert" ]; then
        tls=1
        real_cert="$cert"
        if [ ! -f "$real_cert" ] && [ "$eng" = "1panel" ]; then
          cand=$(find %s -path "*$(basename "$cert")" 2>/dev/null | head -n1)
          [ -n "$cand" ] && real_cert="$cand"
        fi
        if [ -f "$real_cert" ] && command -v openssl >/dev/null 2>&1; then
          exp=$(openssl x509 -enddate -noout -in "$real_cert" 2>/dev/null | cut -d= -f2)
          if [ -n "$exp" ]; then
            exp_ts=$(date -d "$exp" +%%s 2>/dev/null || true)
            now_ts=$(date +%%s 2>/dev/null || echo 0)
            if [ -n "$exp_ts" ] && [ "$now_ts" -gt 0 ]; then
              days=$(( (exp_ts - now_ts) / 86400 ))
            fi
          fi
        fi
      fi
      printf "SITE\t%%s\t%%s\t%%s\t%%s\t%%s\t%%d\t%%s\t%%s\t%%s\n" "$eng" "$dom" "$f" "$up" "$rt" "$tls" "$cert" "$ckey" "$days"
      ;;
  esac
done
'`, shellQuotePOSIX(base1Panel), strings.Join(siteGlobs, " "), shellQuotePOSIX(base1Panel))

	cctx, cancel := context.WithTimeout(ctx, 14*time.Second)
	defer cancel()
	out, _, err := m.execWithAutoSudo(cctx, h, script)
	if err != nil {
		return RemoteSitesOverview{}, err
	}
	res := parseRemoteSitesOutput(string(out))
	for _, cs := range assets.CustomSites {
		kind := "static"
		target := cs.RootPath
		if cs.Upstream != "" {
			kind = "proxy"
			target = cs.Upstream
		}
		eng := cs.Engine
		if eng == "" {
			eng = "custom"
		}
		res.Sites = append(res.Sites, RemoteSiteItem{
			Domain:     cs.Domain,
			Engine:     eng,
			ConfigPath: cs.ConfigPath,
			Target:     target,
			Kind:       kind,
			TLSEnabled: cs.CertPath != "" || eng == "caddy",
			CertPath:   cs.CertPath,
			KeyPath:    cs.KeyPath,
		})
	}
	return res, nil
}

func parseRemoteSitesOutput(raw string) RemoteSitesOverview {
	out := RemoteSitesOverview{
		Gateways: []string{},
		Sites:    []RemoteSiteItem{},
	}
	seenGws := map[string]bool{}
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		parts := strings.Split(line, "\t")
		if len(parts) == 0 {
			continue
		}
		switch strings.TrimSpace(parts[0]) {
		case "GWS":
			if len(parts) >= 2 {
				for _, g := range strings.Fields(parts[1]) {
					if !seenGws[g] {
						seenGws[g] = true
						out.Gateways = append(out.Gateways, g)
					}
				}
			}
		case "SITE":
			if len(parts) < 7 {
				continue
			}
			eng := strings.TrimSpace(parts[1])
			dom := strings.TrimSpace(parts[2])
			cf := strings.TrimSpace(parts[3])
			up := strings.TrimSpace(parts[4])
			rt := strings.TrimSpace(parts[5])
			tls := strings.TrimSpace(parts[6]) == "1"
			var certP, keyP string
			var daysPtr *int
			if len(parts) >= 9 {
				certP = strings.TrimSpace(parts[7])
				keyP = strings.TrimSpace(parts[8])
			}
			if len(parts) >= 10 && strings.TrimSpace(parts[9]) != "" {
				if dv, dErr := strconv.Atoi(strings.TrimSpace(parts[9])); dErr == nil {
					daysPtr = &dv
				}
			}
			kind := "static"
			target := rt
			if up != "" {
				kind = "proxy"
				target = up
			}
			out.Sites = append(out.Sites, RemoteSiteItem{
				Domain:       dom,
				Engine:       eng,
				ConfigPath:   cf,
				Target:       target,
				Kind:         kind,
				TLSEnabled:   tls,
				CertPath:     certP,
				KeyPath:      keyP,
				CertDaysLeft: daysPtr,
			})
		}
	}
	sort.Slice(out.Sites, func(i, j int) bool {
		return strings.ToLower(out.Sites[i].Domain) < strings.ToLower(out.Sites[j].Domain)
	})
	return out
}

func (m *Manager) gatewayValidateAndReloadCmd(engine string) (string, string) {
	adapterID := engine
	if engine == "1panel" {
		adapterID = "1panel"
	} else if engine == "bt-panel" {
		adapterID = "bt-panel"
	}
	for _, ad := range m.effectiveAdapters() {
		if ad.ID == adapterID && ad.ValidateCmd != "" {
			return ad.ValidateCmd, ad.ReloadCmd
		}
	}
	if engine == "caddy" {
		return "caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile", "systemctl reload caddy || caddy reload --config /etc/caddy/Caddyfile"
	}
	return "nginx -t", "systemctl reload nginx || nginx -s reload"
}

func (m *Manager) SaveRemoteSiteConfig(ctx context.Context, idOrName, configPath, engine, content string, tok safety.ConfirmToken) (ExecResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "控制远程服务或容器")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return ExecResult{}, err
	}
	if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "保存并重载远程站点配置"); err != nil {
			retErr = err
			return ExecResult{}, err
		}
	}
	configPath = strings.TrimSpace(configPath)
	if configPath == "" || !strings.HasPrefix(configPath, "/") {
		retErr = safety.NewInvalidError("站点配置文件路径须为绝对路径")
		return ExecResult{}, retErr
	}
	approveTok := safety.ConfirmToken{Confirmed: true}
	if _, err := m.WriteRemoteFile(ctx, h.ID, configPath, []byte(content), true, approveTok); err != nil {
		retErr = err
		return ExecResult{}, err
	}

	valCmd, relCmd := m.gatewayValidateAndReloadCmd(engine)
	if h.User != "root" {
		valCmd = "sudo sh -c " + shellQuotePOSIX(valCmd)
		relCmd = "sudo sh -c " + shellQuotePOSIX(relCmd)
	}
	start := time.Now()
	vOut, vCode, vErr := m.execWithAutoSudo(ctx, h, valCmd+" 2>&1")
	if vErr != nil || vCode != 0 {
		bak := configPath + ".berth-bak"
		restore := fmt.Sprintf("[ -f %s ] && cp -p %s %s || true", shellQuotePOSIX(bak), shellQuotePOSIX(bak), shellQuotePOSIX(configPath))
		_, _, _ = m.execWithAutoSudo(ctx, h, restore)
		retErr = safety.NewInvalidError("网关配置语法校验未通过，已自动回滚至 .berth-bak：" + strings.TrimSpace(string(vOut)))
		return ExecResult{
			HostID:     h.ID,
			HostLabel:  h.Name,
			Command:    valCmd,
			ExitCode:   vCode,
			Output:     string(vOut),
			DurationMS: time.Since(start).Milliseconds(),
		}, retErr
	}
	rOut, rCode, rErr := m.execWithAutoSudo(ctx, h, relCmd+" 2>&1")
	if rErr != nil {
		retErr = rErr
		return ExecResult{}, rErr
	}
	return ExecResult{
		HostID:     h.ID,
		HostLabel:  h.Name,
		Command:    relCmd,
		ExitCode:   rCode,
		Output:     strings.TrimSpace(string(vOut) + "\n" + string(rOut)),
		DurationMS: time.Since(start).Milliseconds(),
	}, nil
}

func (m *Manager) CreateReverseProxySite(ctx context.Context, idOrName string, spec ReverseProxySiteSpec, tok safety.ConfirmToken) (ExecResult, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return ExecResult{}, err
	}
	if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "新建远程域名反代与自动 HTTPS 站点"); err != nil {
			return ExecResult{}, err
		}
	}
	domain := strings.ToLower(strings.TrimSpace(spec.Domain))
	if !safeDomainRe.MatchString(domain) {
		return ExecResult{}, safety.NewInvalidError("请输入合法域名（如 api.example.com）")
	}
	upstream := strings.TrimSpace(spec.Upstream)
	if upstream == "" || strings.ContainsAny(upstream, " \t\r\n;\"'`$") {
		return ExecResult{}, safety.NewInvalidError("请输入合法本机或内网上游地址（如 127.0.0.1:3000）")
	}
	if _, pErr := strconv.Atoi(upstream); pErr == nil {
		upstream = "127.0.0.1:" + upstream
	}

	overview, _ := m.ListRemoteSites(ctx, h.ID)
	gwSet := map[string]bool{}
	for _, g := range overview.Gateways {
		gwSet[g] = true
	}

	engine := strings.TrimSpace(spec.Engine)
	if engine == "" || engine == "auto" {
		switch {
		case gwSet["caddy"]:
			engine = "caddy"
		case gwSet["1panel"]:
			engine = "1panel"
		case gwSet["bt-panel"]:
			engine = "bt-panel"
		case gwSet["nginx"]:
			engine = "nginx"
		default:
			engine = "caddy"
		}
	}

	if engine == "caddy" && !gwSet["caddy"] {
		if !spec.AutoInstallCaddy {
			return ExecResult{}, safety.NewInvalidError("当前主机尚未安装网关，请勾选「自动安装 Caddy 并启用自动 HTTPS」")
		}
		installScript := `sh -c '
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
if ! command -v caddy >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y caddy
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y caddy
  elif command -v apk >/dev/null 2>&1; then
    sudo apk add --no-cache caddy
  else
    exit 2
  fi
fi
sudo mkdir -p /etc/caddy/conf.d
if [ ! -f /etc/caddy/Caddyfile ] || ! grep -q "conf.d/\*.caddy" /etc/caddy/Caddyfile 2>/dev/null; then
  printf "\nimport /etc/caddy/conf.d/*.caddy\n" | sudo tee -a /etc/caddy/Caddyfile >/dev/null
fi
sudo systemctl enable --now caddy 2>/dev/null || true
'`
		if out, code, iErr := m.execWithAutoSudo(ctx, h, installScript); iErr != nil || code != 0 {
			return ExecResult{}, fmt.Errorf("自动安装 Caddy 失败: %s", strings.TrimSpace(string(out)))
		}
	}

	approveTok := safety.ConfirmToken{Confirmed: true}
	if engine == "caddy" {
		prepCmd := `sudo mkdir -p /etc/caddy/conf.d && (grep -q "conf.d/\*.caddy" /etc/caddy/Caddyfile 2>/dev/null || printf "\nimport /etc/caddy/conf.d/*.caddy\n" | sudo tee -a /etc/caddy/Caddyfile >/dev/null)`
		_, _, _ = m.execWithAutoSudo(ctx, h, prepCmd)
		cfgPath := path.Join("/etc/caddy/conf.d", domain+".caddy")
		block := fmt.Sprintf("%s {\n\tencode zstd gzip\n\treverse_proxy %s\n}\n", domain, upstream)
		return m.SaveRemoteSiteConfig(ctx, h.ID, cfgPath, "caddy", block, approveTok)
	}

	upURL := upstream
	if !strings.HasPrefix(upURL, "http://") && !strings.HasPrefix(upURL, "https://") {
		upURL = "http://" + upURL
	}
	wsHeaders := ""
	if spec.EnableWebSocket {
		wsHeaders = "\n        proxy_http_version 1.1;\n        proxy_set_header Upgrade $http_upgrade;\n        proxy_set_header Connection \"upgrade\";"
	}
	nginxBlock := fmt.Sprintf(`server {
    listen 80;
    server_name %s;
    client_max_body_size 64m;

    location / {
        proxy_pass %s;%s
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
`, domain, upURL, wsHeaders)

	cfgDir := "/etc/nginx/conf.d"
	if engine == "bt-panel" {
		cfgDir = "/www/server/panel/vhost/nginx"
	} else if engine == "1panel" {
		probe := m.CachedProbe(h.ID)
		bdir := "/opt/1panel"
		if probe.Panel != nil && probe.Panel.BaseDir != "" {
			bdir = probe.Panel.BaseDir
		}
		out, _, _ := m.execViaPool(ctx, h, fmt.Sprintf("ls -d %s/apps/openresty/*/conf/conf.d 2>/dev/null | head -n1", shellQuotePOSIX(bdir)))
		if d := strings.TrimSpace(string(out)); d != "" {
			cfgDir = d
		}
	}
	return m.SaveRemoteSiteConfig(ctx, h.ID, path.Join(cfgDir, domain+".conf"), engine, nginxBlock, approveTok)
}

const listCronScript = `sh -c '
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
printf "__BERTH_BT_MAP__\n"
if [ -f /www/server/panel/data/default.db ]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 -separator "	" /www/server/panel/data/default.db "SELECT echo, name FROM crontab;" 2>/dev/null
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c "import sqlite3; c=sqlite3.connect(\"/www/server/panel/data/default.db\"); print(\"\n\".join(f\"{r[0]}\t{r[1]}\" for r in c.execute(\"SELECT echo, name FROM crontab\")))" 2>/dev/null
  fi
fi
printf "__BERTH_CRON__\n"
crontab -l 2>/dev/null || true
'`

func (m *Manager) ListRemoteCronJobs(ctx context.Context, idOrName string) ([]RemoteCronItem, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return nil, err
	}
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, _, err := m.execWithAutoSudo(cctx, h, listCronScript)
	if err != nil {
		return nil, err
	}
	return parseRemoteCronOutput(string(out)), nil
}

func parseRemoteCronOutput(raw string) []RemoteCronItem {
	btMap := map[string]string{}
	section := ""
	var items []RemoteCronItem
	lineIdx := 0
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "__BERTH_BT_MAP__" {
			section = "bt"
			continue
		}
		if trimmed == "__BERTH_CRON__" {
			section = "cron"
			continue
		}
		if section == "bt" && trimmed != "" {
			k, v, ok := strings.Cut(trimmed, "\t")
			if ok && strings.TrimSpace(k) != "" {
				btMap[strings.TrimSpace(k)] = strings.TrimSpace(v)
			}
			continue
		}
		if section != "cron" || trimmed == "" {
			continue
		}
		lineIdx++
		enabled := true
		body := trimmed
		if after, ok := strings.CutPrefix(trimmed, "# __BERTH_PAUSED__ "); ok {
			enabled = false
			body = strings.TrimSpace(after)
		} else if strings.HasPrefix(trimmed, "#") {
			continue
		}
		fields := strings.Fields(body)
		var sched, cmd string
		if strings.HasPrefix(fields[0], "@") && len(fields) >= 2 {
			sched = fields[0]
			cmd = strings.TrimSpace(strings.TrimPrefix(body, sched))
		} else if len(fields) >= 6 {
			sched = strings.Join(fields[:5], " ")
			rest := body
			for i := 0; i < 5; i++ {
				rest = strings.TrimSpace(strings.TrimPrefix(rest, fields[i]))
			}
			cmd = rest
		} else {
			continue
		}
		source := "crontab"
		title := ""
		if idx := strings.Index(cmd, "/www/server/cron/"); idx >= 0 {
			source = "bt-panel"
			sub := cmd[idx+len("/www/server/cron/"):]
			hash := strings.Fields(sub)[0]
			if btName, ok := btMap[hash]; ok {
				title = btName
			} else {
				title = "宝塔计划任务 " + hash
			}
		}
		items = append(items, RemoteCronItem{
			Index:    lineIdx,
			Schedule: sched,
			Command:  cmd,
			Title:    title,
			Source:   source,
			Enabled:  enabled,
		})
	}
	if items == nil {
		items = []RemoteCronItem{}
	}
	return items
}

func (m *Manager) MutateRemoteCronJob(ctx context.Context, idOrName, op string, index int, schedule, command string, tok safety.ConfirmToken) ([]RemoteCronItem, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return nil, err
	}
	if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "修改远程主机计划任务"); err != nil {
			return nil, err
		}
	}
	out, _, err := m.execViaPool(ctx, h, "crontab -l 2>/dev/null || true")
	if err != nil {
		return nil, err
	}
	rawLines := strings.Split(strings.ReplaceAll(string(out), "\r\n", "\n"), "\n")
	for len(rawLines) > 0 && rawLines[len(rawLines)-1] == "" {
		rawLines = rawLines[:len(rawLines)-1]
	}

	buildLine := func(sc, cm string, en bool) (string, error) {
		sc = strings.TrimSpace(sc)
		cm = strings.TrimSpace(cm)
		if sc == "" || cm == "" || strings.ContainsAny(sc+cm, "\r\n") {
			return "", safety.NewInvalidError("Cron 表达式与执行命令不能为空且须在单行内")
		}
		if !strings.HasPrefix(sc, "@") && len(strings.Fields(sc)) != 5 {
			return "", safety.NewInvalidError("Cron 时间表达式须包含 5 个字段（分 时 日 月 周）或 @daily 等宏")
		}
		l := sc + " " + cm
		if !en {
			l = "# __BERTH_PAUSED__ " + l
		}
		return l, nil
	}

	nonEmptyIdx := 0
	var nextLines []string
	matched := false
	switch op {
	case "add":
		nl, bErr := buildLine(schedule, command, true)
		if bErr != nil {
			return nil, bErr
		}
		nextLines = append(rawLines, nl)
		matched = true
	case "update", "toggle", "delete":
		for _, rl := range rawLines {
			tr := strings.TrimSpace(rl)
			if tr == "" {
				nextLines = append(nextLines, rl)
				continue
			}
			nonEmptyIdx++
			if nonEmptyIdx != index {
				nextLines = append(nextLines, rl)
				continue
			}
			matched = true
			if op == "delete" {
				continue
			}
			if op == "toggle" {
				if after, ok := strings.CutPrefix(tr, "# __BERTH_PAUSED__ "); ok {
					nextLines = append(nextLines, strings.TrimSpace(after))
				} else {
					nextLines = append(nextLines, "# __BERTH_PAUSED__ "+tr)
				}
				continue
			}
			nl, bErr := buildLine(schedule, command, true)
			if bErr != nil {
				return nil, bErr
			}
			nextLines = append(nextLines, nl)
		}
	default:
		return nil, safety.NewInvalidError("不支持的计划任务操作: " + op)
	}
	if !matched {
		return nil, safety.NewInvalidError("未找到指定计划任务条目")
	}

	newBody := strings.Join(nextLines, "\n") + "\n"
	applyCmd := "crontab -l > ~/.berth-cron.bak 2>/dev/null || true; crontab -"
	if wOut, code, wErr := m.execViaPoolWithStdin(ctx, h, applyCmd, newBody); wErr != nil || code != 0 {
		return nil, fmt.Errorf("写入远端 crontab 失败: %s", strings.TrimSpace(string(wOut)))
	}
	return m.ListRemoteCronJobs(ctx, h.ID)
}
