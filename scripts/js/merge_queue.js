'use strict';

const REQUIRED_INTEGRATION_CHECKS = [];

const PROTECTED_TRUNK_BRANCHES = ['main', 'master', 'integration'];
const PROMOTION_BRANCH_REGEX = /^[a-zA-Z0-9._-]+\/promote\/[a-zA-Z0-9._-]+$/;
const FAILURE_CONCLUSIONS = ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE'];
const VALID_AUTO_REBASE_MODES = ['queue-only', 'labeled-and-bots', 'all-ready'];
const DEFAULT_AUTO_REBASE_MODE = 'labeled-and-bots';
const DEFAULT_AUTO_REBASE_LABEL = 'autorebase';
const DEFAULT_MAX_AUTO_REBASES = 5;
const VALID_AUTO_ARM_MODES = ['off', 'bots-only', 'all-ready'];
const DEFAULT_AUTO_ARM_MODE = 'off';
const VALID_MERGE_METHODS = ['MERGE', 'SQUASH', 'REBASE'];
const DEFAULT_AUTO_ARM_MERGE_METHOD = 'REBASE';
const DEFAULT_AUTO_ARM_BASES = ['integration'];
const DEFAULT_AUTO_ARM_SKIP_LABELS = ['do-not-merge', 'hold', 'manual-merge'];
const AUTO_ARM_PR_ACTIONS = ['opened', 'ready_for_review', 'reopened'];
const DEPENDENCY_BOT_LOGINS = new Set([
  'dependabot',
  'dependabot[bot]',
  'app/dependabot',
  'renovate',
  'renovate[bot]',
  'app/renovate',
]);
const DEPENDENCY_BOT_BRANCH_PREFIXES = ['dependabot/', 'renovate/'];
const VALID_AUTO_LINEARIZE_MODES = ['all', 'bots-only', 'off'];
const DEFAULT_AUTO_LINEARIZE_MODE = 'all';
const LINEARIZE_BOT_BRANCH_PREFIXES = [
  'dependabot/',
  'renovate/',
  'stitch/',
  'ci-bot/',
  'github-actions/',
];
const FULL_SHA_REGEX = /^[0-9a-f]{40}$/i;

const OPEN_PRS_QUERY = `
  query($owner: String!, $repo: String!, $base: String!) {
    repository(owner: $owner, name: $repo) {
      pullRequests(states: OPEN, baseRefName: $base, first: 50) {
        nodes {
          number
          id
          title
          isDraft
          mergeable
          headRefName
          headRefOid
          headRepository {
            nameWithOwner
          }
          baseRefName
          baseRepository {
            nameWithOwner
          }
          author {
            login
          }
          labels(first: 20) {
            nodes {
              name
            }
          }
          reviewDecision
          autoMergeRequest {
            enabledAt
            mergeMethod
          }
          reviewThreads(first: 50) {
            nodes {
              isResolved
            }
          }
          commits(last: 1) {
            nodes {
              commit {
                statusCheckRollup {
                  state
                  contexts(first: 100) {
                    nodes {
                      __typename
                      ... on CheckRun {
                        name
                        status
                        conclusion
                        startedAt
                        detailsUrl
                      }
                      ... on StatusContext {
                        context
                        state
                        targetUrl
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

function parseTimestampMs(value) {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function normalizeMergeMethod(value) {
  const upper = String(value || DEFAULT_AUTO_ARM_MERGE_METHOD).trim().toUpperCase();
  if (!VALID_MERGE_METHODS.includes(upper)) {
    throw new Error(
      `Invalid autoArmMergeMethod '${value}' (expected one of ${VALID_MERGE_METHODS.join(', ')})`
    );
  }
  return upper;
}

function isProtectedOrPromotionBranch(headRefName) {
  if (!headRefName) return false;
  return PROTECTED_TRUNK_BRANCHES.includes(headRefName) || PROMOTION_BRANCH_REGEX.test(headRefName);
}

function hasUnresolvedReviewThreads(pr) {
  const nodes = pr?.reviewThreads?.nodes || [];
  return nodes.some((thread) => thread && thread.isResolved === false);
}

function hasLabel(pr, labelName) {
  const target = String(labelName || '').trim().toLowerCase();
  if (!target) return false;
  const nodes = pr?.labels?.nodes || (Array.isArray(pr?.labels) ? pr.labels : []);
  return nodes.some((label) => String(label?.name || '').trim().toLowerCase() === target);
}

function hasAnyLabel(pr, labels) {
  return (labels || []).some((label) => hasLabel(pr, label));
}

function isDependencyBotPr(pr) {
  const login = String(pr?.author?.login || pr?.user?.login || '').trim().toLowerCase();
  if (DEPENDENCY_BOT_LOGINS.has(login)) {
    return true;
  }
  const headRef = String(pr?.headRefName || pr?.head?.ref || '').trim();
  return DEPENDENCY_BOT_BRANCH_PREFIXES.some((prefix) => headRef.startsWith(prefix));
}

function isLinearizeBotPr(pr) {
  if (isDependencyBotPr(pr)) {
    return true;
  }
  const headRef = String(pr?.headRefName || pr?.head?.ref || '').trim();
  return LINEARIZE_BOT_BRANCH_PREFIXES.some((prefix) => headRef.startsWith(prefix));
}

function isDependabotEvent(context) {
  const actor = String(context?.actor || '').trim().toLowerCase();
  const sender = String(context?.payload?.sender?.login || '').trim().toLowerCase();
  if (DEPENDENCY_BOT_LOGINS.has(actor) || DEPENDENCY_BOT_LOGINS.has(sender)) {
    return true;
  }
  return isDependencyBotPr(context?.payload?.pull_request);
}

function resolveAutoLinearizeMode(mode, core) {
  const resolved = String(mode || DEFAULT_AUTO_LINEARIZE_MODE).trim();
  if (!VALID_AUTO_LINEARIZE_MODES.includes(resolved)) {
    core?.warning(
      `Invalid autoLinearizeMode '${resolved}' (expected one of ${VALID_AUTO_LINEARIZE_MODES.join(', ')}); falling back to 'off'.`
    );
    return 'off';
  }
  return resolved;
}

function shouldAutoLinearize(pr, mode, core) {
  const resolved = resolveAutoLinearizeMode(mode, core);
  if (resolved === 'off') return false;
  if (resolved === 'bots-only') return isLinearizeBotPr(pr);
  return true;
}

function tryLinearizeCleanMergePr({ runGit, core, pr, baseRef, headRef, pushArgs }) {
  let mergeCount = 0;
  try {
    mergeCount = Number(
      runGit(['rev-list', '--merges', '--count', `origin/${baseRef}..origin/${headRef}`])
    );
  } catch (_) {
    return null;
  }
  if (!Number.isFinite(mergeCount) || mergeCount <= 0) {
    return null;
  }

  let rawTree = '';
  try {
    rawTree = String(runGit(['merge-tree', '--write-tree', `origin/${baseRef}`, `origin/${headRef}`]) || '');
  } catch (mtErr) {
    core.info(
      `PR #${pr.number} (${headRef}): merge-tree check reported conflicts (${mtErr.message}); cannot auto-linearize.`
    );
    return null;
  }

  const treeSha = rawTree.split(/\r?\n/)[0].trim();
  if (!FULL_SHA_REGEX.test(treeSha)) {
    core.warning(`PR #${pr.number} (${headRef}): unexpected merge-tree output '${treeSha}'; skipping auto-linearize.`);
    return null;
  }

  try {
    const baseFullSha = runGit(['rev-parse', `origin/${baseRef}`]);
    let subject = String(pr.title || '').trim();
    if (!subject) {
      try {
        subject = String(
          runGit(['log', '-1', '--no-merges', '--format=%s', `origin/${baseRef}..origin/${headRef}`]) || ''
        ).trim();
      } catch (_) {}
    }
    if (!subject) {
      subject = `chore: linearize PR #${pr.number} onto ${baseRef}`;
    }
    const body = `Linearized PR #${pr.number} (${headRef}) onto ${baseRef} (${mergeCount} merge commit(s) collapsed after clean merge-tree check).`;
    const commitSha = runGit(['commit-tree', treeSha, '-p', baseFullSha, '-m', subject, '-m', body]);
    runGit(['reset', '--hard', commitSha]);
    runGit([...pushArgs, 'origin', `HEAD:refs/heads/${headRef}`]);
    const newSha = runGit(['rev-parse', '--short', 'HEAD']);
    const baseSha = runGit(['rev-parse', '--short', `origin/${baseRef}`]);
    return { newSha, baseSha, mergeCount };
  } catch (linErr) {
    core.warning(`PR #${pr.number} (${headRef}): auto-linearize failed: ${linErr.message}`);
    return null;
  }
}

