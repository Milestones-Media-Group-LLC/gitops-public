'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const queue = require('../../scripts/js/merge_queue');

function makeCore() {
  const logs = { info: [], warning: [], failed: [] };
  return {
    logs,
    info(msg) {
      logs.info.push(msg);
    },
    warning(msg) {
      logs.warning.push(msg);
    },
    setFailed(msg) {
      logs.failed.push(msg);
    },
  };
}

function makeGithub({
  openPRs = [],
  prByNumber = {},
  enableAutoMergeError = null,
  mergeError = null,
} = {}) {
  const calls = {
    graphql: [],
    comments: [],
    removedLabels: [],
    pullsGet: [],
    merges: [],
    autoMergeEnabled: [],
  };
  return {
    calls,
    async graphql(query, vars) {
      calls.graphql.push({ query, vars });
      if (query.includes('disablePullRequestAutoMerge')) {
        return { disablePullRequestAutoMerge: { pullRequest: { number: 0 } } };
      }
      if (query.includes('enablePullRequestAutoMerge')) {
        if (enableAutoMergeError) {
          throw enableAutoMergeError;
        }
        calls.autoMergeEnabled.push(vars);
        const matching = openPRs.find((p) => p.id === vars.prId);
        if (matching) {
          matching.autoMergeRequest = {
            enabledAt: '2026-12-01T10:00:00Z',
            mergeMethod: vars.mergeMethod || 'REBASE',
          };
        }
        return { enablePullRequestAutoMerge: { pullRequest: { number: matching?.number || 0 } } };
      }
      return {
        repository: {
          pullRequests: {
            nodes: openPRs,
          },
        },
      };
    },
    rest: {
      issues: {
        async createComment(params) {
          calls.comments.push(params);
          return { data: { id: calls.comments.length } };
        },
        async removeLabel(params) {
          calls.removedLabels.push(params);
          return { data: [] };
        },
      },
      pulls: {
        async get({ pull_number }) {
          calls.pullsGet.push(pull_number);
          const pr = prByNumber[pull_number];
          if (!pr) {
            throw new Error(`PR #${pull_number} not found in stub`);
          }
          return { data: pr };
        },
        async merge(params) {
          calls.merges.push(params);
          if (mergeError) {
            throw mergeError;
          }
          return { data: { merged: true } };
        },
      },
    },
  };
}

function makePr(overrides = {}) {
  return {
    number: 10,
    id: 'PR_kwDO10',
    title: 'feat: test PR',
    isDraft: false,
    mergeable: 'MERGEABLE',
    headRefName: 'alice/feature/test-pr',
    headRefOid: 'aaaaaaa111111111111111111111111111111111',
    headRepository: { nameWithOwner: 'Milestones-Media-Group-LLC/demo' },
    baseRefName: 'integration',
    baseRepository: { nameWithOwner: 'Milestones-Media-Group-LLC/demo' },
    author: { login: 'alice' },
    labels: { nodes: [] },
    reviewDecision: 'APPROVED',
    autoMergeRequest: {
      enabledAt: '2026-12-01T10:00:00Z',
      mergeMethod: 'REBASE',
    },
    reviewThreads: { nodes: [{ isResolved: true }] },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              state: 'SUCCESS',
              contexts: { nodes: [] },
            },
          },
        },
      ],
    },
    ...overrides,
  };
}

test('selectQueueCandidates sorts FIFO by enabledAt then PR number and filters ineligible PRs', () => {
  const prs = [
    makePr({ number: 25, headRefName: 'u/feature/later', autoMergeRequest: { enabledAt: '2026-12-01T12:00:00Z' } }),
    makePr({ number: 12, headRefName: 'u/feature/tie-second', autoMergeRequest: { enabledAt: '2026-12-01T10:00:00Z' } }),
    makePr({ number: 11, headRefName: 'u/feature/tie-first', autoMergeRequest: { enabledAt: '2026-12-01T10:00:00Z' } }),
    makePr({ number: 2, baseRefName: 'main', headRefName: 'integration' }),
    makePr({ number: 3, autoMergeRequest: null }),
    makePr({ number: 4, isDraft: true }),
    makePr({ number: 5, headRepository: { nameWithOwner: 'fork/demo' } }),
    makePr({ number: 6, headRefName: 'main' }),
    makePr({ number: 7, headRefName: 'alice/promote/v1.0.0' }),
    makePr({ number: 8, reviewDecision: 'CHANGES_REQUESTED' }),
    makePr({ number: 9, reviewThreads: { nodes: [{ isResolved: false }] } }),
  ];

  const { candidates, skipped } = queue.selectQueueCandidates(prs, { baseRef: 'integration' });
  assert.deepEqual(
    candidates.map((p) => p.number),
    [11, 12, 25]
  );
  assert.deepEqual(
    skipped.map((s) => [s.number, s.reason]),
    [
      [4, 'draft'],
      [5, 'fork'],
      [6, 'protected_or_promotion_branch'],
      [7, 'protected_or_promotion_branch'],
      [8, 'changes_requested'],
      [9, 'unresolved_review_threads'],
    ]
  );
});

