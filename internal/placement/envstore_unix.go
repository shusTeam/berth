//go:build !windows

package placement

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"berth/internal/safety"
)

const (
	profileBegin = "# >>> berth environment >>>"
	profileEnd   = "# <<< berth environment <<<"
)

var exportLineRe = regexp.MustCompile(`^export ([A-Za-z_][A-Za-z0-9_]*)="(.*)"$`)

type SystemEnvStore struct {
	ProfilePath string
}

func NewSystemEnvStore() EnvStore {
	home, _ := os.UserHomeDir()
	return &SystemEnvStore{ProfilePath: filepath.Join(home, ".zprofile")}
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
			if len(m) == 3 {
				vals[m[1]] = m[2]
			}
		}
		after := eIdx + len(profileEnd)
		if after < len(text) && text[after] == '\n' {
			after++
		}
		text = text[:bIdx] + text[after:]
	}
	return text, vals, nil
}

func (s *SystemEnvStore) write(rest string, vals map[string]string) error {
	var block string
	if len(vals) > 0 {
		keys := make([]string, 0, len(vals))
		for k := range vals {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		var b strings.Builder
		b.WriteString(profileBegin + "\n")
		for _, k := range keys {
			fmt.Fprintf(&b, "export %s=%q\n", k, vals[k])
		}
		b.WriteString(profileEnd + "\n")
		block = b.String()
	}
	if rest != "" && !strings.HasSuffix(rest, "\n") {
		rest += "\n"
	}
	return safety.WriteFileAtomic(s.ProfilePath, []byte(rest+block), 0o600)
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