function findFailedRequiredCheck(pr, requiredChecks = REQUIRED_INTEGRATION_CHECKS) {
  const filterByName = Array.isArray(requiredChecks) && requiredChecks.length > 0;
  const requiredSet = filterByName ? new Set(requiredChecks) : null;
  const nodes = pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes || [];
  const latestCheckRuns = new Map();
  const latestStatusContexts = new Map();

  for (const node of nodes) {
    if (!node) continue;
    const isCheckRun =
      node.__typename === 'CheckRun' || (!node.__typename && typeof node.name === 'string');
    const isStatusContext =
      node.__typename === 'StatusContext' || (!node.__typename && typeof node.context === 'string');

    if (isCheckRun && (!filterByName || requiredSet.has(node.name))) {
      const startedMs = parseTimestampMs(node.startedAt);
      const existing = latestCheckRuns.get(node.name);
      if (!existing || startedMs >= existing.startedMs) {
        latestCheckRuns.set(node.name, { node, startedMs });
      }
    } else if (isStatusContext && (!filterByName || requiredSet.has(node.context))) {
      latestStatusContexts.set(node.context, node);
    }
  }

  for (const { node } of latestCheckRuns.values()) {
    const status = String(node.status || '').toUpperCase();
    const conclusion = String(node.conclusion || '').toUpperCase();
    if (status === 'COMPLETED' && FAILURE_CONCLUSIONS.includes(conclusion)) {
      return {
        name: node.name,
        conclusion,
        detailsUrl: node.detailsUrl || null,
      };
    }
  }

  for (const node of latestStatusContexts.values()) {
    const state = String(node.state || '').toUpperCase();
    if (state === 'FAILURE' || state === 'ERROR') {
      return {
        name: node.context,
        conclusion: state,
        detailsUrl: node.targetUrl || null,
      };
    }
  }

  return null;
}

function selectQueueCandidates(openPRs, { baseRef = 'integration' } = {}) {
  const candidates = [];
  const skipped = [];

  for (const pr of openPRs || []) {
    if (!pr || pr.baseRefName !== baseRef) continue;
    if (!pr.autoMergeRequest) continue;

    if (pr.isDraft) {
      skipped.push({ number: pr.number, headRefName: pr.headRefName, reason: 'draft' });
      continue;
    }

    const headRepo = pr.headRepository?.nameWithOwner;
    const baseRepo = pr.baseRepository?.nameWithOwner;
    if (!headRepo || headRepo !== baseRepo) {
      skipped.push({ number: pr.number, headRefName: pr.headRefName, reason: 'fork' });
      continue;
    }

    if (isProtectedOrPromotionBranch(pr.headRefName)) {
      skipped.push({
        number: pr.number,
        headRefName: pr.headRefName,
        reason: 'protected_or_promotion_branch',
      });
      continue;
    }

    if (pr.reviewDecision === 'CHANGES_REQUESTED') {
      skipped.push({ number: pr.number, headRefName: pr.headRefName, reason: 'changes_requested' });
      continue;
    }

    if (hasUnresolvedReviewThreads(pr)) {
      skipped.push({
        number: pr.number,
        headRefName: pr.headRefName,
        reason: 'unresolved_review_threads',
      });
      continue;
    }

    candidates.push(pr);
  }

  candidates.sort((a, b) => {
    const aTime = parseTimestampMs(a.autoMergeRequest?.enabledAt);
    const bTime = parseTimestampMs(b.autoMergeRequest?.enabledAt);
    if (aTime !== bTime) return aTime - bTime;
    return (a.number || 0) - (b.number || 0);
  });

  return { candidates, skipped };
}

