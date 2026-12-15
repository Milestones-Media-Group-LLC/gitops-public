'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const promo = require('../../scripts/js/auto_promote');

function makeCore() {
  const logs = { info: [], warning: [], failed: [] };
  const outputs = {};
  return {
    logs,
    outputs,
    info(msg) {
      logs.info.push(msg);
    },
    warning(msg) {
      logs.warning.push(msg);
    },
    setFailed(msg) {
      logs.failed.push(msg);
    },
    setOutput(key, val) {
      outputs[key] = val;
    },
  };
}

function makeGitRunner(handlers = {}) {
  const commands = [];
  const runGit = (args) => {
    const cmd = args.join(' ');
    commands.push(args);
    for (const [prefix, fn] of Object.entries(handlers)) {
      if (cmd.startsWith(prefix)) {
        return typeof fn === 'function' ? fn(args) : fn;
      }
    }
    return '';
  };
  runGit.commands = commands;
  return runGit;
}

function makeGithub({
  openPRs = [],
  prNodeId = 'PR_node_1',
  graphqlHandler = null,
} = {}) {
  const calls = {
    list: [],
    create: [],
    update: [],
    get: [],
    merge: [],
    graphql: [],
  };
  return {
    calls,
    rest: {
      pulls: {
        async list(params) {
          calls.list.push(params);
          return { data: openPRs };
        },
        async create(params) {
          calls.create.push(params);
          return {
            data: {
              number: 99,
              node_id: prNodeId,
              html_url: 'https://github.com/Milestones-Media-Group-LLC/demo/pull/99',
            },
          };
        },
        async update(params) {
          calls.update.push(params);
          return {
            data: {
              number: params.pull_number,
              node_id: prNodeId,
              html_url: `https://github.com/Milestones-Media-Group-LLC/demo/pull/${params.pull_number}`,
            },
          };
        },
        async get(params) {
          calls.get.push(params);
          return { data: { number: params.pull_number, node_id: prNodeId } };
        },
        async merge(params) {
          calls.merge.push(params);
          return { data: { merged: true, sha: 'deadbeef' } };
        },
      },
    },
    async graphql(query, vars) {
      calls.graphql.push({ query, vars });
      if (graphqlHandler) {
        return graphqlHandler(query, vars);
      }
      return { enablePullRequestAutoMerge: { pullRequest: { number: 99 } } };
    },
  };
}

const CONTEXT = { repo: { owner: 'Milestones-Media-Group-LLC', repo: 'demo' } };
const SHA1 = '1111111111111111111111111111111111111111';
const SHA2 = '2222222222222222222222222222222222222222';
const TREE1 = 'aaaa111111111111111111111111111111111111';
const TREE2 = 'bbbb222222222222222222222222222222222222';

test('validation rejects protected trunks and invalid mergeMethod', async () => {
  for (const badBranch of ['main', 'master', 'integration', 'feature/foo', '']) {
    assert.equal(promo.isValidPromotionBranch(badBranch), false);
    await assert.rejects(
      () =>
        promo.promoteIntegration({
          github: makeGithub(),
          context: CONTEXT,
          core: makeCore(),
          runGit: makeGitRunner(),
          promotionBranch: badBranch,
        }),
      /Invalid promotionBranch/
    );
  }

  assert.equal(promo.isValidPromotionBranch('ci-bot/promote/integration'), true);
  assert.equal(promo.isValidPromotionBranch('jlambright/promote/v1.0.0'), true);

  await assert.rejects(
    () =>
      promo.promoteIntegration({
        github: makeGithub(),
        context: CONTEXT,
        core: makeCore(),
        runGit: makeGitRunner(),
        mergeMethod: 'FAST_FORWARD',
      }),
    /Invalid mergeMethod/
  );
});

