package sshbroker

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"berth/internal/safety"
	"berth/internal/telemetry"
)

type RemoteProcessItem struct {
	PID        int     `json:"pid"`
	User       string  `json:"user"`
	CPUPercent float64 `json:"cpu_pct"`
	MemPercent float64 `json:"mem_pct"`
	RSSMB      int     `json:"rss_mb"`
	Elapsed    string  `json:"elapsed"`
	Name       string  `json:"name"`
	Command    string  `json:"command"`
	Protected  bool    `json:"protected,omitempty"`
}

type FirewallRuleItem struct {
	Number   int    `json:"number,omitempty"`
	Target   string `json:"target"` // e.g. 443/tcp, 8080/tcp
	Action   string `json:"action"` // ALLOW | DENY
	From     string `json:"from"`   // Anywhere / IP
	SSHGuard bool   `json:"ssh_guard,omitempty"`
}

type RemoteFirewallOverview struct {
	Backend string             `json:"backend"` // ufw | firewalld | none
	Active  bool               `json:"active"`
	SSHPort int                `json:"ssh_port"`
	Rules   []FirewallRuleItem `json:"rules"`
}

var (
	portSpecPattern = regexp.MustCompile(`^\d{1,5}(:\d{1,5})?$`)
	tzNamePattern   = regexp.MustCompile(`^[A-Za-z0-9_+./-]{2,64}$`)
	hostnamePattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9.-]{0,62}$`)
)

func isProtectedRemoteProcess(pid int, comm string) bool {
	if pid <= 2 {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(comm)) {
	case "systemd", "init", "sshd", "kthreadd", "journald", "systemd-journald", "systemd-udevd":
		return true
	default:
		return false
	}
}

func (m *Manager) ListRemoteProcesses(ctx context.Context, idOrName, sortBy string) ([]RemoteProcessItem, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return nil, err
	}
	sortFlag := "-%cpu"
	if sortBy == "mem" {
		sortFlag = "-%mem"
	}
	cmd := fmt.Sprintf("ps -eo pid=,user=,pcpu=,pmem=,rss=,etime=,comm=,args= --sort=%s 2>/dev/null | head -n 45 || ps aux 2>/dev/null | head -n 45", sortFlag)
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, _, err := m.execViaPool(cctx, h, cmd)
	if err != nil {
		return nil, err
	}
	return parseRemoteProcessesOutput(string(out)), nil
}

func parseRemoteProcessesOutput(raw string) []RemoteProcessItem {
	var out []RemoteProcessItem
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) < 7 {
			continue
		}
		pid, err := strconv.Atoi(fields[0])
		if err != nil || pid <= 0 {
			continue
		}
		cpu, _ := strconv.ParseFloat(fields[2], 64)
		mem, _ := strconv.ParseFloat(fields[3], 64)
		rssKB, _ := strconv.Atoi(fields[4])
		comm := fields[6]
		args := comm
		if len(fields) >= 8 {
			args = strings.Join(fields[7:], " ")
		}
		out = append(out, RemoteProcessItem{
			PID:        pid,
			User:       fields[1],
			CPUPercent: cpu,
			MemPercent: mem,
			RSSMB:      (rssKB + 512) / 1024,
			Elapsed:    fields[5],
			Name:       comm,
			Command:    args,
			Protected:  isProtectedRemoteProcess(pid, comm),
		})
	}
	if out == nil {
		out = []RemoteProcessItem{}
	}
	return out
}

func (m *Manager) KillRemoteProcess(ctx context.Context, idOrName string, pid int, signal string, tok safety.ConfirmToken) (ExecResult, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return ExecResult{}, err
	}
	if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "结束远程主机进程"); err != nil {
			return ExecResult{}, err
		}
	}
	if pid <= 2 {
		return ExecResult{}, safety.NewBlockedError("ssh_protected_process", "禁止结束系统根守护进程 (PID <= 2)")
	}
	sig := "TERM"
	if strings.EqualFold(signal, "KILL") || signal == "9" {
		sig = "KILL"
	}
	checkOut, _, _ := m.execViaPool(ctx, h, fmt.Sprintf("ps -p %d -o comm= 2>/dev/null", pid))
	comm := strings.TrimSpace(string(checkOut))
	if isProtectedRemoteProcess(pid, comm) {
		return ExecResult{}, safety.NewBlockedError("ssh_protected_process", fmt.Sprintf("禁止结束核心系统/SSH 守护进程 %s (PID %d)，以防主机失联", comm, pid))
	}

	cmd := fmt.Sprintf("kill -s %s %d 2>&1 || sudo kill -s %s %d 2>&1", sig, pid, sig, pid)
	start := time.Now()
	out, code, err := m.execWithAutoSudo(ctx, h, cmd)
	if err != nil {
		return ExecResult{}, err
	}
	m.tel.Audit(ctx, "控制远程服务或容器", "kill_process", h.ID, strconv.Itoa(code), map[string]string{"pid": strconv.Itoa(pid), "sig": sig})
	return ExecResult{
		HostID:     h.ID,
		HostLabel:  h.Name,
		Command:    cmd,
		ExitCode:   code,
		Output:     string(out),
		DurationMS: time.Since(start).Milliseconds(),
	}, nil
}

const inspectFirewallScript = `sh -c '
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
if command -v ufw >/dev/null 2>&1; then
  printf "BACKEND=ufw\n"
  sudo ufw status numbered 2>/dev/null || ufw status numbered 2>/dev/null
