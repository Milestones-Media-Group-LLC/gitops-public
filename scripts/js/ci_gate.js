'use strict';

const fs = require('fs');

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function evaluateGateResults(resultsInput, { allowSkipped = true } = {}) {
  if (!Array.isArray(resultsInput) && !isPlainObject(resultsInput)) {
    return {
      ok: false,
      summary: { total: 0, passed: 0, skipped: 0, failed: 1, entries: [] },
      failures: [{ job: '<input>', result: 'invalid_input' }],
    };
  }

  const rawEntries = Array.isArray(resultsInput)
    ? resultsInput.map((item, idx) => [`job[${idx}]`, item])
    : Object.entries(resultsInput);

  if (rawEntries.length === 0) {
    return {
      ok: false,
      summary: { total: 0, passed: 0, skipped: 0, failed: 1, entries: [] },
      failures: [{ job: '<input>', result: 'empty_results' }],
    };
  }

  const entries = [];
  const failures = [];
  let passed = 0;
  let skipped = 0;
  let failed = 0;

  for (const [job, rawVal] of rawEntries) {
    let rawResult = null;
    if (typeof rawVal === 'string') {
      rawResult = rawVal;
    } else if (isPlainObject(rawVal) && typeof rawVal.result === 'string') {
      rawResult = rawVal.result;
    }

    const normalized = rawResult ? rawResult.trim().toLowerCase() : 'missing';
    const isSuccess = normalized === 'success';
    const isSkipped = normalized === 'skipped' && allowSkipped;
    const ok = isSuccess || isSkipped;

    if (isSuccess) {
      passed += 1;
    } else if (isSkipped) {
      skipped += 1;
    } else {
      failed += 1;
      failures.push({ job, result: normalized });
    }

    entries.push({ job, result: normalized, ok });
  }

  return {
    ok: failures.length === 0,
    summary: {
      total: entries.length,
      passed,
      skipped,
      failed,
      entries,
    },
    failures,
  };
}

function formatMarkdownSummary(evaluation) {
  const lines = [
    '### CI Quality Gate Summary',
    '',
    '| Job | Result | Gate Status |',
    '| --- | --- | --- |',
  ];
  for (const entry of evaluation.summary.entries) {
    const icon = entry.ok ? (entry.result === 'skipped' ? '⏭️ skipped' : '✅ passed') : '❌ failed';
    lines.push(`| \`${entry.job}\` | \`${entry.result}\` | ${icon} |`);
  }
  lines.push('');
  lines.push(
    evaluation.ok
      ? `**Result:** PASSED (${evaluation.summary.passed} passed, ${evaluation.summary.skipped} skipped)`
      : `**Result:** FAILED (${evaluation.summary.failed} failed)`
  );
  lines.push('');
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const opts = {
    resultsJson: process.env.GATE_RESULTS || '',
    allowSkipped: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--results-json') {
      opts.resultsJson = argv[++i] ?? '';
    } else if (arg === '--no-allow-skipped') {
      opts.allowSkipped = false;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: ci_gate.js [--results-json <json>] [--no-allow-skipped] [--help]',
      '',
      'Evaluates upstream GitHub Actions job results (either `${{ toJSON(needs.*.result) }}`',
      'or `${{ toJSON(needs) }}`) and fails closed on empty, missing, or non-passing results.',
      '',
      'Options:',
      '  --results-json <json>  JSON array or object of job results (or GATE_RESULTS env)',
      '  --no-allow-skipped     Treat "skipped" jobs as gate failures',
      '  -h, --help             Show this help message',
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

    if (!String(opts.resultsJson || '').trim()) {
      console.error('ERROR: Missing gate results JSON (--results-json or GATE_RESULTS).');
      process.exit(1);
    }

    let parsed;
    try {
      parsed = JSON.parse(opts.resultsJson);
    } catch (err) {
      console.error(`ERROR: Invalid gate results JSON: ${err.message}`);
      process.exit(1);
    }

    const evaluation = evaluateGateResults(parsed, { allowSkipped: opts.allowSkipped });
    for (const entry of evaluation.summary.entries) {
      const tag = entry.ok ? (entry.result === 'skipped' ? 'SKIP' : 'PASS') : 'FAIL';
      console.log(`[${tag}] ${entry.job}: ${entry.result}`);
    }

    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${formatMarkdownSummary(evaluation)}\n`, 'utf8');
      } catch (_) {}
    }

    if (!evaluation.ok) {
      const detail = evaluation.failures.map((f) => `${f.job}=${f.result}`).join(', ');
      console.error(`CI gate failed: ${detail}`);
      process.exit(1);
    }

    console.log(
      `All CI quality gates passed (${evaluation.summary.passed} passed, ${evaluation.summary.skipped} skipped).`
    );
    process.exit(0);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(2);
  }
}

module.exports = {
  evaluateGateResults,
  formatMarkdownSummary,
  parseCliArgs,
};
