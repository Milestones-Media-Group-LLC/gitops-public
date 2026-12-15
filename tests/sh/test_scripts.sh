#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

echo "=== Shell syntax checks (bash -n) ==="
while IFS= read -r sh_file; do
  echo "Checking $sh_file"
  bash -n "$sh_file"
done < <(find "$REPO_ROOT/scripts/sh" "$REPO_ROOT/tests/sh" -type f -name '*.sh' | sort)

echo "=== Testing configure_github.sh CLI ==="
CONFIG_SCRIPT="$REPO_ROOT/scripts/sh/configure_github.sh"

help_out="$(bash "$CONFIG_SCRIPT" --help)"
grep -Fq "Usage: configure_github.sh" <<<"$help_out"

set +e
bash "$CONFIG_SCRIPT" --unknown-flag >/dev/null 2>&1
rc=$?
set -e
if [[ "$rc" -ne 2 ]]; then
  echo "FAIL: expected exit code 2 for unknown flag, got $rc" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

STUB_GH="$TMP_DIR/gh"
GH_LOG="$TMP_DIR/gh.log"
mkdir -p "$TMP_DIR/rulesets"
cp "$REPO_ROOT/resources/rulesets/integration.json" "$TMP_DIR/rulesets/integration.json"
cp "$REPO_ROOT/resources/rulesets/main.json" "$TMP_DIR/rulesets/main.json"

cat >"$STUB_GH" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${STUB_GH_LOG:?}"
if [[ "${1:-}" == "auth" && "${2:-}" == "status" ]]; then
  exit 0
fi
if [[ "${1:-}" == "api" ]]; then
  shift
  all_args="$*"
  if [[ "$all_args" == *"--method POST"* || "$all_args" == *"--method PUT"* || "$all_args" == *"--method PATCH"* ]]; then
    echo '{"id":2,"name":"Main","enforcement":"active"}'
    exit 0
  fi
  for arg in "$@"; do
    case "$arg" in
      repos/*/branches/*) echo "integration"; exit 0 ;;
      repos/*/contents/*) echo "ci.yml"; exit 0 ;;
      repos/*/rulesets*)
        if [[ "$all_args" == *'select(.name == "Integration")'* ]]; then
          echo "1"
        elif [[ "$all_args" == *'select(.name == "Main")'* ]]; then
          echo ""
        else
          echo '{"id":1,"name":"Integration","enforcement":"active"}'
        fi
        exit 0
        ;;
    esac
  done
  echo '{"default_branch":"integration"}'
  exit 0
fi
exit 0
EOF
chmod +x "$STUB_GH"

dry_out="$(
  STUB_GH_LOG="$GH_LOG" GH_BIN="$STUB_GH" \
    bash "$CONFIG_SCRIPT" \
      --repo Milestones-Media-Group-LLC/demo \
      --rulesets-dir "$TMP_DIR/rulesets" \
      --require-workflow ci.yml
)"
grep -Fq "Dry run complete." <<<"$dry_out"
if grep -Fq -- "--method PATCH" "$GH_LOG"; then
  echo "FAIL: dry-run mode must not send PATCH requests" >&2
  exit 1
fi

: > "$GH_LOG"
apply_out="$(
  STUB_GH_LOG="$GH_LOG" GH_BIN="$STUB_GH" \
    bash "$CONFIG_SCRIPT" \
      --repo Milestones-Media-Group-LLC/demo \
      --rulesets-dir "$TMP_DIR/rulesets" \
      --require-workflow ci.yml \
      --apply
)"
grep -Fq "Integration" <<<"$apply_out"
grep -Fq -- "--method PATCH repos/Milestones-Media-Group-LLC/demo" "$GH_LOG"
grep -Fq -- "--method PUT repos/Milestones-Media-Group-LLC/demo/rulesets/1" "$GH_LOG"
grep -Fq -- "--method POST repos/Milestones-Media-Group-LLC/demo/rulesets" "$GH_LOG"

echo "PASS: all shell script checks and configure_github.sh tests succeeded."