test('skips stale targetSha behind origin/integration', async () => {
  const core = makeCore();
  const github = makeGithub();
  const runGit = makeGitRunner({
    'rev-parse origin/integration': SHA2,
    [`rev-parse ${SHA1}^{commit}`]: SHA1,
  });

  const res = await promo.promoteIntegration({
    github,
    context: CONTEXT,
    core,
    runGit,
    targetSha: SHA1,
    tokenSource: 'github-app',
  });

  assert.equal(res.action, 'stale');
  assert.equal(core.outputs.action, 'stale');
  assert.equal(core.outputs.auto_merge_armed, 'false');
  assert.equal(github.calls.list.length, 0);
});

test('skips when main already contains integration tip (aheadCount == 0)', async () => {
  const core = makeCore();
  const github = makeGithub();
  const runGit = makeGitRunner({
    'rev-parse origin/integration': SHA1,
    'rev-list --count origin/main..': '0',
  });

  const res = await promo.promoteIntegration({
    github,
    context: CONTEXT,
    core,
    runGit,
    tokenSource: 'github-app',
  });

  assert.equal(res.action, 'up_to_date');
  assert.equal(res.aheadCount, 0);
  assert.equal(core.outputs.action, 'up_to_date');
  assert.equal(github.calls.create.length, 0);
});

test('skips when aheadCount > 0 but source and target trees match (squash parity)', async () => {
  const core = makeCore();
  const github = makeGithub();
  const runGit = makeGitRunner({
    'rev-parse origin/integration': SHA1,
    'rev-list --count origin/main..': '5',
    [`rev-parse ${SHA1}^{tree}`]: TREE1,
    'rev-parse origin/main^{tree}': TREE1,
  });

  const res = await promo.promoteIntegration({
    github,
    context: CONTEXT,
    core,
    runGit,
    tokenSource: 'github-app',
  });

  assert.equal(res.action, 'up_to_date');
  assert.equal(res.treeMatch, true);
  assert.equal(github.calls.create.length, 0);
});

test('creates promotion PR and arms GraphQL auto-merge (MERGE & SQUASH)', async () => {
  for (const method of ['MERGE', 'SQUASH', 'squash']) {
    const core = makeCore();
    const github = makeGithub({ openPRs: [] });
    const runGit = makeGitRunner({
      'rev-parse origin/integration': SHA1,
      'rev-list --count origin/main..': '3',
      [`rev-parse ${SHA1}^{tree}`]: TREE1,
      'rev-parse origin/main^{tree}': TREE2,
      'ls-remote origin refs/heads/ci-bot/promote/integration': '',
    });

    const res = await promo.promoteIntegration({
      github,
      context: CONTEXT,
      core,
      runGit,
      mergeMethod: method,
      tokenSource: 'github-app',
      runUrl: 'https://example.test/runs/1',
    });

    assert.equal(res.action, 'promoted_pr_opened');
    assert.equal(res.pr_number, 99);
    assert.equal(res.auto_merge_armed, 'true');
    assert.equal(github.calls.create.length, 1);
    assert.equal(github.calls.create[0].head, 'ci-bot/promote/integration');
    assert.equal(github.calls.create[0].base, 'main');
    assert.equal(github.calls.graphql.length, 1);
    assert.equal(github.calls.graphql[0].vars.mergeMethod, method.toUpperCase());
    assert.ok(runGit.commands.some((c) => c.join(' ') === `push --force origin ${SHA1}:refs/heads/ci-bot/promote/integration`));
  }
});