test('findFailedRequiredCheck respects latest CheckRun retry, StatusContext errors, and requiredChecks filter', () => {
  const prRetryPassed = makePr({
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: [
                  {
                    __typename: 'CheckRun',
                    name: 'Unit Tests',
                    status: 'COMPLETED',
                    conclusion: 'FAILURE',
                    startedAt: '2026-12-01T10:00:00Z',
                    detailsUrl: 'https://example.test/1',
                  },
                  {
                    __typename: 'CheckRun',
                    name: 'Unit Tests',
                    status: 'COMPLETED',
                    conclusion: 'SUCCESS',
                    startedAt: '2026-12-01T10:05:00Z',
                    detailsUrl: 'https://example.test/2',
                  },
                  {
                    __typename: 'CheckRun',
                    name: 'Lint',
                    status: 'IN_PROGRESS',
                    conclusion: null,
                    startedAt: '2026-12-01T10:06:00Z',
                  },
                ],
              },
            },
          },
        },
      ],
    },
  });
  assert.equal(queue.findFailedRequiredCheck(prRetryPassed, null), null);
  assert.equal(queue.findFailedRequiredCheck(prRetryPassed, []), null);

  const prNonRequiredFailure = makePr({
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: [
                  {
                    __typename: 'CheckRun',
                    name: 'Optional Preview',
                    status: 'COMPLETED',
                    conclusion: 'TIMED_OUT',
                    startedAt: '2026-12-01T10:00:00Z',
                    detailsUrl: 'https://example.test/preview',
                  },
                  {
                    __typename: 'StatusContext',
                    context: 'ci/external',
                    state: 'ERROR',
                    targetUrl: 'https://example.test/ext',
                  },
                ],
              },
            },
          },
        },
      ],
    },
  });

  // Filtered out when requiredChecks excludes them
  assert.equal(queue.findFailedRequiredCheck(prNonRequiredFailure, ['Unit Tests']), null);
  // Matches CheckRun when unfiltered (null or [])
  assert.deepEqual(queue.findFailedRequiredCheck(prNonRequiredFailure, null), {
    name: 'Optional Preview',
    conclusion: 'TIMED_OUT',
    detailsUrl: 'https://example.test/preview',
  });
  // Matches StatusContext when filtered specifically
  assert.deepEqual(queue.findFailedRequiredCheck(prNonRequiredFailure, ['ci/external']), {
    name: 'ci/external',
    conclusion: 'ERROR',
    detailsUrl: 'https://example.test/ext',
  });
});

test('rebaseSinglePR handles up_to_date, fork skip, protected branch, head_moved, clean rebase, and conflict', async () => {
  const core = makeCore();
  const github = makeGithub();

  // 1. Fork skipped
  const forkRes = await queue.rebaseSinglePR({
    github,
    core,
    runGit: () => '',
    owner: 'org',
    repo: 'repo',
    pr: makePr({ headRepository: { nameWithOwner: 'other/repo' } }),
  });
  assert.deepEqual(forkRes, { status: 'skipped', reason: 'fork' });

  // 2. Protected branch refused with comment when replyIfUpToDate=true
  const protRes = await queue.rebaseSinglePR({
    github,
    core,
    runGit: () => '',
    owner: 'org',
    repo: 'repo',
    pr: makePr({ headRefName: 'main' }),
    replyIfUpToDate: true,
  });
  assert.deepEqual(protRes, { status: 'skipped', reason: 'protected' });
  assert.match(github.calls.comments.at(-1).body, /protected trunk branch/);

  // 3. Up-to-date
  const upToDateRes = await queue.rebaseSinglePR({
    github,
    core,
    runGit: (args) => {
      if (args[0] === 'rev-list') return '0';
      return '';
    },
    owner: 'org',
    repo: 'repo',
    pr: makePr(),
    replyIfUpToDate: true,
  });
  assert.deepEqual(upToDateRes, { status: 'up_to_date', behindCount: 0 });
  assert.match(github.calls.comments.at(-1).body, /already strictly up-to-date/);

  // 4. Head moved yields when isQueue=true
  const movedRes = await queue.rebaseSinglePR({
    github,
    core,
    runGit: (args) => {
      if (args[0] === 'rev-parse') return 'bbbbbbb222222222222222222222222222222222';
      return '';
    },
    owner: 'org',
    repo: 'repo',
    pr: makePr(),
    isQueue: true,
  });
  assert.deepEqual(movedRes, { status: 'head_moved' });

  // 5. Clean rebase with github-app omits GITHUB_TOKEN warning
  const gitCalls = [];
  const rebasedRes = await queue.rebaseSinglePR({
    github,
    core,
    runGit: (args) => {
      gitCalls.push(args);
      if (args[0] === 'rev-parse' && args[1] === '--short' && args[2] === 'HEAD') return 'new1234';
      if (args[0] === 'rev-parse' && args[1] === '--short') return 'base567';
      if (args[0] === 'rev-parse') return 'aaaaaaa111111111111111111111111111111111';
      if (args[0] === 'rev-list') return '3';
      return '';
    },
    owner: 'org',
    repo: 'repo',
    pr: makePr(),
    isQueue: true,
    tokenSource: 'github-app',
  });
  assert.deepEqual(rebasedRes, {
    status: 'rebased',
    newSha: 'new1234',
    baseSha: 'base567',
    behindCount: 3,
  });
  assert.doesNotMatch(github.calls.comments.at(-1).body, /Using default `GITHUB_TOKEN`/);

  // 6. Conflict aborts rebase, disables auto-merge, comments, and sets failed when failOnConflict=true
  const conflictGitCalls = [];
  const conflictRes = await queue.rebaseSinglePR({
    github,
    core,
    runGit: (args) => {
      conflictGitCalls.push(args);
      if (args[0] === 'rev-parse') return 'aaaaaaa111111111111111111111111111111111';
      if (args[0] === 'rev-list') return '1';
      if (args[0] === 'rebase' && args[1] === 'origin/integration') {
        throw new Error('CONFLICT (content): Merge conflict');
      }
      return '';
    },
    owner: 'org',
    repo: 'repo',
    pr: makePr({ number: 77, id: 'PR_77' }),
    isQueue: true,
    failOnConflict: true,
  });
  assert.equal(conflictRes.status, 'conflict');
  assert.ok(conflictGitCalls.some((c) => c[0] === 'rebase' && c[1] === '--abort'));
  assert.ok(github.calls.graphql.some((g) => g.vars.prId === 'PR_77'));
  assert.match(github.calls.comments.at(-1).body, /Merge Queue Evicted/);
  assert.equal(core.logs.failed.length, 1);
});

