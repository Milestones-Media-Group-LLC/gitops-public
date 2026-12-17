# GitOps Patterns

A catalog of the core delivery patterns implemented in `gitops-public`, why each exists, and how the bricks fit together.

---

## 1. Tree-Hash CI Deduplication (`brick-tree-gate` / `actions/tree-gate`)

**Problem:** Rebase-merging a PR or creating a promotion commit changes the commit SHA without changing a single byte of source code, forcing CI to rebuild everything from scratch. Similarly, doc-only edits trigger 10-minute compile matrices.

**Pattern:**
- Compute `git rev-parse HEAD^{tree}` (the canonical content hash of the repository snapshot).
- Check for an existing marker ref (`<prefix>/<gate-name>/<tree-sha>`, default `refs/gitops/gate/<name>/<tree>`) via `git ls-remote --exit-code`.
- Marker refs sit outside `refs/heads/` and `refs/tags/`, so they never clutter branches, tags, or trigger webhooks.
- Once heavy CI passes on a same-repo branch or push, `brick-tree-gate-record` pushes the marker ref idempotently (tolerating concurrent runs that already recorded the identical tree). External fork PRs automatically skip recording.

**Opt-in Safety:** Disabled by default (`enabled != 'true'` always returns `hit=false`). Enable per repository by setting repository variable `LAYERED_CI=true`.

---

## 2. Modified Git Flow & Fork-Safe PR Policy (`brick-pr-policy` / `actions/pr-policy`)

**Problem:** Two-trunk workflows (`integration` -> `main`) break down if contributors accidentally merge `main` back into `integration`, or if external fork contributors are rejected because their branch names don't match internal conventions (`{user}/{type}/{slug}`).

**Pattern:**
- **`main` trunk:** Accepts only same-repository `integration`, `{user}/hotfix/{slug}`, or `{user}/promote/{slug}`. External forks targeting `main` fail with `MAIN_FORK_FORBIDDEN`.
- **`integration` trunk:**
  - Rejects `main` / `master` / `integration` backmerges from within the repository (`BACKMERGE_FORBIDDEN`).
  - Rejects spoofed automation prefixes (`dependabot/`, `renovate/`, `ci-bot/`, etc.) from external forks.
  - Allows external fork contributor branch names when `allow_fork_branches: true` (the default in `brick-pr-policy.yml`), while continuing to enforce `{user}/{type}/{slug}` on same-repository branches.
  - Supports **conditional maintainer review** (`require_maintainer_review: true` via `actions/review-policy` + `pull_request_review` triggers): when enabled alongside native `required_approving_review_count: 0` on `integration`, PRs opened by `exempt_authors` (e.g., repository maintainers and trusted same-repo GitHub App automation bots like `*[bot]` landing via Auto-Merge, protected against external-fork spoofing by `require_same_repo_for_exempt: true`) pass once CI is green, while teammate or external PRs fail closed until a non-author `CODEOWNER` submits a formal `APPROVED` review on the current head commit SHA. Native `main` protection continues to require CODEOWNER review on promotions.

---

## 3. FIFO Auto-Merge Queue & Rebaser (`brick-merge-queue` / `actions/merge-queue`)

**Problem:** Rebasing one PR onto `integration` invalidates every other open PR when strict branch protection is active, causing manual rebase ping-pong.

**Pattern:**
- Maintains a single active queue head PR armed for Auto-Merge.
- Automatically rebases queued PRs, bot PRs, or `autorebase`-labeled PRs onto trunk after each merge (bounded by `max_auto_rebases`).
- Inspects failing checks and evicts PRs whose failures block promotion so the queue never deadlocks.
- Skips external fork PRs cleanly (`head.repo.full_name == github.repository`) so forks never fail write-permission steps.

---

## 4. Certified Trunk Auto-Promotion (`brick-auto-promote` / `brick-release-train`)

**Problem:** Promoting `integration` to `main` via a naive fast-forward or squash loses exact tree equivalence or stalls on stale checks when `main` has release tags/merge commits.

**Pattern:**
- `brick-release-train` counts pending commits (`main..integration`), checks `train:hold` labels and a green push run on the tip of `integration`, and triggers promotion when the batch threshold, schedule, or manual override fires.
- `brick-auto-promote` opens or updates `{user}/promote/integration -> main`, preserves the exact certified `integration^{tree}`, and arms Auto-Merge.

---

## 5. Build-Once Manifests, RC Auto-Tagging & Cross-Platform Releases

**Problem:** Rebuilding artifacts during tagging introduces non-determinism, and hand-rolling Linux/macOS/Windows release archives across every Rust repo duplicates 100+ lines of YAML.

**Pattern:**
- `actions/verify-versions` validates strict SemVer parity across `VERSION`, `Cargo.toml`, `Cargo.lock`, `pubspec.yaml`, and `pyproject.toml`.
- `brick-rc-autotag` computes the next `vX.Y.Z-rc.N` tag on `main` (`version-file` or `tag-driven` mode).
- `actions/artifact-manifest` records exact `sha256` digests pinned to source tree SHAs.
- `brick-rust-release` compiles release binaries across `ubuntu-latest`, `macos-latest`, and `windows-latest`, runs a repo-supplied smoke test (`audit`, `doctor`, integration smoke), packages `.tar.gz`/`.zip` archives with `SHA256SUMS.txt`, and publishes GitHub Releases on `v*` tags.
