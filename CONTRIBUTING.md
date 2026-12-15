# Contributing to gitops-public

Thank you for contributing! Every action, reusable workflow, script, and template in `gitops-public` must obey these invariants:

1. **Public & container-free:** Workflows and actions must run on standard GitHub-hosted runners (`ubuntu-latest`, `macos-latest`, `windows-latest`) with zero private container images (`ghcr.io`), private repos, or mandatory org secrets.
2. **Fork-safe by default:** Steps requiring repository write permissions or secrets must gracefully skip on external fork pull requests (`github.event.pull_request.head.repo.full_name == github.repository`).
3. **Zero third-party script dependencies:** Shared JS (`scripts/js/*.js`) and Python (`scripts/py/*.py`) utilities use only the Node.js 22 and Python 3.12 standard libraries.
4. **Input hygiene & fail-closed checks:** Validate inputs with strict regexes, enforce `timeout-minutes` on every job, avoid `pull_request.types: [edited]`, and set PR `cancel-in-progress: true`.

## Local Verification

Run the full test suite before opening a PR:

```sh
node --test tests/js/*.test.js
python3 -m unittest discover -s tests/py -p "test_*.py" -v
bash tests/sh/test_scripts.sh
```

By contributing, you agree your contributions are licensed under the [Apache License 2.0](LICENSE).