test('reconcileQueue handles ignored_base, empty, failedRun eviction, required_check_failed, waiting, and conflict advance', async () => {
  const core = makeCore();

  // ignored_base
  const ignored = await queue.reconcileQueue({
    github: makeGithub(),
    core,
    runGit: () => '',
    owner: 'org',
    repo: 'repo',
    baseRef: 'develop',
    eventName: 'push',
  });
  assert.deepEqual(ignored, { action: 'ignored_base', baseRef: 'develop' });

  // empty
  const empty = await queue.reconcileQueue({
    github: makeGithub({ openPRs: [] }),
    core,
    runGit: () => '',
    owner: 'org',
    repo: 'repo',
    baseRef: 'integration',
    eventName: 'push',
  });
  assert.deepEqual(empty, { action: 'empty', evicted: [] });

  // failedRun evicts PR #1 and proceeds to PR #2 which is waiting
  const pr1 = makePr({
    number: 1,
    id: 'PR_1',
    headRefName: 'u/feature/one',
    headRefOid: '1111111000000000000000000000000000000000',
    autoMergeRequest: { enabledAt: '2026-12-01T09:00:00Z' },
  });
  const pr2 = makePr({
    number: 2,
    id: 'PR_2',
    headRefName: 'u/feature/two',
    headRefOid: '2222222000000000000000000000000000000000',
    autoMergeRequest: { enabledAt: '2026-12-01T10:00:00Z' },
  });
  const ghEvict = makeGithub({ openPRs: [pr1, pr2] });
  const evictRes = await queue.reconcileQueue({
    github: ghEvict,
    core,
    runGit: (args) => {
      if (args[0] === 'rev-parse') return pr2.headRefOid;
      if (args[0] === 'rev-list') return '0';
      return '';
    },
    owner: 'org',
    repo: 'repo',
    baseRef: 'integration',
    eventName: 'workflow_run',
    failedRun: {
      headSha: pr1.headRefOid,
      workflowName: 'CI',
      conclusion: 'FAILURE',
      htmlUrl: 'https://example.test/run/1',
    },
  });
  assert.deepEqual(evictRes, {
    action: 'waiting',
    headPr: 2,
    evicted: [{ number: 1, reason: 'workflow_run_failed' }],
  });

  // Solo failing check on non-workflow_run does NOT evict (allows re-run), whereas workflow_run DOES evict
  const failingPr = makePr({
    number: 3,
    id: 'PR_3',
    headRefOid: '3333333000000000000000000000000000000000',
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: [
                  {
                    __typename: 'CheckRun',
                    name: 'CI',
                    status: 'COMPLETED',
                    conclusion: 'FAILURE',
                    startedAt: '2026-12-01T10:00:00Z',
                  },
                ],
              },
            },
          },
        },
      ],
    },
  });
  const ghSolo = makeGithub({ openPRs: [failingPr] });
  const soloPushRes = await queue.reconcileQueue({
    github: ghSolo,
    core,
    runGit: (args) => (args[0] === 'rev-parse' ? failingPr.headRefOid : args[0] === 'rev-list' ? '0' : ''),
    owner: 'org',
    repo: 'repo',
    baseRef: 'integration',
    eventName: 'push',
  });
  assert.equal(soloPushRes.action, 'waiting');
  assert.equal(soloPushRes.evicted.length, 0);

  const soloWfRes = await queue.reconcileQueue({
    github: ghSolo,
    core,
    runGit: (args) => (args[0] === 'rev-parse' ? failingPr.headRefOid : args[0] === 'rev-list' ? '0' : ''),
    owner: 'org',
    repo: 'repo',
    baseRef: 'integration',
    eventName: 'workflow_run',
  });
  assert.deepEqual(soloWfRes, {
    action: 'all_evicted',
    evicted: [{ number: 3, reason: 'required_check_failed' }],
  });
});

