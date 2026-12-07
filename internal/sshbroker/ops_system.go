package sshbroker

import (
	"context"
	"fmt"
	"net/netip"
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
	StartID    string  `json:"start_id,omitempty"`
	Protected  bool    `json:"protected,omitempty"`
}

type FirewallRuleItem struct {
	Number   int    `json:"number,omitempty"`
	Target   string `json:"target"` // e.g. 443/tcp, 8080/tcp
	Action   string `json:"action"` // ALLOW | DENY
	From     string `json:"from"`   // Anywhere / IP
	RawRule  string `json:"raw_rule,omitempty"`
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
	case "systemd", "init", "sshd", "kthreadd", "journald", "systemd-journald", "systemd-udevd", "dockerd", "containerd":
		return true
	default:
		return false
	}
}

func ListRemoteProcessesLimitClamp(limit int) int {
	if limit <= 0 {
		return 45
	}
	if limit > 200 {
		return 200
	}
	return limit
}

func (m *Manager) ListRemoteProcesses(ctx context.Context, idOrName, sortBy string, limit int) ([]RemoteProcessItem, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return nil, err
	}
	limit = ListRemoteProcessesLimitClamp(limit)
	sortFlag := "-%cpu"
	if sortBy == "mem" {
		sortFlag = "-%mem"
	}
	rawCmd := fmt.Sprintf("ps -eo pid=,user=,pcpu=,pmem=,rss=,etime=,comm=,args= --sort=%s 2>/dev/null | head -n %d", sortFlag, limit)
	cmd := fmt.Sprintf(`raw=$(%s); if [ -z "$raw" ]; then raw=$(ps aux 2>/dev/null | head -n %d); fi; printf '%%s\n' "$raw" | while IFS= read -r line; do [ -z "$line" ] && continue; set -f; set -- $line; set +f; pid="$1"; sid=""; case "$pid" in ''|*[!0-9]*) pid="";; esac; if [ -n "$pid" ] && [ -r "/proc/$pid/stat" ]; then sid=$(awk '{p=$0; last=0; for(i=length(p);i>=1;i--) if(substr(p,i,1)==")"){last=i;break}; if(last>0){split(substr(p,last+2),a," "); if(a[20]!="") print a[20]}}' "/proc/$pid/stat" 2>/dev/null); fi; if [ -n "$pid" ] && [ -z "$sid" ]; then sid=$(ps -p "$pid" -o lstart= 2>/dev/null | head -n 1 | tr -s ' ' '_' | awk '{sub(/^_/,""); sub(/_$/,""); print}'); fi; printf '__BERTH_PROC__\t%%s\t%%s\n' "$sid" "$line"; done`, rawCmd, limit)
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
	for _, rawLine := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		startID := ""
		if after, ok := strings.CutPrefix(line, "__BERTH_PROC__\t"); ok {
			parts := strings.SplitN(after, "\t", 2)
			if len(parts) == 2 {
				startID = strings.TrimSpace(parts[0])
				line = strings.TrimSpace(parts[1])
			} else {
				line = strings.TrimSpace(after)
			}
		}
		fields := strings.Fields(line)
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
			StartID:    startID,
			Protected:  isProtectedRemoteProcess(pid, comm),
		})
	}
	if out == nil {
		out = []RemoteProcessItem{}
	}
	return out
}

