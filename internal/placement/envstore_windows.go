//go:build windows

package placement

import (
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows/registry"
)

type SystemEnvStore struct{}

func NewSystemEnvStore() EnvStore {
	return &SystemEnvStore{}
}

func (s *SystemEnvStore) GetUser(name string) (string, bool, error) {
	k, err := registry.OpenKey(registry.CURRENT_USER, `Environment`, registry.QUERY_VALUE)
	if err != nil {
		return "", false, nil
	}
	defer k.Close()
	val, _, err := k.GetStringValue(name)
	if err == registry.ErrNotExist {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return val, true, nil
}

func (s *SystemEnvStore) SetUser(name, value string) error {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, `Environment`, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	if strings.Contains(value, "%") {
		return k.SetExpandStringValue(name, value)
	}
	return k.SetStringValue(name, value)
}

func (s *SystemEnvStore) DeleteUser(name string) error {
	k, err := registry.OpenKey(registry.CURRENT_USER, `Environment`, registry.SET_VALUE)
	if err != nil {
		return nil
	}
	defer k.Close()
	err = k.DeleteValue(name)
	if err == registry.ErrNotExist {
		return nil
	}
	return err
}

func (s *SystemEnvStore) ListUser() (map[string]string, error) {
	return readRegMap(registry.CURRENT_USER, `Environment`)
}

func (s *SystemEnvStore) ListMachine() (map[string]string, error) {
	return readRegMap(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\Session Manager\Environment`)
}

func (s *SystemEnvStore) Broadcast() {
	user32 := syscall.NewLazyDLL("user32.dll")
	sendMsg := user32.NewProc("SendMessageTimeoutW")
	envPtr, _ := syscall.UTF16PtrFromString("Environment")
	var res uintptr
	_, _, _ = sendMsg.Call(
		0xFFFF,
		0x001A,
		0,
		uintptr(unsafe.Pointer(envPtr)),
		0x0002,
		2000,
		uintptr(unsafe.Pointer(&res)),
	)
}

func readRegMap(root registry.Key, subkey string) (map[string]string, error) {
	out := map[string]string{}
	k, err := registry.OpenKey(root, subkey, registry.QUERY_VALUE)
	if err != nil {
		return out, nil
	}
	defer k.Close()
	names, err := k.ReadValueNames(-1)
	if err != nil {
		return out, nil
	}
	for _, n := range names {
		if v, _, vErr := k.GetStringValue(n); vErr == nil {
			out[n] = v
		}
	}
	return out, nil
}