test('handleEvent routes issue_comment, pull_request labeled, workflow_dispatch pr_number, and check_suite', async () => {
  const core = makeCore();
  const pr42 = makePr({ number: 42, headRefName: 'u/feature/forty-two' });
  const github = makeGithub({ openPRs: [], prByNumber: { 42: pr42 } });

  // Non-collaborator ignored
  const nonCollab = await queue.handleEvent({
    github,
    core,
    runGit: () => '',
    context: {
      eventName: 'issue_comment',
      repo: { owner: 'org', repo: 'repo' },
      payload: {
        comment: { author_association: 'NONE' },
        issue: { number: 42 },
      },
    },
  });
  assert.equal(nonCollab.action, 'ignored_non_collaborator');

  // Collaborator /rebase runs rebaseSinglePR
  const collab = await queue.handleEvent({
    github,
    core,
    runGit: (args) => (args[0] === 'rev-list' ? '0' : ''),
    context: {
      eventName: 'issue_comment',
      repo: { owner: 'org', repo: 'repo' },
      payload: {
        comment: { author_association: 'OWNER' },
        issue: { number: 42 },
      },
    },
  });
  assert.deepEqual(collab, { status: 'up_to_date', behindCount: 0 });

  // Invalid workflow_dispatch pr_number fails closed
  const badInput = await queue.handleEvent({
    github,
    core,
    runGit: () => '',
    context: {
      eventName: 'workflow_dispatch',
      repo: { owner: 'org', repo: 'repo' },
      payload: { inputs: { pr_number: 'abc' } },
    },
  });
  assert.equal(badInput.action, 'invalid_input');
  assert.equal(core.logs.failed.length, 1);

  // check_suite maps to workflow_run and evicts matching failed headSha
  const failingPr = makePr({
    number: 99,
    id: 'PR_99',
    headRefOid: 'deadbeef00000000000000000000000000000000',
  });
  const ghSuite = makeGithub({ openPRs: [failingPr] });
  const suiteRes = await queue.handleEvent({
    github: ghSuite,
    core: makeCore(),
    runGit: () => '',
    context: {
      eventName: 'check_suite',
      repo: { owner: 'org', repo: 'repo' },
      payload: {
        check_suite: {
          head_sha: failingPr.headRefOid,
          conclusion: 'failure',
          app: { name: 'GitHub Actions' },
          url: 'https://example.test/cs',
        },
      },
    },
  });
  assert.deepEqual(suiteRes, {
    action: 'all_evicted',
    evicted: [{ number: 99, reason: 'workflow_run_failed' }],
  });
});

test('selectAutoRebaseCandidates enforces mode, skips queued/draft/fork/conflicting, and matches bots + labels', () => {
  const prs = [
    makePr({
      number: 30,
      autoMergeRequest: null,
      author: { login: 'app/dependabot' },
      headRefName: 'dependabot/pub/melos-8.10.2',
    }),
    makePr({
      number: 20,
      autoMergeRequest: null,
      author: { login: 'alice' },
      labels: { nodes: [{ name: 'AutoRebase' }] },
      headRefName: 'alice/feat/opted-in',
    }),
    makePr({
      number: 21,
      autoMergeRequest: null,
      author: { login: 'renovate[bot]' },
      headRefName: 'renovate/cargo-all',
    }),
    makePr({
      number: 22,
      autoMergeRequest: null,
      author: { login: 'bob' },
      labels: { nodes: [] },
      headRefName: 'bob/feat/manual-pr',
    }),
    makePr({
      number: 23,
      autoMergeRequest: { enabledAt: '2026-12-01T10:00:00Z' },
      labels: { nodes: [{ name: 'autorebase' }] },
      headRefName: 'alice/feat/queued',
    }),
    makePr({
      number: 24,
      autoMergeRequest: null,
      isDraft: true,
      labels: { nodes: [{ name: 'autorebase' }] },
      headRefName: 'alice/feat/draft',
    }),
    makePr({
      number: 25,
      autoMergeRequest: null,
      headRepository: { nameWithOwner: 'fork/demo' },
      labels: { nodes: [{ name: 'autorebase' }] },
    }),
    makePr({
      number: 26,
      autoMergeRequest: null,
      headRefName: 'main',
      labels: { nodes: [{ name: 'autorebase' }] },
    }),
    makePr({
      number: 27,
      autoMergeRequest: null,
      reviewDecision: 'CHANGES_REQUESTED',
      labels: { nodes: [{ name: 'autorebase' }] },
    }),
    makePr({
      number: 28,
      autoMergeRequest: null,
      mergeable: 'CONFLICTING',
      author: { login: 'dependabot[bot]' },
      headRefName: 'dependabot/cargo/serde-1.0',
    }),
    makePr({
      number: 29,
      autoMergeRequest: null,
      baseRefName: 'main',
      labels: { nodes: [{ name: 'autorebase' }] },
    }),
  ];

  // queue-only skips everything
  assert.deepEqual(queue.selectAutoRebaseCandidates(prs, { baseRef: 'integration', mode: 'queue-only' }), {
    candidates: [],
    skipped: [],
  });

  // labeled-and-bots picks #20, #21, #30 sorted by PR number
  const labeledAndBots = queue.selectAutoRebaseCandidates(prs, {
    baseRef: 'integration',
    mode: 'labeled-and-bots',
    label: 'autorebase',
  });
  assert.deepEqual(
    labeledAndBots.candidates.map((p) => p.number),
    [20, 21, 30]
  );
  assert.deepEqual(
    labeledAndBots.skipped.map((s) => [s.number, s.reason]),
    [
      [22, 'not_opted_in'],
      [23, 'in_merge_queue'],
      [24, 'draft'],
      [25, 'fork'],
      [26, 'protected_or_promotion_branch'],
      [27, 'changes_requested'],
      [28, 'conflicting'],
    ]
  );

  // all-ready picks #20, #21, #22, #30 while still skipping queued/draft/fork/conflicting
  const allReady = queue.selectAutoRebaseCandidates(prs, {
    baseRef: 'integration',
    mode: 'all-ready',
  });
  assert.deepEqual(
    allReady.candidates.map((p) => p.number),
    [20, 21, 22, 30]
  );
});