func (m *Manager) KillRemoteProcess(ctx context.Context, idOrName string, pid int, signal string, expectedStartID string, expectedComm string, tok safety.ConfirmToken) (ExecResult, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return ExecResult{}, err
	}
	if err := m.requireHostConfirm(h, tok, "结束远程主机进程"); err != nil {
		return ExecResult{}, err
	}
	if pid <= 2 {
		return ExecResult{}, safety.NewBlockedError("ssh_protected_process", "禁止结束系统根守护进程 (PID <= 2)")
	}
	expComm := strings.TrimSpace(expectedComm)
	expStartID := strings.TrimSpace(expectedStartID)
	if expComm != "" && isProtectedRemoteProcess(pid, expComm) {
		return ExecResult{}, safety.NewBlockedError("ssh_protected_process", fmt.Sprintf("禁止结束核心系统/SSH/容器守护进程 %s (PID %d)，以防主机或服务失联", expComm, pid))
	}
	sig := "TERM"
	if strings.EqualFold(signal, "KILL") || signal == "9" {
		sig = "KILL"
	}

	cmd := fmt.Sprintf(
		`pid=%d; exp_comm=%s; exp_sid=%s; `+
			`if ! ps_row=$(ps -p "$pid" -o comm= 2>/dev/null); then printf 'BERTH_KILL_STATUS=missing\n'; exit 65; fi; `+
			`comm=$(printf '%%s' "$ps_row" | head -n 1 | tr -d '\r' | awk '{sub(/^[ \t]+/,""); sub(/[ \t]+$/,""); print}'); `+
			`if [ -z "$comm" ]; then printf 'BERTH_KILL_STATUS=missing\n'; exit 65; fi; `+
			`args=$(ps -p "$pid" -o args= 2>/dev/null | head -n 1 | tr -d '\r'); `+
			`sid=""; if [ -r "/proc/$pid/stat" ]; then sid=$(awk '{p=$0; last=0; for(i=length(p);i>=1;i--) if(substr(p,i,1)==")"){last=i;break}; if(last>0){split(substr(p,last+2),a," "); if(a[20]!="") print a[20]}}' "/proc/$pid/stat" 2>/dev/null); fi; `+
			`if [ -z "$sid" ]; then sid=$(ps -p "$pid" -o lstart= 2>/dev/null | head -n 1 | tr -s ' ' '_' | awk '{sub(/^_/,""); sub(/_$/,""); print}'); fi; `+
			`comm_lc=$(printf '%%s' "$comm" | tr '[:upper:]' '[:lower:]'); `+
			`case "$comm_lc" in systemd|init|sshd|kthreadd|journald|systemd-journald|systemd-udevd|dockerd|containerd) printf 'BERTH_KILL_STATUS=protected\t%%s\t%%s\n' "$comm" "$args"; exit 66;; esac; `+
			`if [ -n "$exp_comm" ] && [ "$comm" != "$exp_comm" ]; then printf 'BERTH_KILL_STATUS=mismatch\tcomm\t%%s\n' "$comm"; exit 67; fi; `+
			`if [ -n "$exp_sid" ] && [ "$sid" != "$exp_sid" ]; then printf 'BERTH_KILL_STATUS=mismatch\tstart_id\t%%s\n' "$sid"; exit 67; fi; `+
			`(kill -s %s "$pid" 2>&1 || sudo kill -s %s "$pid" 2>&1)`,
		pid,
		shellQuotePOSIX(expComm),
		shellQuotePOSIX(expStartID),
		sig,
		sig,
	)
	start := time.Now()
	out, code, err := m.execWithAutoSudo(ctx, h, cmd)
	if err != nil {
		return ExecResult{}, err
	}
	outStr := string(out)
	for _, rawLine := range strings.Split(strings.ReplaceAll(outStr, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(rawLine)
		if after, ok := strings.CutPrefix(line, "BERTH_KILL_STATUS="); ok {
			parts := strings.SplitN(after, "\t", 3)
			switch parts[0] {
			case "missing":
				return ExecResult{}, safety.NewBlockedError("ssh_process_missing", fmt.Sprintf("目标进程 PID %d 不存在或 ps 检验失败，已拒绝结束", pid))
			case "protected":
				comm := expComm
				if len(parts) >= 2 && strings.TrimSpace(parts[1]) != "" {
					comm = strings.TrimSpace(parts[1])
				}
				return ExecResult{}, safety.NewBlockedError("ssh_protected_process", fmt.Sprintf("禁止结束核心系统/SSH/容器守护进程 %s (PID %d)，以防主机或服务失联", comm, pid))
			case "mismatch":
				field := "identity"
				actual := ""
				if len(parts) >= 2 && parts[1] != "" {
					field = parts[1]
				}
				if len(parts) >= 3 {
					actual = parts[2]
				}
				return ExecResult{}, safety.NewBlockedError("ssh_process_changed", fmt.Sprintf("目标进程 PID %d 校验失败（%s=%q），进程可能已退出或 PID 被复用，已中止操作", pid, field, actual))
			}
		}
	}
	if code != 0 {
		msg := strings.TrimSpace(outStr)
		if msg == "" {
			msg = fmt.Sprintf("exit %d", code)
		}
		return ExecResult{}, fmt.Errorf("结束远程主机进程 PID %d 失败: %s", pid, msg)
	}
	m.tel.Audit(ctx, "控制远程服务或容器", "kill_process", h.ID, strconv.Itoa(code), map[string]string{"pid": strconv.Itoa(pid), "sig": sig})
	return ExecResult{
		HostID:     h.ID,
		HostLabel:  h.Name,
		Command:    cmd,
		ExitCode:   code,
		Output:     outStr,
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
  printf "\nRICH_RULES_BEGIN\n"
  sudo firewall-cmd --list-rich-rules 2>/dev/null || firewall-cmd --list-rich-rules 2>/dev/null
else
  printf "BACKEND=none\n"
fi
'`

func validatePortRangeSpec(spec string) (string, int, int, error) {
	ps := strings.TrimSpace(spec)
	if !portSpecPattern.MatchString(ps) {
		return "", 0, 0, safety.NewInvalidError("端口格式须为单端口（如 8080）或范围（如 30000:30010）")
	}
	parts := strings.Split(ps, ":")
	start, err := strconv.Atoi(parts[0])
	if err != nil || start < 1 || start > 65535 {
		return "", 0, 0, safety.NewInvalidError("端口号须在 1~65535 之间")
	}
	end := start
	if len(parts) == 2 {
		end, err = strconv.Atoi(parts[1])
		if err != nil || end < start || end > 65535 {
			return "", 0, 0, safety.NewInvalidError("端口范围无效（结束端口须不小于起始端口且在 1~65535 之间）")
		}
	}
	return ps, start, end, nil
}

func validateFirewallSourceIP(raw string) (string, bool, netip.Prefix, error) {
	clean := strings.TrimSpace(raw)
	if clean == "" {
		return "", false, netip.Prefix{}, nil
	}
	if p, err := netip.ParsePrefix(clean); err == nil {
		norm := p.Masked()
		return norm.String(), norm.Addr().Is6(), norm, nil
	}
	if a, err := netip.ParseAddr(clean); err == nil {
		return a.String(), a.Is6(), netip.PrefixFrom(a, a.BitLen()), nil
	}
	return "", false, netip.Prefix{}, safety.NewInvalidError("来源 IP / CIDR 格式无效: " + clean)
}

func buildFirewalldRichRule(family, srcClean, protoName, fwRange, verdict string) string {
	srcPart := ""
	if srcClean != "" {
		srcPart = fmt.Sprintf(` source address="%s"`, srcClean)
	}
	return fmt.Sprintf(`rule family="%s"%s port protocol="%s" port="%s" %s`, family, srcPart, protoName, fwRange, verdict)
}

func parseFirewallOutput(raw string, sshPort, pendingPort int) RemoteFirewallOverview {
	res := RemoteFirewallOverview{
		Backend: "none",
		SSHPort: sshPort,
		Rules:   []FirewallRuleItem{},
	}
	ufwNumRe := regexp.MustCompile(`^\[\s*(\d+)\]\s+(.+?)\s+(ALLOW|DENY|REJECT)(?:\s+IN)?\s+(.+)$`)
	richPortRe := regexp.MustCompile(`port="([0-9-]+)"`)
	richProtoRe := regexp.MustCompile(`protocol="([a-z]+)"`)
	richSrcRe := regexp.MustCompile(`source address="([^"]+)"`)
	matchesSSH := func(target string) bool {
		checkPort := strings.Split(target, "/")[0]
		checkPort = strings.ReplaceAll(checkPort, "-", ":")
		_, start, end, err := validatePortRangeSpec(checkPort)
		for _, p := range []int{sshPort, pendingPort} {
			if p <= 0 {
				continue
			}
			ps := strconv.Itoa(p)
			if target == ps || strings.HasPrefix(target, ps+"/") || target == "OpenSSH" || target == "ssh" {
				return true
			}
			if err == nil && p >= start && p <= end {
				return true
			}
		}
		return false
	}

	inRichSection := false
	fwNum := 0
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	for _, line := range lines {
		tr := strings.TrimSpace(line)
		if tr == "" {
			continue
		}
		if tr == "RICH_RULES_BEGIN" {
			inRichSection = true
			continue
		}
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
					RawRule:  tr,
					SSHGuard: matchesSSH(tgt),
				})
			}
		} else if res.Backend == "firewalld" {
			if after, ok := strings.CutPrefix(tr, "STATE="); ok {
				res.Active = strings.TrimSpace(after) == "running"
				continue
			}
			if inRichSection {
				pm := richPortRe.FindStringSubmatch(tr)
				prm := richProtoRe.FindStringSubmatch(tr)
				if len(pm) == 2 && len(prm) == 2 {
					fwNum++
					tgt := strings.ReplaceAll(pm[1], "-", ":") + "/" + prm[1]
					action := "ALLOW"
					if strings.HasSuffix(tr, " reject") || strings.HasSuffix(tr, " drop") {
						action = "DENY"
					}
					from := "Anywhere"
					if sm := richSrcRe.FindStringSubmatch(tr); len(sm) == 2 {
						from = sm[1]
					}
					res.Rules = append(res.Rules, FirewallRuleItem{
						Number:   fwNum,
						Target:   tgt,
						Action:   action,
						From:     from,
						RawRule:  tr,
						SSHGuard: matchesSSH(tgt),
					})
				}
				continue
			}
			for _, tok := range strings.Fields(tr) {
				if strings.Contains(tok, "/") {
					fwNum++
					normTgt := strings.ReplaceAll(tok, "-", ":")
					res.Rules = append(res.Rules, FirewallRuleItem{
						Number:   fwNum,
						Target:   normTgt,
						Action:   "ALLOW",
						From:     "Anywhere",
						RawRule:  "port:" + tok,
						SSHGuard: matchesSSH(normTgt),
					})
				}
			}
		}
	}
	return res
}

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