function selectAutoRebaseCandidates(
  openPRs,
  {
    baseRef = 'integration',
    mode = DEFAULT_AUTO_REBASE_MODE,
    label = DEFAULT_AUTO_REBASE_LABEL,
  } = {}
) {
  const candidates = [];
  const skipped = [];

  if (mode === 'queue-only') {
    return { candidates, skipped };
  }

  for (const pr of openPRs || []) {
    if (!pr || pr.baseRefName !== baseRef) continue;

    if (pr.autoMergeRequest) {
      skipped.push({ number: pr.number, headRefName: pr.headRefName, reason: 'in_merge_queue' });
      continue;
    }

    if (pr.isDraft) {
      skipped.push({ number: pr.number, headRefName: pr.headRefName, reason: 'draft' });
      continue;
    }

    const headRepo = pr.headRepository?.nameWithOwner;
    const baseRepo = pr.baseRepository?.nameWithOwner;
    if (!headRepo || headRepo !== baseRepo) {
      skipped.push({ number: pr.number, headRefName: pr.headRefName, reason: 'fork' });
      continue;
    }

    if (isProtectedOrPromotionBranch(pr.headRefName)) {
      skipped.push({
        number: pr.number,
        headRefName: pr.headRefName,
        reason: 'protected_or_promotion_branch',
      });
      continue;
    }

    if (pr.reviewDecision === 'CHANGES_REQUESTED') {
      skipped.push({
        number: pr.number,
        headRefName: pr.headRefName,
        reason: 'changes_requested',
      });
      continue;
    }

    if (String(pr.mergeable || '').toUpperCase() === 'CONFLICTING') {
      skipped.push({
        number: pr.number,
        headRefName: pr.headRefName,
        reason: 'conflicting',
      });
      continue;
    }

    if (mode === 'labeled-and-bots' && !hasLabel(pr, label) && !isDependencyBotPr(pr)) {
      skipped.push({
        number: pr.number,
        headRefName: pr.headRefName,
        reason: 'not_opted_in',
      });
      continue;
    }

    candidates.push(pr);
  }

  candidates.sort((a, b) => (a.number || 0) - (b.number || 0));

  return { candidates, skipped };
}

async function fetchOpenPRsForBase(github, { owner, repo, baseRef }) {
  const data = await github.graphql(OPEN_PRS_QUERY, {
    owner,
    repo,
    base: baseRef,
  });
  return data?.repository?.pullRequests?.nodes || [];
}

async function disableAutoMerge(github, prId) {
  await github.graphql(
    `mutation($prId: ID!) {
      disablePullRequestAutoMerge(input: { pullRequestId: $prId }) {
        pullRequest {
          number
        }
      }
    }`,
    { prId }
  );
}

function normalizePrMeta(pr) {
  return {
    number: pr.number,
    id: pr.id || pr.node_id || null,
    headRef: pr.headRefName || pr.head?.ref,
    baseRef: pr.baseRefName || pr.base?.ref,
    headOid: pr.headRefOid || pr.head?.sha || null,
    headRepo: pr.headRepository?.nameWithOwner || pr.head?.repo?.full_name || null,
    baseRepo: pr.baseRepository?.nameWithOwner || pr.base?.repo?.full_name || null,
  };
}