test('reconcileAutoRebase enforces maxAutoRebases cap, handles up-to-date, and removes autorebase label on conflict', async () => {
  const core = makeCore();

  const prUpToDate = makePr({
    number: 1,
    autoMergeRequest: null,
    headRefName: 'dependabot/pub/a',
    author: { login: 'app/dependabot' },
  });
  const prConflict = makePr({
    number: 2,
    autoMergeRequest: null,
    headRefName: 'alice/feat/conflict',
    labels: { nodes: [{ name: 'autorebase' }] },
  });
  const prRebaseOne = makePr({
    number: 3,
    autoMergeRequest: null,
    headRefName: 'dependabot/pub/b',
    author: { login: 'dependabot[bot]' },
  });
  const prCapped = makePr({
    number: 4,
    autoMergeRequest: null,
    headRefName: 'renovate/c',
    author: { login: 'renovate[bot]' },
  });

  const github = makeGithub({ openPRs: [prUpToDate, prConflict, prRebaseOne, prCapped] });
  let currentHead = '';
  const res = await queue.reconcileAutoRebase({
    github,
    core,
    runGit: (args) => {
      if (args[0] === 'rev-list') {
        return args[2].includes('dependabot/pub/a') ? '0' : '2';
      }
      if (args[0] === 'checkout') {
        currentHead = args[2];
        return '';
      }
      if (args[0] === 'rebase' && args[1] === 'origin/integration' && currentHead === 'alice/feat/conflict') {
        throw new Error('CONFLICT');
      }
      if (args[0] === 'rev-parse' && args[1] === '--short') return 'deadbee';
      return '';
    },
    owner: 'org',
    repo: 'repo',
    baseRef: 'integration',
    autoRebaseMode: 'labeled-and-bots',
    maxAutoRebases: 1,
  });

  assert.equal(res.action, 'rebased');
  assert.deepEqual(res.upToDate, [1]);
  assert.deepEqual(res.conflicts, [{ number: 2, headRefName: 'alice/feat/conflict' }]);
  assert.equal(res.rebased.length, 1);
  assert.equal(res.rebased[0].number, 3);
  assert.deepEqual(res.skipped, [{ number: 4, headRefName: 'renovate/c', reason: 'max_auto_rebases_reached' }]);
  assert.deepEqual(github.calls.removedLabels, [
    { owner: 'org', repo: 'repo', issue_number: 2, name: 'autorebase' },
  ]);
  assert.match(
    github.calls.comments.find((c) => c.issue_number === 2).body,
    /Removed `autorebase` label/
  );
});

test('handleEvent resolves multi-trunk refs and runs auto-rebase on trunk push only', async () => {
  const core = makeCore();

  // Push to refs/heads/main resolves baseRef='main' even when default baseRef='integration'
  const botPrOnMain = makePr({
    number: 10,
    baseRefName: 'main',
    autoMergeRequest: null,
    headRefName: 'dependabot/github_actions/checkout-7',
    author: { login: 'app/dependabot' },
  });
  const ghPush = makeGithub({ openPRs: [botPrOnMain] });
  const pushRes = await queue.handleEvent({
    github: ghPush,
    core,
    runGit: (args) => {
      if (args[0] === 'rev-list') return '4';
      if (args[0] === 'rev-parse' && args[1] === '--short') return 'cafe123';
      return '';
    },
    baseRef: 'integration',
    allowedBaseRefs: ['integration', 'main'],
    context: {
      eventName: 'push',
      ref: 'refs/heads/main',
      repo: { owner: 'org', repo: 'repo' },
      payload: {},
    },
  });

  assert.equal(pushRes.action, 'empty');
  assert.equal(pushRes.autoRebase.action, 'rebased');
  assert.equal(pushRes.autoRebase.rebased[0].number, 10);
  assert.equal(ghPush.calls.graphql[0].vars.base, 'main');

  // pull_request event resolves base ref from pull_request.base.ref and does NOT run autoRebase
  const queuedOnMain = makePr({
    number: 11,
    baseRefName: 'main',
    headRefName: 'alice/fix/main-bug',
    autoMergeRequest: { enabledAt: '2026-12-01T10:00:00Z' },
  });
  const ghPr = makeGithub({ openPRs: [queuedOnMain] });
  const prRes = await queue.handleEvent({
    github: ghPr,
    core: makeCore(),
    runGit: (args) => {
      if (args[0] === 'rev-parse' && args[1] !== '--short') return queuedOnMain.headRefOid;
      if (args[0] === 'rev-list') return '0';
      return '';
    },
    baseRef: 'integration',
    allowedBaseRefs: ['integration', 'main'],
    context: {
      eventName: 'pull_request',
      repo: { owner: 'org', repo: 'repo' },
      payload: {
        action: 'auto_merge_enabled',
        pull_request: {
          number: 11,
          base: { ref: 'main' },
        },
      },
    },
  });

  assert.deepEqual(prRes, { action: 'waiting', headPr: 11, evicted: [] });
  assert.equal(ghPr.calls.graphql[0].vars.base, 'main');
});