func splitNormalizedFirewallTarget(raw string) (string, string) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", ""
	}
	parts := strings.SplitN(trimmed, "/", 2)
	portPart := strings.ReplaceAll(strings.TrimSpace(parts[0]), "-", ":")
	protoPart := ""
	if len(parts) == 2 {
		protoPart = strings.ToLower(strings.TrimSpace(parts[1]))
	}
	return portPart, protoPart
}

func firewallRuleTargetMatches(callerPortSpec, callerRawProto, ruleTarget string) bool {
	cPort, cProto := splitNormalizedFirewallTarget(callerPortSpec)
	rPort, rProto := splitNormalizedFirewallTarget(ruleTarget)
	if cPort == "" || !strings.EqualFold(cPort, rPort) {
		return false
	}
	if cProto != "" {
		return rProto == cProto
	}
	normRawProto := strings.ToLower(strings.TrimSpace(callerRawProto))
	if (normRawProto == "tcp" || normRawProto == "udp") && rProto != "" {
		return rProto == normRawProto
	}
	return true
}

func normalizeFirewallRuleFrom(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.EqualFold(trimmed, "Anywhere") || strings.EqualFold(trimmed, "Anywhere (v6)") {
		return ""
	}
	if norm, _, _, err := validateFirewallSourceIP(trimmed); err == nil {
		return norm
	}
	return trimmed
}

