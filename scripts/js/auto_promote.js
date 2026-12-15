'use strict';

const PROTECTED_TRUNK_BRANCHES = ['main', 'master', 'integration'];
const PROMOTION_BRANCH_REGEX = /^[A-Za-z0-9._-]+\/promote\/[A-Za-z0-9._-]+$/;
const VALID_MERGE_METHODS = ['MERGE', 'SQUASH', 'REBASE'];

function isValidPromotionBranch(ref) {
  const value = String(ref || '').trim();
  if (!value) return false;
  if (PROTECTED_TRUNK_BRANCHES.includes(value)) return false;
  return PROMOTION_BRANCH_REGEX.test(value);
}

function normalizeMergeMethod(value) {
  const upper = String(value || 'MERGE').trim().toUpperCase();
  if (!VALID_MERGE_METHODS.includes(upper)) {
    throw new Error(
      `Invalid mergeMethod '${value}' (expected one of ${VALID_MERGE_METHODS.join(', ')})`
    );
  }
  return upper;
}

function setActionOutputs(core, outputs) {
  if (typeof core?.setOutput !== 'function') return;
  for (const [key, val] of Object.entries(outputs)) {
    core.setOutput(key, val == null ? '' : String(val));
  }
}

async function promoteIntegration({
  github,
  context,
  core,
  runGit,
  sourceBranch = 'integration',
  targetBranch = 'main',
  promotionBranch = 'ci-bot/promote/integration',
  targetSha = '',
  mergeMethod = 'MERGE',
  autoMerge = true,
  tokenSource = 'github-token',
  runUrl = '',
}) {
  const srcBranch = String(sourceBranch || 'integration').trim();
  const dstBranch = String(targetBranch || 'main').trim();
  const promoBranch = String(
    promotionBranch === undefined || promotionBranch === null ? 'ci-bot/promote/integration' : promotionBranch
  ).trim();
  const normalizedMethod = normalizeMergeMethod(mergeMethod);
  const shouldAutoMerge = Boolean(autoMerge);

  if (!isValidPromotionBranch(promoBranch)) {
    throw new Error(
      `Invalid promotionBranch '${promoBranch}': must match '{user}/promote/{slug}' and must not be a protected trunk`
    );
  }

  if (tokenSource === 'github-token') {
    core.warning(
      'Using default GITHUB_TOKEN. Configure MONOREPO_SYNC_APP_ID+MONOREPO_SYNC_APP_PRIVATE_KEY (or MERGE_QUEUE_APP_ID+MERGE_QUEUE_APP_PRIVATE_KEY) so auto-opened promotion PRs trigger pull_request checks.'
    );
  }

  const owner = context.repo.owner;
  const repo = context.repo.repo;

  runGit(['config', 'user.name', 'github-actions[bot]']);
  runGit(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
  runGit([
    'fetch',
    'origin',
    `${srcBranch}:refs/remotes/origin/${srcBranch}`,
    `${dstBranch}:refs/remotes/origin/${dstBranch}`,
  ]);

  const sourceTip = runGit(['rev-parse', `origin/${srcBranch}`]);
  const requestedSha = String(targetSha || '').trim();
  const sha = requestedSha ? runGit(['rev-parse', `${requestedSha}^{commit}`]) : sourceTip;

  if (sha !== sourceTip) {
    core.info(
      `Commit ${sha.substring(0, 7)} is behind origin/${srcBranch} (${sourceTip.substring(0, 7)}); skipping stale auto-promotion.`
    );
    const out = {
      action: 'stale',
      pr_number: '',
      pr_url: '',
      sha,
      auto_merge_armed: 'false',
    };
    setActionOutputs(core, out);
    return { ...out, sourceTip };
  }

  const aheadCount = Number(
    runGit(['rev-list', '--count', `origin/${dstBranch}..${sha}`])
  );
  if (aheadCount === 0) {
    core.info(`${dstBranch} already contains ${srcBranch} commit ${sha.substring(0, 7)}.`);
    const out = {
      action: 'up_to_date',
      pr_number: '',
      pr_url: '',
      sha,
      auto_merge_armed: 'false',
    };
    setActionOutputs(core, out);
    return { ...out, aheadCount: 0 };
  }

  const sourceTree = runGit(['rev-parse', `${sha}^{tree}`]);
  const targetTree = runGit(['rev-parse', `origin/${dstBranch}^{tree}`]);
  if (sourceTree === targetTree) {
    core.info(
      `${dstBranch} tree already matches ${srcBranch} (${sha.substring(0, 7)}, ${aheadCount} commit(s) ahead via squash/cherry-pick); skipping promotion.`
    );
    const out = {
      action: 'up_to_date',
      pr_number: '',
      pr_url: '',
      sha,
      auto_merge_armed: 'false',
    };
    setActionOutputs(core, out);
    return { ...out, aheadCount, treeMatch: true };
  }

  // Strict "up to date" rulesets: earlier promotions leave merge commits on the target that the
  // source lacks, so the source tip is BEHIND the target. Updating the PR branch afterwards changes
  // its head SHA and discards recorded checks (forcing a second full run). Build the up-to-date
  // commit now: parents target + source tip, tree identical to the source tree. Only safe when the
  // target has no non-merge commits missing from the source (the tree override would drop them).
  let promoteSha = sha;
  let behindTarget = false;
  try {
    runGit(['merge-base', '--is-ancestor', `origin/${dstBranch}`, sha]);
  } catch (_) {
    behindTarget = true;
  }
  let syncedTarget = false;
  if (behindTarget) {
    const targetOnly = runGit(['rev-list', '--no-merges', `${sha}..origin/${dstBranch}`]);
    if (targetOnly === '') {
      promoteSha = runGit([
        'commit-tree',
        `${sha}^{tree}`,
        '-p',
        `origin/${dstBranch}`,
        '-p',
        sha,
        '-m',
        `chore(promote): sync ${dstBranch} into ${srcBranch} ${sha.substring(0, 7)} (tree unchanged)`,
      ]);
      syncedTarget = true;
      core.info(
        `${dstBranch} is ahead by merge commits only; promotion commit ${promoteSha.substring(0, 7)} carries the tree of ${sha.substring(0, 7)}.`
      );
    } else {
      // The target carries real (non-merge) commits the source lacks, so a tree override would drop
      // them. Merge the target into the tip for real; the promotion PR's checks then certify the
      // merged result. If the merge conflicts, abort and promote the tip unchanged.
      try {
        runGit(['checkout', '--detach', sha]);
        runGit([
          'merge',
          '--no-ff',
          '--no-edit',
          '-m',
          `chore(promote): merge ${dstBranch} into ${srcBranch} ${sha.substring(0, 7)}`,
          `origin/${dstBranch}`,
        ]);
        promoteSha = runGit(['rev-parse', 'HEAD']);
        syncedTarget = true;
        core.info(
          `${dstBranch} has commits missing from ${srcBranch}; merged them into the tip as ${promoteSha.substring(0, 7)} so the PR is not behind.`
        );
      } catch (mergeErr) {
        try {
          runGit(['merge', '--abort']);
        } catch (_) {
          /* nothing to abort */
        }
        core.warning(
          `${dstBranch} has non-merge commits missing from ${srcBranch} and merging failed (${String(mergeErr.message || mergeErr).split('\n')[0]}); promoting ${sha.substring(0, 7)} unchanged (branch may need an update).`
        );
      }
    }
  }

  const remotePromoLine = runGit([
    'ls-remote',
    'origin',
    `refs/heads/${promoBranch}`,
  ]);
  const remotePromoSha = remotePromoLine ? remotePromoLine.split(/\s+/)[0] : '';
  if (remotePromoSha !== promoteSha) {
    runGit(['push', '--force', 'origin', `${promoteSha}:refs/heads/${promoBranch}`]);
    core.info(`Pushed ${promoBranch} -> ${promoteSha.substring(0, 7)}.`);
  } else {
    core.info(`Remote ${promoBranch} is already at ${promoteSha.substring(0, 7)}.`);
  }

  const shortSha = sha.substring(0, 7);
  const title = `chore(promote): auto-promote ${srcBranch} (${shortSha}) to ${dstBranch}`;
  const bodyLines = [
    `## Automated Promotion (\`${srcBranch}\` → \`${dstBranch}\`)`,
    '',
    `- **Source Commit:** \`${sha}\` (${aheadCount} commit(s) ahead of \`${dstBranch}\`)`,
    `- **Promotion Branch:** \`${promoBranch}\``,
    `- **Merge Method:** \`${normalizedMethod}\``,
  ];
  if (runUrl) {
    bodyLines.push(`- **Triggered By:** ${runUrl}`);
  }
  const body = bodyLines.join('\n');

  const { data: existingPRs } = await github.rest.pulls.list({
    owner,
    repo,
    state: 'open',
    base: dstBranch,
    head: `${owner}:${promoBranch}`,
  });

  let pr;
  let action;
  if (Array.isArray(existingPRs) && existingPRs.length > 0) {
    const existing = existingPRs[0];
    const { data: updated } = await github.rest.pulls.update({
      owner,
      repo,
      pull_number: existing.number,
      title,
      body,
    });
    pr = updated || existing;
    action = 'promoted_pr_updated';
    core.info(`Updated existing promotion PR #${pr.number} (${promoBranch} -> ${dstBranch}).`);
  } else {
    const { data: created } = await github.rest.pulls.create({
      owner,
      repo,
      title,
      head: promoBranch,
      base: dstBranch,
      body,
    });
    pr = created;
    action = 'promoted_pr_opened';
    core.info(`Opened promotion PR #${pr.number} (${promoBranch} -> ${dstBranch}).`);
  }

  let autoMergeArmed = 'false';

  if (shouldAutoMerge) {
    let prNodeId = pr.node_id;
    if (!prNodeId) {
      const { data: details } = await github.rest.pulls.get({
        owner,
        repo,
        pull_number: pr.number,
      });
      prNodeId = details.node_id;
    }

    try {
      await github.graphql(
        `
        mutation($prId: ID!, $mergeMethod: PullRequestMergeMethod!) {
          enablePullRequestAutoMerge(input: { pullRequestId: $prId, mergeMethod: $mergeMethod }) {
            pullRequest { number }
          }
        }
      `,
        { prId: prNodeId, mergeMethod: normalizedMethod }
      );
      autoMergeArmed = 'true';
      core.info(`Armed GitHub Auto-Merge (${normalizedMethod}) on promotion PR #${pr.number}.`);
    } catch (err) {
      const msg = String(err?.message || err);
      const lower = msg.toLowerCase();
      if (lower.includes('already enabled')) {
        autoMergeArmed = 'true';
        core.info(`Auto-merge already enabled on promotion PR #${pr.number}.`);
      } else if (lower.includes('clean status')) {
        core.info(
          `Promotion PR #${pr.number} is already in clean status; merging directly (${normalizedMethod}).`
        );
        await github.rest.pulls.merge({
          owner,
          repo,
          pull_number: pr.number,
          merge_method: normalizedMethod.toLowerCase(),
          sha: promoteSha,
        });
        try {
          runGit(['push', 'origin', '--delete', promoBranch]);
        } catch (delErr) {
          core.warning(`Could not delete remote ${promoBranch}: ${delErr.message}`);
        }
        action = 'merged';
        autoMergeArmed = 'true';
      } else {
        core.warning(
          `Opened/updated promotion PR #${pr.number} (${pr.html_url || ''}), but could not arm auto-merge: ${msg}`
        );
        action = 'opened_with_warning';
        autoMergeArmed = 'false';
      }
    }
  }

  const result = {
    action,
    pr_number: pr.number,
    pr_url: pr.html_url || '',
    sha,
    auto_merge_armed: autoMergeArmed,
  };
  setActionOutputs(core, result);
  return { ...result, promoteSha, syncedTarget };
}

module.exports = {
  PROTECTED_TRUNK_BRANCHES,
  PROMOTION_BRANCH_REGEX,
  VALID_MERGE_METHODS,
  isValidPromotionBranch,
  normalizeMergeMethod,
  promoteIntegration,
};