test('isAutoArmEligible validates modes and all exclusion guards', () => {
  const readyPr = makePr({ number: 20, autoMergeRequest: null });
  assert.deepEqual(
    queue.isAutoArmEligible(readyPr, { mode: 'off' }),
    { eligible: false, reason: 'disabled' }
  );
  assert.deepEqual(
    queue.isAutoArmEligible(readyPr, { mode: 'invalid-mode' }),
    { eligible: false, reason: 'disabled' }
  );
  assert.deepEqual(
    queue.isAutoArmEligible(readyPr, { mode: 'all-ready' }),
    { eligible: true, reason: null }
  );
  assert.deepEqual(
    queue.isAutoArmEligible(makePr({ autoMergeRequest: null, baseRefName: 'main' }), {
      mode: 'all-ready',
      allowedBases: ['integration'],
    }),
    { eligible: false, reason: 'disallowed_base' }
  );
  assert.deepEqual(
    queue.isAutoArmEligible(makePr({ autoMergeRequest: { enabledAt: '2026-12-01T10:00:00Z' } }), {
      mode: 'all-ready',
    }),
    { eligible: false, reason: 'already_armed' }
  );
  assert.deepEqual(
    queue.isAutoArmEligible(makePr({ autoMergeRequest: null, isDraft: true }), {
      mode: 'all-ready',
    }),
    { eligible: false, reason: 'draft' }
  );
  assert.deepEqual(
    queue.isAutoArmEligible(
      makePr({ autoMergeRequest: null, headRepository: { nameWithOwner: 'fork/demo' } }),
      { mode: 'all-ready' }
    ),
    { eligible: false, reason: 'fork' }
  );
  assert.deepEqual(
    queue.isAutoArmEligible(
      makePr({ autoMergeRequest: null, headRefName: 'ci-bot/promote/integration' }),
      { mode: 'all-ready' }
    ),
    { eligible: false, reason: 'protected_or_promotion_branch' }
  );
  assert.deepEqual(
    queue.isAutoArmEligible(makePr({ autoMergeRequest: null, reviewDecision: 'CHANGES_REQUESTED' }), {
      mode: 'all-ready',
    }),
    { eligible: false, reason: 'changes_requested' }
  );
  assert.deepEqual(
    queue.isAutoArmEligible(
      makePr({ autoMergeRequest: null, reviewThreads: { nodes: [{ isResolved: false }] } }),
      { mode: 'all-ready' }
    ),
    { eligible: false, reason: 'unresolved_review_threads' }
  );
  for (const label of ['do-not-merge', 'Hold', 'manual-merge']) {
    assert.deepEqual(
      queue.isAutoArmEligible(
        makePr({ autoMergeRequest: null, labels: { nodes: [{ name: label }] } }),
        { mode: 'all-ready' }
      ),
      { eligible: false, reason: 'skip_label' }
    );
  }
  assert.deepEqual(
    queue.isAutoArmEligible(makePr({ autoMergeRequest: null, headRefName: 'alice/feat/x' }), {
      mode: 'bots-only',
    }),
    { eligible: false, reason: 'not_bot' }
  );
  assert.deepEqual(
    queue.isAutoArmEligible(
      makePr({
        autoMergeRequest: null,
        headRefName: 'dependabot/cargo/serde-1',
        author: { login: 'dependabot[bot]' },
      }),
      { mode: 'bots-only' }
    ),
    { eligible: true, reason: null }
  );
});

test('handleEvent auto-arms eligible PRs on opened, ready_for_review, and reopened', async () => {
  for (const action of ['opened', 'ready_for_review', 'reopened']) {
    const pr = makePr({
      number: 30,
      id: 'PR_kwDO30',
      autoMergeRequest: null,
      headRefName: 'alice/feature/auto-arm',
    });
    const github = makeGithub({ openPRs: [pr] });
    const core = makeCore();
    const res = await queue.handleEvent({
      github,
      core,
      runGit: () => '',
      autoArmMode: 'all-ready',
      tokenSource: 'github-app',
      context: {
        eventName: 'pull_request',
        repo: { owner: 'org', repo: 'repo' },
        payload: {
          action,
          pull_request: {
            number: 30,
            base: { ref: 'integration' },
          },
        },
      },
    });

    assert.equal(res.action, 'armed', `expected armed on ${action}`);
    assert.equal(res.mergeMethod, 'REBASE');
    assert.deepEqual(github.calls.autoMergeEnabled, [{ prId: 'PR_kwDO30', mergeMethod: 'REBASE' }]);
    assert.equal(core.logs.failed.length, 0);
  }
});

test('handleEvent auto-arm falls back to inline reconcileQueue only for github-token', async () => {
  const queuedBehind = makePr({
    number: 31,
    id: 'PR_kwDO31',
    autoMergeRequest: null,
    headRefName: 'alice/feature/behind',
  });
  const github = makeGithub({ openPRs: [queuedBehind] });
  const core = makeCore();
  const res = await queue.handleEvent({
    github,
    core,
    runGit: (args) => {
      if (args[0] === 'rev-parse' && args[1] === `origin/${queuedBehind.headRefName}`) {
        return queuedBehind.headRefOid;
      }
      if (args[0] === 'rev-list') return '1';
      if (args[0] === 'rev-parse' && args[1] === '--short') return 'beef123';
      return '';
    },
    autoArmMode: 'all-ready',
    tokenSource: 'github-token',
    context: {
      eventName: 'pull_request',
      repo: { owner: 'org', repo: 'repo' },
      payload: {
        action: 'opened',
        pull_request: {
          number: 31,
          base: { ref: 'integration' },
        },
      },
    },
  });

  assert.equal(res.action, 'armed');
  assert.equal(res.queue.action, 'rebased');
  assert.equal(res.queue.headPr, 31);
});

