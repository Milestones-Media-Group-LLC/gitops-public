'use strict';

// Build-once release manifest. The release-train hardening run builds every
// artifact once and writes this manifest (source sha + tree + immutable
// digests). Release candidates and stable releases only retag/promote the
// recorded digests; they never rebuild.
//
// CLI:
//   node artifact_manifest.js write --sha <sha> --tree <tree> --out manifest.json \
//        --component name=oci:ghcr.io/org/img@sha256:<64hex> \
//        --component name=asset:file.tgz@sha256:<64hex>
//   node artifact_manifest.js validate manifest.json
//   node artifact_manifest.js promote-plan manifest.json --tag v1.2.3-rc.1
// promote-plan only prints JSON describing retag operations; it executes nothing.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SHA_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TAG_RE = /^v?\d+\.\d+\.\d+(-rc\.?\d+)?$/;
const OCI_RE = /^[a-z0-9][a-z0-9./_-]*$/;
const ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function parseComponent(spec) {
  const eq = spec.indexOf('=');
  if (eq < 1) throw new Error(`component must be name=type:ref@digest: ${spec}`);
  const name = spec.slice(0, eq);
  const rest = spec.slice(eq + 1);
  const colon = rest.indexOf(':');
  const at = rest.lastIndexOf('@');
  if (colon < 1 || at < colon) throw new Error(`component must be name=type:ref@digest: ${spec}`);
  const type = rest.slice(0, colon);
  const ref = rest.slice(colon + 1, at);
  const digest = rest.slice(at + 1);
  return { name, type, ref, digest };
}

function validateManifest(m) {
  const errors = [];
  if (!m || typeof m !== 'object' || Array.isArray(m)) return ['manifest must be an object'];
  if (m.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!SHA_RE.test(m.sourceSha || '')) errors.push('sourceSha must be a 40-hex commit sha');
  if (!/^[0-9a-f]{40}$/.test(m.tree || '')) errors.push('tree must be a 40-hex tree sha');
  if (!Array.isArray(m.components) || m.components.length === 0) {
    errors.push('components must be a non-empty array');
    return errors;
  }
  const seen = new Set();
  for (const c of m.components) {
    const label = `component ${JSON.stringify(c && c.name)}`;
    if (!c || !NAME_RE.test(c.name || '')) errors.push(`${label}: invalid name`);
    else if (seen.has(c.name)) errors.push(`${label}: duplicate name`);
    else seen.add(c.name);
    if (!c) continue;
    if (c.type !== 'oci' && c.type !== 'asset') errors.push(`${label}: type must be oci or asset`);
    if (!DIGEST_RE.test(c.digest || '')) errors.push(`${label}: digest must be sha256:<64 hex> (tags are mutable)`);
    if (c.type === 'oci' && !OCI_RE.test(c.ref || '')) errors.push(`${label}: invalid oci repository`);
    if (c.type === 'asset' && !ASSET_RE.test(c.ref || '')) errors.push(`${label}: invalid asset file name`);
  }
  return errors;
}

function buildManifest({ sha, tree, components, createdAt }) {
  const manifest = {
    schemaVersion: 1,
    sourceSha: sha,
    tree,
    createdAt: createdAt || new Date().toISOString(),
    components: components.map(parseComponent).sort((a, b) => a.name.localeCompare(b.name)),
  };
  const errors = validateManifest(manifest);
  if (errors.length) throw new Error(errors.join('; '));
  return manifest;
}


function verifyAssets(manifest, { dir = '.', expectedTree = '' } = {}) {
  const errors = validateManifest(manifest);
  if (errors.length) throw new Error(errors.join('; '));
  if (expectedTree && manifest.tree !== expectedTree) {
    throw new Error(`tree mismatch: manifest has ${manifest.tree}, expected ${expectedTree}`);
  }
  const verified = [];
  for (const c of manifest.components) {
    if (c.type !== 'asset') continue;
    const filePath = path.resolve(dir, c.ref);
    if (!fs.existsSync(filePath)) {
      throw new Error(`missing asset ${c.ref} at ${filePath}`);
    }
    const actual = 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    if (actual !== c.digest) {
      throw new Error(`digest mismatch for ${c.ref}: expected ${c.digest}, got ${actual}`);
    }
    verified.push({ name: c.name, file: c.ref, digest: actual });
  }
  return { tree: manifest.tree, sourceSha: manifest.sourceSha, verified };
}

function promotePlan(manifest, tag) {
  const errors = validateManifest(manifest);
  if (errors.length) throw new Error(errors.join('; '));
  if (!TAG_RE.test(tag || '')) throw new Error(`invalid release tag: ${tag}`);
  const version = tag.replace(/^v/, '');
  const ops = [];
  for (const c of manifest.components) {
    if (c.type === 'oci') {
      ops.push({ component: c.name, op: 'oci-retag', from: `${c.ref}@${c.digest}`, to: [`${c.ref}:${tag}`, `${c.ref}:${version}`] });
    } else {
      ops.push({ component: c.name, op: 'asset-attach', file: c.ref, sha256: c.digest.slice('sha256:'.length) });
    }
  }
  return { tag, sourceSha: manifest.sourceSha, ops };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'write') {
    const opts = { component: [] };
    for (let i = 0; i < rest.length; i += 2) {
      const k = rest[i];
      if (!k.startsWith('--') || i + 1 >= rest.length) throw new Error(`bad argument: ${k}`);
      if (k === '--component') opts.component.push(rest[i + 1]);
      else opts[k.slice(2)] = rest[i + 1];
    }
    const manifest = buildManifest({ sha: opts.sha, tree: opts.tree, components: opts.component });
    fs.writeFileSync(opts.out || 'manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
  } else if (cmd === 'validate') {
    const errors = validateManifest(JSON.parse(fs.readFileSync(rest[0], 'utf8')));
    if (errors.length) throw new Error(errors.join('\n'));
    console.log('manifest ok');
  } else if (cmd === 'promote-plan') {
    const tagIdx = rest.indexOf('--tag');
    const plan = promotePlan(JSON.parse(fs.readFileSync(rest[0], 'utf8')), tagIdx >= 0 ? rest[tagIdx + 1] : '');
    console.log(JSON.stringify(plan, null, 2));
  } else if (cmd === 'verify-assets') {
    const manifestPath = rest[0];
    let dir = '.';
    let expectedTree = '';
    for (let i = 1; i < rest.length; i += 2) {
      if (rest[i] === '--dir') dir = rest[i + 1];
      else if (rest[i] === '--tree') expectedTree = rest[i + 1];
      else throw new Error(`bad argument: ${rest[i]}`);
    }
    const res = verifyAssets(JSON.parse(fs.readFileSync(manifestPath, 'utf8')), { dir, expectedTree });
    console.log(JSON.stringify(res, null, 2));
  } else {
    throw new Error('usage: artifact_manifest.js <write|validate|promote-plan|verify-assets> ...');
  }
}

module.exports = { parseComponent, validateManifest, buildManifest, verifyAssets, promotePlan };

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
