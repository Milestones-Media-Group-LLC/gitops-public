# gitops-public

An open-source collection of **composable GitHub Actions GitOps patterns**: content-addressed tree-gate CI caching, fork-safe Modified Git Flow branch policies, a FIFO rebase merge queue, batched release trains, SemVer RC auto-tagging, and cross-platform Rust release pipelines.

Every workflow and action runs directly on standard GitHub-hosted runners (`ubuntu-latest`, `macos-latest`, `windows-latest`) with zero third-party runtime dependencies, zero private container images, and graceful behavior on external fork pull requests.

**Apache-2.0 · Node.js 22 & Python 3.12 stdlib · Fork-safe**

[Patterns Guide](docs/PATTERNS.md) · [Catalog](catalog.yaml) · [Contributing](CONTRIBUTING.md)

---

## Pattern Inventory

### Reusable Workflow Bricks (`.github/workflows/brick-*.yml`)

| Pattern | Workflow Brick | What it solves |
| --- | --- | --- |
| **Tree-Hash CI Cache** | `brick-tree-gate.yml` + `brick-tree-gate-record.yml` | Skips heavy builds when the exact `git tree` was already verified (`refs/gitops/gate/*`) or on doc-only edits. |
| **Branch Promotion Policy** | `brick-pr-policy.yml` | Enforces `feature -> integration -> main`, blocks `main -> integration` backmerges, and supports external fork PRs cleanly. |
| **FIFO Merge Queue & Rebaser** | `brick-merge-queue.yml` | Serializes queued PR merges and rebases open PRs on trunk pushes without GitHub Enterprise rulesets. |
| **Certified Auto-Promote** | `brick-auto-promote.yml` | Opens/updates `integration -> main` promotion PRs preserving the verified tree and arms Auto-Merge. |
| **Batched Release Train** | `brick-release-train.yml` | Cuts promotion runs on commit thresholds, schedules, or manual overrides while honoring `train:hold` labels. |
| **SemVer RC Auto-Tagger** | `brick-rc-autotag.yml` | Computes and pushes the next `vX.Y.Z-rc.N` tag (`version-file` or `tag-driven`) on `main`. |
| **Cross-Platform Rust Release** | `brick-rust-release.yml` | Builds `linux`/`macos`/`windows` binaries, runs a smoke verification command, packages archives + `SHA256SUMS.txt`, and publishes GitHub Releases. |
| **Rust & Go CI Checks** | `brick-rust-check.yml`, `brick-go-check.yml` | Hosted-runner `rustfmt`/`clippy`/`test`/`wasm32-wasip1` and `go vet`/`go test -race` checks. |

### Composite Actions (`actions/`) & Utilities (`scripts/`)

| Action | Underlying Script | Purpose |
| --- | --- | --- |
| `actions/tree-gate` | [`scripts/js/tree_gate.js`](scripts/js/tree_gate.js) | Tree-SHA gate lookup and idempotent ref marker recording |
| `actions/pr-policy` | [`scripts/js/pr_policy.js`](scripts/js/pr_policy.js) | Modified Git Flow & fork-branch policy evaluator |
| `actions/merge-queue` | [`scripts/js/merge_queue.js`](scripts/js/merge_queue.js) | FIFO queue & trunk-push auto-rebaser |
| `actions/auto-promote` | [`scripts/js/auto_promote.js`](scripts/js/auto_promote.js) | `integration -> main` promotion helper |
| `actions/ci-gate` | [`scripts/js/ci_gate.js`](scripts/js/ci_gate.js) | Fail-closed `needs` quality gate aggregator with Markdown summary |
| `actions/artifact-manifest` | [`scripts/js/artifact_manifest.js`](scripts/js/artifact_manifest.js) | Build-once SHA-256 artifact manifest & verification |
| `actions/rc-autotag` | [`scripts/py/release_tagger.py`](scripts/py/release_tagger.py) | SemVer tag computation & polyglot version sync |
| `actions/verify-versions` | [`scripts/py/release_tagger.py`](scripts/py/release_tagger.py) | `VERSION` / `Cargo.toml` / `pubspec.yaml` / `pyproject.toml` parity check |
| `actions/mint-sync-token` | — | Optional GitHub App installation token minting with `GITHUB_TOKEN` fallback |

Ready-to-use GitHub ruleset JSON definitions (`resources/rulesets/`) and starter caller workflows (`resources/workflows/`) are also included, along with a dry-run-first configurator in [`scripts/sh/configure_github.sh`](scripts/sh/configure_github.sh).

---

## Quick Usage Examples

### 1. Fork-safe PR Branch Policy + Tree-Gate CI

```yaml
jobs:
  enforce-branch-policy:
    uses: Milestones-Media-Group-LLC/gitops-public/.github/workflows/brick-pr-policy.yml@main

  tree:
    uses: Milestones-Media-Group-LLC/gitops-public/.github/workflows/brick-tree-gate.yml@main
    with:
      name: ci-heavy
      enabled: ${{ vars.LAYERED_CI == 'true' }}

  test:
    needs: tree
    if: needs.tree.outputs.hit != 'true' && (github.event_name != 'pull_request' || needs.tree.outputs.code == 'true')
    uses: Milestones-Media-Group-LLC/gitops-public/.github/workflows/brick-rust-check.yml@main
```

### 2. Cross-Platform Rust Release on `v*` Tags

```yaml
jobs:
  release:
    uses: Milestones-Media-Group-LLC/gitops-public/.github/workflows/brick-rust-release.yml@main
    with:
      package: my-cli
      binary: my-cli
      verify_cmd: "./$BIN --version"
      publish_release: ${{ startsWith(github.ref, 'refs/tags/v') }}
```

## Local Tests

```sh
node --test tests/js/*.test.js
python3 -m unittest discover -s tests/py -p "test_*.py" -v
bash tests/sh/test_scripts.sh
```

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