test('enableAutoMerge falls back to direct merge on clean status and warns gracefully on 403', async () => {
  const pr = makePr({
    number: 40,
    id: 'PR_kwDO40',
    autoMergeRequest: null,
    headRefOid: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
  });

  const cleanGh = makeGithub({
    openPRs: [pr],
    enableAutoMergeError: new Error('Pull request is in clean status'),
  });
  const cleanCore = makeCore();
  const cleanRes = await queue.enableAutoMerge(cleanGh, {
    owner: 'org',
    repo: 'repo',
    pr,
    mergeMethod: 'REBASE',
    core: cleanCore,
  });
  assert.deepEqual(cleanRes, { status: 'merged', mergeMethod: 'REBASE' });
  assert.deepEqual(cleanGh.calls.merges, [
    {
      owner: 'org',
      repo: 'repo',
      pull_number: 40,
      merge_method: 'rebase',
      sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    },
  ]);

  const forbiddenGh = makeGithub({
    openPRs: [pr],
    enableAutoMergeError: new Error('Resource not accessible by integration (HTTP 403)'),
  });
  const forbiddenCore = makeCore();
  const forbiddenRes = await queue.enableAutoMerge(forbiddenGh, {
    owner: 'org',
    repo: 'repo',
    pr,
    mergeMethod: 'REBASE',
    core: forbiddenCore,
  });
  assert.equal(forbiddenRes.status, 'error');
  assert.equal(forbiddenCore.logs.failed.length, 0);
  assert.equal(forbiddenCore.logs.warning.length, 1);
  assert.match(forbiddenCore.logs.warning[0], /403/);
});

test('handleEvent never re-arms on auto_merge_disabled or push even with autoArmMode=all-ready', async () => {
  const unarmedPr = makePr({ number: 50, id: 'PR_kwDO50', autoMergeRequest: null });
  const ghDisabled = makeGithub({ openPRs: [unarmedPr] });
  const disabledRes = await queue.handleEvent({
    github: ghDisabled,
    core: makeCore(),
    runGit: () => '',
    autoArmMode: 'all-ready',
    tokenSource: 'github-app',
    context: {
      eventName: 'pull_request',
      repo: { owner: 'org', repo: 'repo' },
      payload: {
        action: 'auto_merge_disabled',
        pull_request: { number: 50, base: { ref: 'integration' } },
      },
    },
  });
  assert.deepEqual(disabledRes, { action: 'empty', evicted: [] });
  assert.equal(ghDisabled.calls.autoMergeEnabled.length, 0);

  const ghPush = makeGithub({ openPRs: [unarmedPr] });
  const pushRes = await queue.handleEvent({
    github: ghPush,
    core: makeCore(),
    runGit: () => '0',
    autoArmMode: 'all-ready',
    autoRebaseMode: 'all-ready',
    tokenSource: 'github-app',
    context: {
      eventName: 'push',
      ref: 'refs/heads/integration',
      repo: { owner: 'org', repo: 'repo' },
      payload: {},
    },
  });
  assert.equal(pushRes.action, 'empty');
  assert.equal(ghPush.calls.autoMergeEnabled.length, 0);
});

