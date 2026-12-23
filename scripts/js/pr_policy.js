'use strict';

const fs = require('fs');

const DEFAULT_ALLOWED_TYPES = [
  'feature',
  'feat',
  'fix',
  'bugfix',
  'chore',
  'docs',
  'doc',
  'refactor',
  'refac',
  'ref',
  'test',
  'tests',
  'perf',
  'ci',
  'build',
  'bld',
  'hotfix',
  'spike',
  'release',
  'rel',
  'support',
  'style',
  'revert',
];

const DEFAULT_AUTOMATED_PREFIXES = [
  'dependabot/',
  'renovate/',
  'github-actions/',
  'ci-bot/',
  'snyk/',
  'codecov/',
  'stitch/',
];

const FORBIDDEN_BACKMERGE_HEADS = ['main', 'master', 'integration'];
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasInvalidPathSegments(ref) {
  if (!ref || typeof ref !== 'string') return true;
  if (ref.startsWith('/') || ref.endsWith('/') || ref.includes('//')) return true;
  const segments = ref.split('/');
  return segments.some((seg) => !seg || seg === '.' || seg === '..' || !SEGMENT_RE.test(seg));
}

function matchesStructuredBranch(headRef, allowedTypes) {
  if (hasInvalidPathSegments(headRef)) return false;
  const escapedTypes = allowedTypes.map(escapeRegExp).join('|');
  if (!escapedTypes) return false;
  const re = new RegExp(`^[A-Za-z0-9._-]+\\/(${escapedTypes})\\/[A-Za-z0-9._/-]+$`);
  return re.test(headRef);
}

function matchesGitflowBranch(headRef, allowedTypes) {
  if (hasInvalidPathSegments(headRef)) return false;
  const escapedTypes = allowedTypes.map(escapeRegExp).join('|');
  if (!escapedTypes) return false;
  const re = new RegExp(`^(${escapedTypes})\\/[A-Za-z0-9._/-]+$`);
  return re.test(headRef);
}

function matchesAutomatedPrefix(headRef, automatedPrefixes) {
  if (hasInvalidPathSegments(headRef)) return false;
  return automatedPrefixes.some((prefix) => {
    if (!prefix || !headRef.startsWith(prefix)) return false;
    return headRef.length > prefix.length;
  });
}

function evaluatePrPolicy({
  baseRef,
  headRef,
  headRepo,
  baseRepo,
  allowedTypes = DEFAULT_ALLOWED_TYPES,
  automatedPrefixes = DEFAULT_AUTOMATED_PREFIXES,
  allowForkBranches = false,
  allowForkBotBranches = false,
}) {
  const base = String(baseRef || '').trim();
  const head = String(headRef || '').trim();
  const hRepo = headRepo ? String(headRepo).trim() : '';
  const bRepo = baseRepo ? String(baseRepo).trim() : '';
  const sameRepo = Boolean(hRepo && bRepo && hRepo === bRepo);

  if (!head) {
    return {
      ok: false,
      code: 'INTEGRATION_BRANCH_INVALID',
      message: 'Head branch reference is empty.',
    };
  }

  if (base === 'main') {
    if (!sameRepo) {
      return {
        ok: false,
        code: 'MAIN_FORK_FORBIDDEN',
        message: `Main accepts only same-repository branches (got headRepo='${hRepo || '<none>'}', baseRepo='${bRepo || '<none>'}').`,
      };
    }

    const isIntegration = head === 'integration';
    const isPromotionOrHotfix = matchesStructuredBranch(head, ['hotfix', 'promote']);
    if (!isIntegration && !isPromotionOrHotfix) {
      return {
        ok: false,
        code: 'MAIN_SOURCE_FORBIDDEN',
        message: `Main accepts only same-repository 'integration', '{user}/hotfix/{slug}', or '{user}/promote/{slug}' (got '${head}').`,
      };
    }

    return {
      ok: true,
      code: 'OK',
      message: `Branch policy satisfied for main: '${head}' -> 'main'.`,
    };
  }

  if (base === 'integration') {
    if (matchesAutomatedPrefix(head, automatedPrefixes)) {
      if (sameRepo || allowForkBotBranches) {
        return {
          ok: true,
          code: 'OK',
          message: `Automated branch policy satisfied for integration: '${head}' -> 'integration'.`,
        };
      }
      return {
        ok: false,
        code: 'INTEGRATION_BRANCH_INVALID',
        message: `Automated bot branch '${head}' is not permitted from a fork repository.`,
      };
    }

    if (!sameRepo && allowForkBranches) {
      if (hasInvalidPathSegments(head)) {
        return {
          ok: false,
          code: 'INTEGRATION_BRANCH_INVALID',
          message: `Fork head branch '${head}' contains invalid path segments.`,
        };
      }
      return {
        ok: true,
        code: 'OK',
        message: `External fork branch policy satisfied for integration: '${hRepo}:${head}' -> '${bRepo || 'origin'}:integration'.`,
      };
    }

    if (FORBIDDEN_BACKMERGE_HEADS.includes(head)) {
      return {
        ok: false,
        code: 'BACKMERGE_FORBIDDEN',
        message: `Backmerging '${head}' into 'integration' is strictly prohibited; rebase onto main instead.`,
      };
    }

    if (matchesStructuredBranch(head, allowedTypes) || matchesGitflowBranch(head, allowedTypes)) {
      return {
        ok: true,
        code: 'OK',
        message: `Branch policy satisfied for integration: '${head}' -> 'integration'.`,
      };
    }

    return {
      ok: false,
      code: 'INTEGRATION_BRANCH_INVALID',
      message: `Integration accepts only '{user}/{type}/{slug}', '{type}/{slug}' (where type is one of ${allowedTypes.join('|')}), or same-repo automated bot branches (got '${head}').`,
    };
  }

  return {
    ok: false,
    code: 'UNEXPECTED_BASE_BRANCH',
    message: `Unexpected PR target base branch '${base || '<empty>'}' (expected 'integration' or 'main').`,
  };
}

