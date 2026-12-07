package core

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"berth/internal/placement"
)

func localStorageRoots(home string) []placement.UsageRoot {
	var roots []placement.UsageRoot
	add := func(base, category string, children ...string) {
		if !filepath.IsAbs(base) {
			return
		}
		for _, child := range children {
			roots = append(roots, placement.UsageRoot{Path: filepath.Join(base, child), Category: category})
		}
	}
	switch runtime.GOOS {
	case "windows":
		if home != "" {
			roots = append(roots, placement.UsageRoot{Path: home, Category: "personal"})
		}
		add(os.Getenv("ProgramFiles"), "applications", "")
		add(os.Getenv("ProgramFiles(x86)"), "applications", "")
		add(os.Getenv("ProgramData"), "system", "")
		if localApp := os.Getenv("LOCALAPPDATA"); localApp != "" {
			add(localApp, "applications", "Programs")
			if pkgs, err := os.ReadDir(filepath.Join(localApp, "Packages")); err == nil {
				for _, entry := range pkgs {
					vhdx := filepath.Join(localApp, "Packages", entry.Name(), "LocalState", "ext4.vhdx")
					if _, sErr := os.Stat(vhdx); sErr == nil {
						roots = append(roots, placement.UsageRoot{Path: vhdx, Category: "docker"})
					}
				}
			}
			if wslDir := filepath.Join(localApp, "WSL"); filepath.IsAbs(wslDir) {
				roots = append(roots, placement.UsageRoot{Path: wslDir, Category: "docker"})
			}
		}
		add(os.Getenv("SystemRoot"), "system", "")
		if root := filepath.VolumeName(home); root != "" {
			volRoot := root + string(filepath.Separator)
			add(volRoot, "trash", "$Recycle.Bin")
			add(volRoot, "personal", filepath.Join("Users", "Public"))
			add(volRoot, "system", "Windows.old", "MSOCache", "Intel", "AMD", "NVIDIA")
			add(volRoot, "tool-data", "devtools", "Tools")
		}
	case "darwin":
		// Avoid traversing $HOME, ~/.Trash, /System, or /Library on macOS so we never
		// trigger TCC prompts for Desktop/Documents/Downloads/Photos/Contacts/Containers.
		add("/", "applications", "Applications")
	default:
		if home != "" {
			roots = append(roots, placement.UsageRoot{Path: home, Category: "personal"})
		}
	}
	return roots
}

// measureSpecialSystemFiles accounts for locked root system files (pagefile.sys / hiberfil.sys) via FindFirstFile / Stat.
func measureSpecialSystemFiles(disks []placement.DiskGauge) []placement.VolumeUsage {
	if runtime.GOOS != "windows" {
		return nil
	}
	var out []placement.VolumeUsage
	for _, d := range disks {
		mount := strings.TrimRight(d.Mount, `\/`) + `\`
		var sum uint64
		for _, name := range []string{"pagefile.sys", "hiberfil.sys", "swapfile.sys"} {
			if st, err := os.Stat(filepath.Join(mount, name)); err == nil && !st.IsDir() && st.Size() > 0 {
				sum += uint64(st.Size())
			}
		}
		if sum > 0 {
			out = append(out, placement.VolumeUsage{Mount: d.Mount, Source: mount + "pagefile/hiberfil", Category: "system", Bytes: sum, Status: "complete"})
		}
	}
	return out
}