func (m *Manager) ApplyFirewallRule(ctx context.Context, idOrName, op, portSpec, proto, sourceIP string, ruleNum int, expectedAction string, expectedRawRule string, tok safety.ConfirmToken) (RemoteFirewallOverview, error) {
	h, err := m.findHost(idOrName)
	if err != nil {
		return RemoteFirewallOverview{}, err
	}
	if err := m.requireHostConfirm(h, tok, "修改远程主机防火墙规则"); err != nil {
		return RemoteFirewallOverview{}, err
	}
	rawSrc := strings.TrimSpace(sourceIP)
	var srcClean string
	var isV6 bool
	var srcPrefix netip.Prefix
	if op == "delete" && strings.EqualFold(rawSrc, "Anywhere") {
		srcClean = "Anywhere"
	} else {
		var srcErr error
		srcClean, isV6, srcPrefix, srcErr = validateFirewallSourceIP(sourceIP)
		if srcErr != nil {
			return RemoteFirewallOverview{}, srcErr
		}
	}
	cur, err := m.InspectRemoteFirewall(ctx, h.ID)
	if err != nil {
		return RemoteFirewallOverview{}, err
	}
	if cur.Backend == "none" {
		return cur, safety.NewInvalidError("当前主机未安装 ufw 或 firewalld")
	}

	rawProto := strings.ToLower(strings.TrimSpace(proto))
	proto = rawProto
	if proto != "udp" && proto != "both" {
		proto = "tcp"
	}
	protos := []string{proto}
	if proto == "both" {
		protos = []string{"tcp", "udp"}
	}

	var cmd string
	switch op {
	case "allow", "deny":
		ps, startPort, endPort, pErr := validatePortRangeSpec(portSpec)
		if pErr != nil {
			return cur, pErr
		}
		pendPort := m.pendingHardeningPort(h.ID)
		overlapsSSH := (h.Port >= startPort && h.Port <= endPort) || (pendPort > 0 && pendPort >= startPort && pendPort <= endPort)
		if op == "deny" && overlapsSSH {
			if srcClean != "" {
				clientOut, _, _ := m.execViaPool(ctx, h, `printf "%s" "${SSH_CLIENT%% *}"`)
				if clientIP, aErr := netip.ParseAddr(strings.TrimSpace(string(clientOut))); aErr == nil && srcPrefix.Contains(clientIP) {
					return cur, safety.NewBlockedError("ssh_firewall_lockout", fmt.Sprintf("禁止从来源网段 %s（包含当前客户端 IP %s）封禁 SSH 登录端口 %d，以防主机失联", srcClean, clientIP.String(), h.Port))
				}
			}
			return cur, safety.NewBlockedError("ssh_firewall_lockout", fmt.Sprintf("禁止封禁当前 SSH 登录端口 %d，以防主机锁死", h.Port))
		}
		if cur.Backend == "ufw" {
			if srcClean != "" {
				var parts []string
				for _, pr := range protos {
					parts = append(parts, fmt.Sprintf("sudo ufw %s from %s to any port %s proto %s", op, shellQuotePOSIX(srcClean), shellQuotePOSIX(ps), pr))
				}
				cmd = strings.Join(parts, " && ")
			} else if proto == "both" {
				cmd = fmt.Sprintf("sudo ufw %s %s", op, ps)
			} else {
				cmd = fmt.Sprintf("sudo ufw %s %s/%s", op, ps, proto)
			}
		} else {
			fwRange := strings.ReplaceAll(ps, ":", "-")
			family := "ipv4"
			if isV6 {
				family = "ipv6"
			}
			var cmds []string
			if op == "allow" && srcClean == "" {
				for _, pr := range protos {
					cmds = append(cmds, fmt.Sprintf("sudo firewall-cmd --permanent --add-port=%s/%s", shellQuotePOSIX(fwRange), pr))
				}
			} else {
				verdict := "accept"
				if op == "deny" {
					verdict = "reject"
				}
				for _, pr := range protos {
					rule := buildFirewalldRichRule(family, srcClean, pr, fwRange, verdict)
					cmds = append(cmds, fmt.Sprintf("sudo firewall-cmd --permanent --add-rich-rule=%s", shellQuotePOSIX(rule)))
				}
			}
			cmds = append(cmds, "sudo firewall-cmd --reload")
			cmd = strings.Join(cmds, " && ")
		}

	case "delete":
		ps := strings.TrimSpace(portSpec)
		expAct := strings.ToUpper(strings.TrimSpace(expectedAction))
		expRaw := strings.TrimSpace(expectedRawRule)
		var targetRule *FirewallRuleItem
		if ruleNum > 0 {
			for i := range cur.Rules {
				if cur.Rules[i].Number == ruleNum {
					targetRule = &cur.Rules[i]
					break
				}
			}
			if targetRule == nil {
				return cur, safety.NewInvalidError(fmt.Sprintf("未找到编号为 %d 的实时防火墙规则", ruleNum))
			}
			if ps != "" && !firewallRuleTargetMatches(ps, rawProto, targetRule.Target) {
				return cur, safety.NewBlockedError("firewall_rule_changed", "防火墙规则列表已发生变化，请刷新后重试")
			}
			if rawSrc != "" && normalizeFirewallRuleFrom(rawSrc) != normalizeFirewallRuleFrom(targetRule.From) {
				return cur, safety.NewBlockedError("firewall_rule_changed", "防火墙规则列表已发生变化，请刷新后重试")
			}
		} else if cur.Backend == "ufw" {
			return cur, safety.NewInvalidError("请指定有效的规则编号")
		} else if expRaw != "" {
			for i := range cur.Rules {
				if strings.TrimSpace(cur.Rules[i].RawRule) == expRaw {
					targetRule = &cur.Rules[i]
					break
				}
			}
			if targetRule == nil {
				return cur, safety.NewBlockedError("firewall_rule_changed", "防火墙规则列表已发生变化，请刷新后重试")
			}
		} else if ps == "" {
			return cur, safety.NewInvalidError("请指定要删除的规则编号或端口")
		}

		if targetRule != nil {
			if expAct != "" && !strings.EqualFold(strings.TrimSpace(targetRule.Action), expAct) {
				return cur, safety.NewBlockedError("firewall_rule_changed", "防火墙规则动作已发生变化，请刷新后重试")
			}
			if expRaw != "" && strings.TrimSpace(targetRule.RawRule) != expRaw {
				return cur, safety.NewBlockedError("firewall_rule_changed", "防火墙规则内容已发生变化，请刷新后重试")
			}
			if targetRule.SSHGuard {
				return cur, safety.NewBlockedError("ssh_firewall_lockout", "禁止删除当前 SSH 登录端口的放行规则")
			}
		}

		checkTarget := ps
		if targetRule != nil {
			checkTarget = targetRule.Target
		}
		portOnly := strings.ReplaceAll(strings.SplitN(checkTarget, "/", 2)[0], "-", ":")
		pendPort := m.pendingHardeningPort(h.ID)
		if _, sp, ep, rErr := validatePortRangeSpec(portOnly); rErr == nil {
			if (h.Port >= sp && h.Port <= ep) || (pendPort > 0 && pendPort >= sp && pendPort <= ep) {
				return cur, safety.NewBlockedError("ssh_firewall_lockout", "禁止删除当前 SSH 登录端口的放行规则")
			}
		} else if strings.HasPrefix(checkTarget, strconv.Itoa(h.Port)+"/") || checkTarget == strconv.Itoa(h.Port) {
			return cur, safety.NewBlockedError("ssh_firewall_lockout", "禁止删除当前 SSH 登录端口的放行规则")
		}

		if cur.Backend == "ufw" {
			cmd = fmt.Sprintf(
				`live=$( (sudo ufw status numbered 2>/dev/null || ufw status numbered 2>/dev/null) | awk -v n=%d '$0 ~ "^\\[[ \t]*" n "\\]"{sub(/^[ \t]+/, ""); sub(/[ \t]+$/, ""); print; exit}'); `+
					`[ -n "$live" ] || { printf 'BERTH_UFW_CHANGED\n'; exit 68; }; `+
					`exp_raw=%s; exp_tgt=%s; exp_act=%s; exp_from=%s; `+
					`if [ -n "$exp_raw" ] && [ "$live" != "$exp_raw" ]; then printf 'BERTH_UFW_CHANGED\t%%s\n' "$live"; exit 68; fi; `+
					`case "$live" in *"$exp_tgt"*) ;; *) printf 'BERTH_UFW_CHANGED\t%%s\n' "$live"; exit 68;; esac; `+
					`case "$live" in *"$exp_act"*) ;; *) printf 'BERTH_UFW_CHANGED\t%%s\n' "$live"; exit 68;; esac; `+
					`if [ -n "$exp_from" ]; then case "$live" in *"$exp_from"*) ;; *) printf 'BERTH_UFW_CHANGED\t%%s\n' "$live"; exit 68;; esac; fi; `+
					`sudo ufw --force delete %d`,
				targetRule.Number,
				shellQuotePOSIX(strings.TrimSpace(targetRule.RawRule)),
				shellQuotePOSIX(strings.TrimSpace(targetRule.Target)),
				shellQuotePOSIX(strings.TrimSpace(targetRule.Action)),
				shellQuotePOSIX(strings.TrimSpace(targetRule.From)),
				targetRule.Number,
			)
		} else {
			fwSpec := strings.ReplaceAll(checkTarget, ":", "-")
			if targetRule != nil && strings.HasPrefix(strings.TrimSpace(targetRule.RawRule), "rule ") {
				cmd = fmt.Sprintf("sudo firewall-cmd --permanent --remove-rich-rule=%s && sudo firewall-cmd --reload", shellQuotePOSIX(strings.TrimSpace(targetRule.RawRule)))
			} else if targetRule != nil && strings.HasPrefix(strings.TrimSpace(targetRule.RawRule), "port:") {
				portTok := strings.TrimPrefix(strings.TrimSpace(targetRule.RawRule), "port:")
				cmd = fmt.Sprintf("sudo firewall-cmd --permanent --remove-port=%s && sudo firewall-cmd --reload", shellQuotePOSIX(portTok))
			} else if targetRule != nil && (targetRule.Action == "DENY" || normalizeFirewallRuleFrom(targetRule.From) != "") {
				src := normalizeFirewallRuleFrom(targetRule.From)
				family := "ipv4"
				if src != "" {
					if _, v6, _, sErr := validateFirewallSourceIP(src); sErr == nil && v6 {
						family = "ipv6"
					}
				}
				parts := strings.SplitN(fwSpec, "/", 2)
				prName := "tcp"
				if len(parts) == 2 && parts[1] != "" {
					prName = parts[1]
				}
				verdict := "accept"
				if targetRule.Action == "DENY" {
					verdict = "reject"
				}
				rule := buildFirewalldRichRule(family, src, prName, parts[0], verdict)
				cmd = fmt.Sprintf("sudo firewall-cmd --permanent --remove-rich-rule=%s && sudo firewall-cmd --reload", shellQuotePOSIX(rule))
			} else if targetRule == nil && normalizeFirewallRuleFrom(rawSrc) != "" {
				src := normalizeFirewallRuleFrom(rawSrc)
				family := "ipv4"
				if isV6 {
					family = "ipv6"
				}
				parts := strings.SplitN(fwSpec, "/", 2)
				prName := proto
				if prName == "both" {
					prName = "tcp"
				}
				if len(parts) == 2 && parts[1] != "" {
					prName = parts[1]
				}
				rule := buildFirewalldRichRule(family, src, prName, parts[0], "accept")
				cmd = fmt.Sprintf("sudo firewall-cmd --permanent --remove-rich-rule=%s && sudo firewall-cmd --reload", shellQuotePOSIX(rule))
			} else {
				cmd = fmt.Sprintf("sudo firewall-cmd --permanent --remove-port=%s && sudo firewall-cmd --reload", shellQuotePOSIX(fwSpec))
			}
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
		outStr := strings.TrimSpace(string(out))
		if rErr == nil && strings.Contains(outStr, "BERTH_UFW_CHANGED") {
			return cur, safety.NewBlockedError("firewall_rule_changed", "防火墙规则列表已发生变化，已中止删除，请刷新后重试")
		}
		return cur, fmt.Errorf("防火墙变更失败: %s", outStr)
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

