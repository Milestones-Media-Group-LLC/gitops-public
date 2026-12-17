'use strict';

const fs = require('fs');

const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const DEFAULT_TARGET_BRANCHES = ['integration'];
const FORMAL_REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

function normalizeList(input) {
  if (Array.isArray(input)) {
    return input.map((v) => String(v || '').trim()).filter(Boolean);
  }
  return String(input || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function validateLogins(list, label) {
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (!GITHUB_LOGIN_RE.test(raw)) {
      throw new Error(`Invalid GitHub login '${raw}' in ${label}`);
    }
    const lower = raw.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
  }
  return out;
}

function parseCodeowners(text) {
  const catchAllOwners = [];
  const allOwners = [];
  const seenCatchAll = new Set();
  const seenAll = new Set();

  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const tokens = trimmed.split(/\s+/);
    if (tokens.length < 2) continue;
    const pattern = tokens[0];
    const isCatchAll = pattern === '*' || pattern === '/*';
    for (const token of tokens.slice(1)) {
      if (token.startsWith('#')) break;
      if (!token.startsWith('@') || token.includes('/')) continue;
      const login = token.slice(1);
      if (!GITHUB_LOGIN_RE.test(login)) continue;
      const lower = login.toLowerCase();
      if (!seenAll.has(lower)) {
        seenAll.add(lower);
        allOwners.push(lower);
      }
      if (isCatchAll && !seenCatchAll.has(lower)) {
        seenCatchAll.add(lower);
        catchAllOwners.push(lower);
      }
    }
  }

  return catchAllOwners.length > 0 ? catchAllOwners : allOwners;
}

function evaluateReviewPolicy({
  prAuthor,
  baseRef,
  headSha,
  headRepo,
  baseRepo,
  exemptAuthors = [],
  approvers = [],
  targetBranches = DEFAULT_TARGET_BRANCHES,
  requireSameRepoForExempt = true,
  requiredApprovals = 1,
  reviews = [],
}) {
  const base = String(baseRef || '').trim();
  const branches = normalizeList(targetBranches);
  if (!branches.includes(base)) {
    return {
      ok: true,
      code: 'REVIEW_SKIPPED_BRANCH',
      message: `Conditional review check skipped for base branch '${base || '<empty>'}' (enforced branches: ${branches.join(', ') || '<none>'}).`,
    };
  }

  const author = String(prAuthor || '').trim().toLowerCase();
  if (!author || !GITHUB_LOGIN_RE.test(author)) {
    return {
      ok: false,
      code: 'INVALID_PR_AUTHOR',
      message: `Invalid or missing pull request author login '${prAuthor || ''}'.`,
    };
  }

  const hRepo = String(headRepo || '').trim();
  const bRepo = String(baseRepo || '').trim();
  const sameRepo = Boolean(hRepo && bRepo && hRepo.toLowerCase() === bRepo.toLowerCase());
  const normalizedExempt = validateLogins(normalizeList(exemptAuthors), 'exemptAuthors');

  if (normalizedExempt.includes(author)) {
    if (!requireSameRepoForExempt || sameRepo) {
      return {
        ok: true,
        code: 'EXEMPT_AUTHOR',
        message: `Maintainer author '@${author}' is exempt from peer review on '${base}'.`,
      };
    }
  }

  const sha = String(headSha || '').trim().toLowerCase();
  if (!SHA_RE.test(sha)) {
    return {
      ok: false,
      code: 'INVALID_HEAD_SHA',
      message: `Invalid or missing PR head commit SHA '${headSha || ''}'.`,
    };
  }

  const normalizedApprovers = validateLogins(normalizeList(approvers), 'approvers');
  const eligibleApprovers = new Set(normalizedApprovers.filter((u) => u !== author));
  if (eligibleApprovers.size === 0) {
    return {
      ok: false,
      code: 'NO_ELIGIBLE_APPROVERS',
      message: `Conditional review gate fail-closed: zero eligible non-author approvers configured for PR by '@${author}'.`,
    };
  }

  const latestByApprover = new Map();
  for (const rev of Array.isArray(reviews) ? reviews : []) {
    const reviewer = String(rev?.user?.login || '').trim().toLowerCase();
    const state = String(rev?.state || '').trim().toUpperCase();
    if (!eligibleApprovers.has(reviewer)) continue;
    if (!FORMAL_REVIEW_STATES.has(state)) continue;
    latestByApprover.set(reviewer, {
      state,
      commitId: String(rev?.commit_id || '').trim().toLowerCase(),
    });
  }

  const blockers = [];
  const approvalsAtHead = [];
  for (const [reviewer, decision] of latestByApprover.entries()) {
    if (decision.state === 'CHANGES_REQUESTED') {
      blockers.push(`@${reviewer}`);
    } else if (decision.state === 'APPROVED' && decision.commitId === sha) {
      approvalsAtHead.push(`@${reviewer}`);
    }
  }

  if (blockers.length > 0) {
    return {
      ok: false,
      code: 'CHANGES_REQUESTED',
      message: `PR by '@${author}' blocked by changes requested from ${blockers.join(', ')}.`,
    };
  }

  const needed = Math.max(1, Number(requiredApprovals) || 1);
  if (approvalsAtHead.length >= needed) {
    return {
      ok: true,
      code: 'APPROVED_BY_MAINTAINER',
      message: `Approved at ${sha.slice(0, 7)} by ${approvalsAtHead.join(', ')}.`,
    };
  }

  const approverNames = Array.from(eligibleApprovers)
    .map((u) => `@${u}`)
    .join(', ');
  return {
    ok: false,
    code: 'MAINTAINER_REVIEW_REQUIRED',
    message: `PR by '@${author}' targeting '${base}' requires ${needed} formal approval(s) at commit ${sha.slice(0, 7)} from eligible maintainer(s) (${approverNames}).`,
  };
}

