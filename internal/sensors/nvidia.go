// Package sensors reads hardware values the operating system counters do not give.
package sensors

import (
	"bufio"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"berth/internal/monitor"
)

// FindNVIDIASMI locates nvidia-smi on PATH or in standard Windows driver directories.
func FindNVIDIASMI() string {
	if p, err := exec.LookPath("nvidia-smi"); err == nil && p != "" {
		return p
	}
	if runtime.GOOS == "windows" {
		sysRoot := os.Getenv("SystemRoot")
		if sysRoot == "" {
			sysRoot = `C:\Windows`
		}
		for _, cand := range []string{
			filepath.Join(sysRoot, "System32", "nvidia-smi.exe"),
			`C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe`,
		} {
			if st, err := os.Stat(cand); err == nil && !st.IsDir() {
				return cand
			}
		}
	}
	return ""
}

// NVIDIA keeps one nvidia-smi process in loop mode instead of spawning one
// per reading. Values older than three intervals are reported as unknown.
type NVIDIA struct {
	mu     sync.RWMutex
	latest monitor.Sensors
	at     time.Time
	every  time.Duration
}

func parseNVIDIA(line string) (monitor.Sensors, bool) {
	fields := strings.Split(line, ",")
	if len(fields) < 5 {
		return monitor.Sensors{}, false
	}
	number := func(index int) *float64 {
		value, err := strconv.ParseFloat(strings.TrimSpace(fields[index]), 64)
		if err != nil {
			return nil
		}
		return &value
	}
	out := monitor.Sensors{GPUName: strings.TrimSpace(fields[0]), GPUPercent: number(1), GPUMemUsedMB: number(2), GPUMemTotalMB: number(3), GPUTempC: number(4)}
	return out, out.GPUPercent != nil || out.GPUTempC != nil
}

// StartNVIDIA returns nil when nvidia-smi is not installed. The child ends
// with ctx, and on its own once Berth's end of the pipe is gone.
func StartNVIDIA(ctx context.Context, every time.Duration) *NVIDIA {
	path := FindNVIDIASMI()
	if path == "" {
		return nil
	}
	if every < 5*time.Second {
		every = 5 * time.Second
	}
	n := &NVIDIA{every: every}
	go func() {
		backoff := time.Second
		for ctx.Err() == nil {
			started := time.Now()
			cmd := exec.CommandContext(ctx, path, "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu",
				"--format=csv,noheader,nounits", "-l", strconv.Itoa(int(every.Seconds())))
			hideWindow(cmd)
			if out, err := cmd.StdoutPipe(); err == nil && cmd.Start() == nil {
				scanner := bufio.NewScanner(out)
				for scanner.Scan() {
					if reading, ok := parseNVIDIA(scanner.Text()); ok {
						n.mu.Lock()
						n.latest, n.at = reading, time.Now()
						n.mu.Unlock()
					}
				}
				_ = cmd.Wait()
			}
			if time.Since(started) > time.Minute {
				backoff = time.Second
			}
			select {
			case <-ctx.Done():
			case <-time.After(backoff):
			}
			backoff = min(backoff*2, 5*time.Minute)
		}
	}()
	return n
}

// Read never blocks.
func (n *NVIDIA) Read() monitor.Sensors {
	n.mu.RLock()
	defer n.mu.RUnlock()
	if n.at.IsZero() || time.Since(n.at) > 3*n.every {
		return monitor.Sensors{GPUName: n.latest.GPUName}
	}
	return n.latest
}
