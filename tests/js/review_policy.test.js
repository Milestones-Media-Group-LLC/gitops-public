'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const {
  evaluateReviewPolicy,
  parseCodeowners,
} = require('../../scripts/js/review_policy');

const SCRIPT = path.resolve(__dirname, '../../scripts/js/review_policy.js');
const REPO = 'Milestones-Media-Group-LLC/demo';
const SHA_1 = '1111111111111111111111111111111111111111';
const SHA_2 = '2222222222222222222222222222222222222222';

test('parseCodeowners prioritizes catch-all owners and ignores teams/comments', () => {
  const raw = [
    '# Maintainers',
    '* @jlambright @freakachu @org/platform-team',
    '/docs/ @doc-writer',
    '',
  ].join('\n');
  assert.deepEqual(parseCodeowners(raw), ['jlambright', 'freakachu']);

  const scopedOnly = '/crates/ @alice\n/docs/ @bob\n';
  assert.deepEqual(parseCodeowners(scopedOnly), ['alice', 'bob']);
});

test('exempt same-repo author passes without reviews on integration', () => {
  const res = evaluateReviewPolicy({
    prAuthor: 'jlambright',
    baseRef: 'integration',
    headSha: SHA_1,
    headRepo: REPO,
    baseRepo: REPO,
    exemptAuthors: ['jlambright'],
    approvers: ['jlambright', 'freakachu'],
    reviews: [],
  });
  assert.equal(res.ok, true);
  assert.equal(res.code, 'EXEMPT_AUTHOR');
});