test('updates existing open promotion PR in place without duplicating', async () => {
  const core = makeCore();
  const github = makeGithub({
    openPRs: [{ number: 42, node_id: 'PR_existing', html_url: 'https://example.test/pull/42' }],
  });
  const runGit = makeGitRunner({
    'rev-parse origin/integration': SHA1,
    'rev-list --count origin/main..': '2',
    [`rev-parse ${SHA1}^{tree}`]: TREE1,
    'rev-parse origin/main^{tree}': TREE2,
    'ls-remote origin refs/heads/ci-bot/promote/integration': `${SHA1}\trefs/heads/ci-bot/promote/integration`,
  });

  const res = await promo.promoteIntegration({
    github,
    context: CONTEXT,
    core,
    runGit,
    tokenSource: 'github-app',
  });

  assert.equal(res.action, 'promoted_pr_updated');
  assert.equal(res.pr_number, 42);
  assert.equal(res.auto_merge_armed, 'true');
  assert.equal(github.calls.create.length, 0);
  assert.equal(github.calls.update.length, 1);
  assert.equal(github.calls.update[0].pull_number, 42);
  assert.ok(!runGit.commands.some((c) => c[0] === 'push'));
});

test('falls back to pulls.merge and deletes promotion branch on clean status error', async () => {
  const core = makeCore();
  const github = makeGithub({
    openPRs: [],
    graphqlHandler: async () => {
      throw new Error('Pull request is in clean status');
    },
  });
  const runGit = makeGitRunner({
    'rev-parse origin/integration': SHA1,
    'rev-list --count origin/main..': '1',
    [`rev-parse ${SHA1}^{tree}`]: TREE1,
    'rev-parse origin/main^{tree}': TREE2,
    'ls-remote origin refs/heads/ci-bot/promote/integration': '',
  });

  const res = await promo.promoteIntegration({
    github,
    context: CONTEXT,
    core,
    runGit,
    mergeMethod: 'MERGE',
    tokenSource: 'github-app',
  });

  assert.equal(res.action, 'merged');
  assert.equal(res.auto_merge_armed, 'true');
  assert.equal(github.calls.merge.length, 1);
  assert.equal(github.calls.merge[0].merge_method, 'merge');
  assert.ok(runGit.commands.some((c) => c.join(' ') === 'push origin --delete ci-bot/promote/integration'));
});

test('handles conflict/auto-merge rejection gracefully with opened_with_warning', async () => {
  const core = makeCore();
  const github = makeGithub({
    openPRs: [],
    graphqlHandler: async () => {
      throw new Error('Pull request cannot be merged due to merge conflicts');
    },
  });
  const runGit = makeGitRunner({
    'rev-parse origin/integration': SHA1,
    'rev-list --count origin/main..': '4',
    [`rev-parse ${SHA1}^{tree}`]: TREE1,
    'rev-parse origin/main^{tree}': TREE2,
    'ls-remote origin refs/heads/ci-bot/promote/integration': '',
  });

  const res = await promo.promoteIntegration({
    github,
    context: CONTEXT,
    core,
    runGit,
    tokenSource: 'github-token',
  });

  assert.equal(res.action, 'opened_with_warning');
  assert.equal(res.auto_merge_armed, 'false');
  assert.equal(core.outputs.auto_merge_armed, 'false');
  assert.equal(core.logs.failed.length, 0);
  assert.ok(core.logs.warning.length >= 2);
});

test('leaves auto-merge unarmed when autoMerge is false', async () => {
  const core = makeCore();
  const github = makeGithub({ openPRs: [] });
  const runGit = makeGitRunner({
    'rev-parse origin/integration': SHA1,
    'rev-list --count origin/main..': '2',
    [`rev-parse ${SHA1}^{tree}`]: TREE1,
    'rev-parse origin/main^{tree}': TREE2,
    'ls-remote origin refs/heads/ci-bot/promote/integration': '',
  });

  const res = await promo.promoteIntegration({
    github,
    context: CONTEXT,
    core,
    runGit,
    autoMerge: false,
    tokenSource: 'github-app',
  });

  assert.equal(res.action, 'promoted_pr_opened');
  assert.equal(res.auto_merge_armed, 'false');
  assert.equal(github.calls.graphql.length, 0);
  assert.equal(github.calls.merge.length, 0);
});

const SYNC = 'c'.repeat(40);

