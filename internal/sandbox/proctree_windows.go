//go:build berth_sandbox && windows

package sandbox

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

// snapshotPPIDs 用一次 toolhelp 快照读取全系统 pid -> ppid 映射，
// 避免逐进程逐次快照导致的 O(n²) 开销。
func snapshotPPIDs() map[int32]int32 {
	out := map[int32]int32{}
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return out
	}
	defer windows.CloseHandle(snap)
	var pe32 windows.ProcessEntry32
	pe32.Size = uint32(unsafe.Sizeof(pe32))
	if err := windows.Process32First(snap, &pe32); err != nil {
		return out
	}
	for {
		out[int32(pe32.ProcessID)] = int32(pe32.ParentProcessID)
		if err := windows.Process32Next(snap, &pe32); err != nil {
			break
		}
	}
	return out
}