function parseCliArgs(argv) {
  const opts = {
    baseRef: process.env.BASE_REF || '',
    headRef: process.env.HEAD_REF || '',
    headRepo: process.env.HEAD_REPO || '',
    baseRepo: process.env.BASE_REPO || '',
    eventPath: process.env.GITHUB_EVENT_PATH || '',
    allowForkBranches: String(process.env.ALLOW_FORK_BRANCHES || '').trim().toLowerCase() === 'true',
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--base') {
      opts.baseRef = argv[++i] || '';
    } else if (arg === '--head') {
      opts.headRef = argv[++i] || '';
    } else if (arg === '--head-repo') {
      opts.headRepo = argv[++i] || '';
    } else if (arg === '--base-repo') {
      opts.baseRepo = argv[++i] || '';
    } else if (arg === '--event-path') {
      opts.eventPath = argv[++i] || '';
    } else if (arg === '--allow-fork-branches') {
      opts.allowForkBranches = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.eventPath && fs.existsSync(opts.eventPath)) {
    const payload = JSON.parse(fs.readFileSync(opts.eventPath, 'utf8'));
    if (payload.merge_group) opts.mergeGroup = true;
    const pr = payload.pull_request || {};
    if (!opts.baseRef) opts.baseRef = pr.base?.ref || '';
    if (!opts.headRef) opts.headRef = pr.head?.ref || '';
    if (!opts.headRepo) opts.headRepo = pr.head?.repo?.full_name || '';
    if (!opts.baseRepo) opts.baseRepo = pr.base?.repo?.full_name || payload.repository?.full_name || '';
  }

  return opts;
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: pr_policy.js [options]',
      '',
      'Options:',
      '  --base <ref>             Target base branch (or BASE_REF env)',
      '  --head <ref>             Source head branch (or HEAD_REF env)',
      '  --head-repo <owner/repo> Source head repository (or HEAD_REPO env)',
      '  --base-repo <owner/repo> Target base repository (or BASE_REPO env)',
      '  --event-path <file>      GitHub pull_request event JSON path (or GITHUB_EVENT_PATH)',
      '  --allow-fork-branches    Allow contributor branches from external forks into integration',
      '  -h, --help               Show this help text',
      '',
    ].join('\n')
  );
}

if (require.main === module) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    if (opts.mergeGroup) {
      console.log('merge_group event: PR already validated before queue entry.');
      process.exit(0);
    }
    const result = evaluatePrPolicy(opts);
    if (result.ok) {
      console.log(result.message);
      process.exit(0);
    }
    const prefix = process.env.GITHUB_ACTIONS === 'true' ? '::error::' : 'ERROR: ';
    console.error(`${prefix}[${result.code}] ${result.message}`);
    process.exit(1);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(2);
  }
}

module.exports = {
  DEFAULT_ALLOWED_TYPES,
  DEFAULT_AUTOMATED_PREFIXES,
  FORBIDDEN_BACKMERGE_HEADS,
  evaluatePrPolicy,
  parseCliArgs,
};