function setupMergeCommitPrFixture(headRef = 'stitch/screen-update', { conflictingTrunk = false } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mq-linearize-'));
  const bareDir = path.join(tmpDir, 'origin.git');
  const workDir = path.join(tmpDir, 'work');
  const git = (args, cwd = workDir) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  execFileSync('git', ['init', '--bare', bareDir], { encoding: 'utf8' });
  execFileSync('git', ['clone', bareDir, workDir], { encoding: 'utf8' });
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.com']);
  git(['checkout', '-b', 'integration']);
  fs.writeFileSync(path.join(workDir, 'shared.txt'), 'line1\nline2\nline3\n');
  git(['add', 'shared.txt']);
  git(['commit', '-m', 'chore: seed shared.txt']);
  const base0 = git(['rev-parse', 'HEAD']);
  git(['push', '-u', 'origin', 'integration']);

  git(['checkout', '-b', headRef, base0]);
  fs.writeFileSync(path.join(workDir, 'shared.txt'), 'branch-v1\nline2\nline3\n');
  git(['add', 'shared.txt']);
  git(['commit', '-m', 'feat: initial branch edit']);

  git(['checkout', 'integration']);
  fs.writeFileSync(path.join(workDir, 'shared.txt'), 'trunk-v1\nline2\nline3\n');
  git(['add', 'shared.txt']);
  git(['commit', '-m', 'fix: trunk edit 1']);
  const base1 = git(['rev-parse', 'HEAD']);
  git(['push', 'origin', 'integration']);

  git(['checkout', headRef]);
  try {
    git(['merge', '--no-edit', base1]);
  } catch (_) {
    fs.writeFileSync(path.join(workDir, 'shared.txt'), 'merged-v1\nline2\nline3\n');
    git(['add', 'shared.txt']);
    git(['commit', '-m', 'Merge branch integration into branch']);
  }
  const prHeadSha = git(['rev-parse', 'HEAD']);
  git(['push', '-u', 'origin', headRef]);

  git(['checkout', 'integration']);
  if (conflictingTrunk) {
    fs.writeFileSync(path.join(workDir, 'shared.txt'), 'trunk-v2-conflict\nline2\nline3\n');
    git(['add', 'shared.txt']);
    git(['commit', '-m', 'fix: conflicting trunk edit 2']);
  } else {
    fs.writeFileSync(path.join(workDir, 'other.txt'), 'disjoint trunk advance\n');
    git(['add', 'other.txt']);
    git(['commit', '-m', 'chore: disjoint trunk advance']);
  }
  const baseLatest = git(['rev-parse', 'HEAD']);
  git(['push', 'origin', 'integration']);

  return {
    headRef,
    prHeadSha,
    baseLatest,
    git: (args) => git(args),
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

test('reconcileQueue auto-linearizes clean merge-commit PR via merge-tree + commit-tree without evicting', async () => {
  const fx = setupMergeCommitPrFixture('stitch/levite-card-refresh');
  try {
    const core = makeCore();
    const pr = makePr({
      number: 99,
      title: 'feat(levite): refresh card layout',
      headRefName: fx.headRef,
      headRefOid: fx.prHeadSha,
      baseRefName: 'integration',
      headRepository: { nameWithOwner: 'Milestones-Media-Group-LLC/levite' },
      baseRepository: { nameWithOwner: 'Milestones-Media-Group-LLC/levite' },
    });
    const github = makeGithub({ openPRs: [pr] });

    const res = await queue.reconcileQueue({
      github,
      core,
      runGit: (args) => fx.git(args),
      owner: 'Milestones-Media-Group-LLC',
      repo: 'levite',
      baseRef: 'integration',
      eventName: 'push',
      tokenSource: 'github-app',
    });

    assert.equal(res.action, 'linearized');
    assert.equal(res.headPr, 99);
    assert.deepEqual(res.evicted, []);
    assert.equal(
      github.calls.graphql.filter((c) => c.query.includes('disablePullRequestAutoMerge')).length,
      0
    );

    fx.git(['fetch', 'origin', fx.headRef]);
    const newHead = fx.git(['rev-parse', `origin/${fx.headRef}`]);
    assert.equal(fx.git(['rev-parse', `${newHead}^`]), fx.baseLatest);
    assert.equal(fx.git(['rev-list', '--merges', '--count', `origin/integration..origin/${fx.headRef}`]), '0');
    assert.equal(fx.git(['show', `${newHead}:shared.txt`]), 'merged-v1\nline2\nline3');
    assert.equal(fx.git(['show', `${newHead}:other.txt`]), 'disjoint trunk advance');
    assert.ok(github.calls.comments.some((c) => c.body.includes('Linearized')));
  } finally {
    fx.cleanup();
  }
});

test('reconcileQueue evicts merge-commit PR when merge-tree has real conflicts', async () => {
  const fx = setupMergeCommitPrFixture('stitch/conflicting-pr', { conflictingTrunk: true });
  try {
    const core = makeCore();
    const pr = makePr({
      number: 100,
      headRefName: fx.headRef,
      headRefOid: fx.prHeadSha,
      baseRefName: 'integration',
      headRepository: { nameWithOwner: 'Milestones-Media-Group-LLC/levite' },
      baseRepository: { nameWithOwner: 'Milestones-Media-Group-LLC/levite' },
    });
    const github = makeGithub({ openPRs: [pr] });

    const res = await queue.reconcileQueue({
      github,
      core,
      runGit: (args) => fx.git(args),
      owner: 'Milestones-Media-Group-LLC',
      repo: 'levite',
      baseRef: 'integration',
      eventName: 'push',
      tokenSource: 'github-app',
    });

    assert.equal(res.action, 'all_evicted');
    assert.deepEqual(res.evicted, [{ number: 100, reason: 'rebase_conflict' }]);
    assert.equal(
      github.calls.graphql.filter((c) => c.query.includes('disablePullRequestAutoMerge')).length,
      1
    );
  } finally {
    fx.cleanup();
  }
});

test('rebaseSinglePR respects autoLinearizeMode bots-only and off', async () => {
  const fx = setupMergeCommitPrFixture('alice/feature/human-merge-pr');
  try {
    const resBotsOnly = await queue.rebaseSinglePR({
      github: makeGithub(),
      core: makeCore(),
      runGit: (args) => fx.git(args),
      owner: 'Milestones-Media-Group-LLC',
      repo: 'facetd',
      pr: makePr({
        number: 243,
        headRefName: fx.headRef,
        headRefOid: fx.prHeadSha,
        baseRefName: 'integration',
        headRepository: { nameWithOwner: 'Milestones-Media-Group-LLC/facetd' },
        baseRepository: { nameWithOwner: 'Milestones-Media-Group-LLC/facetd' },
      }),
      isQueue: true,
      autoLinearizeMode: 'bots-only',
      tokenSource: 'github-app',
    });
    assert.equal(resBotsOnly.status, 'conflict');

    const resAll = await queue.rebaseSinglePR({
      github: makeGithub(),
      core: makeCore(),
      runGit: (args) => fx.git(args),
      owner: 'Milestones-Media-Group-LLC',
      repo: 'facetd',
      pr: makePr({
        number: 243,
        headRefName: fx.headRef,
        headRefOid: fx.prHeadSha,
        baseRefName: 'integration',
        headRepository: { nameWithOwner: 'Milestones-Media-Group-LLC/facetd' },
        baseRepository: { nameWithOwner: 'Milestones-Media-Group-LLC/facetd' },
      }),
      isQueue: true,
      autoLinearizeMode: 'all',
      tokenSource: 'github-app',
    });
    assert.equal(resAll.status, 'linearized');
  } finally {
    fx.cleanup();
  }
});

test('handleEvent emits Dependabot secret-isolation warning when tokenSource is github-token', async () => {
  const core = makeCore();
  const github = makeGithub({ openPRs: [] });
  await queue.handleEvent({
    github,
    context: {
      eventName: 'pull_request',
      actor: 'dependabot[bot]',
      repo: { owner: 'Milestones-Media-Group-LLC', repo: 'SHAmen' },
      payload: {
        action: 'synchronize',
        pull_request: {
          number: 156,
          base: { ref: 'integration' },
          head: { ref: 'dependabot/cargo/serde-1.0' },
          user: { login: 'dependabot[bot]' },
        },
      },
    },
    core,
    runGit: () => '',
    tokenSource: 'github-token',
  });

  assert.ok(
    core.logs.warning.some(
      (msg) => msg.includes('Dependabot') && msg.includes('Settings -> Secrets and variables -> Dependabot')
    )
  );
});