function behindRunner({ mainOnly }) {
  return makeGitRunner({
    'rev-parse origin/integration': SHA1,
    'rev-list --count origin/main..': '3',
    [`rev-parse ${SHA1}^{tree}`]: TREE1,
    'rev-parse origin/main^{tree}': TREE2,
    'merge-base --is-ancestor': () => {
      throw new Error('not ancestor');
    },
    'rev-list --no-merges': mainOnly,
    'commit-tree': SYNC,
    'ls-remote origin refs/heads/ci-bot/promote/integration': '',
  });
}

test('behind target by merge commits only: pushes sync commit carrying certified tree', async () => {
  const core = makeCore();
  const github = makeGithub({ openPRs: [] });
  const runGit = behindRunner({ mainOnly: '' });
  const res = await promo.promoteIntegration({
    github, context: CONTEXT, core, runGit, tokenSource: 'github-app',
  });
  const ct = runGit.commands.find((c) => c[0] === 'commit-tree');
  assert.ok(ct, 'commit-tree used');
  assert.equal(ct[1], `${SHA1}^{tree}`);
  assert.deepEqual(ct.slice(2, 6), ['-p', 'origin/main', '-p', SHA1]);
  assert.equal(res.syncedTarget, true);
  assert.ok(runGit.commands.some((c) => c.join(' ') === `push --force origin ${SYNC}:refs/heads/ci-bot/promote/integration`));
  assert.equal(res.sha, SHA1);
});

test('behind target with non-merge commits: merges target into tip for real', async () => {
  const MERGED = 'e'.repeat(40);
  const core = makeCore();
  const github = makeGithub({ openPRs: [] });
  const runGit = makeGitRunner({
    'rev-parse origin/integration': SHA1,
    'rev-list --count origin/main..': '3',
    [`rev-parse ${SHA1}^{tree}`]: TREE1,
    'rev-parse origin/main^{tree}': TREE2,
    'merge-base --is-ancestor': () => {
      throw new Error('not ancestor');
    },
    'rev-list --no-merges': 'd'.repeat(40),
    'rev-parse HEAD': MERGED,
    'ls-remote origin refs/heads/ci-bot/promote/integration': '',
  });
  const res = await promo.promoteIntegration({
    github, context: CONTEXT, core, runGit, tokenSource: 'github-app',
  });
  assert.ok(!runGit.commands.some((c) => c[0] === 'commit-tree'), 'must not override tree');
  assert.ok(runGit.commands.some((c) => c[0] === 'merge' && c.includes('origin/main')));
  assert.equal(res.syncedTarget, true);
  assert.ok(runGit.commands.some((c) => c.join(' ') === `push --force origin ${MERGED}:refs/heads/ci-bot/promote/integration`));
});

test('behind target and merge conflicts: aborts and promotes tip unchanged (adversarial)', async () => {
  const core = makeCore();
  const github = makeGithub({ openPRs: [] });
  const runGit = makeGitRunner({
    'rev-parse origin/integration': SHA1,
    'rev-list --count origin/main..': '3',
    [`rev-parse ${SHA1}^{tree}`]: TREE1,
    'rev-parse origin/main^{tree}': TREE2,
    'merge-base --is-ancestor': () => {
      throw new Error('not ancestor');
    },
    'rev-list --no-merges': 'd'.repeat(40),
    'merge --no-ff': () => {
      throw new Error('CONFLICT (content)');
    },
    'ls-remote origin refs/heads/ci-bot/promote/integration': '',
  });
  const res = await promo.promoteIntegration({
    github, context: CONTEXT, core, runGit, tokenSource: 'github-app',
  });
  assert.ok(runGit.commands.some((c) => c.join(' ') === 'merge --abort'));
  assert.equal(res.syncedTarget, false);
  assert.ok(core.logs.warning.some((w) => /merging failed/.test(w)));
  assert.ok(runGit.commands.some((c) => c.join(' ') === `push --force origin ${SHA1}:refs/heads/ci-bot/promote/integration`));
});