async function rebaseSinglePR({
  github,
  core,
  runGit,
  owner,
  repo,
  pr,
  tokenSource = 'github-token',
  isQueue = false,
  queuePosition = 1,
  queueSize = 1,
  failOnConflict = false,
  replyIfUpToDate = false,
  removeLabelOnConflict = null,
  autoLinearizeMode = DEFAULT_AUTO_LINEARIZE_MODE,
  pushArgs = ['push', '--force-with-lease'],
}) {
  const { number: prNum, id: prId, headRef, baseRef, headOid, headRepo, baseRepo } = normalizePrMeta(pr);

  core.info(`Evaluating PR #${prNum}: ${headRef} -> ${baseRef}`);

  if (!headRepo || headRepo !== baseRepo) {
    core.warning(`Skipping PR #${prNum}: Fork PRs cannot be rebased by repository token.`);
    return { status: 'skipped', reason: 'fork' };
  }

  const isProtected =
    PROTECTED_TRUNK_BRANCHES.includes(headRef) || (isQueue && PROMOTION_BRANCH_REGEX.test(headRef));
  if (isProtected) {
    const msg = `⚠️ **Rebaser Bot Refused:** \`${headRef}\` is a protected trunk branch and cannot be force-pushed or backmerged.`;
    core.warning(msg);
    if (replyIfUpToDate) {
      await github.rest.issues.createComment({
        owner,
        repo,
        issue_number: prNum,
        body: msg,
      });
    }
    return { status: 'skipped', reason: 'protected' };
  }

  let behindCount = 0;
  try {
    runGit([
      'fetch',
      'origin',
      `${baseRef}:refs/remotes/origin/${baseRef}`,
      `${headRef}:refs/remotes/origin/${headRef}`,
    ]);

    if (isQueue && headOid) {
      const remoteHeadSha = runGit(['rev-parse', `origin/${headRef}`]);
      if (remoteHeadSha !== headOid) {
        core.info(
          `PR #${prNum} (${headRef}) moved during reconciliation (${headOid} -> ${remoteHeadSha}); yielding.`
        );
        return { status: 'head_moved' };
      }
    }

    behindCount = Number(
      runGit(['rev-list', '--count', `origin/${headRef}..origin/${baseRef}`])
    );

    if (behindCount === 0) {
      core.info(`PR #${prNum} (${headRef}) is already up-to-date with ${baseRef}.`);
      if (replyIfUpToDate) {
        await github.rest.issues.createComment({
          owner,
          repo,
          issue_number: prNum,
          body: `✅ **Rebaser Bot:** \`${headRef}\` is already strictly up-to-date with \`${baseRef}\` (0 commits behind).`,
        });
      }
      return { status: 'up_to_date', behindCount: 0 };
    }

    runGit(['checkout', '-B', headRef, `origin/${headRef}`]);
    runGit(['rebase', `origin/${baseRef}`]);
    runGit([...pushArgs, 'origin', `HEAD:refs/heads/${headRef}`]);

    const newSha = runGit(['rev-parse', '--short', 'HEAD']);
    const baseSha = runGit(['rev-parse', '--short', `origin/${baseRef}`]);

    let successMsg = isQueue
      ? `🔄 **Merge Queue (#${queuePosition}/${queueSize}):** Rebased \`${headRef}\` onto \`${baseRef}\` (\`${baseSha}\` → \`${newSha}\`, ${behindCount} upstream commit(s) applied). Waiting on CI checks before auto-merge.`
      : `🔄 **Rebaser Bot:** Successfully rebased \`${headRef}\` onto \`${baseRef}\` (\`${baseSha}\` → \`${newSha}\`, ${behindCount} upstream commit(s) applied).`;

    if (tokenSource === 'github-token') {
      successMsg += isDependencyBotPr(pr)
        ? '\n\n> ⚠️ **Note:** Using default `GITHUB_TOKEN` on a Dependabot PR. GitHub isolates Dependabot from Actions secrets — mirror `MONOREPO_SYNC_APP_ID` + `MONOREPO_SYNC_APP_PRIVATE_KEY` (or `MERGE_QUEUE_APP_*`) under **Settings → Secrets and variables → Dependabot** so rebased PRs do not stall at `action_required`.'
        : '\n\n> ⚠️ **Note:** Using default `GITHUB_TOKEN` (configure `MONOREPO_SYNC_APP_ID`+`MONOREPO_SYNC_APP_PRIVATE_KEY`, `MERGE_QUEUE_APP_ID`+`MERGE_QUEUE_APP_PRIVATE_KEY`, or `MERGE_QUEUE_TOKEN`), so CI checks triggered by this rebase may require manual approval (`action_required`).';
    }

    core.info(successMsg);
    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: prNum,
      body: successMsg,
    });

    return { status: 'rebased', newSha, baseSha, behindCount };
  } catch (err) {
    core.warning(`Rebase conflict on PR #${prNum} (${headRef} onto ${baseRef}): ${err.message}`);
    try {
      runGit(['rebase', '--abort']);
    } catch (_) {}

    if (shouldAutoLinearize(pr, autoLinearizeMode, core)) {
      const linearized = tryLinearizeCleanMergePr({
        runGit,
        core,
        pr,
        baseRef,
        headRef,
        pushArgs,
      });
      if (linearized) {
        let linMsg = isQueue
          ? `🔄 **Merge Queue (#${queuePosition}/${queueSize}):** Linearized \`${headRef}\` onto \`${baseRef}\` (\`${linearized.baseSha}\` → \`${linearized.newSha}\`, ${linearized.mergeCount} merge commit(s) collapsed after clean \`merge-tree\` check). Waiting on CI checks before auto-merge.`
          : `🔄 **Rebaser Bot:** Linearized \`${headRef}\` onto \`${baseRef}\` (\`${linearized.baseSha}\` → \`${linearized.newSha}\`, ${linearized.mergeCount} merge commit(s) collapsed after clean \`merge-tree\` check).`;

        if (tokenSource === 'github-token') {
          linMsg += isDependencyBotPr(pr)
            ? '\n\n> ⚠️ **Note:** Using default `GITHUB_TOKEN` on a Dependabot PR. Mirror `MONOREPO_SYNC_APP_ID` + `MONOREPO_SYNC_APP_PRIVATE_KEY` (or `MERGE_QUEUE_APP_*`) under **Settings → Secrets and variables → Dependabot** so rebased PRs do not stall at `action_required`.'
            : '\n\n> ⚠️ **Note:** Using default `GITHUB_TOKEN` (configure `MONOREPO_SYNC_APP_ID`+`MONOREPO_SYNC_APP_PRIVATE_KEY`, `MERGE_QUEUE_APP_ID`+`MERGE_QUEUE_APP_PRIVATE_KEY`, or `MERGE_QUEUE_TOKEN`), so CI checks triggered by this push may require manual approval (`action_required`).';
        }

        core.info(linMsg);
        await github.rest.issues.createComment({
          owner,
          repo,
          issue_number: prNum,
          body: linMsg,
        });

        return {
          status: 'linearized',
          newSha: linearized.newSha,
          baseSha: linearized.baseSha,
          behindCount,
          mergeCount: linearized.mergeCount,
        };
      }
    }

    if (isQueue && prId) {
      await disableAutoMerge(github, prId);
    }

    let removedLabelName = null;
    if (removeLabelOnConflict && hasLabel(pr, removeLabelOnConflict) && github.rest?.issues?.removeLabel) {
      const targetLower = String(removeLabelOnConflict).trim().toLowerCase();
      const labelNodes = pr?.labels?.nodes || (Array.isArray(pr?.labels) ? pr.labels : []);
      const matched = labelNodes.find((l) => String(l?.name || '').trim().toLowerCase() === targetLower);
      const exactName = matched?.name || removeLabelOnConflict;
      try {
        await github.rest.issues.removeLabel({
          owner,
          repo,
          issue_number: prNum,
          name: exactName,
        });
        removedLabelName = exactName;
      } catch (rmErr) {
        core.warning(`Could not remove label '${exactName}' from PR #${prNum}: ${rmErr.message}`);
      }
    }

    let header = isQueue
      ? `❌ **Merge Queue Evicted:** Could not cleanly rebase \`${headRef}\` onto \`${baseRef}\`. Auto-merge has been disabled so the queue can continue.`
      : `❌ **Rebaser Bot Conflict:** Could not cleanly rebase \`${headRef}\` onto \`${baseRef}\`.`;
    if (removedLabelName) {
      header += ` Removed \`${removedLabelName}\` label to prevent repeated retries.`;
    }

    const conflictMsg = [
      header,
      '',
      'Please rebase manually and resolve conflicts:',
      '```bash',
      'git fetch origin',
      `git checkout ${headRef}`,
      `git rebase origin/${baseRef}`,
      `git push --force-with-lease origin ${headRef}`,
      '```',
    ].join('\n');

    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: prNum,
      body: conflictMsg,
    });

    if (failOnConflict) {
      core.setFailed(`Rebase failed for PR #${prNum}`);
    }

    return { status: 'conflict', error: err.message };
  }
}

