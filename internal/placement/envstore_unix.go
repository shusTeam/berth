//go:build !windows

package placement

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"berth/internal/safety"
)

const (
	profileBegin = "# >>> berth environment >>>"
	profileEnd   = "# <<< berth environment <<<"
)

var exportLineRe = regexp.MustCompile(`^export ([A-Za-z_][A-Za-z0-9_]*)=(.+)$`)

type SystemEnvStore struct {
	ProfilePath string
}

func NewSystemEnvStore() EnvStore {
	home, _ := os.UserHomeDir()
	return &SystemEnvStore{ProfilePath: filepath.Join(home, ".zprofile")}
}

func stripUnixPathRef(raw string) string {
	parts := strings.Split(raw, string(os.PathListSeparator))
	kept := make([]string, 0, len(parts))
	for _, p := range parts {
		trimmed := strings.TrimSpace(p)
		if trimmed == "" || trimmed == "$PATH" || trimmed == "${PATH}" {
			continue
		}
		kept = append(kept, trimmed)
	}
	return strings.Join(kept, string(os.PathListSeparator))
}

func formatUnixPathExport(entries string) string {
	clean := stripUnixPathRef(entries)
	if clean == "" {
		return ""
	}
	// 始终保留系统现有 $PATH，避免覆盖登录 Shell 的默认命令搜索路径。
	return clean + ":$PATH"
}

func (s *SystemEnvStore) split() (string, map[string]string, error) {
	rawBytes, err := os.ReadFile(s.ProfilePath)
	if os.IsNotExist(err) {
		return "", map[string]string{}, nil
	}
	if err != nil {
		return "", nil, err
	}
	text := string(rawBytes)
	vals := map[string]string{}
	bIdx := strings.Index(text, profileBegin)
	eIdx := strings.Index(text, profileEnd)
	if bIdx >= 0 && eIdx > bIdx {
		inner := text[bIdx+len(profileBegin) : eIdx]
		for _, line := range strings.Split(inner, "\n") {
			m := exportLineRe.FindStringSubmatch(strings.TrimSpace(line))
			if len(m) != 3 {
				continue
			}
			key := m[1]
			rawVal := strings.TrimSpace(m[2])
			val := rawVal
			if strings.HasPrefix(rawVal, `"`) && strings.HasSuffix(rawVal, `"`) {
				if unq, uErr := strconv.Unquote(rawVal); uErr == nil {
					val = unq
				} else if len(rawVal) >= 2 {
					val = rawVal[1 : len(rawVal)-1]
				}
			} else if strings.HasPrefix(rawVal, `'`) && strings.HasSuffix(rawVal, `'`) && len(rawVal) >= 2 {
				val = rawVal[1 : len(rawVal)-1]
			}
			if key == "PATH" {
				val = stripUnixPathRef(val)
				if val == "" {
					continue
				}
			}
			vals[key] = val
		}
		after := eIdx + len(profileEnd)
		if after < len(text) && text[after] == '\n' {
			after++
		}
		text = text[:bIdx] + text[after:]
	}
	return text, vals, nil
}

func (s *SystemEnvStore) resolveTargetAndMode() (string, os.FileMode) {
	target := s.ProfilePath
	mode := os.FileMode(0o644)
	if lfi, err := os.Lstat(target); err == nil {
		if lfi.Mode()&os.ModeSymlink != 0 {
			if resolved, rErr := filepath.EvalSymlinks(target); rErr == nil && resolved != "" {
				target = resolved
			}
		}
		if fi, sErr := os.Stat(target); sErr == nil {
			if perm := fi.Mode().Perm(); perm != 0 {
				mode = perm
			}
		}
	}
	return target, mode
}

func (s *SystemEnvStore) write(rest string, vals map[string]string) error {
	var block string
	if len(vals) > 0 {
		keys := make([]string, 0, len(vals))
		for k := range vals {
			if k == "PATH" && stripUnixPathRef(vals[k]) == "" {
				continue
			}
			keys = append(keys, k)
		}
		sort.Strings(keys)
		if len(keys) > 0 {
			var b strings.Builder
			b.WriteString(profileBegin + "\n")
			for _, k := range keys {
				v := vals[k]
				if k == "PATH" {
					v = formatUnixPathExport(v)
				}
				fmt.Fprintf(&b, "export %s=%q\n", k, v)
			}
			b.WriteString(profileEnd + "\n")
			block = b.String()
		}
	}
	if rest != "" && !strings.HasSuffix(rest, "\n") {
		rest += "\n"
	}
	target, mode := s.resolveTargetAndMode()
	return safety.WriteFileAtomic(target, []byte(rest+block), mode)
}

func (s *SystemEnvStore) GetUser(name string) (string, bool, error) {
	_, vals, err := s.split()
	if err != nil {
		return "", false, err
	}
	v, ok := vals[name]
	return v, ok, nil
}

func (s *SystemEnvStore) SetUser(name, value string) error {
	rest, vals, err := s.split()
	if err != nil {
		return err
	}
	if name == "PATH" {
		clean := stripUnixPathRef(value)
		if clean == "" {
			delete(vals, name)
			return s.write(rest, vals)
		}
		value = clean
	}
	vals[name] = value
	return s.write(rest, vals)
}

func (s *SystemEnvStore) DeleteUser(name string) error {
	rest, vals, err := s.split()
	if err != nil {
		return err
	}
	delete(vals, name)
	return s.write(rest, vals)
}

func (s *SystemEnvStore) ListUser() (map[string]string, error) {
	_, vals, err := s.split()
	return vals, err
}

func (s *SystemEnvStore) ListMachine() (map[string]string, error) {
	return map[string]string{}, nil
}

func (s *SystemEnvStore) Broadcast() {}