elif command -v firewall-cmd >/dev/null 2>&1; then
  printf "BACKEND=firewalld\n"
  st=$(sudo firewall-cmd --state 2>/dev/null || firewall-cmd --state 2>/dev/null)
  printf "STATE=%s\n" "$st"
  sudo firewall-cmd --list-ports 2>/dev/null || firewall-cmd --list-ports 2>/dev/null
else
  printf "BACKEND=none\n"
fi
'`

func (m *Manager) InspectRemoteFirewall(ctx context.Context, idOrName string) (RemoteFirewallOverview, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return RemoteFirewallOverview{}, err
	}
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, _, err := m.execWithAutoSudo(cctx, h, inspectFirewallScript)
	if err != nil {
		return RemoteFirewallOverview{}, err
	}
	return parseFirewallOutput(string(out), h.Port, m.pendingHardeningPort(h.ID)), nil
}

func parseFirewallOutput(raw string, sshPort, pendingPort int) RemoteFirewallOverview {
	res := RemoteFirewallOverview{
		Backend: "none",
		SSHPort: sshPort,
		Rules:   []FirewallRuleItem{},
	}
	ufwNumRe := regexp.MustCompile(`^\[\s*(\d+)\]\s+(.+?)\s+(ALLOW|DENY|REJECT)(?:\s+IN)?\s+(.+)$`)
	matchesSSH := func(target string) bool {
		for _, p := range []int{sshPort, pendingPort} {
			if p <= 0 {
				continue
			}
			ps := strconv.Itoa(p)
			if target == ps || strings.HasPrefix(target, ps+"/") || target == "OpenSSH" || target == "ssh" {
				return true
			}
		}
		return false
	}

	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	for _, line := range lines {
		tr := strings.TrimSpace(line)
		if after, ok := strings.CutPrefix(tr, "BACKEND="); ok {
			res.Backend = strings.TrimSpace(after)
			continue
		}
		if res.Backend == "ufw" {
			if strings.HasPrefix(strings.ToLower(tr), "status:") {
				res.Active = strings.Contains(strings.ToLower(tr), "active") && !strings.Contains(strings.ToLower(tr), "inactive")
				continue
			}
			if m := ufwNumRe.FindStringSubmatch(tr); len(m) == 5 {
				if strings.Contains(m[2], "(v6)") {
					continue
				}
				num, _ := strconv.Atoi(m[1])
				tgt := strings.TrimSpace(m[2])
				res.Rules = append(res.Rules, FirewallRuleItem{
					Number:   num,
					Target:   tgt,
					Action:   m[3],
					From:     strings.TrimSpace(m[4]),
					SSHGuard: matchesSSH(tgt),
				})
			}
		} else if res.Backend == "firewalld" {
			if after, ok := strings.CutPrefix(tr, "STATE="); ok {
				res.Active = strings.TrimSpace(after) == "running"
				continue
			}
			for _, tok := range strings.Fields(tr) {
				if strings.Contains(tok, "/") {
					res.Rules = append(res.Rules, FirewallRuleItem{
						Target:   tok,
						Action:   "ALLOW",
						From:     "Anywhere",
						SSHGuard: matchesSSH(tok),
					})
				}
			}
		}
	}
	return res
}