async function reconcileQueue({
  github,
  core,
  runGit,
  owner,
  repo,
  baseRef = 'integration',
  allowedBaseRefs = ['integration', 'main'],
  requiredChecks = null,
  eventName,
  failedRun = null,
  autoLinearizeMode = DEFAULT_AUTO_LINEARIZE_MODE,
  tokenSource = 'github-token',
  pushArgs = ['push', '--force-with-lease'],
}) {
  if (!allowedBaseRefs.includes(baseRef)) {
    core.info(`FIFO merge queue only manages [${allowedBaseRefs.join(', ')}] (got '${baseRef}'). Skipping.`);
    return { action: 'ignored_base', baseRef };
  }

  const openPRs = await fetchOpenPRsForBase(github, { owner, repo, baseRef });
  const { candidates, skipped } = selectQueueCandidates(openPRs, { baseRef });

  for (const entry of skipped) {
    core.info(`Queue skipped PR #${entry.number} (${entry.headRefName}): ${entry.reason}`);
  }

  if (candidates.length === 0) {
    core.info(`Merge queue for '${baseRef}' is empty.`);
    return { action: 'empty', evicted: [] };
  }

  core.info(
    `FIFO queue (${candidates.length} PR(s)): ${candidates
      .map((item, idx) => `#${idx + 1} PR #${item.number} (${item.headRefName})`)
      .join(', ')}`
  );

  const evicted = [];

  for (let i = 0; i < candidates.length; i++) {
    const pr = candidates[i];
    const remainingCount = candidates.length - i;

    if (failedRun && failedRun.headSha && failedRun.headSha === pr.headRefOid) {
      const shortSha = pr.headRefOid.substring(0, 7);
      const runLink = failedRun.htmlUrl ? ` ([view run](${failedRun.htmlUrl}))` : '';
      core.warning(
        `Evicting PR #${pr.number} (${pr.headRefName}): workflow '${failedRun.workflowName}' finished with '${failedRun.conclusion}' on ${shortSha}.`
      );
      await disableAutoMerge(github, pr.id);
      await github.rest.issues.createComment({
        owner,
        repo,
        issue_number: pr.number,
        body: `❌ **Merge Queue Evicted:** Workflow **${failedRun.workflowName}** finished with \`${failedRun.conclusion}\` on \`${shortSha}\`${runLink}. Auto-merge has been disabled so the queue can continue.`,
      });
      evicted.push({ number: pr.number, reason: 'workflow_run_failed' });
      continue;
    }

    runGit([
      'fetch',
      'origin',
      `${baseRef}:refs/remotes/origin/${baseRef}`,
      `${pr.headRefName}:refs/remotes/origin/${pr.headRefName}`,
    ]);

    if (pr.headRefOid) {
      const remoteHeadSha = runGit(['rev-parse', `origin/${pr.headRefName}`]);
      if (remoteHeadSha !== pr.headRefOid) {
        core.info(
          `PR #${pr.number} (${pr.headRefName}) moved during reconciliation (${pr.headRefOid} -> ${remoteHeadSha}); yielding.`
        );
        return { action: 'head_moved', headPr: pr.number, evicted };
      }
    }

    const behindCount = Number(
      runGit(['rev-list', '--count', `origin/${pr.headRefName}..origin/${baseRef}`])
    );

    if (behindCount === 0) {
      const failedCheck = findFailedRequiredCheck(pr, requiredChecks);
      if (failedCheck && (eventName === 'workflow_run' || remainingCount > 1)) {
        const detailsLink = failedCheck.detailsUrl ? ` ([details](${failedCheck.detailsUrl}))` : '';
        core.warning(
          `Evicting PR #${pr.number} (${pr.headRefName}): required check '${failedCheck.name}' failed (${failedCheck.conclusion}).`
        );
        await disableAutoMerge(github, pr.id);
        await github.rest.issues.createComment({
          owner,
          repo,
          issue_number: pr.number,
          body: `❌ **Merge Queue Evicted:** Required check **${failedCheck.name}** finished with \`${failedCheck.conclusion}\`${detailsLink}. Auto-merge has been disabled so the queue can continue.`,
        });
        evicted.push({ number: pr.number, reason: 'required_check_failed' });
        continue;
      }

      core.info(
        `Head of queue PR #${pr.number} (${pr.headRefName}) is up-to-date with ${baseRef}; waiting for checks/auto-merge.`
      );
      return { action: 'waiting', headPr: pr.number, evicted };
    }

    const result = await rebaseSinglePR({
      github,
      core,
      runGit,
      owner,
      repo,
      pr,
      tokenSource,
      isQueue: true,
      queuePosition: 1,
      queueSize: remainingCount,
      failOnConflict: false,
      replyIfUpToDate: false,
      autoLinearizeMode,
      pushArgs,
    });

    if (result.status === 'conflict') {
      evicted.push({ number: pr.number, reason: 'rebase_conflict' });
      continue;
    }

    return { action: result.status, headPr: pr.number, evicted };
  }

  return { action: 'all_evicted', evicted };
}

