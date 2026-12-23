'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { DEFAULT_ALLOWED_TYPES, evaluatePrPolicy } = require('../../scripts/js/pr_policy');

const PR_POLICY_SCRIPT = path.resolve(__dirname, '../../scripts/js/pr_policy.js');
const REPO = 'Milestones-Media-Group-LLC/demo';

test('main allows same-repo integration, hotfix, and promote branches', () => {
  for (const headRef of ['integration', 'jlambright/hotfix/fix-1', 'jlambright/promote/v0.2.0']) {
    const res = evaluatePrPolicy({
      baseRef: 'main',
      headRef,
      headRepo: REPO,
      baseRepo: REPO,
    });
    assert.equal(res.ok, true, `expected ${headRef} -> main to pass: ${res.message}`);
    assert.equal(res.code, 'OK');
  }
});

test('main rejects fork PRs, normal feature branches, bot branches, and traversal', () => {
  const forkRes = evaluatePrPolicy({
    baseRef: 'main',
    headRef: 'integration',
    headRepo: 'fork-user/demo',
    baseRepo: REPO,
  });
  assert.equal(forkRes.ok, false);
  assert.equal(forkRes.code, 'MAIN_FORK_FORBIDDEN');

  for (const badHead of [
    'jlambright/feature/new-thing',
    'dependabot/npm_and_yarn/lodash-4.17.21',
    'jlambright/hotfix/../../etc',
    'jlambright/promote/v1/',
  ]) {
    const res = evaluatePrPolicy({
      baseRef: 'main',
      headRef: badHead,
      headRepo: REPO,
      baseRepo: REPO,
    });
    assert.equal(res.ok, false, `expected ${badHead} -> main to fail`);
    assert.equal(res.code, 'MAIN_SOURCE_FORBIDDEN');
  }
});

test('integration accepts all configured work branch types and nested slugs', () => {
  for (const workType of DEFAULT_ALLOWED_TYPES) {
    const res = evaluatePrPolicy({
      baseRef: 'integration',
      headRef: `alice/${workType}/sub-scope/task-1`,
      headRepo: REPO,
      baseRepo: REPO,
    });
    assert.equal(res.ok, true, `expected ${workType} branch to pass: ${res.message}`);
    assert.equal(res.code, 'OK');
  }
});

test('integration accepts same-repo automated bot branches and rejects fork bot spoofing', () => {
  for (const botBranch of [
    'dependabot/cargo/serde-1.0.210',
    'ci-bot/chore/subrepo-pull-demo-abc1234',
    'renovate/actions-checkout-4.x',
    'stitch/consolidate-watch-modules-jm0-a8bb1f6a-cb1f-47cd-8c58-404d166eb613',
  ]) {
    const okRes = evaluatePrPolicy({
      baseRef: 'integration',
      headRef: botBranch,
      headRepo: REPO,
      baseRepo: REPO,
    });
    assert.equal(okRes.ok, true, `expected same-repo ${botBranch} to pass`);

    const forkBotRes = evaluatePrPolicy({
      baseRef: 'integration',
      headRef: botBranch,
      headRepo: 'attacker/demo',
      baseRepo: REPO,
    });
    assert.equal(forkBotRes.ok, false);
    assert.equal(forkBotRes.code, 'INTEGRATION_BRANCH_INVALID');
  }
});

test('integration accepts gitflow {type}/{slug} branches and common abbreviations', () => {
  for (const gitflowBranch of [
    'feature/new-dashboard',
    'feat/short-name',
    'bugfix/crash-on-load',
    'fix/typo',
    'doc/update-readme',
    'refac/cleanup',
    'ref/simplify-parser',
    'bld/fix-makefile',
    'tests/add-coverage',
    'release/v1.2.0',
    'rel/1.2.0',
    'hotfix/urgent-patch',
    'support/v1.x',
    'alice/feat/nested/task',
    'alice/refac/parser',
    'alice/bld/docker',
    'alice/bugfix/login',
    'alice/release/v2.0.0',
  ]) {
    const res = evaluatePrPolicy({
      baseRef: 'integration',
      headRef: gitflowBranch,
      headRepo: REPO,
      baseRepo: REPO,
    });
    assert.equal(res.ok, true, `expected ${gitflowBranch} -> integration to pass: ${res.message}`);
    assert.equal(res.code, 'OK');
  }
});

