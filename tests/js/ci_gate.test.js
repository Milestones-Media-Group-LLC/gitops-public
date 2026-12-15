'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { evaluateGateResults, formatMarkdownSummary } = require('../../scripts/js/ci_gate');

const CI_GATE_SCRIPT = path.resolve(__dirname, '../../scripts/js/ci_gate.js');

test('evaluateGateResults accepts array of success and skipped statuses when allowSkipped=true', () => {
  const res = evaluateGateResults(['success', 'skipped', 'success']);
  assert.equal(res.ok, true);
  assert.equal(res.summary.total, 3);
  assert.equal(res.summary.passed, 2);
  assert.equal(res.summary.skipped, 1);
  assert.equal(res.summary.failed, 0);
  assert.deepEqual(res.failures, []);
});

test('evaluateGateResults supports GitHub needs object map and rejects skipped when allowSkipped=false', () => {
  const needsMap = {
    lint: { result: 'success' },
    test: { result: 'success' },
    integration: { result: 'skipped' },
  };
  const okRes = evaluateGateResults(needsMap, { allowSkipped: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.summary.entries[2].job, 'integration');

  const strictRes = evaluateGateResults(needsMap, { allowSkipped: false });
  assert.equal(strictRes.ok, false);
  assert.deepEqual(strictRes.failures, [{ job: 'integration', result: 'skipped' }]);
});

test('evaluateGateResults fails closed on failure, cancelled, missing result, or empty/invalid input', () => {
  const failRes = evaluateGateResults({
    lint: { result: 'success' },
    unit: { result: 'failure' },
    e2e: { result: 'cancelled' },
    broken: {},
  });
  assert.equal(failRes.ok, false);
  assert.deepEqual(failRes.failures, [
    { job: 'unit', result: 'failure' },
    { job: 'e2e', result: 'cancelled' },
    { job: 'broken', result: 'missing' },
  ]);

  assert.equal(evaluateGateResults([]).ok, false);
  assert.equal(evaluateGateResults({}).ok, false);
  assert.equal(evaluateGateResults(null).ok, false);
  assert.equal(evaluateGateResults('success').ok, false);
});

test('formatMarkdownSummary renders table and overall status', () => {
  const evalPass = evaluateGateResults({ a: { result: 'success' }, b: { result: 'skipped' } });
  const md = formatMarkdownSummary(evalPass);
  assert.match(md, /\| `a` \| `success` \|/);
  assert.match(md, /\*\*Result:\*\* PASSED/);
});

test('CLI exits 0 on passing results, writes step summary, and exits 1 on failure', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmg-ci-gate-'));
  try {
    const summaryFile = path.join(tmpDir, 'summary.md');
    const out = execFileSync(
      process.execPath,
      [CI_GATE_SCRIPT, '--results-json', '{"js":{"result":"success"},"py":{"result":"skipped"}}'],
      {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile },
      }
    );
    assert.match(out, /All CI quality gates passed/);
    assert.match(fs.readFileSync(summaryFile, 'utf8'), /CI Quality Gate Summary/);

    assert.throws(
      () => {
        execFileSync(
          process.execPath,
          [CI_GATE_SCRIPT, '--no-allow-skipped'],
          {
            encoding: 'utf8',
            stdio: 'pipe',
            env: { ...process.env, GATE_RESULTS: '["success","skipped"]' },
          }
        );
      },
      (err) => err.status === 1 && /CI gate failed: job\[1\]=skipped/.test(err.stderr)
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
