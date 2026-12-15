#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: configure_github.sh [options]

Configures standard Milestones Media Group GitHub repository merge settings and
branch rulesets (`integration` and `main`). Defaults to dry-run mode unless
`--apply` is passed.

Options:
  --repo <owner/repo>         Target GitHub repository (auto-detected from origin if omitted)
  --rulesets-dir <dir>        Directory containing integration.json and main.json
                              (default: .github/rulesets)
  --default-branch <branch>   Default branch name (default: integration)
  --require-workflow <file>   Require workflow file on main & integration (repeatable)
  --apply                     Apply PATCH/POST/PUT changes (default: dry-run)
  -h, --help                  Show this help message

Environment:
  GH_BIN                      Override `gh` binary (useful for testing)
EOF
}

GH_BIN="${GH_BIN:-gh}"
REPO=""
RULESETS_DIR=".github/rulesets"
DEFAULT_BRANCH="integration"
APPLY=false
REQUIRED_WORKFLOWS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      [[ $# -ge 2 ]] || { echo "error: --repo requires a value" >&2; exit 2; }
      REPO="$2"
      shift 2
      ;;
    --rulesets-dir)
      [[ $# -ge 2 ]] || { echo "error: --rulesets-dir requires a value" >&2; exit 2; }
      RULESETS_DIR="$2"
      shift 2
      ;;
    --default-branch)
      [[ $# -ge 2 ]] || { echo "error: --default-branch requires a value" >&2; exit 2; }
      DEFAULT_BRANCH="$2"
      shift 2
      ;;
    --require-workflow)
      [[ $# -ge 2 ]] || { echo "error: --require-workflow requires a value" >&2; exit 2; }
      REQUIRED_WORKFLOWS+=("$2")
      shift 2
      ;;
    --apply)
      APPLY=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

detect_repo_from_origin() {
  local remote_url
  remote_url="$(git remote get-url origin 2>/dev/null || true)"
  if [[ -z "$remote_url" ]]; then
    return 1
  fi
  remote_url="${remote_url%.git}"
  if [[ "$remote_url" =~ ^git@github\.com:([^/]+/[^/]+)$ ]]; then
    echo "${BASH_REMATCH[1]}"
    return 0
  fi
  if [[ "$remote_url" =~ ^https?://[^/]+/([^/]+/[^/]+)$ ]]; then
    echo "${BASH_REMATCH[1]}"
    return 0
  fi
  return 1
}

if [[ -z "$REPO" ]]; then
  if ! REPO="$(detect_repo_from_origin)"; then
    echo "error: unable to detect --repo from git origin; pass --repo <owner/repo>" >&2
    exit 2
  fi
fi

if [[ ${#REQUIRED_WORKFLOWS[@]} -eq 0 ]]; then
  REQUIRED_WORKFLOWS=("ci.yml" "pr-policy.yml")
fi

"$GH_BIN" auth status >/dev/null

for branch in main "$DEFAULT_BRANCH"; do
  "$GH_BIN" api "repos/$REPO/branches/$branch" --jq '.name' >/dev/null
  for workflow in "${REQUIRED_WORKFLOWS[@]}"; do
    "$GH_BIN" api "repos/$REPO/contents/.github/workflows/$workflow?ref=$branch" --jq '.name' >/dev/null
  done
done

echo "Target repository: $REPO"
echo "Current repository settings:"
"$GH_BIN" api "repos/$REPO" --jq '{default_branch,allow_merge_commit,allow_rebase_merge,allow_squash_merge,allow_auto_merge,delete_branch_on_merge}'

echo "Current repository rulesets:"
"$GH_BIN" api --paginate "repos/$REPO/rulesets?includes_parents=false" --jq '.[] | {id,name,enforcement}'

if [[ "$APPLY" != "true" ]]; then
  echo "Dry run complete. Re-run with --apply to update repo settings and rulesets from '$RULESETS_DIR'."
  exit 0
fi

"$GH_BIN" api --method PATCH "repos/$REPO" \
  -f "default_branch=$DEFAULT_BRANCH" \
  -F allow_merge_commit=true \
  -F allow_rebase_merge=true \
  -F allow_squash_merge=false \
  -F allow_auto_merge=true \
  -F allow_update_branch=true \
  -F delete_branch_on_merge=false >/dev/null

for pair in "Integration $DEFAULT_BRANCH" 'Main main'; do
  read -r name file <<<"$pair"
  ruleset_file="$RULESETS_DIR/$file.json"
  if [[ ! -f "$ruleset_file" ]]; then
    echo "error: missing ruleset file '$ruleset_file'" >&2
    exit 1
  fi
  ids="$("$GH_BIN" api --paginate "repos/$REPO/rulesets?includes_parents=false" --jq ".[] | select(.name == \"$name\") | .id")"
  if [[ -z "$ids" ]]; then
    "$GH_BIN" api --method POST "repos/$REPO/rulesets" --input "$ruleset_file" --jq '{id,name,enforcement}'
  elif [[ "$ids" =~ ^[0-9]+$ ]]; then
    "$GH_BIN" api --method PUT "repos/$REPO/rulesets/$ids" --input "$ruleset_file" --jq '{id,name,enforcement}'
  else
    echo "error: ambiguous ruleset '$name'; refusing to modify" >&2
    exit 1
  fi
done
