'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { parseComponent, validateManifest, buildManifest, verifyAssets, promotePlan } = require('../../scripts/js/artifact_manifest');
const SCRIPT = path.resolve(__dirname, '../../scripts/js/artifact_manifest.js');

const SHA = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;

function sample() {
  return buildManifest({
    sha: SHA,
    tree: TREE,
    createdAt: '2026-12-08T00:00:00Z',
    components: [`edge=oci:ghcr.io/org/app/edge@${D1}`, `bundle=asset:web-bundle.tgz@${D2}`],
  });
}

test('buildManifest sorts components and validates', () => {
  const m = sample();
  assert.deepEqual(m.components.map((c) => c.name), ['bundle', 'edge']);
  assert.deepEqual(validateManifest(m), []);
});

test('parseComponent rejects malformed specs', () => {
  for (const bad of ['noequals', '=oci:x@sha256:1', 'a=oci:x', 'a=x@y']) {
    assert.throws(() => parseComponent(bad));
  }
});

test('mutable tags and malformed digests are rejected', () => {
  for (const digest of ['latest', 'sha256:abc', `sha1:${'1'.repeat(40)}`, `sha256:${'G'.repeat(64)}`]) {
    assert.throws(
      () => buildManifest({ sha: SHA, tree: TREE, components: [`x=oci:ghcr.io/o/i@${digest}`] }),
      /digest/,
    );
  }
});

test('duplicate names, unknown types, bad refs and empty components fail', () => {
  assert.throws(() => buildManifest({ sha: SHA, tree: TREE, components: [`x=oci:a/b@${D1}`, `x=oci:a/c@${D2}`] }), /duplicate/);
  assert.throws(() => buildManifest({ sha: SHA, tree: TREE, components: [`x=zip:a@${D1}`] }), /type/);
  assert.throws(() => buildManifest({ sha: SHA, tree: TREE, components: [`x=oci:../../etc@${D1}`] }), /oci repository/);
  assert.throws(() => buildManifest({ sha: SHA, tree: TREE, components: [`x=asset:a/b.tgz@${D1}`] }), /asset file/);
  assert.throws(() => buildManifest({ sha: SHA, tree: TREE, components: [] }), /non-empty/);
  assert.throws(() => buildManifest({ sha: 'nope', tree: TREE, components: [`x=oci:a/b@${D1}`] }), /sourceSha/);
});

test('promotePlan retags by digest and never references a rebuild', () => {
  const plan = promotePlan(sample(), 'v1.2.3-rc.4');
  const oci = plan.ops.find((o) => o.op === 'oci-retag');
  assert.equal(oci.from, `ghcr.io/org/app/edge@${D1}`);
  assert.deepEqual(oci.to, ['ghcr.io/org/app/edge:v1.2.3-rc.4', 'ghcr.io/org/app/edge:1.2.3-rc.4']);
  const asset = plan.ops.find((o) => o.op === 'asset-attach');
  assert.equal(asset.sha256, '2'.repeat(64));
  assert.equal(plan.sourceSha, SHA);
});

test('promotePlan rejects tag injection and invalid manifests', () => {
  for (const tag of ['', 'latest', 'v1.2', 'v1.2.3; rm -rf /', 'v1.2.3 --force']) {
    assert.throws(() => promotePlan(sample(), tag), /invalid release tag/);
  }
  assert.throws(() => promotePlan({ schemaVersion: 1 }, 'v1.0.0'));
});

test('CLI write, validate and promote-plan round trip', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-'));
  const out = path.join(dir, 'm.json');
  execFileSync('node', [SCRIPT, 'write', '--sha', SHA, '--tree', TREE, '--out', out,
    '--component', `edge=oci:ghcr.io/org/edge@${D1}`]);
  assert.match(execFileSync('node', [SCRIPT, 'validate', out], { encoding: 'utf8' }), /manifest ok/);
  const plan = JSON.parse(execFileSync('node', [SCRIPT, 'promote-plan', out, '--tag', 'v0.1.0'], { encoding: 'utf8' }));
  assert.equal(plan.ops.length, 1);
  fs.writeFileSync(out, JSON.stringify({ schemaVersion: 2 }));
  assert.throws(() => execFileSync('node', [SCRIPT, 'validate', out], { stdio: 'pipe' }));
});

const crypto = require('node:crypto');

test('verifyAssets passes on matching tree and sha256 digest', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-'));
  const payload = Buffer.from('binary-release-bytes');
  fs.writeFileSync(path.join(tmp, 'app.tgz'), payload);
  const digest = 'sha256:' + crypto.createHash('sha256').update(payload).digest('hex');
  const m = buildManifest({
    sha: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    components: [`cli=asset:app.tgz@${digest}`],
  });
  const res = verifyAssets(m, { dir: tmp, expectedTree: 'b'.repeat(40) });
  assert.equal(res.verified.length, 1);
  assert.equal(res.verified[0].digest, digest);
});

test('verifyAssets fails closed on tree mismatch, missing file, or tampered bytes (adversarial)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-adv-'));
  const payload = Buffer.from('clean');
  fs.writeFileSync(path.join(tmp, 'app.tgz'), payload);
  const digest = 'sha256:' + crypto.createHash('sha256').update(payload).digest('hex');
  const m = buildManifest({
    sha: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    components: [`cli=asset:app.tgz@${digest}`],
  });
  assert.throws(() => verifyAssets(m, { dir: tmp, expectedTree: 'c'.repeat(40) }), /tree mismatch/);
  fs.writeFileSync(path.join(tmp, 'app.tgz'), Buffer.from('tampered'));
  assert.throws(() => verifyAssets(m, { dir: tmp }), /digest mismatch/);
  fs.unlinkSync(path.join(tmp, 'app.tgz'));
  assert.throws(() => verifyAssets(m, { dir: tmp }), /missing asset/);
});
