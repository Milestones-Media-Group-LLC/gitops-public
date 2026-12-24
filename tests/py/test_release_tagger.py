#!/usr/bin/env python3
"""Unit tests for shared scripts/py/release_tagger.py."""

import json
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "scripts" / "py"))

import release_tagger  # noqa: E402
from release_tagger import (  # noqa: E402
    compute_next_rc,
    compute_next_rc_from_version_file,
    compute_promoted_release,
    is_prerelease,
    normalize_semver,
    parse_tag,
    sync_all_versions,
    verify_all_versions,
)

SCRIPT_PATH = REPO_ROOT / "scripts" / "py" / "release_tagger.py"


class TestReleaseTagger(unittest.TestCase):
    def test_parse_tag_and_normalize_semver(self) -> None:
        cases = [
            ("v1.0.0", 1, 0, 0, None, "1.0.0"),
            ("1.2.3", 1, 2, 3, None, "1.2.3"),
            ("v0.1.0-rc.1", 0, 1, 0, 1, "0.1.0-rc.1"),
            ("v2.5.1-rc3", 2, 5, 1, 3, "2.5.1-rc.3"),
            ("0.2.0-dev", 0, 2, 0, None, "0.2.0-dev"),
            ("v0.2.0-dev.1", 0, 2, 0, None, "0.2.0-dev.1"),
        ]
        for raw, maj, min_, patch, rc, expected_norm in cases:
            res = parse_tag(raw)
            self.assertIsNotNone(res, f"Failed to parse valid tag: {raw}")
            assert res is not None
            self.assertEqual((res["major"], res["minor"], res["patch"], res["rc"]), (maj, min_, patch, rc))
            self.assertEqual(normalize_semver(raw), expected_norm)

        for bad in ("invalid", "v1", "v1.2", "v1.2.3.4", "v1.2.3-beta", "v0.1.0-rc.0", "v0.2.0-dev.0", ""):
            self.assertIsNone(parse_tag(bad), f"Expected None for invalid tag: {bad}")
            with self.assertRaises(ValueError):
                normalize_semver(bad)

    def test_is_prerelease_and_promote_rc(self) -> None:
        self.assertTrue(is_prerelease("v0.1.0-rc.1"))
        self.assertTrue(is_prerelease("v1.2.3-rc.4"))
        self.assertTrue(is_prerelease("0.2.0-dev"))
        self.assertTrue(is_prerelease("v0.2.0-dev.1"))
        self.assertTrue(is_prerelease("v0.2.0-nightly.20261223"))
        self.assertFalse(is_prerelease("v0.1.0"))
        self.assertEqual(compute_promoted_release([], "v0.2.0-rc.5"), "v0.2.0")
        self.assertEqual(
            compute_promoted_release(["v0.1.0-rc.1", "v0.2.0-dev.1", "v0.2.0-rc.1", "v0.2.0-rc.3"]),
            "v0.2.0",
        )
        with self.assertRaises(ValueError):
            compute_promoted_release(["v0.1.0", "v0.2.0-dev.1"])
        with self.assertRaises(ValueError):
            compute_promoted_release([], "v0.1.0")
        with self.assertRaises(ValueError):
            compute_promoted_release([], "v0.2.0-dev.1")

    def test_compute_next_rc_tag_driven(self) -> None:
        self.assertEqual(compute_next_rc([]), "v0.1.0-rc.1")
        self.assertEqual(compute_next_rc(["v0.1.0-rc.1"]), "v0.1.0-rc.2")
        self.assertEqual(compute_next_rc(["v0.1.0"]), "v0.2.0-rc.1")
        self.assertEqual(compute_next_rc(["v0.1.0", "v0.2.0-dev.1"]), "v0.2.0-rc.1")
        self.assertEqual(compute_next_rc(["v0.1.0", "v0.2.0-rc.1"]), "v0.2.0-rc.2")
        self.assertEqual(compute_next_rc(["v0.1.0", "v0.2.0-rc.1", "v0.2.0"]), "v0.3.0-rc.1")

    def test_compute_next_rc_from_version_file(self) -> None:
        self.assertEqual(compute_next_rc_from_version_file("0.1.0", [], []), ("v0.1.0-rc.1", False))
        self.assertEqual(
            compute_next_rc_from_version_file("0.1.0", ["v0.1.0-rc.1"], []),
            ("v0.1.0-rc.2", False),
        )
        self.assertEqual(
            compute_next_rc_from_version_file("0.1.0", ["v0.1.0-rc.1"], ["v0.1.0-rc.1"]),
            ("v0.1.0-rc.1", True),
        )
        self.assertEqual(
            compute_next_rc_from_version_file("0.1.0", ["v0.1.0"], []),
            (None, False),
        )
        self.assertEqual(
            compute_next_rc_from_version_file("0.2.0", ["v0.1.0", "v0.1.0-rc.2"], []),
            ("v0.2.0-rc.1", False),
        )
        self.assertEqual(
            compute_next_rc_from_version_file("0.2.0-dev", ["v0.1.0", "v0.2.0-dev.1"], ["v0.2.0-dev.1"]),
            ("v0.2.0-rc.1", False),
        )

    def _create_polyglot_workspace(self, root: Path, *, nested_rust: bool = True) -> None:
        (root / "VERSION").write_text("0.1.0\n", encoding="utf-8")
        (root / "dart" / "pkg").mkdir(parents=True)
        (root / "dart" / "pkg" / "pubspec.yaml").write_text(
            "name: mmg_pkg\nversion: 0.1.0\n",
            encoding="utf-8",
        )
        rust_root = (root / "rust") if nested_rust else root
        (rust_root / "crates" / "core-abi").mkdir(parents=True)
        (rust_root / "crates" / "py-ext").mkdir(parents=True)
        (rust_root / "sdk" / "py").mkdir(parents=True)
        (rust_root / "sdk" / "dyn").mkdir(parents=True)

        (rust_root / "Cargo.toml").write_text(
            '[workspace]\n'
            'resolver = "2"\n'
            'members = ["crates/core-abi"]\n'
            'exclude = ["crates/py-ext"]\n\n'
            '[workspace.package]\n'
            'authors = ["MMG"]\n'
            'version = "0.1.0"\n'
            'edition = "2021"\n',
            encoding="utf-8",
        )
        (rust_root / "crates" / "core-abi" / "Cargo.toml").write_text(
            '[package]\n'
            'name = "core-abi"\n'
            'authors = ["MMG"]\n'
            'version.workspace = true\n'
            'edition.workspace = true\n',
            encoding="utf-8",
        )
        (rust_root / "crates" / "py-ext" / "Cargo.toml").write_text(
            '[package]\n'
            'name = "py-ext"\n'
            'keywords = ["ipc"]\n'
            'version = "0.1.0"\n'
            'edition = "2021"\n',
            encoding="utf-8",
        )
        (rust_root / "sdk" / "py" / "pyproject.toml").write_text(
            '[project]\n'
            'name = "mmg-py"\n'
            'version = "0.1.0"\n',
            encoding="utf-8",
        )
        (rust_root / "sdk" / "dyn" / "pyproject.toml").write_text(
            '[project]\n'
            'name = "mmg-dyn"\n'
            'dynamic = ["version"]\n\n'
            '[tool.maturin]\n'
            'manifest-path = "../../crates/py-ext/Cargo.toml"\n',
            encoding="utf-8",
        )
        (rust_root / "Cargo.lock").write_text(
            'version = 4\n\n'
            '[[package]]\n'
            'name = "core-abi"\n'
            'version = "0.1.0"\n\n'
            '[[package]]\n'
            'name = "py-ext"\n'
            'version = "0.1.0"\n'
            'dependencies = [\n'
            ' "core-abi 0.1.0",\n'
            ' "serde",\n'
            ']\n\n'
            '[[package]]\n'
            'name = "serde"\n'
            'version = "1.0.210"\n'
            'source = "registry+https://github.com/rust-lang/crates.io-index"\n',
            encoding="utf-8",
        )

    def test_sync_and_verify_nested_and_root_rust_layouts(self) -> None:
        for nested in (True, False):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                self._create_polyglot_workspace(root, nested_rust=nested)
                updated = sync_all_versions("v0.2.0-rc.4", root=root)
                self.assertIn("VERSION", updated)
                self.assertIn("dart/pkg/pubspec.yaml", updated)
                ok, target, discovered = verify_all_versions(root=root)
                self.assertTrue(ok, f"verify failed (nested={nested}): {discovered}")
                self.assertEqual(target, "0.2.0-rc.4")

                prefix = "rust/" if nested else ""
                lock_data = tomllib.loads((root / f"{prefix}Cargo.lock").read_text(encoding="utf-8"))
                pkgs = {p["name"]: p for p in lock_data["package"]}
                self.assertEqual(pkgs["core-abi"]["version"], "0.2.0-rc.4")
                self.assertEqual(pkgs["py-ext"]["version"], "0.2.0-rc.4")
                self.assertEqual(pkgs["serde"]["version"], "1.0.210")

                sync_all_versions("0.2.0-dev", root=root)
                ok_dev, target_dev, discovered_dev = verify_all_versions(root=root)
                self.assertTrue(ok_dev, f"dev verify failed (nested={nested}): {discovered_dev}")
                self.assertEqual(target_dev, "0.2.0-dev")

    def test_missing_workspace_version_fails_closed_and_detects_drift(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._create_polyglot_workspace(root, nested_rust=False)
            (root / "Cargo.toml").write_text(
                '[workspace]\nmembers = ["crates/core-abi"]\n',
                encoding="utf-8",
            )
            ok, _, discovered = verify_all_versions(root=root)
            self.assertFalse(ok)
            self.assertEqual(discovered["Cargo.toml"], "__MISSING_WORKSPACE_VERSION__")
            self.assertEqual(discovered["crates/core-abi/Cargo.toml"], "__MISSING_WORKSPACE_VERSION__")

    def test_cargo_lock_sync_satisfies_real_cargo_locked(self) -> None:
        cargo_bin = shutil.which("cargo")
        if cargo_bin is None:
            self.skipTest("cargo not found in PATH")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "VERSION").write_text("0.1.0\n", encoding="utf-8")
            (root / "crates" / "crate-a" / "src").mkdir(parents=True)
            (root / "crates" / "crate-b" / "src").mkdir(parents=True)
            (root / "Cargo.toml").write_text(
                '[workspace]\nresolver = "2"\nmembers = ["crates/crate-a", "crates/crate-b"]\n\n'
                '[workspace.package]\nversion = "0.1.0"\nedition = "2021"\n',
                encoding="utf-8",
            )
            (root / "crates" / "crate-b" / "Cargo.toml").write_text(
                '[package]\nname = "crate-b"\nversion.workspace = true\nedition.workspace = true\n',
                encoding="utf-8",
            )
            (root / "crates" / "crate-b" / "src" / "lib.rs").write_text("pub fn b() -> u32 { 1 }\n", encoding="utf-8")
            (root / "crates" / "crate-a" / "Cargo.toml").write_text(
                '[package]\nname = "crate-a"\nversion.workspace = true\nedition.workspace = true\n\n'
                '[dependencies]\ncrate-b = { path = "../crate-b" }\n',
                encoding="utf-8",
            )
            (root / "crates" / "crate-a" / "src" / "lib.rs").write_text(
                "pub fn a() -> u32 { crate_b::b() }\n",
                encoding="utf-8",
            )

            manifest_path = str(root / "Cargo.toml")
            subprocess.run(
                [cargo_bin, "generate-lockfile", "--manifest-path", manifest_path, "--offline"],
                check=True,
                capture_output=True,
                text=True,
            )
            sync_all_versions("v0.1.0-rc.7", root=root)
            meta_res = subprocess.run(
                [cargo_bin, "metadata", "--manifest-path", manifest_path, "--offline", "--locked", "--format-version", "1"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(meta_res.returncode, 0, meta_res.stderr)
            meta = json.loads(meta_res.stdout)
            versions = {pkg["name"]: pkg["version"] for pkg in meta["packages"]}
            self.assertEqual(versions.get("crate-a"), "0.1.0-rc.7")
            self.assertEqual(versions.get("crate-b"), "0.1.0-rc.7")

    def test_cli_end_to_end(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._create_polyglot_workspace(root, nested_rust=False)
            subprocess.run(["git", "-C", str(root), "init", "-b", "main"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(root), "config", "user.name", "Test"], check=True)
            subprocess.run(["git", "-C", str(root), "config", "user.email", "test@mmg.local"], check=True)
            subprocess.run(["git", "-C", str(root), "config", "commit.gpgsign", "false"], check=True)
            subprocess.run(["git", "-C", str(root), "add", "."], check=True)
            subprocess.run(["git", "-C", str(root), "commit", "-m", "init"], check=True, capture_output=True)

            out_kv = subprocess.check_output(
                [sys.executable, str(SCRIPT_PATH), "next-rc", "--root", str(root), "--mode", "version-file", "--format", "kv"],
                text=True,
            )
            self.assertIn("tag=v0.1.0-rc.1", out_kv)
            self.assertIn("existing=false", out_kv)

            subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "sync-versions", "0.3.0", "--root", str(root)],
                check=True,
                capture_output=True,
            )
            subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "verify-versions", "0.3.0", "--root", str(root)],
                check=True,
                capture_output=True,
            )

            pre = subprocess.check_output(
                [sys.executable, str(SCRIPT_PATH), "is-prerelease", "v0.3.0-rc.1"],
                text=True,
            ).strip()
            self.assertEqual(pre, "true")


if __name__ == "__main__":
    unittest.main()