async function reconcileAutoRebase({
  github,
  core,
  runGit,
  owner,
  repo,
  baseRef = 'integration',
  allowedBaseRefs = ['integration', 'main'],
  autoRebaseMode = DEFAULT_AUTO_REBASE_MODE,
  autoRebaseLabel = DEFAULT_AUTO_REBASE_LABEL,
  maxAutoRebases = DEFAULT_MAX_AUTO_REBASES,
  openPRs = null,
  autoLinearizeMode = DEFAULT_AUTO_LINEARIZE_MODE,
  tokenSource = 'github-token',
  pushArgs = ['push', '--force-with-lease'],
}) {
  let resolvedMode = String(autoRebaseMode || DEFAULT_AUTO_REBASE_MODE).trim();
  if (!VALID_AUTO_REBASE_MODES.includes(resolvedMode)) {
    core.warning(
      `Invalid autoRebaseMode '${resolvedMode}' (expected one of ${VALID_AUTO_REBASE_MODES.join(', ')}); falling back to 'queue-only'.`
    );
    resolvedMode = 'queue-only';
  }

  if (resolvedMode === 'queue-only') {
    core.info('Auto-rebase mode is queue-only; skipping non-queued PR auto-rebase.');
    return { action: 'disabled', mode: 'queue-only', rebased: [], conflicts: [], upToDate: [], skipped: [] };
  }

  if (!allowedBaseRefs.includes(baseRef)) {
    core.info(
      `Auto-rebase only manages [${allowedBaseRefs.join(', ')}] (got '${baseRef}'). Skipping.`
    );
    return {
      action: 'ignored_base',
      mode: resolvedMode,
      baseRef,
      rebased: [],
      conflicts: [],
      upToDate: [],
      skipped: [],
    };
  }

  const prs = Array.isArray(openPRs) ? openPRs : await fetchOpenPRsForBase(github, { owner, repo, baseRef });
  const { candidates, skipped: candidateSkipped } = selectAutoRebaseCandidates(prs, {
    baseRef,
    mode: resolvedMode,
    label: autoRebaseLabel,
  });

  const parsedCap = Number(maxAutoRebases);
  const limit = Number.isInteger(parsedCap) && parsedCap >= 0 ? parsedCap : DEFAULT_MAX_AUTO_REBASES;

  const rebased = [];
  const conflicts = [];
  const upToDate = [];
  const skipped = [...candidateSkipped];

  for (const pr of candidates) {
    if (rebased.length >= limit) {
      skipped.push({ number: pr.number, headRefName: pr.headRefName, reason: 'max_auto_rebases_reached' });
      continue;
    }

    const res = await rebaseSinglePR({
      github,
      core,
      runGit,
      owner,
      repo,
      pr,
      tokenSource,
      isQueue: false,
      failOnConflict: false,
      replyIfUpToDate: false,
      removeLabelOnConflict: autoRebaseLabel,
      autoLinearizeMode,
      pushArgs,
    });

    if (res.status === 'rebased' || res.status === 'linearized') {
      rebased.push({
        number: pr.number,
        headRefName: pr.headRefName,
        newSha: res.newSha,
        behindCount: res.behindCount,
        ...(res.status === 'linearized' ? { linearized: true, mergeCount: res.mergeCount } : {}),
      });
    } else if (res.status === 'conflict') {
      conflicts.push({ number: pr.number, headRefName: pr.headRefName });
    } else if (res.status === 'up_to_date') {
      upToDate.push(pr.number);
    } else {
      skipped.push({
        number: pr.number,
        headRefName: pr.headRefName,
        reason: res.reason || res.status || 'skipped',
      });
    }
  }

  core.info(
    `Auto-rebase (${resolvedMode}) on '${baseRef}': rebased=${rebased.length}, up_to_date=${upToDate.length}, conflicts=${conflicts.length}, skipped=${skipped.length}`
  );

  return {
    action: rebased.length > 0 ? 'rebased' : 'noop',
    mode: resolvedMode,
    rebased,
    conflicts,
    upToDate,
    skipped,
  };
}

function isAutoArmEligible(
  pr,
  {
    mode = DEFAULT_AUTO_ARM_MODE,
    allowedBases = DEFAULT_AUTO_ARM_BASES,
    skipLabels = DEFAULT_AUTO_ARM_SKIP_LABELS,
  } = {}
) {
  const resolvedMode = String(mode || DEFAULT_AUTO_ARM_MODE).trim();
  if (!VALID_AUTO_ARM_MODES.includes(resolvedMode) || resolvedMode === 'off') {
    return { eligible: false, reason: 'disabled' };
  }
  if (!pr) {
    return { eligible: false, reason: 'not_found' };
  }
  if (!Array.isArray(allowedBases) || !allowedBases.includes(pr.baseRefName)) {
    return { eligible: false, reason: 'disallowed_base' };
  }
  if (pr.autoMergeRequest) {
    return { eligible: false, reason: 'already_armed' };
  }
  if (pr.isDraft) {
    return { eligible: false, reason: 'draft' };
  }
  const headRepo = pr.headRepository?.nameWithOwner;
  const baseRepo = pr.baseRepository?.nameWithOwner;
  if (!headRepo || headRepo !== baseRepo) {
    return { eligible: false, reason: 'fork' };
  }
  if (isProtectedOrPromotionBranch(pr.headRefName)) {
    return { eligible: false, reason: 'protected_or_promotion_branch' };
  }
  if (pr.reviewDecision === 'CHANGES_REQUESTED') {
    return { eligible: false, reason: 'changes_requested' };
  }
  if (hasUnresolvedReviewThreads(pr)) {
    return { eligible: false, reason: 'unresolved_review_threads' };
  }
  if (hasAnyLabel(pr, skipLabels)) {
    return { eligible: false, reason: 'skip_label' };
  }
  if (resolvedMode === 'bots-only' && !isDependencyBotPr(pr)) {
    return { eligible: false, reason: 'not_bot' };
  }
  return { eligible: true, reason: null };
}

async function enableAutoMerge(
  github,
  { owner, repo, pr, mergeMethod = DEFAULT_AUTO_ARM_MERGE_METHOD, core }
) {
  const method = normalizeMergeMethod(mergeMethod);
  try {
    await github.graphql(
      `mutation($prId: ID!, $mergeMethod: PullRequestMergeMethod!) {
        enablePullRequestAutoMerge(input: { pullRequestId: $prId, mergeMethod: $mergeMethod }) {
          pullRequest {
            number
          }
        }
      }`,
      { prId: pr.id, mergeMethod: method }
    );
    core?.info(`Armed GitHub Auto-Merge (${method}) on PR #${pr.number} (${pr.headRefName}).`);
    return { status: 'armed', mergeMethod: method };
  } catch (err) {
    const msg = String(err?.message || err);
    const lower = msg.toLowerCase();
    if (lower.includes('already enabled')) {
      core?.info(`Auto-merge already enabled on PR #${pr.number} (${pr.headRefName}).`);
      return { status: 'already_enabled', mergeMethod: method };
    }
    if (lower.includes('clean status')) {
      core?.info(
        `PR #${pr.number} (${pr.headRefName}) is already in clean status; merging directly (${method}).`
      );
      try {
        await github.rest.pulls.merge({
          owner,
          repo,
          pull_number: pr.number,
          merge_method: method.toLowerCase(),
          sha: pr.headRefOid,
        });
        return { status: 'merged', mergeMethod: method };
      } catch (mergeErr) {
        const mergeMsg = String(mergeErr?.message || mergeErr);
        core?.warning(`Could not merge clean PR #${pr.number} directly: ${mergeMsg}`);
        return { status: 'error', mergeMethod: method, error: mergeMsg };
      }
    }
    core?.warning(`Could not arm Auto-Merge (${method}) on PR #${pr.number}: ${msg}`);
    return { status: 'error', mergeMethod: method, error: msg };
  }
}

