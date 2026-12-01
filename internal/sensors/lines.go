package sensors

import (
	"bufio"
	"context"
	"encoding/json"
	"os/exec"
	"strconv"
	"sync"
	"time"

	"berth/internal/monitor"
)

// Lines runs a sidecar that prints one JSON reading per line and keeps the
// latest. The child gets no stdin and ends with ctx.
type Lines struct {
	mu     sync.RWMutex
	latest monitor.Sensors
	at     time.Time
	every  time.Duration
}

func StartLines(ctx context.Context, path string, every time.Duration) *Lines {
	if every < 5*time.Second {
		every = 5 * time.Second
	}
	l := &Lines{every: every}
	go func() {
		backoff := time.Second
		for ctx.Err() == nil {
			started := time.Now()
			cmd := exec.CommandContext(ctx, path, "--interval", strconv.Itoa(int(every.Seconds())))
			hideWindow(cmd)
			if out, err := cmd.StdoutPipe(); err == nil && cmd.Start() == nil {
				scanner := bufio.NewScanner(out)
				for scanner.Scan() {
					var reading monitor.Sensors
					if json.Unmarshal(scanner.Bytes(), &reading) == nil {
						l.mu.Lock()
						l.latest, l.at = reading, time.Now()
						l.mu.Unlock()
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
	return l
}

func (l *Lines) Read() monitor.Sensors {
	l.mu.RLock()
	defer l.mu.RUnlock()
	if l.at.IsZero() || time.Since(l.at) > 3*l.every {
		return monitor.Sensors{}
	}
	return l.latest
}
