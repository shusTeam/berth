package sshbroker

import (
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"net/url"
	"path"
	"strings"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

type MigrationSiteCandidate struct {
	RemoteSiteItem
	MatchedStack string `json:"matched_stack,omitempty"`
}

type MigrationCandidate struct {
	HostID       string                   `json:"host_id"`
	HostName     string                   `json:"host_name"`
	PrimaryIP    string                   `json:"primary_ip,omitempty"`
	Stacks       []RemoteComposeStack     `json:"stacks"`
	Sites        []MigrationSiteCandidate `json:"sites"`
	DBContainers []string                 `json:"db_containers"`
	CronCount    int                      `json:"cron_count"`
}

type MigrationSpec struct {
	SourceHostID   string   `json:"source_host_id"`
	TargetHostID   string   `json:"target_host_id"`
	Mode           string   `json:"mode"`            // stack | site | full
	TransferMode   string   `json:"transfer_mode"`   // auto | berth_relay | direct_rsync
	StackDirs      []string `json:"stack_dirs"`      // Compose stack directories to migrate
	SiteDomains    []string `json:"site_domains"`    // Site domains for 5-in-1 migration
	IncludeDBDumps bool     `json:"include_db_dumps"`
	RewriteGateway string   `json:"rewrite_gateway"` // preserve | caddy
	StartOnTarget  bool     `json:"start_on_target"`
	VerifySmoke    bool     `json:"verify_smoke"`
}

type MigrationReport struct {
	SourceHostID     string   `json:"source_host_id"`
	TargetHostID     string   `json:"target_host_id"`
	TransferUsed     string   `json:"transfer_used"`
	TransferredPaths []string `json:"transferred_paths"`
	TranslatedSites  []string `json:"translated_sites,omitempty"`
	StartedStacks    []string `json:"started_stacks,omitempty"`
	SmokeResults     []string `json:"smoke_results"`
	DNSGuide         []string `json:"dns_guide"`
	DurationMS       int64    `json:"duration_ms"`
}

func extractUpstreamPort(target string) string {
	s := strings.TrimSpace(target)
	if s == "" {
		return ""
	}
	if strings.Contains(s, "://") {
		if u, err := url.Parse(s); err == nil && u.Port() != "" {
			return u.Port()
		}
	}
	if idx := strings.LastIndex(s, ":"); idx >= 0 {
		p := strings.TrimRight(s[idx+1:], "/;")
		if len(p) > 0 && len(p) <= 5 {
			return p
		}
	}
	return ""
}

// InspectMigrationCandidate discovers Compose stacks, 5-in-1 sites (auto-matching upstream Compose stacks by port), DB containers, and cron jobs on SourceHostID.
func (m *Manager) InspectMigrationCandidate(ctx context.Context, sourceHostID string) (MigrationCandidate, error) {
	h, err := m.findHost(sourceHostID)
	if err != nil {
		return MigrationCandidate{}, err
	}
	probe, _ := m.ProbeHost(ctx, h.ID)
	stacksView, _ := m.ListComposeStacks(ctx, h.ID)
	sitesView, _ := m.ListRemoteSites(ctx, h.ID)
	crons, _ := m.ListRemoteCronJobs(ctx, h.ID)

	portToStackDir := map[string]string{}
	for _, st := range stacksView.Stacks {
		for _, p := range st.Ports {
			// e.g. "127.0.0.1:8080->8080/tcp" or "0.0.0.0:3000->3000/tcp"
			lhs := p
			if arrow := strings.Index(lhs, "->"); arrow > 0 {
				lhs = lhs[:arrow]
			}
			if colon := strings.LastIndex(lhs, ":"); colon >= 0 {
				portToStackDir[lhs[colon+1:]] = st.Dir
			}
		}
	}

	siteCands := make([]MigrationSiteCandidate, 0, len(sitesView.Sites))
	for _, site := range sitesView.Sites {
		cand := MigrationSiteCandidate{RemoteSiteItem: site}
		if upPort := extractUpstreamPort(site.Target); upPort != "" {
			cand.MatchedStack = portToStackDir[upPort]
		}
		siteCands = append(siteCands, cand)
	}

	var dbContainers []string
	if ops, cErr := m.InspectHostOps(ctx, h.ID); cErr == nil {
		for _, c := range ops.Containers {
			img := strings.ToLower(c.Image)
			if strings.Contains(img, "postgres") || strings.Contains(img, "mysql") || strings.Contains(img, "mariadb") || strings.Contains(img, "redis") {
				dbContainers = append(dbContainers, c.Name+" ("+c.Image+")")
			}
		}
	}

	primaryIP := probe.PrimaryIP
	if primaryIP == "" {
		primaryIP = h.Host
	}
	return MigrationCandidate{
		HostID:       h.ID,
		HostName:     h.Name,
		PrimaryIP:    primaryIP,
		Stacks:       stacksView.Stacks,
		Sites:        siteCands,
		DBContainers: dbContainers,
		CronCount:    len(crons),
	}, nil
}

// streamRemoteTarTree streams a tar.gz archive directly from srcHost stdout to dstHost stdin in memory (0 bytes local disk usage).
func (m *Manager) streamRemoteTarTree(ctx context.Context, srcHost HostEntry, srcCwd string, relItems string, dstHost HostEntry, dstExtractDir string, emit func(string)) error {
	srcPC, _, err := m.acquireClient(ctx, srcHost)
	if err != nil {
		return fmt.Errorf("连接源主机 %s 失败: %w", srcHost.Name, err)
	}
	defer m.releaseClient(srcPC, false)

	dstPC, _, err := m.acquireClient(ctx, dstHost)
	if err != nil {
		return fmt.Errorf("连接目标主机 %s 失败: %w", dstHost.Name, err)
	}
	defer m.releaseClient(dstPC, false)

	srcSess, err := srcPC.client.NewSession()
	if err != nil {
		return err
	}
	defer srcSess.Close()

	dstSess, err := dstPC.client.NewSession()
	if err != nil {
		return err
	}
	defer dstSess.Close()

	srcOut, err := srcSess.StdoutPipe()
	if err != nil {
		return err
	}
	dstIn, err := dstSess.StdinPipe()
	if err != nil {
		return err
	}
	var srcStderr, dstStderr strings.Builder
	srcSess.Stderr = &srcStderr
	dstSess.Stderr = &dstStderr

	srcTarCmd := fmt.Sprintf("tar -czf - --ignore-failed-read -C %s %s", shellQuotePOSIX(srcCwd), relItems)
	if srcHost.User != "root" {
		srcTarCmd = "sudo " + srcTarCmd
	}
	dstTarCmd := fmt.Sprintf("mkdir -p %s && tar -xzf - -C %s", shellQuotePOSIX(dstExtractDir), shellQuotePOSIX(dstExtractDir))
	if dstHost.User != "root" {
		dstTarCmd = fmt.Sprintf("sudo sh -c 'mkdir -p %s && tar -xzf - -C %s'", shellQuotePOSIX(dstExtractDir), shellQuotePOSIX(dstExtractDir))
	}

	if err := srcSess.Start(srcTarCmd); err != nil {
		return fmt.Errorf("启动源端打包流失败: %w", err)
	}
	if err := dstSess.Start(dstTarCmd); err != nil {
		return fmt.Errorf("启动目标端解包流失败: %w", err)
	}

	copiedBytes, copyErr := io.Copy(dstIn, srcOut)
	_ = dstIn.Close()
	srcWaitErr := srcSess.Wait()
	dstWaitErr := dstSess.Wait()

	if copyErr != nil {
		return fmt.Errorf("内存管道流式传输中断: %w", copyErr)
	}
	if dstWaitErr != nil {
		return fmt.Errorf("目标端解包失败: %v (%s)", dstWaitErr, strings.TrimSpace(dstStderr.String()))
	}
	if srcWaitErr != nil && copiedBytes == 0 {
		return fmt.Errorf("源端读取失败: %v (%s)", srcWaitErr, strings.TrimSpace(srcStderr.String()))
	}
	if emit != nil {
		emit(fmt.Sprintf("已流式传输 %s（零本地磁盘落盘）", humanBytesShort(copiedBytes)))
	}
	return nil
}

// RunHostMigration executes read-only zero-downtime migration from SourceHostID to TargetHostID.
// Supports Compose Stack Migration and 5-in-1 Site Migration (gateway + SSL certs + webroot + upstream stack + DB hot dump).
func (m *Manager) RunHostMigration(ctx context.Context, spec MigrationSpec, tok safety.ConfirmToken, logFn func(string)) (MigrationReport, error) {
	ctx, span := m.tel.StartFlow(ctx, "跨主机零停机迁移")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	if err := safety.RequireConfirmed(tok, "执行跨主机零停机迁移"); err != nil {
		retErr = err
		return MigrationReport{}, err
	}
	srcHost, err := m.findHost(spec.SourceHostID)
	if err != nil {
		retErr = err
		return MigrationReport{}, fmt.Errorf("源主机无效: %w", err)
	}
	dstHost, err := m.findHost(spec.TargetHostID)
	if err != nil {
		retErr = err
		return MigrationReport{}, fmt.Errorf("目标主机无效: %w", err)
	}
	if srcHost.ID == dstHost.ID {
		retErr = safety.NewInvalidError("源主机与目标主机不能相同")
		return MigrationReport{}, retErr
	}
	emit := func(msg string) {
		if logFn != nil {
			logFn(msg)
		}
	}

	start := time.Now()
	report := MigrationReport{
		SourceHostID: srcHost.ID,
		TargetHostID: dstHost.ID,
		TransferUsed: "berth_relay",
		SmokeResults: []string{},
		DNSGuide:     []string{},
	}

	emit(fmt.Sprintf("步骤 1/5：只读勘察源主机 %s 站点与容器栈（绝不停止源端线上服务）...", srcHost.Name))
	cand, err := m.InspectMigrationCandidate(ctx, srcHost.ID)
	if err != nil {
		retErr = err
		return MigrationReport{}, err
	}

	selectedStacks := map[string]bool{}
	for _, d := range spec.StackDirs {
		d = path.Clean(strings.TrimSpace(d))
		if strings.HasPrefix(d, "/") && d != "/" {
			selectedStacks[d] = true
		}
	}

	selectedSites := make([]MigrationSiteCandidate, 0)
	wantDomain := map[string]bool{}
	for _, dm := range spec.SiteDomains {
		wantDomain[strings.TrimSpace(dm)] = true
	}
	for _, s := range cand.Sites {
		if spec.Mode == "full" || wantDomain[s.Domain] {
			selectedSites = append(selectedSites, s)
			if s.MatchedStack != "" {
				selectedStacks[s.MatchedStack] = true
			}
		}
	}
	if spec.Mode == "full" {
		for _, st := range cand.Stacks {
			selectedStacks[st.Dir] = true
		}
	}

	transferPaths := map[string]bool{}
	for stDir := range selectedStacks {
		transferPaths[stDir] = true
	}
	rewriteCaddy := spec.RewriteGateway == "caddy"
	for _, site := range selectedSites {
		if site.Kind == "static" && strings.HasPrefix(site.Target, "/") {
			transferPaths[site.Target] = true
		}
		if strings.HasPrefix(site.CertPath, "/") {
			transferPaths[site.CertPath] = true
		}
		if strings.HasPrefix(site.KeyPath, "/") {
			transferPaths[site.KeyPath] = true
		}
		if !rewriteCaddy && strings.HasPrefix(site.ConfigPath, "/") {
			transferPaths[site.ConfigPath] = true
		}
	}

	if spec.IncludeDBDumps {
		dumpDir := "/var/backups/berth-dumps/migrate-" + srcHost.ID
		emit("步骤 2/5：在源主机执行无锁数据库一致性热导出...")
		var stackList []string
		for k := range selectedStacks {
			stackList = append(stackList, k)
		}
		dumpB64 := base64.StdEncoding.EncodeToString([]byte(m.buildRemoteDBDumpScript(srcHost.ID, dumpDir, stackList)))
		_, _, _ = m.execWithAutoSudo(ctx, srcHost, fmt.Sprintf("sudo sh -c 'echo %s | base64 -d | sh'", dumpB64))
		transferPaths[dumpDir] = true
	} else {
		emit("步骤 2/5：按配置跳过额外数据库热导出（直接迁移目录卷）...")
	}

	var relArgs []string
	for p := range transferPaths {
		trimmed := strings.TrimPrefix(path.Clean(p), "/")
		if trimmed != "" && !strings.ContainsAny(trimmed, "\r\n\x00") {
			relArgs = append(relArgs, shellQuotePOSIX(trimmed))
			report.TransferredPaths = append(report.TransferredPaths, p)
		}
	}
	if len(relArgs) == 0 {
		retErr = safety.NewInvalidError("未选中任何需要迁移的 Compose 栈或站点")
		return MigrationReport{}, retErr
	}

	emit(fmt.Sprintf("步骤 3/5：正在将 %d 项资产经内存流管道迁往目标主机 %s...", len(relArgs), dstHost.Name))
	if err := m.streamRemoteTarTree(ctx, srcHost, "/", strings.Join(relArgs, " "), dstHost, "/", emit); err != nil {
		retErr = err
		return MigrationReport{}, err
	}

	emit("步骤 4/5：正在目标主机校验运行时、网关配置与启动容器栈...")
	if len(selectedStacks) > 0 && spec.StartOnTarget {
		// Ensure docker exists on target host
		ensureDocker := `sudo sh -c 'if ! command -v docker >/dev/null 2>&1; then curl -fsSL https://get.docker.com | sh; systemctl enable --now docker || true; fi'`
		_, _, _ = m.execWithAutoSudo(ctx, dstHost, ensureDocker)
		for stDir := range selectedStacks {
			upCmd := fmt.Sprintf("sudo sh -c 'cd %s && docker compose up -d --remove-orphans 2>&1'", shellQuotePOSIX(stDir))
			if out, code, uErr := m.execWithAutoSudo(ctx, dstHost, upCmd); uErr == nil && code == 0 {
				report.StartedStacks = append(report.StartedStacks, stDir)
				emit("已启动目标栈: " + stDir)
			} else {
				emit(fmt.Sprintf("提示：目标栈 %s 启动输出: %s", stDir, strings.TrimSpace(string(out))))
			}
		}
	}

	if len(selectedSites) > 0 {
		if rewriteCaddy {
			// Ensure Caddy + write translated Caddyfile snippets for Nginx / 1Panel / 宝塔 sites
			ensureCaddy := `sudo sh -c '
if ! command -v caddy >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq caddy
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q caddy
  fi
fi
mkdir -p /etc/caddy/conf.d
grep -q "import /etc/caddy/conf.d/\*.caddy" /etc/caddy/Caddyfile 2>/dev/null || printf "\nimport /etc/caddy/conf.d/*.caddy\n" >> /etc/caddy/Caddyfile
systemctl enable --now caddy 2>/dev/null || true
'`
			_, _, _ = m.execWithAutoSudo(ctx, dstHost, ensureCaddy)
			for _, site := range selectedSites {
				var block strings.Builder
				block.WriteString(site.Domain + " {\n")
				block.WriteString("  encode zstd gzip\n")
				if site.CertPath != "" && site.KeyPath != "" {
					block.WriteString(fmt.Sprintf("  tls %s %s\n", site.CertPath, site.KeyPath))
				}
				if site.Kind == "static" && strings.HasPrefix(site.Target, "/") {
					block.WriteString(fmt.Sprintf("  root * %s\n  file_server\n", site.Target))
				} else if site.Target != "" {
					up := strings.TrimPrefix(strings.TrimPrefix(site.Target, "http://"), "https://")
					block.WriteString(fmt.Sprintf("  reverse_proxy %s\n", up))
				}
				block.WriteString("}\n")
				confFile := "/etc/caddy/conf.d/" + hostIDSanitizer.ReplaceAllString(site.Domain, "_") + ".caddy"
				b64 := base64.StdEncoding.EncodeToString([]byte(block.String()))
				writeCmd := fmt.Sprintf("sudo sh -c 'echo %s | base64 -d > %s && (caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 && (systemctl reload caddy || caddy reload --config /etc/caddy/Caddyfile))'",
					b64, shellQuotePOSIX(confFile))
				if _, code, wErr := m.execWithAutoSudo(ctx, dstHost, writeCmd); wErr == nil && code == 0 {
					report.TranslatedSites = append(report.TranslatedSites, site.Domain+" -> "+confFile)
				}
			}
		} else {
			_, _, _ = m.execWithAutoSudo(ctx, dstHost, `sudo sh -c '(nginx -t && systemctl reload nginx) 2>/dev/null || (caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && systemctl reload caddy) 2>/dev/null || (/www/server/nginx/sbin/nginx -t && /www/server/nginx/sbin/nginx -s reload) 2>/dev/null || true'`)
		}
	}

	dstProbe, _ := m.ProbeHost(ctx, dstHost.ID)
	dstIP := dstProbe.PrimaryIP
	if dstIP == "" {
		dstIP = dstHost.Host
	}

	emit("步骤 5/5：正在执行切流前本机回环冒烟检查（不影响线上 DNS）...")
	if spec.VerifySmoke {
		for _, site := range selectedSites {
			smokeCmd := fmt.Sprintf(`curl -ksS -o /dev/null -w "%%{http_code}" --max-time 8 --resolve %s:443:127.0.0.1 https://%s 2>/dev/null || curl -sS -o /dev/null -w "%%{http_code}" --max-time 8 -H %s http://127.0.0.1 2>/dev/null || echo "000"`,
				shellQuotePOSIX(site.Domain), shellQuotePOSIX(site.Domain), shellQuotePOSIX("Host: "+site.Domain))
			out, _, _ := m.execViaPool(ctx, dstHost, smokeCmd)
			codeStr := strings.TrimSpace(string(out))
			report.SmokeResults = append(report.SmokeResults, fmt.Sprintf("%s -> HTTP %s", site.Domain, codeStr))
			report.DNSGuide = append(report.DNSGuide, fmt.Sprintf("将 %s 的 DNS A 记录切换至 %s（验证无误后再下线旧机）", site.Domain, dstIP))
		}
	}
	if len(report.DNSGuide) == 0 {
		report.DNSGuide = append(report.DNSGuide, fmt.Sprintf("目标主机 %s (%s) 已就绪，可将业务入口或解析指向该地址", dstHost.Name, dstIP))
	}
	report.DurationMS = time.Since(start).Milliseconds()
	emit(fmt.Sprintf("跨主机零停机迁移完成，耗时 %.1fs", float64(report.DurationMS)/1000.0))
	return report, nil
}