async function autoArmPullRequest({
  github,
  core,
  owner,
  repo,
  prNumber,
  baseRef = 'integration',
  autoArmMode = DEFAULT_AUTO_ARM_MODE,
  autoArmBases = DEFAULT_AUTO_ARM_BASES,
  autoArmMergeMethod = DEFAULT_AUTO_ARM_MERGE_METHOD,
  autoArmSkipLabels = DEFAULT_AUTO_ARM_SKIP_LABELS,
}) {
  let resolvedMode = String(autoArmMode || DEFAULT_AUTO_ARM_MODE).trim();
  if (!VALID_AUTO_ARM_MODES.includes(resolvedMode)) {
    core?.warning(
      `Invalid autoArmMode '${resolvedMode}' (expected one of ${VALID_AUTO_ARM_MODES.join(', ')}); falling back to 'off'.`
    );
    resolvedMode = 'off';
  }

  if (resolvedMode === 'off') {
    core?.info('Auto-arm mode is off; skipping automatic Auto-Merge arming.');
    return { action: 'disabled', mode: 'off', prNumber };
  }

  const mergeMethod = normalizeMergeMethod(autoArmMergeMethod);

  if (!Array.isArray(autoArmBases) || !autoArmBases.includes(baseRef)) {
    core?.info(
      `Auto-arm only targets [${(autoArmBases || []).join(', ')}] (got '${baseRef}'). Skipping PR #${prNumber}.`
    );
    return { action: 'ignored_base', mode: resolvedMode, prNumber, baseRef };
  }

  const openPRs = await fetchOpenPRsForBase(github, { owner, repo, baseRef });
  const pr = openPRs.find((item) => item && item.number === Number(prNumber));
  if (!pr) {
    core?.info(`PR #${prNumber} is no longer open against '${baseRef}'; skipping auto-arm.`);
    return { action: 'not_found', mode: resolvedMode, prNumber };
  }

  const eligibility = isAutoArmEligible(pr, {
    mode: resolvedMode,
    allowedBases: autoArmBases,
    skipLabels: autoArmSkipLabels,
  });

  if (!eligibility.eligible) {
    core?.info(
      `Auto-arm skipped PR #${pr.number} (${pr.headRefName}): ${eligibility.reason}`
    );
    return {
      action: 'skipped',
      mode: resolvedMode,
      reason: eligibility.reason,
      prNumber: pr.number,
    };
  }

  const res = await enableAutoMerge(github, {
    owner,
    repo,
    pr,
    mergeMethod,
    core,
  });

  return {
    action: res.status,
    mode: resolvedMode,
    prNumber: pr.number,
    mergeMethod: res.mergeMethod,
    ...(res.error ? { error: res.error } : {}),
  };
}

