//go:build berth_sandbox

package sandbox

import (
	"os"
	"path/filepath"
	"sync"

	"berth/internal/safety"
)

// envStore 以 env.json 为唯一事实来源：每次读取现读磁盘，写入只改单个键后整盘写回。
// Manager 与 journal replay 可能各持一个实例，内存不缓存权威状态，
// 因此后写者不会用过期快照覆盖另一实例已写入的键。
type envStore struct {
	path string
}

// envStoreMu 序列化进程内所有实例的读改写，避免跨实例并发写丢失键。
var envStoreMu sync.Mutex

type envStoreDisk struct {
	User    map[string]string `json:"user"`
	Machine map[string]string `json:"machine"`
}

func defaultMachineEnv() map[string]string {
	return map[string]string{
		"ComSpec": `C:\Windows\System32\cmd.exe`,
		"PATHEXT": ".COM;.EXE;.BAT;.CMD",
		"Path":    `C:\Windows\System32`,
	}
}

func NewEnvStore(stateDir, _ string) (*envStore, error) {
	path := filepath.Join(stateDir, "env.json")
	s := &envStore{path: path}
	envStoreMu.Lock()
	defer envStoreMu.Unlock()
	if _, err := s.loadLocked(); err != nil {
		if !os.IsNotExist(err) {
			return nil, err
		}
		if err := s.saveLocked(envStoreDisk{User: map[string]string{}, Machine: defaultMachineEnv()}); err != nil {
			return nil, err
		}
	}
	return s, nil
}

func (s *envStore) loadLocked() (envStoreDisk, error) {
	var disk envStoreDisk
	if err := safety.ReadJSON(s.path, &disk); err != nil {
		return envStoreDisk{}, err
	}
	if disk.User == nil {
		disk.User = map[string]string{}
	}
	if disk.Machine == nil {
		disk.Machine = map[string]string{}
	}
	return disk, nil
}

func (s *envStore) saveLocked(disk envStoreDisk) error {
	return safety.WriteJSONAtomic(s.path, disk)
}

func (s *envStore) GetUser(name string) (string, bool, error) {
	envStoreMu.Lock()
	defer envStoreMu.Unlock()
	disk, err := s.loadLocked()
	if err != nil {
		return "", false, err
	}
	v, ok := disk.User[name]
	return v, ok, nil
}

func (s *envStore) SetUser(name, value string) error {
	envStoreMu.Lock()
	defer envStoreMu.Unlock()
	disk, err := s.loadLocked()
	if err != nil {
		return err
	}
	disk.User[name] = value
	return s.saveLocked(disk)
}

func (s *envStore) DeleteUser(name string) error {
	envStoreMu.Lock()
	defer envStoreMu.Unlock()
	disk, err := s.loadLocked()
	if err != nil {
		return err
	}
	delete(disk.User, name)
	return s.saveLocked(disk)
}

func (s *envStore) ListUser() (map[string]string, error) {
	envStoreMu.Lock()
	defer envStoreMu.Unlock()
	disk, err := s.loadLocked()
	if err != nil {
		return nil, err
	}
	out := make(map[string]string, len(disk.User))
	for k, v := range disk.User {
		out[k] = v
	}
	return out, nil
}

func (s *envStore) ListMachine() (map[string]string, error) {
	envStoreMu.Lock()
	defer envStoreMu.Unlock()
	disk, err := s.loadLocked()
	if err != nil {
		return nil, err
	}
	out := make(map[string]string, len(disk.Machine))
	for k, v := range disk.Machine {
		out[k] = v
	}
	return out, nil
}

func (s *envStore) Broadcast() {}