test('exempt author from external fork does not bypass review when requireSameRepoForExempt=true', () => {
  const res = evaluateReviewPolicy({
    prAuthor: 'jlambright',
    baseRef: 'integration',
    headSha: SHA_1,
    headRepo: 'some-fork/demo',
    baseRepo: REPO,
    exemptAuthors: ['jlambright'],
    approvers: ['jlambright', 'freakachu'],
    requireSameRepoForExempt: true,
    reviews: [],
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'MAINTAINER_REVIEW_REQUIRED');
});

test('teammate PR requires non-author maintainer approval at exact head SHA', () => {
  const pending = evaluateReviewPolicy({
    prAuthor: 'freakachu',
    baseRef: 'integration',
    headSha: SHA_2,
    headRepo: REPO,
    baseRepo: REPO,
    exemptAuthors: ['jlambright'],
    approvers: ['jlambright', 'freakachu'],
    reviews: [
      // Self-approval ignored
      { user: { login: 'freakachu' }, state: 'APPROVED', commit_id: SHA_2 },
      // Stale approval on SHA_1 ignored
      { user: { login: 'jlambright' }, state: 'APPROVED', commit_id: SHA_1 },
    ],
  });
  assert.equal(pending.ok, false);
  assert.equal(pending.code, 'MAINTAINER_REVIEW_REQUIRED');

  const approved = evaluateReviewPolicy({
    prAuthor: 'freakachu',
    baseRef: 'integration',
    headSha: SHA_2,
    headRepo: REPO,
    baseRepo: REPO,
    exemptAuthors: ['jlambright'],
    approvers: ['jlambright', 'freakachu'],
    reviews: [
      { user: { login: 'jlambright' }, state: 'APPROVED', commit_id: SHA_2 },
      // Follow-up COMMENTED review preserves approval
      { user: { login: 'jlambright' }, state: 'COMMENTED', commit_id: SHA_2 },
    ],
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.code, 'APPROVED_BY_MAINTAINER');
});

test('changes_requested or dismissed review blocks even if another commit existed', () => {
  const blocked = evaluateReviewPolicy({
    prAuthor: 'contributor',
    baseRef: 'integration',
    headSha: SHA_2,
    headRepo: 'contributor/demo',
    baseRepo: REPO,
    exemptAuthors: ['jlambright'],
    approvers: ['jlambright', 'freakachu'],
    reviews: [
      { user: { login: 'jlambright' }, state: 'APPROVED', commit_id: SHA_2 },
      { user: { login: 'freakachu' }, state: 'CHANGES_REQUESTED', commit_id: SHA_2 },
    ],
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'CHANGES_REQUESTED');

  const dismissed = evaluateReviewPolicy({
    prAuthor: 'contributor',
    baseRef: 'integration',
    headSha: SHA_2,
    headRepo: 'contributor/demo',
    baseRepo: REPO,
    exemptAuthors: ['jlambright'],
    approvers: ['jlambright', 'freakachu'],
    reviews: [
      { user: { login: 'jlambright' }, state: 'APPROVED', commit_id: SHA_2 },
      { user: { login: 'jlambright' }, state: 'DISMISSED', commit_id: SHA_2 },
    ],
  });
  assert.equal(dismissed.ok, false);
  assert.equal(dismissed.code, 'MAINTAINER_REVIEW_REQUIRED');
});

test('non-target base branch (main) skips conditional check cleanly', () => {
  const res = evaluateReviewPolicy({
    prAuthor: 'freakachu',
    baseRef: 'main',
    headSha: SHA_1,
    headRepo: REPO,
    baseRepo: REPO,
    exemptAuthors: ['jlambright'],
    approvers: ['jlambright', 'freakachu'],
    targetBranches: ['integration'],
    reviews: [],
  });
  assert.equal(res.ok, true);
  assert.equal(res.code, 'REVIEW_SKIPPED_BRANCH');
});

test('CLI fetches CODEOWNERS and reviews from GitHub REST API', async () => {
  let activePrAuthor = 'freakachu';
  let activeReviews = [];
  const codeownersB64 = Buffer.from('* @jlambright @freakachu\n', 'utf8').toString('base64');

  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === `/repos/${REPO}/pulls/42`) {
      res.end(
        JSON.stringify({
          number: 42,
          user: { login: activePrAuthor },
          base: { ref: 'integration', repo: { full_name: REPO } },
          head: { sha: SHA_2, repo: { full_name: REPO } },
        })
      );
      return;
    }
    if (req.url.startsWith(`/repos/${REPO}/contents/.github/CODEOWNERS`)) {
      res.end(JSON.stringify({ content: codeownersB64, encoding: 'base64' }));
      return;
    }
    if (req.url.startsWith(`/repos/${REPO}/pulls/42/reviews`)) {
      res.end(JSON.stringify(activeReviews));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: 'Not Found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const apiUrl = `http://127.0.0.1:${addr.port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-policy-'));
  const eventPath = path.join(tmpDir, 'event.json');
  fs.writeFileSync(
    eventPath,
    JSON.stringify({
      repository: { full_name: REPO },
      pull_request: {
        number: 42,
        user: { login: 'freakachu' },
        base: { ref: 'integration', repo: { full_name: REPO } },
        head: { sha: SHA_2, repo: { full_name: REPO } },
      },
    })
  );

  const childEnv = {
    PATH: process.env.PATH || '',
    HOME: process.env.HOME || os.tmpdir(),
  };
  const commonArgs = [
    SCRIPT,
    '--event-path',
    eventPath,
    '--repo',
    REPO,
    '--api-url',
    apiUrl,
    '--exempt-authors',
    'jlambright',
  ];

  try {
    // 1. Teammate without review -> exit 1
    let failed = false;
    try {
      await execFileAsync(process.execPath, commonArgs, { env: childEnv });
    } catch (err) {
      failed = err.code === 1 && err.stderr.includes('MAINTAINER_REVIEW_REQUIRED');
    }
    assert.equal(failed, true);

    // 2. Maintainer submits approval at SHA_2 -> exit 0
    activeReviews = [{ user: { login: 'jlambright' }, state: 'APPROVED', commit_id: SHA_2 }];
    const { stdout: passOut } = await execFileAsync(process.execPath, commonArgs, { env: childEnv });
    assert.match(passOut, /APPROVED_BY_MAINTAINER/);

    // 3. Exempt author -> exit 0 even with zero reviews
    activePrAuthor = 'jlambright';
    activeReviews = [];
    const { stdout: exemptOut } = await execFileAsync(process.execPath, commonArgs, { env: childEnv });
    assert.match(exemptOut, /EXEMPT_AUTHOR/);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('same-repo GitHub App [bot] login in exemptAuthors passes while fork spoof fails closed', () => {
  const sameRepo = evaluateReviewPolicy({
    prAuthor: 'mmg-monorepo-manager[bot]',
    baseRef: 'integration',
    headSha: SHA_1,
    headRepo: REPO,
    baseRepo: REPO,
    exemptAuthors: ['jlambright', 'mmg-monorepo-manager[bot]'],
    approvers: ['jlambright', 'freakachu'],
    reviews: [],
  });
  assert.equal(sameRepo.ok, true);
  assert.equal(sameRepo.code, 'EXEMPT_AUTHOR');

  const forkSpoof = evaluateReviewPolicy({
    prAuthor: 'mmg-monorepo-manager[bot]',
    baseRef: 'integration',
    headSha: SHA_1,
    headRepo: 'some-fork/demo',
    baseRepo: REPO,
    exemptAuthors: ['jlambright', 'mmg-monorepo-manager[bot]'],
    approvers: ['jlambright', 'freakachu'],
    requireSameRepoForExempt: true,
    reviews: [],
  });
  assert.equal(forkSpoof.ok, false);
  assert.equal(forkSpoof.code, 'MAINTAINER_REVIEW_REQUIRED');
});