async function handleEvent({
  github,
  context,
  core,
  runGit,
  baseRef = 'integration',
  allowedBaseRefs = ['integration', 'main'],
  requiredChecks = null,
  autoRebaseMode = DEFAULT_AUTO_REBASE_MODE,
  autoRebaseLabel = DEFAULT_AUTO_REBASE_LABEL,
  maxAutoRebases = DEFAULT_MAX_AUTO_REBASES,
  autoArmMode = DEFAULT_AUTO_ARM_MODE,
  autoArmBases = DEFAULT_AUTO_ARM_BASES,
  autoArmMergeMethod = DEFAULT_AUTO_ARM_MERGE_METHOD,
  autoArmSkipLabels = DEFAULT_AUTO_ARM_SKIP_LABELS,
  autoLinearizeMode = DEFAULT_AUTO_LINEARIZE_MODE,
  tokenSource = 'github-token',
  pushArgs = ['push', '--force-with-lease'],
  allowedAssociations = ['OWNER', 'MEMBER', 'COLLABORATOR'],
}) {
  const owner = context.repo.owner;
  const repo = context.repo.repo;
  const payload = context.payload || {};

  runGit(['config', 'user.name', 'github-actions[bot]']);
  runGit(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
  runGit(['fetch', 'origin', '--prune']);

  if (tokenSource === 'github-token') {
    if (isDependabotEvent(context)) {
      core.warning(
        'Using default GITHUB_TOKEN on a Dependabot event. Dependabot runs only receive Dependabot secrets (not Actions secrets) — mirror MONOREPO_SYNC_APP_ID+MONOREPO_SYNC_APP_PRIVATE_KEY (or MERGE_QUEUE_APP_*) under Settings -> Secrets and variables -> Dependabot so PRs do not stall at action_required.'
      );
    } else {
      core.warning(
        'Using default GITHUB_TOKEN. Configure MONOREPO_SYNC_APP_ID+MONOREPO_SYNC_APP_PRIVATE_KEY (or MERGE_QUEUE_APP_ID+MERGE_QUEUE_APP_PRIVATE_KEY / MERGE_QUEUE_TOKEN) so rebased PRs run CI automatically.'
      );
    }
  }

  if (context.eventName === 'issue_comment') {
    const assoc = payload.comment?.author_association;
    if (!allowedAssociations.includes(assoc)) {
      core.warning(`Ignoring /rebase comment from non-collaborator (author_association=${assoc}).`);
      return { action: 'ignored_non_collaborator', authorAssociation: assoc };
    }
    const { data: pr } = await github.rest.pulls.get({
      owner,
      repo,
      pull_number: payload.issue.number,
    });
    return rebaseSinglePR({
      github,
      core,
      runGit,
      owner,
      repo,
      pr,
      tokenSource,
      isQueue: false,
      failOnConflict: true,
      replyIfUpToDate: true,
      autoLinearizeMode,
      pushArgs,
    });
  }

  if (context.eventName === 'pull_request' && payload.action === 'labeled') {
    const { data: pr } = await github.rest.pulls.get({
      owner,
      repo,
      pull_number: payload.pull_request.number,
    });
    return rebaseSinglePR({
      github,
      core,
      runGit,
      owner,
      repo,
      pr,
      tokenSource,
      isQueue: false,
      failOnConflict: false,
      replyIfUpToDate: false,
      removeLabelOnConflict: payload.label?.name || autoRebaseLabel,
      autoLinearizeMode,
      pushArgs,
    });
  }

  if (context.eventName === 'pull_request' && AUTO_ARM_PR_ACTIONS.includes(payload.action)) {
    const prNumber = payload.pull_request?.number;
    const prBaseBranch = String(payload.pull_request?.base?.ref || baseRef || 'integration').trim();
    const resolvedAutoArmMode = String(
      payload.inputs?.auto_arm_mode || autoArmMode || DEFAULT_AUTO_ARM_MODE
    ).trim();
    const armResult = await autoArmPullRequest({
      github,
      core,
      owner,
      repo,
      prNumber,
      baseRef: prBaseBranch,
      autoArmMode: resolvedAutoArmMode,
      autoArmBases,
      autoArmMergeMethod,
      autoArmSkipLabels,
    });
    if (armResult.action === 'armed' && tokenSource === 'github-token') {
      const queueResult = await reconcileQueue({
        github,
        core,
        runGit,
        owner,
        repo,
        baseRef: prBaseBranch,
        allowedBaseRefs,
        requiredChecks,
        eventName: context.eventName,
        failedRun: null,
        autoLinearizeMode,
        tokenSource,
        pushArgs,
      });
      return { ...armResult, queue: queueResult };
    }
    return armResult;
  }

  const rawPrNumber = String(payload.inputs?.pr_number || '').trim();
  if (context.eventName === 'workflow_dispatch' && rawPrNumber) {
    const prNumber = Number(rawPrNumber);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      core.setFailed(`Invalid pr_number input: '${rawPrNumber}'`);
      return { action: 'invalid_input', rawPrNumber };
    }
    const { data: pr } = await github.rest.pulls.get({
      owner,
      repo,
      pull_number: prNumber,
    });
    return rebaseSinglePR({
      github,
      core,
      runGit,
      owner,
      repo,
      pr,
      tokenSource,
      isQueue: false,
      failOnConflict: true,
      replyIfUpToDate: false,
      autoLinearizeMode,
      pushArgs,
    });
  }

  let failedRun = null;
  let normalizedEventName = context.eventName;

  if (context.eventName === 'check_suite' && payload.check_suite) {
    const cs = payload.check_suite;
    failedRun = {
      headSha: cs.head_sha || null,
      workflowName: cs.app?.name || 'CI Check Suite',
      conclusion: String(cs.conclusion || 'failure').toUpperCase(),
      htmlUrl: cs.url || null,
    };
    normalizedEventName = 'workflow_run';
  } else if (context.eventName === 'workflow_run' && payload.workflow_run) {
    const wf = payload.workflow_run;
    failedRun = {
      headSha: wf.head_sha || null,
      workflowName: wf.name || 'CI Workflow',
      conclusion: String(wf.conclusion || 'failure').toUpperCase(),
      htmlUrl: wf.html_url || null,
    };
  }

  const pushBranch =
    context.eventName === 'push' && typeof context.ref === 'string' && context.ref.startsWith('refs/heads/')
      ? context.ref.slice('refs/heads/'.length)
      : '';
  const prBaseBranch =
    context.eventName === 'pull_request' && payload.pull_request?.base?.ref
      ? String(payload.pull_request.base.ref)
      : '';
  const resolvedBaseRef = String(
    payload.inputs?.base_branch || pushBranch || prBaseBranch || baseRef || 'integration'
  ).trim();

  const queueResult = await reconcileQueue({
    github,
    core,
    runGit,
    owner,
    repo,
    baseRef: resolvedBaseRef,
    allowedBaseRefs,
    requiredChecks,
    eventName: normalizedEventName,
    failedRun,
    autoLinearizeMode,
    tokenSource,
    pushArgs,
  });

  const resolvedAutoRebaseMode = String(
    payload.inputs?.auto_rebase_mode || autoRebaseMode || DEFAULT_AUTO_REBASE_MODE
  ).trim();

  const shouldRunAutoRebase =
    context.eventName === 'push' || (context.eventName === 'workflow_dispatch' && !rawPrNumber);

  if (shouldRunAutoRebase && resolvedAutoRebaseMode !== 'queue-only') {
    const autoRebase = await reconcileAutoRebase({
      github,
      core,
      runGit,
      owner,
      repo,
      baseRef: resolvedBaseRef,
      allowedBaseRefs,
      autoRebaseMode: resolvedAutoRebaseMode,
      autoRebaseLabel,
      maxAutoRebases,
      autoLinearizeMode,
      tokenSource,
      pushArgs,
    });
    return {
      ...queueResult,
      autoRebase,
    };
  }

  return queueResult;
}

module.exports = {
  REQUIRED_INTEGRATION_CHECKS,
  PROTECTED_TRUNK_BRANCHES,
  PROMOTION_BRANCH_REGEX,
  FAILURE_CONCLUSIONS,
  VALID_AUTO_REBASE_MODES,
  DEFAULT_AUTO_REBASE_MODE,
  DEFAULT_AUTO_REBASE_LABEL,
  DEFAULT_MAX_AUTO_REBASES,
  VALID_AUTO_ARM_MODES,
  DEFAULT_AUTO_ARM_MODE,
  VALID_MERGE_METHODS,
  DEFAULT_AUTO_ARM_MERGE_METHOD,
  DEFAULT_AUTO_ARM_BASES,
  DEFAULT_AUTO_ARM_SKIP_LABELS,
  AUTO_ARM_PR_ACTIONS,
  VALID_AUTO_LINEARIZE_MODES,
  DEFAULT_AUTO_LINEARIZE_MODE,
  OPEN_PRS_QUERY,
  normalizeMergeMethod,
  isProtectedOrPromotionBranch,
  hasUnresolvedReviewThreads,
  hasLabel,
  hasAnyLabel,
  isDependencyBotPr,
  isLinearizeBotPr,
  isDependabotEvent,
  shouldAutoLinearize,
  tryLinearizeCleanMergePr,
  isAutoArmEligible,
  findFailedRequiredCheck,
  selectQueueCandidates,
  selectAutoRebaseCandidates,
  fetchOpenPRsForBase,
  disableAutoMerge,
  enableAutoMerge,
  autoArmPullRequest,
  rebaseSinglePR,
  reconcileQueue,
  reconcileAutoRebase,
  handleEvent,
};
