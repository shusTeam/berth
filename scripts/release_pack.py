#!/usr/bin/env python3
"""Cross-platform release packager for Berth (Windows, macOS, Wails v3 manifest)."""

from __future__ import annotations

import argparse
import datetime
import hashlib
import os
import pathlib
import re
import shutil
import subprocess
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
WAILS_PKG = "github.com/wailsapp/wails/v3/cmd/wails3@v3.1.0"


def run(cmd: list[str], cwd: pathlib.Path = ROOT, env: dict[str, str] | None = None) -> None:
    merged = os.environ.copy()
    merged.setdefault("GOTOOLCHAIN", "auto")
    if env:
        merged.update(env)
    print(f"+ ({cwd}) {' '.join(cmd)}", flush=True)
    subprocess.run(cmd, cwd=str(cwd), env=merged, check=True)


def run_capture(cmd: list[str], cwd: pathlib.Path = ROOT) -> str:
    res = subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True)
    if res.returncode != 0:
        return ""
    return res.stdout.strip()


def clean_version(raw: str) -> str:
    v = raw.strip().lstrip("vV")
    if not v:
        raise SystemExit("version must not be empty")
    return v


def windows_numeric_version(version: str) -> str:
    m = re.match(r"^(\d+)\.(\d+)\.(\d+)", version)
    if not m:
        return "0.1.0.0"
    return f"{m.group(1)}.{m.group(2)}.{m.group(3)}.0"


def git_commit() -> str:
    out = run_capture(["git", "rev-parse", "--short=12", "HEAD"])
    return out or "dev"


def utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def build_frontend_and_sync(skip_frontend: bool) -> None:
    if not skip_frontend:
        pnpm = shutil.which("pnpm") or "pnpm"
        run([pnpm, "--filter", "@berth/frontend", "build"])
    run(["go", "run", "./scripts/sync_assets.go"])


def normalize_public_key_for_ldflags(raw: str) -> str:
    trimmed = raw.strip()
    if not trimmed:
        return ""
    if "BEGIN PUBLIC KEY" in trimmed or "BEGIN " in trimmed:
        lines = [
            line.strip()
            for line in trimmed.splitlines()
            if line.strip() and not line.strip().startswith("-----")
        ]
        return "".join(lines)
    return "".join(trimmed.split())


def build_ldflags(version: str, commit: str, build_time: str, repo: str, pub_key: str, gui: bool) -> str:
    clean_key = normalize_public_key_for_ldflags(pub_key)
    parts = [
        "-s",
        "-w",
        f"-X berth/internal/buildinfo.Version={version}",
        f"-X berth/internal/buildinfo.Commit={commit}",
        f"-X berth/internal/buildinfo.BuildTime={build_time}",
        f"-X berth/internal/buildinfo.ReleaseRepo={repo}",
        f"-X berth/internal/buildinfo.RepositoryURL=https://github.com/{repo}",
    ]
    if clean_key:
        parts.append(f"-X berth/internal/buildinfo.UpdaterPublicKey={clean_key}")
    if gui:
        parts.insert(0, "-H=windowsgui")
    return " ".join(parts)


def find_makensis() -> str | None:
    env_bin = os.environ.get("MAKENSIS_BIN", "").strip()
    if env_bin and pathlib.Path(env_bin).is_file():
        return env_bin
    found = shutil.which("makensis")
    if found:
        return found
    for candidate in [
        r"C:\Program Files (x86)\NSIS\makensis.exe",
        r"C:\Program Files\NSIS\makensis.exe",
    ]:
        if pathlib.Path(candidate).is_file():
            return candidate
    return None


def verify_single_top_level_zip(zip_path: pathlib.Path, expected_top: str) -> None:
    with zipfile.ZipFile(zip_path, "r") as zf:
        names = zf.namelist()
    if not names:
        raise SystemExit(f"empty zip archive: {zip_path}")
    top_entries = {name.split("/", 1)[0] for name in names if name}
    if "__MACOSX" in top_entries:
        raise SystemExit(f"forbidden __MACOSX entry in {zip_path}")
    if top_entries != {expected_top}:
        raise SystemExit(f"unexpected top-level entries in {zip_path}: {sorted(top_entries)} (expected {[expected_top]})")


