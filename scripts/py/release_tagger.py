#!/usr/bin/env python3
"""
Milestones Media Group Shared Release Tagger & Polyglot SemVer Utility
=======================================================================
Determines the next Release Candidate (RC) tag (both tag-driven and
VERSION-file-driven), promotes RC tags, and synchronizes/verifies versions
across VERSION, Cargo.toml (including workspace inheritance), Cargo.lock,
Dart/Flutter pubspec.yaml, and Python pyproject.toml manifests.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tomllib
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Set, Tuple

SEMVER_REGEX = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:-(?:rc\.?([1-9]\d*)|dev(?:\.([1-9]\d*))?))?$")
BASE_SEMVER_REGEX = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
WORKSPACE_SEMVER_REGEX = re.compile(r"^(\d+)\.(\d+)\.(\d+)(?:-dev(?:\.[1-9]\d*)?)?$")
PRUNED_DIRS: Set[str] = {
    ".git",
    "build",
    ".dart_tool",
    ".symlinks",
    "ephemeral",
    "target",
    ".venv",
    "__pycache__",
    "node_modules",
    ".scratch",
    "vendor",
    ".pub-cache",
}


def parse_tag(tag: str) -> Optional[Dict]:
    """Parses a Git tag or version string into semver components."""
    cleaned = tag.strip()
    match = SEMVER_REGEX.match(cleaned)
    if not match:
        return None
    major, minor, patch, rc, dev_num = match.groups()
    is_dev = "-dev" in cleaned and rc is None
    return {
        "major": int(major),
        "minor": int(minor),
        "patch": int(patch),
        "rc": int(rc) if rc is not None else None,
        "dev": int(dev_num) if dev_num is not None else (0 if is_dev else None),
        "is_dev": is_dev,
        "raw": cleaned,
    }


def parse_base_semver(raw: str) -> Tuple[int, int, int]:
    """Parses a strict X.Y.Z base version string (or X.Y.Z-dev workspace prerelease)."""
    cleaned = raw.strip()
    m = WORKSPACE_SEMVER_REGEX.match(cleaned)
    if not m:
        raise ValueError(f"Invalid SemVer '{cleaned}' (expected strict X.Y.Z or X.Y.Z-dev)")
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def _run_git(root: Path, args: List[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(root), *args],
        capture_output=True,
        text=True,
        check=False,
    )


def get_git_tags(root: Path) -> List[str]:
    """Fetches all tags matching v* from Git."""
    proc = _run_git(root, ["tag", "-l", "v*"])
    if proc.returncode != 0:
        return []
    return [line.strip() for line in proc.stdout.splitlines() if line.strip()]


def get_head_tags(root: Path, rev: str = "HEAD") -> List[str]:
    """Fetches tags pointing directly to the specified revision."""
    proc = _run_git(root, ["tag", "--points-at", rev])
    if proc.returncode != 0:
        return []
    return [line.strip() for line in proc.stdout.splitlines() if line.strip()]


def _is_full_release(parsed: Dict) -> bool:
    return parsed["rc"] is None and not parsed.get("is_dev", False)


def compute_next_rc(tags: Iterable[str]) -> str:
    """Computes the next Release Candidate tag from existing tags (tag-driven mode)."""
    parsed_tags = [p for p in (parse_tag(t) for t in tags) if p is not None and not p.get("is_dev", False)]

    if not parsed_tags:
        return "v0.1.0-rc.1"

    full_releases = [p for p in parsed_tags if _is_full_release(p)]

    if not full_releases:
        max_base = max(
            parsed_tags,
            key=lambda x: (x["major"], x["minor"], x["patch"]),
        )
        target_base = (max_base["major"], max_base["minor"], max_base["patch"])
        matching_rcs = [
            p["rc"]
            for p in parsed_tags
            if (p["major"], p["minor"], p["patch"]) == target_base and p["rc"] is not None
        ]
        next_rc_num = (max(matching_rcs) + 1) if matching_rcs else 1
        return f"v{target_base[0]}.{target_base[1]}.{target_base[2]}-rc.{next_rc_num}"

    highest_release = max(
        full_releases,
        key=lambda x: (x["major"], x["minor"], x["patch"]),
    )
    target_base = (highest_release["major"], highest_release["minor"] + 1, 0)
    matching_rcs = [
        p["rc"]
        for p in parsed_tags
        if (p["major"], p["minor"], p["patch"]) == target_base and p["rc"] is not None
    ]
    next_rc_num = (max(matching_rcs) + 1) if matching_rcs else 1
    return f"v{target_base[0]}.{target_base[1]}.{target_base[2]}-rc.{next_rc_num}"


def compute_next_rc_from_version_file(
    base_version: str,
    all_tags: Iterable[str],
    point_tags: Iterable[str],
    *,
    allow_head_tagged: bool = False,
) -> Tuple[Optional[str], bool]:
    """
    Computes the next RC tag driven by VERSION (X.Y.Z or X.Y.Z-dev).

    - Returns (None, False) if the target release tag vX.Y.Z already exists or
      HEAD already has a stable tag.
    - Returns (existing_rc, True) if HEAD already carries an RC tag and
      allow_head_tagged is False.
    - Otherwise returns (vX.Y.Z-rc.(max+1), False).
    """
    base_tuple = parse_base_semver(base_version)
    base_str = f"{base_tuple[0]}.{base_tuple[1]}.{base_tuple[2]}"
    parsed_point = [p for p in (parse_tag(t) for t in point_tags) if p is not None]

    if not allow_head_tagged:
        if any(_is_full_release(p) for p in parsed_point):
            return (None, False)
        point_rcs = [p for p in parsed_point if p["rc"] is not None]
        if point_rcs:
            best = max(point_rcs, key=lambda p: (p["major"], p["minor"], p["patch"], p["rc"] or 0))
            return (best["raw"], True)

    parsed_all = [p for p in (parse_tag(t) for t in all_tags) if p is not None]
    release_exists = any(
        _is_full_release(p) and (p["major"], p["minor"], p["patch"]) == base_tuple
        for p in parsed_all
    )
    if release_exists:
        return (None, False)

    matching_rcs = [
        p["rc"]
        for p in parsed_all
        if (p["major"], p["minor"], p["patch"]) == base_tuple and p["rc"] is not None
    ]
    next_num = (max(matching_rcs) + 1) if matching_rcs else 1
    return (f"v{base_str}-rc.{next_num}", False)


def is_prerelease(tag: str) -> bool:
    """Returns True if the tag is a pre-release, dev build, or release candidate."""
    parsed = parse_tag(tag)
    if parsed and (parsed["rc"] is not None or parsed.get("is_dev", False)):
        return True
    lower = tag.lower()
    return "-rc" in lower or "-dev" in lower or "-nightly" in lower


def compute_promoted_release(tags: Iterable[str], rc_tag: Optional[str] = None) -> str:
    """Computes the official production release tag (vX.Y.Z) promoted from an RC tag."""
    if rc_tag:
        parsed = parse_tag(rc_tag)
        if not parsed or parsed["rc"] is None:
            raise ValueError(
                f"Tag '{rc_tag}' is not a valid Release Candidate tag (expected vX.Y.Z-rc.N)"
            )
        return f"v{parsed['major']}.{parsed['minor']}.{parsed['patch']}"

    parsed_rcs = [p for p in (parse_tag(t) for t in tags) if p is not None and p["rc"] is not None]
    if not parsed_rcs:
        raise ValueError("No Release Candidate (vX.Y.Z-rc.N) tags found to promote.")

    latest_rc = max(
        parsed_rcs,
        key=lambda x: (x["major"], x["minor"], x["patch"], x["rc"]),
    )
    return f"v{latest_rc['major']}.{latest_rc['minor']}.{latest_rc['patch']}"


def normalize_semver(version_or_tag: str) -> str:
    """Converts a tag (e.g., v0.1.0-rc.2, v0.2.0-dev.1, 0.2.0-dev, or 0.1.0) into clean SemVer without leading 'v'."""
    parsed = parse_tag(version_or_tag)
    if not parsed:
        raise ValueError(f"Invalid SemVer version or tag: '{version_or_tag}'")
    base = f"{parsed['major']}.{parsed['minor']}.{parsed['patch']}"
    if parsed["rc"] is not None:
        return f"{base}-rc.{parsed['rc']}"
    if parsed.get("is_dev", False):
        if parsed["dev"]:
            return f"{base}-dev.{parsed['dev']}"
        return f"{base}-dev"
    return base


def get_versioned_manifests(root: Path) -> Dict[str, List[Path]]:
    """Recursively discovers version-tracked manifest paths under root, pruning build artifacts."""
    root = root.resolve()
    pubspecs: List[Path] = []
    cargos: List[Path] = []
    cargo_locks: List[Path] = []
    pyprojects: List[Path] = []

    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in PRUNED_DIRS)
        current = Path(dirpath)
        for fname in sorted(filenames):
            fpath = current / fname
            if fname == "pubspec.yaml":
                pubspecs.append(fpath)
            elif fname == "Cargo.toml":
                cargos.append(fpath)
            elif fname == "Cargo.lock":
                cargo_locks.append(fpath)
            elif fname == "pyproject.toml":
                pyprojects.append(fpath)

    return {
        "version_file": [root / "VERSION"],
        "pubspecs": sorted(pubspecs),
        "cargos": sorted(cargos),
        "cargo_locks": sorted(cargo_locks),
        "pyprojects": sorted(pyprojects),
    }


def _rewrite_toml_key(content: str, target_section: str, key: str, new_ver: str) -> Tuple[str, bool]:
    """Rewrites a literal string key within an exact TOML [section] line-by-line (bracket-immune)."""
    lines = content.splitlines(keepends=True)
    current_section = ""
    changed = False
    key_re = re.compile(rf'^(\s*{re.escape(key)}\s*=\s*")([^"]+)(".*)$')
    sec_re = re.compile(r"^\s*\[([^\[\]]+)\]\s*(?:#.*)?$")
    out: List[str] = []
    for line in lines:
        stripped = line.rstrip("\r\n")
        sm = sec_re.match(stripped)
        if sm:
            current_section = sm.group(1).strip()
            out.append(line)
            continue
        if current_section == target_section:
            km = key_re.match(stripped)
            if km:
                ending = line[len(stripped) :]
                out.append(f"{km.group(1)}{new_ver}{km.group(3)}{ending}")
                changed = True
                continue
        out.append(line)
    return "".join(out), changed


def _sync_cargo_lock(lock_path: Path, local_pkg_names: Set[str], new_ver: str) -> bool:
    """Rewrites versions of local workspace [[package]] entries in Cargo.lock without touching external crates."""
    content = lock_path.read_text(encoding="utf-8")
    lines = content.splitlines(keepends=True)

    pkg_header_re = re.compile(r"^\s*\[\[package\]\]\s*(?:#.*)?$")
    other_table_re = re.compile(r"^\s*\[(?:\[[^\[\]]+\]|[^\[\]]+)\]\s*(?:#.*)?$")
    name_re = re.compile(r'^(\s*name\s*=\s*")([^"]+)(".*)$')
    ver_re = re.compile(r'^(\s*version\s*=\s*")([^"]+)(".*)$')
    source_re = re.compile(r"^\s*source\s*=")

    out_lines: List[str] = []
    in_pkg = False
    block_lines: List[str] = []
    old_versions: Dict[str, str] = {}
    changed = False

    def flush_block() -> None:
        nonlocal changed
        if not block_lines:
            return
        pkg_name: Optional[str] = None
        has_source = False
        ver_idx: Optional[int] = None
        old_ver: Optional[str] = None
        ver_prefix = ""
        ver_suffix = ""

        for idx, bline in enumerate(block_lines):
            stripped = bline.rstrip("\r\n")
            if source_re.match(stripped):
                has_source = True
            nm = name_re.match(stripped)
            if nm:
                pkg_name = nm.group(2).strip()
            vm = ver_re.match(stripped)
            if vm:
                ver_idx = idx
                ver_prefix = vm.group(1)
                old_ver = vm.group(2)
                ver_suffix = vm.group(3) + bline[len(stripped) :]

        if not has_source and pkg_name in local_pkg_names and ver_idx is not None and old_ver is not None:
            if old_ver != new_ver:
                block_lines[ver_idx] = f"{ver_prefix}{new_ver}{ver_suffix}"
                old_versions[pkg_name] = old_ver
                changed = True

        out_lines.extend(block_lines)
        block_lines.clear()

    for line in lines:
        stripped = line.rstrip("\r\n")
        if pkg_header_re.match(stripped):
            if in_pkg:
                flush_block()
            in_pkg = True
            block_lines.append(line)
        elif in_pkg and other_table_re.match(stripped):
            flush_block()
            in_pkg = False
            out_lines.append(line)
        elif in_pkg:
            block_lines.append(line)
        else:
            out_lines.append(line)

    if in_pkg:
        flush_block()

    if old_versions:
        for idx, line in enumerate(out_lines):
            updated_line = line
            for pkg_name, old_ver in old_versions.items():
                needle = f'"{pkg_name} {old_ver}"'
                if needle in updated_line:
                    updated_line = updated_line.replace(needle, f'"{pkg_name} {new_ver}"')
                    changed = True
            out_lines[idx] = updated_line

    new_content = "".join(out_lines)
    if changed and new_content != content:
        lock_path.write_text(new_content, encoding="utf-8")
        return True
    return False


def _find_ancestor_workspace_version(
    cargo_path: Path,
    workspace_versions: Dict[Path, str],
) -> Optional[str]:
    """Resolves the nearest ancestor Cargo.toml [workspace.package].version if present."""
    for parent in cargo_path.parents:
        candidate = parent / "Cargo.toml"
        if candidate in workspace_versions:
            return workspace_versions[candidate]
    return None


def _parse_toml_file(path: Path) -> Optional[Dict]:
    """Parses a TOML file using stdlib tomllib; returns None on syntax error."""
    try:
        return tomllib.loads(path.read_text(encoding="utf-8"))
    except (tomllib.TOMLDecodeError, OSError):
        return None


def sync_all_versions(version_or_tag: str, root: Optional[Path] = None) -> Dict[str, str]:
    """Synchronizes VERSION, Dart pubspec.yaml, Rust Cargo.toml/Cargo.lock, and Python pyproject.toml."""
    resolved_root = (root or Path.cwd()).resolve()
    clean_ver = normalize_semver(version_or_tag)
    manifests = get_versioned_manifests(resolved_root)
    updated: Dict[str, str] = {}

    for vfile in manifests["version_file"]:
        vfile.write_text(f"{clean_ver}\n", encoding="utf-8")
        updated[str(vfile.relative_to(resolved_root))] = clean_ver

    pubspec_ver_regex = re.compile(r"^(version:\s*)([^\s#]+)(.*)$", re.MULTILINE)
    for pubspec in manifests["pubspecs"]:
        content = pubspec.read_text(encoding="utf-8")
        if pubspec_ver_regex.search(content):
            new_content = pubspec_ver_regex.sub(rf"\g<1>{clean_ver}\g<3>", content, count=1)
            pubspec.write_text(new_content, encoding="utf-8")
            updated[str(pubspec.relative_to(resolved_root))] = clean_ver

    local_pkg_names: Set[str] = set()
    for cargo in manifests["cargos"]:
        content = cargo.read_text(encoding="utf-8")
        try:
            data = tomllib.loads(content)
        except tomllib.TOMLDecodeError as err:
            raise ValueError(f"Invalid TOML in {cargo}: {err}") from err

        new_content = content
        file_modified = False

        ws_pkg = data.get("workspace", {}).get("package", {})
        if isinstance(ws_pkg, dict) and isinstance(ws_pkg.get("version"), str):
            new_content, changed = _rewrite_toml_key(new_content, "workspace.package", "version", clean_ver)
            if not changed:
                raise ValueError(f"Failed to rewrite [workspace.package].version in {cargo}")
            file_modified = True

        pkg = data.get("package", {})
        if isinstance(pkg, dict):
            pkg_name = pkg.get("name")
            pkg_ver = pkg.get("version")
            if isinstance(pkg_name, str) and (
                isinstance(pkg_ver, str) or (isinstance(pkg_ver, dict) and pkg_ver.get("workspace") is True)
            ):
                local_pkg_names.add(pkg_name.strip())
            if isinstance(pkg_ver, str):
                new_content, changed = _rewrite_toml_key(new_content, "package", "version", clean_ver)
                if not changed:
                    raise ValueError(f"Failed to rewrite [package].version in {cargo}")
                file_modified = True

        if file_modified:
            cargo.write_text(new_content, encoding="utf-8")
            updated[str(cargo.relative_to(resolved_root))] = clean_ver

    for lock_path in manifests["cargo_locks"]:
        if lock_path.exists() and _sync_cargo_lock(lock_path, local_pkg_names, clean_ver):
            updated[str(lock_path.relative_to(resolved_root))] = clean_ver

    for pyproject in manifests["pyprojects"]:
        content = pyproject.read_text(encoding="utf-8")
        try:
            data = tomllib.loads(content)
        except tomllib.TOMLDecodeError as err:
            raise ValueError(f"Invalid TOML in {pyproject}: {err}") from err

        project = data.get("project", {})
        if isinstance(project, dict) and isinstance(project.get("version"), str):
            new_content, changed = _rewrite_toml_key(content, "project", "version", clean_ver)
            if not changed:
                raise ValueError(f"Failed to rewrite [project].version in {pyproject}")
            pyproject.write_text(new_content, encoding="utf-8")
            updated[str(pyproject.relative_to(resolved_root))] = clean_ver

    return updated


def verify_all_versions(
    expected_version_or_tag: Optional[str] = None,
    root: Optional[Path] = None,
) -> Tuple[bool, str, Dict[str, str]]:
    """Verifies that all manifests in the repository share the exact same SemVer version."""
    resolved_root = (root or Path.cwd()).resolve()
    manifests = get_versioned_manifests(resolved_root)
    discovered: Dict[str, str] = {}

    for vfile in manifests["version_file"]:
        if vfile.exists():
            discovered[str(vfile.relative_to(resolved_root))] = vfile.read_text(encoding="utf-8").strip()

    pubspec_ver_regex = re.compile(r"^version:\s*([^\s#]+)", re.MULTILINE)
    for pubspec in manifests["pubspecs"]:
        content = pubspec.read_text(encoding="utf-8")
        m = pubspec_ver_regex.search(content)
        if m:
            discovered[str(pubspec.relative_to(resolved_root))] = m.group(1).strip()

    parsed_cargos: List[Tuple[Path, Optional[Dict]]] = []
    workspace_versions: Dict[Path, str] = {}
    for cargo in manifests["cargos"]:
        data = _parse_toml_file(cargo)
        parsed_cargos.append((cargo, data))
        if isinstance(data, dict):
            ws_ver = data.get("workspace", {}).get("package", {}).get("version")
            if isinstance(ws_ver, str):
                workspace_versions[cargo] = ws_ver.strip()

    cargo_resolved_versions: Dict[Path, str] = {}
    for cargo, data in parsed_cargos:
        rel = str(cargo.relative_to(resolved_root))
        if data is None:
            discovered[rel] = "__INVALID_TOML__"
            continue

        ws_pkg = data.get("workspace", {}).get("package", {})
        has_ws_ver = isinstance(ws_pkg, dict) and isinstance(ws_pkg.get("version"), str)
        pkg = data.get("package", {})
        has_pkg = isinstance(pkg, dict) and bool(pkg)

        if has_ws_ver:
            ws_ver = ws_pkg["version"].strip()
            discovered[rel] = ws_ver
            cargo_resolved_versions[cargo] = ws_ver

        if has_pkg:
            pkg_ver = pkg.get("version")
            pkg_key = f"{rel}#package" if has_ws_ver else rel
            if isinstance(pkg_ver, str):
                resolved = pkg_ver.strip()
                discovered[pkg_key] = resolved
                cargo_resolved_versions[cargo] = resolved
            elif isinstance(pkg_ver, dict) and pkg_ver.get("workspace") is True:
                inherited = _find_ancestor_workspace_version(cargo, workspace_versions)
                if inherited is None:
                    discovered[pkg_key] = "__MISSING_WORKSPACE_VERSION__"
                else:
                    discovered[pkg_key] = inherited
                    cargo_resolved_versions[cargo] = inherited
            else:
                discovered[pkg_key] = "__MISSING_VERSION__"
        elif not has_ws_ver and "workspace" in data:
            discovered[rel] = "__MISSING_WORKSPACE_VERSION__"

    local_pkg_expected: Dict[str, str] = {}
    for cargo, data in parsed_cargos:
        if isinstance(data, dict) and cargo in cargo_resolved_versions:
            pkg = data.get("package", {})
            if isinstance(pkg, dict) and isinstance(pkg.get("name"), str):
                local_pkg_expected[pkg["name"].strip()] = cargo_resolved_versions[cargo]

    for lock_path in manifests["cargo_locks"]:
        if not lock_path.exists():
            continue
        rel = str(lock_path.relative_to(resolved_root))
        data = _parse_toml_file(lock_path)
        if data is None:
            discovered[rel] = "__INVALID_TOML__"
            continue
        packages = data.get("package", [])
        if not isinstance(packages, list):
            discovered[rel] = "__LOCKFILE_VERSION_DRIFT__"
            continue
        matched = [
            pkg
            for pkg in packages
            if isinstance(pkg, dict)
            and "source" not in pkg
            and isinstance(pkg.get("name"), str)
            and pkg["name"].strip() in local_pkg_names_set(local_pkg_expected)
        ]
        if local_pkg_expected and not matched:
            discovered[rel] = "__LOCKFILE_VERSION_DRIFT__"
            continue
        if not matched:
            continue
        matched_vers: Set[str] = set()
        drift = False
        for pkg in matched:
            ver = pkg.get("version")
            name = pkg["name"].strip()
            if not isinstance(ver, str) or ver.strip() != local_pkg_expected[name]:
                drift = True
                break
            matched_vers.add(ver.strip())
        if drift or len(matched_vers) != 1:
            discovered[rel] = "__LOCKFILE_VERSION_DRIFT__"
        else:
            discovered[rel] = next(iter(matched_vers))

    for pyproject in manifests["pyprojects"]:
        rel = str(pyproject.relative_to(resolved_root))
        data = _parse_toml_file(pyproject)
        if data is None:
            discovered[rel] = "__INVALID_TOML__"
            continue

        project = data.get("project", {})
        if not isinstance(project, dict):
            discovered[rel] = "__MISSING_PROJECT_TABLE__"
            continue

        if isinstance(project.get("version"), str):
            discovered[rel] = project["version"].strip()
        elif "version" in (project.get("dynamic") or []):
            maturin_manifest = data.get("tool", {}).get("maturin", {}).get("manifest-path")
            cargo_candidate = (
                (pyproject.parent / maturin_manifest).resolve()
                if isinstance(maturin_manifest, str)
                else (pyproject.parent / "Cargo.toml").resolve()
            )
            matched_ver = None
            for cargo_path, resolved_ver in cargo_resolved_versions.items():
                if cargo_path.resolve() == cargo_candidate:
                    matched_ver = resolved_ver
                    break
            discovered[rel] = matched_ver if matched_ver is not None else "__MISSING_MATURIN_CARGO_VERSION__"
        else:
            discovered[rel] = "__MISSING_VERSION__"

    if expected_version_or_tag:
        target = normalize_semver(expected_version_or_tag)
    elif "VERSION" in discovered:
        if parse_tag(discovered["VERSION"]) is None:
            return (False, "__INVALID_VERSION__", discovered)
        target = normalize_semver(discovered["VERSION"])
    elif discovered:
        first_val = next(iter(discovered.values()))
        if parse_tag(first_val) is None:
            return (False, "__INVALID_VERSION__", discovered)
        target = normalize_semver(first_val)
    else:
        return (False, "__NO_MANIFESTS__", discovered)

    mismatches = {k: v for k, v in discovered.items() if v != target}
    return (len(mismatches) == 0, target, discovered)


def local_pkg_names_set(local_pkg_expected: Dict[str, str]) -> Set[str]:
    return set(local_pkg_expected.keys())


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Shared Milestones Media Group release tagger & polyglot SemVer utility"
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_next = sub.add_parser("next-rc", help="Compute next Release Candidate tag")
    p_next.add_argument("--root", type=Path, default=Path("."))
    p_next.add_argument("--mode", choices=("tag-driven", "version-file"), default="tag-driven")
    p_next.add_argument("--sha", type=str, default="HEAD")
    p_next.add_argument("--allow-head-tagged", action="store_true")
    p_next.add_argument("--format", choices=("plain", "kv", "json"), default="plain")

    p_promote = sub.add_parser("promote-rc", help="Compute production vX.Y.Z tag from an RC tag")
    p_promote.add_argument("rc_tag", nargs="?", default=None)
    p_promote.add_argument("--root", type=Path, default=Path("."))

    p_sync = sub.add_parser("sync-versions", help="Synchronize polyglot manifest versions")
    p_sync.add_argument("version_or_tag", nargs="?", default=None)
    p_sync.add_argument("--root", type=Path, default=Path("."))

    p_verify = sub.add_parser("verify-versions", help="Verify polyglot manifest versions match")
    p_verify.add_argument("expected_version_or_tag", nargs="?", default=None)
    p_verify.add_argument("--root", type=Path, default=Path("."))

    p_pre = sub.add_parser("is-prerelease", help="Check whether tag is a pre-release")
    p_pre.add_argument("tag", type=str)

    p_cur = sub.add_parser("current-version", help="Print highest semver git tag")
    p_cur.add_argument("--root", type=Path, default=Path("."))

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.cmd == "next-rc":
        root = args.root.resolve()
        all_tags = get_git_tags(root)
        point_tags = get_head_tags(root, args.sha)

        if args.mode == "version-file":
            vfile = root / "VERSION"
            if not vfile.is_file():
                print(f"Error: Missing VERSION file at {vfile}", file=sys.stderr)
                return 1
            base_ver = vfile.read_text(encoding="utf-8").strip()
            next_tag, existing = compute_next_rc_from_version_file(
                base_ver,
                all_tags,
                point_tags,
                allow_head_tagged=args.allow_head_tagged,
            )
            if next_tag is None:
                return 0
        else:
            if not args.allow_head_tagged:
                semver_head = [t for t in point_tags if parse_tag(t) is not None]
                if semver_head:
                    print(f"# HEAD already tagged with: {', '.join(semver_head)}", file=sys.stderr)
                    return 0
            next_tag = compute_next_rc(all_tags)
            existing = False

        if args.format == "kv":
            print(f"tag={next_tag}")
            print(f"existing={'true' if existing else 'false'}")
        elif args.format == "json":
            print(json.dumps({"tag": next_tag, "existing": existing}))
        else:
            print(next_tag)
        return 0

    if args.cmd == "promote-rc":
        root = args.root.resolve()
        all_tags = get_git_tags(root)
        try:
            print(compute_promoted_release(all_tags, args.rc_tag))
            return 0
        except ValueError as err:
            print(f"Error: {err}", file=sys.stderr)
            return 1

    if args.cmd == "sync-versions":
        root = args.root.resolve()
        if args.version_or_tag:
            target_ver = args.version_or_tag
        else:
            vfile = root / "VERSION"
            target_ver = vfile.read_text(encoding="utf-8").strip() if vfile.is_file() else "0.1.0"
        try:
            updated = sync_all_versions(target_ver, root=root)
            clean_ver = normalize_semver(target_ver)
            print(f"Synchronized {len(updated)} polyglot manifests to version {clean_ver}:")
            for path, ver in updated.items():
                print(f"  - {path:<42} -> {ver}")
            return 0
        except ValueError as err:
            print(f"Error: {err}", file=sys.stderr)
            return 1

    if args.cmd == "verify-versions":
        root = args.root.resolve()
        try:
            ok, target, discovered = verify_all_versions(args.expected_version_or_tag, root=root)
        except ValueError as err:
            print(f"Error: {err}", file=sys.stderr)
            return 1
        print(f"Polyglot Version Sync Audit (Target: {target})")
        for path, ver in discovered.items():
            mark = "OK" if ver == target else "MISMATCH"
            print(f"  [{mark}] {path:<42} : {ver}")
        if not ok:
            print("\nVersion mismatch detected across manifests.", file=sys.stderr)
            return 1
        print("All discovered manifests are synchronized.")
        return 0

    if args.cmd == "is-prerelease":
        print("true" if is_prerelease(args.tag) else "false")
        return 0

    if args.cmd == "current-version":
        root = args.root.resolve()
        all_tags = get_git_tags(root)
        parsed_tags = [p for p in (parse_tag(t) for t in all_tags) if p is not None]
        if not parsed_tags:
            print("v0.0.0")
            return 0
        highest = max(
            parsed_tags,
            key=lambda x: (x["major"], x["minor"], x["patch"], x["rc"] or 0),
        )
        print(highest["raw"])
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
