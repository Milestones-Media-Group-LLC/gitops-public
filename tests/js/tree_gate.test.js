'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { gateRef, check, checkSafe, record } = require('../../scripts/js/tree_gate');
const SCRIPT = path.resolve(__dirname, '../../scripts/js/tree_gate.js');

function sh(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-gate-'));
  const remote = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  sh(dir, 'init', '-q', '--bare', remote);
  sh(work, 'init', '-q', '-b', 'integration');
  sh(work, 'config', 'user.email', 't@example.com');
  sh(work, 'config', 'user.name', 't');
  sh(work, 'remote', 'add', 'origin', remote);
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\n');
  sh(work, 'add', '.');
  sh(work, 'commit', '-qm', 'one');
  return { dir, remote, work };
}

test('gateRef rejects unsafe names, prefixes, and malformed tree shas', () => {
  const tree = 'a'.repeat(40);
  assert.equal(gateRef('ci', tree), `refs/gitops/gate/ci/${tree}`);
  assert.equal(gateRef('ci', tree, 'refs/mmg/gate'), `refs/mmg/gate/ci/${tree}`);
  for (const badPrefix of ['', 'heads/main', 'refs/bad/../x', 'refs/a/', 'refs/BAD']) {
    assert.throws(() => gateRef('ci', tree, badPrefix), /invalid gate prefix/);
  }
  for (const bad of ['', '../x', 'CI', 'a b', 'a/b', 'x'.repeat(65), null, undefined]) {
    assert.throws(() => gateRef(bad, tree), /invalid gate name/);
  }
  for (const bad of ['', 'zz', 'a'.repeat(39), 'a'.repeat(41), '../../x', null]) {
    assert.throws(() => gateRef('ci', bad), /invalid tree sha/);
  }
});

test('record then check hits; a different tree misses', () => {
  const { work } = fixture();
  assert.equal(checkSafe({ name: 'ci', cwd: work }).hit, false);
  record({ name: 'ci', cwd: work });
  assert.equal(check({ name: 'ci', cwd: work }).hit, true);
  assert.equal(checkSafe({ name: 'other', cwd: work }).hit, false);
  fs.writeFileSync(path.join(work, 'a.txt'), 'two\n');
  sh(work, 'commit', '-qam', 'two');
  assert.equal(checkSafe({ name: 'ci', cwd: work }).hit, false);
});

test('a rebased commit with identical tree still hits (new sha, same tree)', () => {
  const { work } = fixture();
  record({ name: 'ci', cwd: work });
  sh(work, 'commit', '-q', '--amend', '--allow-empty', '-m', 'reworded');
  assert.equal(check({ name: 'ci', cwd: work }).hit, true);
});

test('lookup failure (unreachable remote) fails closed to a miss', () => {
  const { work } = fixture();
  sh(work, 'remote', 'set-url', 'origin', path.join(os.tmpdir(), 'does-not-exist-remote.git'));
  const res = checkSafe({ name: 'ci', cwd: work });
  assert.equal(res.hit, false);
  assert.ok(res.error);
});

test('marker refs do not appear as branches or tags', () => {
  const { work, remote } = fixture();
  record({ name: 'ci', cwd: work });
  assert.equal(sh(remote, 'branch', '--list'), '');
  assert.equal(sh(remote, 'tag', '--list'), '');
});

test('CLI writes hit/tree to GITHUB_OUTPUT and rejects bad usage', () => {
  const { work, dir } = fixture();
  const out = path.join(dir, 'out.txt');
  const env = { ...process.env, GITHUB_OUTPUT: out };
  execFileSync('node', [SCRIPT, 'record', '--name', 'ci'], { cwd: work, env });
  execFileSync('node', [SCRIPT, 'check', '--name', 'ci'], { cwd: work, env });
  const text = fs.readFileSync(out, 'utf8');
  assert.match(text, /hit=true/);
  assert.match(text, /tree=[0-9a-f]{40}/);
  assert.throws(() => execFileSync('node', [SCRIPT, 'bogus'], { cwd: work, stdio: 'pipe' }));
  assert.throws(() => execFileSync('node', [SCRIPT, 'check', '--name', '../evil'], { cwd: work, stdio: 'pipe' }));
});