def pack_windows(args: argparse.Namespace) -> None:
    version = clean_version(args.version)
    commit = args.commit or git_commit()
    build_time = utc_now_iso()
    arch = args.arch
    out_dir = (ROOT / args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    bin_dir = ROOT / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)

    build_frontend_and_sync(args.skip_frontend)

    gui_dir = ROOT / "cmd" / "berth-gui"
    assets_dir = gui_dir / "assets"

    run([
        "go", "run", WAILS_PKG, "generate", "icons",
        "-input", "assets/appicon.png",
        "-windowsfilename", "assets/appicon.ico",
        "-macfilename=",
        "-sizes", "256,128,64,48,32,24,16",
    ], cwd=gui_dir)

    win_ver = windows_numeric_version(version)
    flags = "Prerelease" if "-" in version else ""
    tmpl = (ROOT / "build" / "windows" / "versioninfo.json.tmpl").read_text(encoding="utf-8")
    ver_json = (
        tmpl.replace("{{WIN_VERSION}}", win_ver)
        .replace("{{VERSION}}", version)
        .replace("{{FLAGS}}", flags)
    )
    info_path = assets_dir / "versioninfo.json"
    info_path.write_text(ver_json, encoding="utf-8")

    run([
        "go", "run", WAILS_PKG, "generate", "syso",
        "-arch", arch,
        "-icon", "assets/appicon.ico",
        "-manifest", "assets/berth.exe.manifest",
        "-info", "assets/versioninfo.json",
        "-out", f"berth_windows_{arch}.syso",
    ], cwd=gui_dir)

    com_path = bin_dir / "berth.com"
    exe_path = bin_dir / "berth.exe"

    run([
        "go", "run", "./scripts/embed_cli",
        "-version", version,
        "-commit", commit,
        "-build-time", build_time,
        "-arch", arch,
        "-out-cli", str(com_path),
    ])

    pub_key = args.public_key or os.environ.get("BERTH_UPDATER_PUBLIC_KEY", "").strip()
    ldflags = build_ldflags(version, commit, build_time, args.repo, pub_key, gui=True)
    run([
        "go", "build",
        "-tags", "berth_embed_cli",
        "-trimpath",
        "-ldflags", ldflags,
        "-o", str(exe_path),
        "./cmd/berth-gui",
    ], env={"GOOS": "windows", "GOARCH": arch})

    zip_path = out_dir / f"Berth-{version}-windows-{arch}.zip"
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        zf.write(exe_path, arcname="berth.exe")
    verify_single_top_level_zip(zip_path, "berth.exe")
    print(f"wrote update archive: {zip_path}")

    if args.skip_installer:
        return
    makensis = find_makensis()
    if not makensis:
        msg = "makensis not found; skipped Windows NSIS setup.exe"
        if args.require_installer:
            raise SystemExit(msg)
        print(f"WARNING: {msg}", file=sys.stderr)
        return

    setup_path = out_dir / f"Berth-{version}-windows-{arch}-setup.exe"
    run([
        makensis,
        f"-DARG_VERSION={version}",
        f"-DARG_WIN_VERSION={win_ver}",
        f"-DARG_ARCH={arch}",
        f"-DARG_ICON_PATH={assets_dir / 'appicon.ico'}",
        f"-DARG_EXE_PATH={exe_path}",
        f"-DARG_COM_PATH={com_path}",
        f"-DARG_OUT_FILE={setup_path}",
        str(ROOT / "build" / "windows" / "installer.nsi"),
    ])
    print(f"wrote installer: {setup_path}")


