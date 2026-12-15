'use strict';

// Tree gate: remember "this exact source tree already passed gate <name>" so a
// rebase-merged commit (new SHA, identical tree) does not re-run heavy suites.
//
// Marker = lightweight ref <prefix>/<name>/<tree-sha> on the remote.
// Not a branch or tag, so it never shows up in UIs or triggers workflows.
//
// CLI: node tree_gate.js <check|record> --name <gate> [--rev HEAD] [--remote origin] [--prefix refs/gitops/gate]
// Writes `hit=true|false` (check) and `tree=<sha>` to $GITHUB_OUTPUT when set.

const fs = require('fs');
const { execFileSync } = require('child_process');

const DEFAULT_PREFIX = 'refs/gitops/gate';
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TREE_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const PREFIX_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function validatePrefix(prefix) {
  const value = prefix == null ? DEFAULT_PREFIX : String(prefix);
  if (!value.startsWith('refs/') || value.endsWith('/')) {
    throw new Error(`invalid gate prefix: ${JSON.stringify(prefix)}`);
  }
  const segments = value.slice('refs/'.length).split('/');
  if (segments.length === 0 || segments.some((seg) => !PREFIX_SEGMENT_RE.test(seg) || seg === '.' || seg === '..')) {
    throw new Error(`invalid gate prefix: ${JSON.stringify(prefix)}`);
  }
  return value;
}

function gateRef(name, tree, prefix = DEFAULT_PREFIX) {
  const cleanPrefix = validatePrefix(prefix);
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new Error(`invalid gate name: ${JSON.stringify(name)}`);
  }
  if (typeof tree !== 'string' || !TREE_RE.test(tree)) {
    throw new Error(`invalid tree sha: ${JSON.stringify(tree)}`);
  }
  return `${cleanPrefix}/${name}/${tree}`;
}

function git(args, { cwd } = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function treeOf(rev, opts) {
  return git(['rev-parse', '--verify', `${rev}^{tree}`], opts);
}

function check({ name, rev = 'HEAD', remote = 'origin', prefix = DEFAULT_PREFIX, cwd } = {}) {
  const tree = treeOf(rev, { cwd });
  const ref = gateRef(name, tree, prefix);
  const out = git(['ls-remote', '--exit-code', remote, ref], { cwd });
  return { hit: out.length > 0, tree, ref };
}

function checkSafe(opts) {
  try {
    return check(opts);
  } catch (err) {
    // ls-remote --exit-code exits 2 when the ref is absent. Any other failure
    // (network, auth) must fail closed to a miss: heavy suites run.
    const tree = treeOf(opts.rev || 'HEAD', { cwd: opts.cwd });
    return {
      hit: false,
      tree,
      ref: gateRef(opts.name, tree, opts.prefix),
      error: err.status === 2 ? null : String(err.message),
    };
  }
}

function record({ name, rev = 'HEAD', remote = 'origin', prefix = DEFAULT_PREFIX, cwd } = {}) {
  const tree = treeOf(rev, { cwd });
  const ref = gateRef(name, tree, prefix);
  const commit = git(['rev-parse', '--verify', `${rev}^{commit}`], { cwd });
  try {
    git(['push', remote, `${commit}:${ref}`], { cwd });
    return { tree, ref, commit, alreadyRecorded: false };
  } catch (err) {
    // Another run already verified and recorded this exact tree under a
    // different commit SHA (e.g. pull/N/merge vs pull/M/merge or rebase).
    // Never force-push and never mask real auth/network push errors.
    const existing = checkSafe({ name, rev, remote, prefix, cwd });
    if (existing.hit) {
      return { tree, ref, commit, alreadyRecorded: true };
    }
    throw err;
  }
}

function parseArgs(argv) {
  const opts = {};
  const cmd = argv[0];
  for (let i = 1; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key.startsWith('--') || i + 1 >= argv.length) throw new Error(`bad argument: ${key}`);
    opts[key.slice(2)] = argv[i + 1];
  }
  return { cmd, opts };
}

function emit(outputs) {
  for (const [k, v] of Object.entries(outputs)) console.log(`${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(''));
  }
}

function main(argv) {
  const { cmd, opts } = parseArgs(argv);
  if (cmd === 'check') {
    const res = checkSafe(opts);
    if (res.error) console.error(`tree gate lookup failed, treating as miss: ${res.error}`);
    emit({ hit: String(res.hit), tree: res.tree });
  } else if (cmd === 'record') {
    const res = record(opts);
    emit({ tree: res.tree, ref: res.ref });
  } else {
    throw new Error('usage: tree_gate.js <check|record> --name <gate> [--rev HEAD] [--remote origin] [--prefix refs/gitops/gate]');
  }
}

module.exports = { DEFAULT_PREFIX, gateRef, treeOf, check, checkSafe, record, parseArgs };

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
