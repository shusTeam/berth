package supervisor

import (
	"context"
	"fmt"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"berth/internal/safety"
)

type ReservedPortRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

type PortDiagnostic struct {
	Port          int    `json:"port"`
	Kind          string `json:"kind"` // reserved | wildcard_bind
	OwnerLabel    string `json:"owner_label,omitempty"`
	ProjectID     string `json:"project_id,omitempty"`
	SuggestedPort int    `json:"suggested_port,omitempty"`
	Message       string `json:"message"`
}

var (
	resPortMu     sync.Mutex
	resPortAt     time.Time
	resPortRanges []ReservedPortRange
)

// DetectReservedPortRanges queries Windows excluded TCP port ranges (Hyper-V / WinNAT) with 60s caching.
func DetectReservedPortRanges(ctx context.Context) []ReservedPortRange {
	if runtime.GOOS != "windows" {
		return []ReservedPortRange{}
	}
	resPortMu.Lock()
	if time.Since(resPortAt) < 60*time.Second && resPortRanges != nil {
		cp := append([]ReservedPortRange(nil), resPortRanges...)
		resPortMu.Unlock()
		return cp
	}
	resPortMu.Unlock()

	cctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "netsh", "interface", "ipv4", "show", "excludedportrange", "protocol=tcp")
	safety.HideChildWindow(cmd)
	raw, err := cmd.Output()
	var parsed []ReservedPortRange
	if err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				s, err1 := strconv.Atoi(fields[0])
				e, err2 := strconv.Atoi(fields[1])
				if err1 == nil && err2 == nil && s > 0 && e >= s {
					parsed = append(parsed, ReservedPortRange{Start: s, End: e})
				}
			}
		}
	}
	resPortMu.Lock()
	resPortRanges = parsed
	resPortAt = time.Now()
	resPortMu.Unlock()
	return parsed
}

func IsPortReserved(port int, ranges []ReservedPortRange) (ReservedPortRange, bool) {
	for _, r := range ranges {
		if port >= r.Start && port <= r.End {
			return r, true
		}
	}
	return ReservedPortRange{}, false
}

// SuggestFreePort 在避开系统保留端口段的前提下寻找可用本地端口。
func SuggestFreePort(preferred int, ranges []ReservedPortRange, probe PortFreeProbe) int {
	if probe == nil {
		probe = DefaultPortFreeProbe
	}
	tryRange := func(start, end int) int {
		if start < 1024 {
			start = 1024
		}
		if end > 65535 {
			end = 65535
		}
		for cand := start; cand <= end; cand++ {
			if _, res := IsPortReserved(cand, ranges); res {
				continue
			}
			if probe(cand) {
				return cand
			}
		}
		return 0
	}
	if preferred >= 1024 && preferred < 65535 {
		if hit := tryRange(preferred+1, preferred+200); hit > 0 {
			return hit
		}
	}
	if hit := tryRange(18000, 18200); hit > 0 {
		return hit
	}
	return tryRange(3100, 3300)
}

// DiagnosePorts checks listening dev ports for unnecessary 0.0.0.0 wildcard exposure and Windows reserved port collisions.
func DiagnosePorts(ctx context.Context, slots []PortSlot, fixedPorts []int) []PortDiagnostic {
	ranges := DetectReservedPortRanges(ctx)
	var out []PortDiagnostic
	seenWildcard := map[int]bool{}
	for _, slot := range slots {
		if slot.Kind == "external" {
			continue
		}
		for _, addr := range slot.Addresses {
			if (strings.HasPrefix(addr, "0.0.0.0:") || strings.HasPrefix(addr, "[::]:") || addr == "0.0.0.0" || addr == "::") && !seenWildcard[slot.Port] {
				seenWildcard[slot.Port] = true
				out = append(out, PortDiagnostic{
					Port:       slot.Port,
					Kind:       "wildcard_bind",
					OwnerLabel: slot.OwnerLabel,
					ProjectID:  slot.ProjectID,
					Message:    "监听了全网卡 0.0.0.0，容易触发系统防火墙弹窗；仅本机调试建议改绑 127.0.0.1",
				})
			}
		}
	}
	seenRes := map[int]bool{}
	for _, pt := range fixedPorts {
		if seenRes[pt] {
			continue
		}
		if r, ok := IsPortReserved(pt, ranges); ok {
			seenRes[pt] = true
			suggested := SuggestFreePort(pt, ranges, DefaultPortFreeProbe)
			msg := "命中系统保留端口段 " + strconv.Itoa(r.Start) + "–" + strconv.Itoa(r.End) + "，可使用单次进程级环境变量映射绕过"
			if suggested > 0 {
				msg = fmt.Sprintf("命中系统保留端口段 %d–%d，可使用单次进程级环境变量映射绕过（推荐空闲端口 :%d）", r.Start, r.End, suggested)
			}
			out = append(out, PortDiagnostic{
				Port:          pt,
				Kind:          "reserved",
				SuggestedPort: suggested,
				Message:       msg,
			})
		}
	}
	return out
}

func MatchesIgnoredPattern(item UnregisteredService, patterns []string) bool {
	if len(patterns) == 0 {
		return false
	}
	haystack := strings.ToLower(item.ShortLabel + " " + item.Cmdline + " " + item.Identity.Name)
	for _, p := range patterns {
		q := strings.ToLower(strings.TrimSpace(p))
		if q != "" && strings.Contains(haystack, q) {
			return true
		}
	}
	return false
}
