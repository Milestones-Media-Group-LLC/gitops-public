import glob
import json
import re
import sys
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "py"))

from release_tagger import parse_base_semver  # noqa: E402

VALID_WORKFLOW_INPUT_TYPES = {"string", "boolean", "number", "choice", "environment"}


class GitopsPublicContractTests(unittest.TestCase):
    def test_version_file_is_strict_semver(self) -> None:
        raw = (ROOT / "VERSION").read_text(encoding="utf-8").strip()
        parse_base_semver(raw)

    def test_rulesets_are_valid_json(self) -> None:
        ruleset_files = sorted((ROOT / "resources" / "rulesets").glob("*.json"))
        self.assertEqual(len(ruleset_files), 2)
        for path in ruleset_files:
            data = json.loads(path.read_text(encoding="utf-8"))
            self.assertTrue({"name", "target", "enforcement", "conditions", "rules"}.issubset(data.keys()))

    def test_catalog_yaml_has_exact_bidirectional_parity(self) -> None:
        catalog = yaml.safe_load((ROOT / "catalog.yaml").read_text(encoding="utf-8"))
        self.assertEqual(catalog.get("version"), 1)

        disk_actions = {p.parent.name: p for p in sorted((ROOT / "actions").glob("*/action.yml"))}
        catalog_actions = {a["id"]: (ROOT / a["path"]) for a in catalog["actions"]}
        self.assertEqual(set(catalog_actions.keys()), set(disk_actions.keys()))

        disk_bricks = {p.stem: p for p in sorted((ROOT / ".github" / "workflows").glob("brick-*.yml"))}
        catalog_bricks = {w["id"]: (ROOT / w["path"]) for w in catalog["workflows"]}
        self.assertEqual(set(catalog_bricks.keys()), set(disk_bricks.keys()))

        disk_rulesets = {f"ruleset-{p.stem}": p for p in sorted((ROOT / "resources" / "rulesets").glob("*.json"))}
        catalog_rulesets = {r["id"]: (ROOT / r["path"]) for r in catalog["rulesets"]}
        self.assertEqual(set(catalog_rulesets.keys()), set(disk_rulesets.keys()))

    def test_composite_actions_and_script_refs(self) -> None:
        action_files = sorted((ROOT / "actions").glob("*/action.yml"))
        self.assertEqual(len(action_files), 10)
        script_ref_re = re.compile(r"\.\./\.\./(scripts/[A-Za-z0-9_./-]+)")

        for path in action_files:
            raw = path.read_text(encoding="utf-8")
            data = yaml.safe_load(raw)
            self.assertEqual(data.get("runs", {}).get("using"), "composite")
            for step in data["runs"]["steps"]:
                if "run" in step:
                    self.assertEqual(step.get("shell"), "bash")
            for match in script_ref_re.findall(raw):
                self.assertTrue((ROOT / match).is_file(), f"Missing script referenced in {path}: {match}")

    def test_reusable_bricks_are_container_free_and_valid(self) -> None:
        brick_files = sorted((ROOT / ".github" / "workflows").glob("brick-*.yml"))
        self.assertEqual(len(brick_files), 10)
        for path in brick_files:
            raw = path.read_text(encoding="utf-8")
            self.assertNotIn("ghcr.io/", raw, f"{path.name} must remain free of private GHCR images")
            self.assertNotIn("Milestones-Media-Group-LLC/gitops/", raw, f"{path.name} must not reference private gitops repo")
            data = yaml.safe_load(raw)
            on_section = data.get("on") if "on" in data else data.get(True)
            self.assertIn("workflow_call", on_section)
            inputs = (on_section["workflow_call"] or {}).get("inputs", {})
            for name, spec in inputs.items():
                self.assertTrue(spec.get("description"), f"{path.name}: input {name} missing description")
                self.assertIn(spec.get("type"), VALID_WORKFLOW_INPUT_TYPES)
            for job_id, job in (data.get("jobs") or {}).items():
                self.assertNotIn("container", job, f"{path.name} job {job_id} must be container-free")
                if "runs-on" in job:
                    self.assertIn("timeout-minutes", job)

    def test_every_workflow_has_timeouts_and_safe_pr_concurrency(self) -> None:
        files = sorted(glob.glob(str(ROOT / ".github/workflows/*.yml")) + glob.glob(str(ROOT / "resources/workflows/*.yml")))
        for path in files:
            name = Path(path).name
            data = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
            for job_id, job in (data.get("jobs") or {}).items():
                if "runs-on" in job:
                    self.assertIn("timeout-minutes", job, f"{name}: job '{job_id}' missing timeout-minutes")
            on_blk = data.get("on") or data.get(True) or {}
            if isinstance(on_blk, dict) and "pull_request" in on_blk and "merge-queue" not in name:
                cip = (data.get("concurrency") or {}).get("cancel-in-progress")
                self.assertTrue(cip is True or (isinstance(cip, str) and "pull_request" in cip))


if __name__ == "__main__":
    unittest.main()