async function githubJson(apiBase, urlPath, token, { allow404 = false } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'gitops-public-review-policy',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${apiBase.replace(/\/+$/, '')}${urlPath}`, { headers });
  if (allow404 && res.status === 404) return null;
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GitHub API ${urlPath} failed (${res.status}): ${text.slice(0, 240)}`);
  }
  return text ? JSON.parse(text) : null;
}

async function fetchPaginatedReviews(apiBase, repo, prNumber, token) {
  const reviews = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await githubJson(
      apiBase,
      `/repos/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
      token
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    reviews.push(...batch);
    if (batch.length < 100) break;
  }
  return reviews;
}

async function fetchCodeowners(apiBase, repo, baseRef, token) {
  const candidates = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];
  for (const filePath of candidates) {
    const data = await githubJson(
      apiBase,
      `/repos/${repo}/contents/${filePath}?ref=${encodeURIComponent(baseRef)}`,
      token,
      { allow404: true }
    );
    if (data && data.content) {
      const decoded = Buffer.from(data.content, 'base64').toString('utf8');
      return parseCodeowners(decoded);
    }
  }
  return [];
}

function parseCliArgs(argv) {
  const opts = {
    eventPath: process.env.GITHUB_EVENT_PATH || '',
    repo: process.env.GITHUB_REPOSITORY || '',
    apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
    token: process.env.GITHUB_TOKEN || '',
    exemptAuthors: process.env.EXEMPT_AUTHORS || '',
    approvers: process.env.APPROVERS || '',
    targetBranches: process.env.TARGET_BRANCHES || 'integration',
    requireSameRepoForExempt:
      String(process.env.REQUIRE_SAME_REPO_FOR_EXEMPT || 'true').trim().toLowerCase() !== 'false',
    requiredApprovals: Number(process.env.REQUIRED_APPROVALS || '1'),
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--event-path') opts.eventPath = argv[++i] || '';
    else if (arg === '--repo') opts.repo = argv[++i] || '';
    else if (arg === '--api-url') opts.apiUrl = argv[++i] || '';
    else if (arg === '--exempt-authors') opts.exemptAuthors = argv[++i] || '';
    else if (arg === '--approvers') opts.approvers = argv[++i] || '';
    else if (arg === '--target-branches') opts.targetBranches = argv[++i] || '';
    else if (arg === '--required-approvals') opts.requiredApprovals = Number(argv[++i] || '1');
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

async function runFromGitHubEvent(opts) {
  if (!opts.eventPath || !fs.existsSync(opts.eventPath)) {
    throw new Error('Missing GitHub event JSON (--event-path or GITHUB_EVENT_PATH).');
  }
  const payload = JSON.parse(fs.readFileSync(opts.eventPath, 'utf8'));
  if (payload.merge_group && !payload.pull_request) {
    return { ok: true, code: 'MERGE_GROUP_SKIP', message: 'merge_group event: review already enforced before queue entry.' };
  }
  const prPayload = payload.pull_request;
  if (!prPayload || !prPayload.number) {
    throw new Error('Event payload does not contain pull_request metadata.');
  }
  const repo = opts.repo || prPayload.base?.repo?.full_name || payload.repository?.full_name || '';
  if (!REPO_RE.test(repo)) {
    throw new Error(`Invalid repository '${repo}'.`);
  }
  const prNumber = Number(prPayload.number);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid pull request number '${prPayload.number}'.`);
  }

  const livePr = await githubJson(opts.apiUrl, `/repos/${repo}/pulls/${prNumber}`, opts.token);
  const prAuthor = livePr.user?.login || prPayload.user?.login || '';
  const baseRef = livePr.base?.ref || prPayload.base?.ref || '';
  const headSha = livePr.head?.sha || prPayload.head?.sha || '';
  const headRepo = livePr.head?.repo?.full_name || prPayload.head?.repo?.full_name || '';
  const baseRepo = livePr.base?.repo?.full_name || repo;

  const branches = normalizeList(opts.targetBranches);
  if (!branches.includes(String(baseRef).trim())) {
    return evaluateReviewPolicy({
      prAuthor,
      baseRef,
      headSha,
      headRepo,
      baseRepo,
      targetBranches: branches,
    });
  }

  let approvers = normalizeList(opts.approvers);
  if (approvers.length === 0) {
    approvers = await fetchCodeowners(opts.apiUrl, repo, baseRef, opts.token);
  }
  const reviews = await fetchPaginatedReviews(opts.apiUrl, repo, prNumber, opts.token);

  return evaluateReviewPolicy({
    prAuthor,
    baseRef,
    headSha,
    headRepo,
    baseRepo,
    exemptAuthors: opts.exemptAuthors,
    approvers,
    targetBranches: branches,
    requireSameRepoForExempt: opts.requireSameRepoForExempt,
    requiredApprovals: opts.requiredApprovals,
    reviews,
  });
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: review_policy.js [options]',
      '',
      'Options:',
      '  --event-path <file>       GitHub event JSON path (or GITHUB_EVENT_PATH)',
      '  --repo <owner/repo>       Repository slug (or GITHUB_REPOSITORY)',
      '  --api-url <url>           GitHub REST API base URL (default: https://api.github.com)',
      '  --exempt-authors <list>   Comma-separated PR authors exempt from review',
      '  --approvers <list>        Comma-separated approvers (falls back to base CODEOWNERS)',
      '  --target-branches <list>  Comma-separated base branches to enforce (default: integration)',
      '  --required-approvals <n>  Minimum head-SHA approvals required (default: 1)',
      '  -h, --help                Show this help text',
      '',
    ].join('\n')
  );
}

if (require.main === module) {
  (async () => {
    try {
      const opts = parseCliArgs(process.argv.slice(2));
      if (opts.help) {
        printHelp();
        process.exit(0);
      }
      const result = await runFromGitHubEvent(opts);
      if (result.ok) {
        console.log(`[${result.code}] ${result.message}`);
        process.exit(0);
      }
      const prefix = process.env.GITHUB_ACTIONS === 'true' ? '::error::' : 'ERROR: ';
      console.error(`${prefix}[${result.code}] ${result.message}`);
      process.exit(1);
    } catch (err) {
      console.error(`ERROR: ${err.message}`);
      process.exit(2);
    }
  })();
}

module.exports = {
  DEFAULT_TARGET_BRANCHES,
  evaluateReviewPolicy,
  parseCliArgs,
  parseCodeowners,
  runFromGitHubEvent,
};