func (m *Manager) ApplyFirewallRule(ctx context.Context, idOrName, op, portSpec, proto string, ruleNum int, tok safety.ConfirmToken) (RemoteFirewallOverview, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return RemoteFirewallOverview{}, err
	}
	if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "修改远程主机防火墙规则"); err != nil {
			return RemoteFirewallOverview{}, err
		}
	}
	cur, err := m.InspectRemoteFirewall(ctx, h.ID)
	if err != nil {
		return RemoteFirewallOverview{}, err
	}
	if cur.Backend == "none" {
		return cur, safety.NewInvalidError("当前主机未安装 ufw 或 firewalld")
	}

	proto = strings.ToLower(strings.TrimSpace(proto))
	if proto != "udp" && proto != "both" {
		proto = "tcp"
	}

	var cmd string
	switch op {
	case "allow", "deny":
		ps := strings.TrimSpace(portSpec)
		if !portSpecPattern.MatchString(ps) {
			return cur, safety.NewInvalidError("端口格式须为单端口（如 8080）或范围（如 30000:30010）")
		}
		if op == "deny" && (ps == strconv.Itoa(h.Port) || ps == strconv.Itoa(m.pendingHardeningPort(h.ID))) {
			return cur, safety.NewBlockedError("ssh_firewall_lockout", fmt.Sprintf("禁止封禁当前 SSH 登录端口 %d，以防主机锁死", h.Port))
		}
		if cur.Backend == "ufw" {
			if proto == "both" {
				cmd = fmt.Sprintf("sudo ufw %s %s", op, ps)
			} else {
				cmd = fmt.Sprintf("sudo ufw %s %s/%s", op, ps, proto)
			}
		} else {
			fwRange := strings.ReplaceAll(ps, ":", "-")
			flag := "--add-port"
			if op == "deny" {
				flag = "--remove-port"
			}
			if proto == "both" {
				cmd = fmt.Sprintf("sudo firewall-cmd --permanent %s=%s/tcp && sudo firewall-cmd --permanent %s=%s/udp && sudo firewall-cmd --reload", flag, fwRange, flag, fwRange)
			} else {
				cmd = fmt.Sprintf("sudo firewall-cmd --permanent %s=%s/%s && sudo firewall-cmd --reload", flag, fwRange, proto)
			}
		}

	case "delete":
		if cur.Backend == "ufw" {
			for _, r := range cur.Rules {
				if r.Number == ruleNum && r.SSHGuard {
					return cur, safety.NewBlockedError("ssh_firewall_lockout", "禁止删除当前 SSH 登录端口的放行规则")
				}
			}
			if ruleNum <= 0 {
				return cur, safety.NewInvalidError("请指定有效的规则编号")
			}
			cmd = fmt.Sprintf("sudo ufw --force delete %d", ruleNum)
		} else {
			ps := strings.TrimSpace(portSpec)
			if ps == strconv.Itoa(h.Port)+"/tcp" {
				return cur, safety.NewBlockedError("ssh_firewall_lockout", "禁止删除当前 SSH 登录端口的放行规则")
			}
			fwSpec := strings.ReplaceAll(ps, ":", "-")
			cmd = fmt.Sprintf("sudo firewall-cmd --permanent --remove-port=%s && sudo firewall-cmd --reload", shellQuotePOSIX(fwSpec))
		}

	case "enable":
		if cur.Backend == "ufw" {
			// Always allow active SSH port BEFORE enabling UFW!
			cmd = fmt.Sprintf("sudo ufw allow %d/tcp && sudo ufw --force enable", h.Port)
		} else {
			cmd = fmt.Sprintf("sudo systemctl enable --now firewalld && sudo firewall-cmd --permanent --add-port=%d/tcp && sudo firewall-cmd --reload", h.Port)
		}

	case "disable":
		if cur.Backend == "ufw" {
			cmd = "sudo ufw disable"
		} else {
			cmd = "sudo systemctl stop firewalld"
		}

	default:
		return cur, safety.NewInvalidError("不支持的防火墙操作: " + op)
	}

	if out, code, rErr := m.execWithAutoSudo(ctx, h, cmd+" 2>&1"); rErr != nil || code != 0 {
		return cur, fmt.Errorf("防火墙变更失败: %s", strings.TrimSpace(string(out)))
	}
	return m.InspectRemoteFirewall(ctx, h.ID)
}