def pack_darwin(args: argparse.Namespace) -> None:
    if sys.platform != "darwin":
        raise SystemExit("macOS packaging must run on macOS (CGO Cocoa/IOKit)")

    version = clean_version(args.version)
    commit = args.commit or git_commit()
    build_time = utc_now_iso()
    arch = args.arch
    out_dir = (ROOT / args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    build_frontend_and_sync(args.skip_frontend)

    stage_root = out_dir / f"_stage_darwin_{arch}"
    if stage_root.exists():
        shutil.rmtree(stage_root)
    stage_root.mkdir(parents=True, exist_ok=True)

    icns_path = stage_root / "icons.icns"
    run([
        "go", "run", WAILS_PKG, "generate", "icons",
        "-input", str(ROOT / "cmd" / "berth-gui" / "assets" / "appicon.png"),
        "-windowsfilename", str(stage_root / "unused.ico"),
        "-macfilename", str(icns_path),
    ])

    app_dir = stage_root / "Berth.app"
    macos_dir = app_dir / "Contents" / "MacOS"
    res_dir = app_dir / "Contents" / "Resources"
    macos_dir.mkdir(parents=True, exist_ok=True)
    res_dir.mkdir(parents=True, exist_ok=True)

    bin_path = macos_dir / "Berth"
    pub_key = args.public_key or os.environ.get("BERTH_UPDATER_PUBLIC_KEY", "").strip()
    ldflags = build_ldflags(version, commit, build_time, args.repo, pub_key, gui=False)
    clang_arch = "arm64" if arch == "arm64" else "x86_64"
    run([
        "go", "build",
        "-trimpath",
        "-ldflags", ldflags,
        "-o", str(bin_path),
        "./cmd/berth-gui",
    ], env={
        "GOOS": "darwin",
        "GOARCH": arch,
        "CGO_ENABLED": "1",
        "CC": f"clang -arch {clang_arch}",
        "CXX": f"clang++ -arch {clang_arch}",
        "CGO_CFLAGS": "-mmacosx-version-min=12.0",
        "CGO_LDFLAGS": "-mmacosx-version-min=12.0",
        "MACOSX_DEPLOYMENT_TARGET": "12.0",
    })
    os.chmod(bin_path, 0o755)

    shutil.copy2(icns_path, res_dir / "icons.icns")
    lproj_root = ROOT / "build" / "darwin" / "lproj"
    if lproj_root.is_dir():
        for lproj_dir in sorted(lproj_root.iterdir()):
            if lproj_dir.is_dir() and lproj_dir.name.endswith(".lproj"):
                dst_lproj = res_dir / lproj_dir.name
                if dst_lproj.exists():
                    shutil.rmtree(dst_lproj)
                shutil.copytree(lproj_dir, dst_lproj)
    plist_tmpl = (ROOT / "build" / "darwin" / "Info.plist.tmpl").read_text(encoding="utf-8")
    plist_body = (
        plist_tmpl.replace("{{PRODUCT_NAME}}", "Berth")
        .replace("{{EXECUTABLE_NAME}}", "Berth")
        .replace("{{BUNDLE_ID}}", "team.shus.berth")
        .replace("{{VERSION}}", version)
        .replace("{{BUILD_VERSION}}", version)
        .replace("{{MIN_MACOS}}", "12.0")
        .replace("{{COPYRIGHT}}", "Copyright (c) shusTeam")
    )
    (app_dir / "Contents" / "Info.plist").write_text(plist_body, encoding="utf-8")

    run(["xattr", "-cr", str(app_dir)])
    sign_identity = os.environ.get("APPLE_SIGN_IDENTITY", "").strip()
    if sign_identity:
        run(["codesign", "--force", "--deep", "--options", "runtime", "--timestamp", "--sign", sign_identity, str(app_dir)])
    else:
        run(["codesign", "--force", "--deep", "--sign", "-", str(app_dir)])
    run(["codesign", "--verify", "--deep", "--strict", str(app_dir)])

    zip_path = out_dir / f"Berth-{version}-darwin-{arch}.zip"
    if zip_path.exists():
        zip_path.unlink()
    run(["ditto", "-c", "-k", "--keepParent", str(app_dir), str(zip_path)])
    verify_single_top_level_zip(zip_path, "Berth.app")
    print(f"wrote macOS update archive: {zip_path}")

    dmg_path = out_dir / f"Berth-{version}-darwin-{arch}.dmg"
    if dmg_path.exists():
        dmg_path.unlink()

    bg_1x = ROOT / "build" / "darwin" / "dmg-background.png"

    dmgbuild_bin = (args.dmgbuild or os.environ.get("DMGBUILD_BIN", "").strip() or shutil.which("dmgbuild") or "").strip()
    if dmgbuild_bin:
        dmg_cmd = [
            dmgbuild_bin,
            "-s", str(ROOT / "build" / "darwin" / "dmgbuild_settings.py"),
            "-D", f"app_path={app_dir}",
            "-D", f"icon_path={icns_path}",
        ]
        if bg_1x.is_file():
            dmg_cmd.extend(["-D", f"background_path={bg_1x}"])
        dmg_cmd.extend(["Berth", str(dmg_path)])
        run(dmg_cmd)
    else:
        if args.require_pretty_dmg:
            raise SystemExit("dmgbuild not found; cannot build styled Retina DMG")
        dmg_stage = out_dir / f"_dmg_darwin_{arch}"
        if dmg_stage.exists():
            shutil.rmtree(dmg_stage)
        dmg_stage.mkdir(parents=True, exist_ok=True)
        run(["ditto", str(app_dir), str(dmg_stage / "Berth.app")])
        os.symlink("/Applications", dmg_stage / "Applications")
        shutil.copy2(icns_path, dmg_stage / ".VolumeIcon.icns")
        if shutil.which("SetFile"):
            run(["SetFile", "-a", "C", str(dmg_stage)])
        run([
            "hdiutil", "create",
            "-volname", "Berth",
            "-srcfolder", str(dmg_stage),
            "-ov",
            "-format", "UDZO",
            str(dmg_path),
        ])
        shutil.rmtree(dmg_stage, ignore_errors=True)

    if sign_identity:
        run(["codesign", "--force", "--timestamp", "--sign", sign_identity, str(dmg_path)])
        notary_profile = os.environ.get("APPLE_NOTARY_PROFILE", "").strip()
        if notary_profile:
            run(["xcrun", "notarytool", "submit", str(dmg_path), "--keychain-profile", notary_profile, "--wait"])
            run(["xcrun", "stapler", "staple", str(dmg_path)])

    shutil.rmtree(stage_root, ignore_errors=True)
    print(f"wrote macOS DMG installer: {dmg_path}")


def pack_manifest(args: argparse.Namespace) -> None:
    version = clean_version(args.version)
    target_dir = pathlib.Path(args.dir).resolve()
    if not target_dir.is_dir():
        raise SystemExit(f"directory does not exist: {target_dir}")

    channel = args.channel
    if channel == "auto":
        channel = "rc" if "-" in version else "stable"

    release_files = sorted(
        p for p in target_dir.iterdir()
        if p.is_file() and p.suffix.lower() in {".zip", ".exe", ".dmg"}
    )
    if not release_files:
        raise SystemExit(f"no release artifacts found in {target_dir}")

    sums_lines = []
    for p in release_files:
        h = hashlib.sha256()
        with p.open("rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                h.update(chunk)
        sums_lines.append(f"{h.hexdigest()}  {p.name}")
    sums_path = target_dir / "SHA256SUMS.txt"
    sums_path.write_text("\n".join(sums_lines) + "\n", encoding="utf-8")
    print(f"wrote checksums: {sums_path}")

    update_zips = [
        str(p) for p in release_files
        if p.suffix.lower() == ".zip" and "-setup." not in p.name.lower()
    ]
    if not update_zips:
        raise SystemExit(f"no update .zip payloads found in {target_dir}")

    manifest_path = target_dir / "manifest.json"
    wails_cmd = ["go", "run", "-tags", "purego", WAILS_PKG] if sys.platform.startswith("linux") else ["go", "run", WAILS_PKG]
    cmd = [
        *wails_cmd, "updater", "manifest",
        "-version", version,
        "-channel", channel,
        "-name", f"Berth {version}",
        "-output", str(manifest_path),
    ]
    if args.notes_file:
        cmd.extend(["-notes-file", args.notes_file])
    key_path = args.key or os.environ.get("BERTH_UPDATER_PRIVATE_KEY_FILE", "").strip()
    if key_path:
        cmd.extend(["-key", key_path])
    cmd.extend(update_zips)
    run(cmd, env={"CGO_ENABLED": "0"})

    verify_cmd = [
        *wails_cmd, "updater", "verify",
        "-manifest", str(manifest_path),
        "-dir", str(target_dir),
    ]
    pub_key = args.public_key or os.environ.get("BERTH_UPDATER_PUBLIC_KEY", "").strip()
    if key_path and not pub_key and pathlib.Path(key_path + ".pub").is_file():
        pub_key = key_path + ".pub"
    if pub_key:
        verify_cmd.extend(["-publickey", pub_key])
    run(verify_cmd, env={"CGO_ENABLED": "0"})
    print(f"verified Wails 3 updater manifest: {manifest_path}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Berth release packager")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_win = sub.add_parser("windows", help="Build Windows binary, update zip, and NSIS installer")
    p_win.add_argument("--version", required=True)
    p_win.add_argument("--commit", default="")
    p_win.add_argument("--arch", default="amd64", choices=["amd64", "arm64"])
    p_win.add_argument("--out", default="dist")
    p_win.add_argument("--repo", default="shusTeam/berth")
    p_win.add_argument("--public-key", default="")
    p_win.add_argument("--skip-frontend", action="store_true")
    p_win.add_argument("--skip-installer", action="store_true")
    p_win.add_argument("--require-installer", action="store_true")
    p_win.set_defaults(func=pack_windows)

    p_mac = sub.add_parser("darwin", help="Build macOS .app, update zip, and DMG installer")
    p_mac.add_argument("--version", required=True)
    p_mac.add_argument("--commit", default="")
    p_mac.add_argument("--arch", default="arm64", choices=["arm64", "amd64"])
    p_mac.add_argument("--out", default="dist")
    p_mac.add_argument("--repo", default="shusTeam/berth")
    p_mac.add_argument("--public-key", default="")
    p_mac.add_argument("--skip-frontend", action="store_true")
    p_mac.add_argument("--dmgbuild", default="")
    p_mac.add_argument("--require-pretty-dmg", action="store_true")
    p_mac.set_defaults(func=pack_darwin)

    p_man = sub.add_parser("manifest", help="Generate SHA256SUMS.txt and Wails 3 manifest.json")
    p_man.add_argument("--version", required=True)
    p_man.add_argument("--dir", required=True)
    p_man.add_argument("--channel", default="auto", choices=["auto", "stable", "rc"])
    p_man.add_argument("--notes-file", default="")
    p_man.add_argument("--key", default="")
    p_man.add_argument("--public-key", default="")
    p_man.set_defaults(func=pack_manifest)

    parsed = parser.parse_args()
    parsed.func(parsed)


if __name__ == "__main__":
    main()