test('integration rejects backmerges and malformed branch names', () => {
  for (const backmerge of ['main', 'master', 'integration']) {
    const res = evaluatePrPolicy({
      baseRef: 'integration',
      headRef: backmerge,
      headRepo: REPO,
      baseRepo: REPO,
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'BACKMERGE_FORBIDDEN');
  }

  for (const invalidHead of [
    'my-branch',
    'alice/unknown/slug',
    'alice/feature/',
    'alice/feature/../oops',
    'alice//feature/slug',
    '',
  ]) {
    const res = evaluatePrPolicy({
      baseRef: 'integration',
      headRef: invalidHead,
      headRepo: REPO,
      baseRepo: REPO,
    });
    assert.equal(res.ok, false, `expected '${invalidHead}' to fail`);
    assert.equal(res.code, 'INTEGRATION_BRANCH_INVALID');
  }
});

test('unexpected target base branch fails closed', () => {
  const res = evaluatePrPolicy({
    baseRef: 'develop',
    headRef: 'alice/feature/x',
    headRepo: REPO,
    baseRepo: REPO,
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UNEXPECTED_BASE_BRANCH');
});

test('CLI supports direct flags and GitHub --event-path JSON fixtures', () => {
  const okOut = execFileSync(
    process.execPath,
    [
      PR_POLICY_SCRIPT,
      '--base',
      'integration',
      '--head',
      'jlambright/ci/gitops-repo',
      '--head-repo',
      REPO,
      '--base-repo',
      REPO,
    ],
    { encoding: 'utf8' }
  );
  assert.match(okOut, /Branch policy satisfied/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmg-pr-policy-'));
  try {
    const eventPath = path.join(tmpDir, 'event.json');
    fs.writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          base: { ref: 'integration', repo: { full_name: REPO } },
          head: { ref: 'main', repo: { full_name: REPO } },
        },
      }),
      'utf8'
    );

    assert.throws(
      () => {
        execFileSync(process.execPath, [PR_POLICY_SCRIPT, '--event-path', eventPath], {
          encoding: 'utf8',
          stdio: 'pipe',
        });
      },
      (err) => err.status === 1 && /BACKMERGE_FORBIDDEN/.test(err.stderr)
    );

    const forkOut = execFileSync(
      process.execPath,
      [
        PR_POLICY_SCRIPT,
        '--base',
        'integration',
        '--head',
        'fix-typo',
        '--head-repo',
        'contributor/demo',
        '--base-repo',
        REPO,
        '--allow-fork-branches',
      ],
      { encoding: 'utf8' }
    );
    assert.match(forkOut, /External fork branch policy satisfied/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('allowForkBranches permits contributor branches from external forks into integration while keeping strict main and anti-spoofing guards', () => {
  for (const forkHead of ['fix-bug', 'main', 'feature/custom-flow']) {
    const res = evaluatePrPolicy({
      baseRef: 'integration',
      headRef: forkHead,
      headRepo: 'contributor/demo',
      baseRepo: REPO,
      allowForkBranches: true,
    });
    assert.equal(res.ok, true, `expected fork head ${forkHead} to pass with allowForkBranches`);
  }

  // Fork bot spoofing must remain blocked.
  const botSpoof = evaluatePrPolicy({
    baseRef: 'integration',
    headRef: 'dependabot/cargo/serde-1.0.210',
    headRepo: 'attacker/demo',
    baseRepo: REPO,
    allowForkBranches: true,
  });
  assert.equal(botSpoof.ok, false);
  assert.equal(botSpoof.code, 'INTEGRATION_BRANCH_INVALID');

  // Same-repo branches still require {user}/{type}/{slug} and forbid backmerges.
  const sameRepoPlain = evaluatePrPolicy({
    baseRef: 'integration',
    headRef: 'fix-bug',
    headRepo: REPO,
    baseRepo: REPO,
    allowForkBranches: true,
  });
  assert.equal(sameRepoPlain.ok, false);
  assert.equal(sameRepoPlain.code, 'INTEGRATION_BRANCH_INVALID');

  const sameRepoBackmerge = evaluatePrPolicy({
    baseRef: 'integration',
    headRef: 'main',
    headRepo: REPO,
    baseRepo: REPO,
    allowForkBranches: true,
  });
  assert.equal(sameRepoBackmerge.ok, false);
  assert.equal(sameRepoBackmerge.code, 'BACKMERGE_FORBIDDEN');

  // Fork PRs into main remain strictly forbidden.
  const forkMain = evaluatePrPolicy({
    baseRef: 'main',
    headRef: 'integration',
    headRepo: 'contributor/demo',
    baseRepo: REPO,
    allowForkBranches: true,
  });
  assert.equal(forkMain.ok, false);
  assert.equal(forkMain.code, 'MAIN_FORK_FORBIDDEN');
});


test('merge_group event payload exits 0 without PR metadata', () => {
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-')), 'event.json');
  fs.writeFileSync(f, JSON.stringify({ merge_group: { head_ref: 'refs/heads/gh-readonly-queue/integration/pr-1-abc' } }));
  const r = spawnSync('node', [path.join(__dirname, '../../scripts/js/pr_policy.js'), '--event-path', f]);
  assert.equal(r.status, 0);
});