func (m *Manager) ApplySystemTuning(ctx context.Context, idOrName, action, value string, tok safety.ConfirmToken) (ExecResult, error) {
	ctx, span := m.tel.StartFlow(ctx, "执行远程命令")
	var retErr error
	defer func() { telemetry.EndSpan(span, retErr) }()

	h, err := m.findHost(idOrName)
	if err != nil {
		retErr = err
		return ExecResult{}, err
	}
	if action == "reboot" {
		if err := safety.RequireConfirmed(tok, "安全重启远程主机"); err != nil {
			retErr = err
			return ExecResult{}, err
		}
	} else if !m.HasActiveApprovalFor(h.ID) {
		if err := safety.RequireConfirmed(tok, "执行远程主机系统维护"); err != nil {
			retErr = err
			return ExecResult{}, err
		}
	}

	var cmd string
	switch action {
	case "enable_bbr":
		cmd = `sudo sh -c 'printf "net.core.default_qdisc=fq\nnet.ipv4.tcp_congestion_control=bbr\n" > /etc/sysctl.d/99-berth-bbr.conf && sysctl --system >/dev/null 2>&1 && sysctl net.ipv4.tcp_congestion_control'`
	case "configure_swap":
		mb, sErr := strconv.Atoi(strings.TrimSpace(value))
		if sErr != nil || mb < 0 || mb > 65536 {
			return ExecResult{}, safety.NewInvalidError("Swap 容量须在 0 ~ 65536 MB 之间")
		}
		if mb == 0 {
			cmd = `sudo sh -c 'swapoff /swapfile 2>/dev/null || true; rm -f /swapfile; cp -p /etc/fstab /etc/fstab.berth-bak 2>/dev/null || true; sed -i "\|^/swapfile[[:space:]]|d" /etc/fstab; echo "已关闭并移除 /swapfile"'`
		} else {
			cmd = fmt.Sprintf(`sudo sh -c 'swapoff /swapfile 2>/dev/null || true; rm -f /swapfile; (fallocate -l %dM /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=%d status=none) && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && cp -p /etc/fstab /etc/fstab.berth-bak 2>/dev/null || true && (grep -q "^/swapfile " /etc/fstab || echo "/swapfile none swap sw 0 0" >> /etc/fstab)'`, mb, mb)
		}
	case "set_timezone":
		tz := strings.TrimSpace(value)
		if !tzNamePattern.MatchString(tz) || strings.Contains(tz, "..") {
			return ExecResult{}, safety.NewInvalidError("无效时区名称: " + tz)
		}
		cmd = fmt.Sprintf("sudo timedatectl set-timezone %s && timedatectl show -p Timezone --value", shellQuotePOSIX(tz))
	case "set_hostname":
		hn := strings.TrimSpace(value)
		if !hostnamePattern.MatchString(hn) {
			return ExecResult{}, safety.NewInvalidError("无效主机名（仅允许字母、数字、连字符与点）")
		}
		cmd = fmt.Sprintf("sudo hostnamectl set-hostname %s && hostname", shellQuotePOSIX(hn))
	case "clean_system":
		cmd = `sudo sh -c 'journalctl --vacuum-time=7d 2>&1 || true; if command -v apt-get >/dev/null 2>&1; then apt-get clean && apt-get autoremove -y; elif command -v dnf >/dev/null 2>&1; then dnf clean all; fi'`
	case "reboot":
		cmd = `sudo sh -c 'nohup sh -c "sleep 2 && reboot" >/dev/null 2>&1 & echo "已下发延迟 2 秒安全重启指令"'`
	default:
		return ExecResult{}, safety.NewInvalidError("不支持的系统调优动作: " + action)
	}

	start := time.Now()
	out, code, runErr := m.execWithAutoSudo(ctx, h, cmd+" 2>&1")
	if runErr != nil {
		retErr = runErr
		return ExecResult{}, runErr
	}
	if action != "reboot" {
		_, _ = m.ProbeHost(ctx, h.ID)
	}
	return ExecResult{
		HostID:     h.ID,
		HostLabel:  h.Name,
		Command:    cmd,
		ExitCode:   code,
		Output:     string(out),
		DurationMS: time.Since(start).Milliseconds(),
	}, nil
}

// SearchRemoteFiles searches filenames under rootDir up to depth 5 safely without glob injection.
func (m *Manager) SearchRemoteFiles(ctx context.Context, idOrName, rootDir, keyword string) ([]RemoteFileEntry, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return nil, err
	}
	root := strings.TrimSpace(rootDir)
	if root == "" {
		root = "/"
	}
	kw := strings.TrimSpace(keyword)
	if kw == "" {
		return []RemoteFileEntry{}, nil
	}
	if err := validateControlFree(root, "搜索目录"); err != nil {
		return nil, err
	}
	if err := validateControlFree(kw, "搜索关键词"); err != nil {
		return nil, err
	}
	safePattern := "*" + strings.ReplaceAll(strings.ReplaceAll(kw, "*", ""), "/", "") + "*"
	cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := fmt.Sprintf(`find %s -maxdepth 5 -iname %s -printf '%%y|%%s|%%m|%%T@|%%p\n' 2>/dev/null | head -n 120`,
		shellQuotePOSIX(root), shellQuotePOSIX(safePattern))
	out, _, err := m.execViaPool(cctx, h, cmd)
	if err != nil {
		return nil, err
	}
	entries := make([]RemoteFileEntry, 0, 32)
	for _, ln := range strings.Split(string(out), "\n") {
		ln = strings.TrimSpace(ln)
		if ln == "" {
			continue
		}
		parts := strings.SplitN(ln, "|", 5)
		if len(parts) < 5 {
			continue
		}
		sz, _ := strconv.ParseInt(parts[1], 10, 64)
		full := parts[4]
		base := full
		if idx := strings.LastIndex(full, "/"); idx >= 0 && idx+1 < len(full) {
			base = full[idx+1:]
		}
		entries = append(entries, RemoteFileEntry{
			Name:    base,
			Path:    full,
			IsDir:   parts[0] == "d",
			Size:    sz,
			Mode:    "0" + parts[2],
			ModTime: parts[3],
		})
	}
	return entries, nil
}

