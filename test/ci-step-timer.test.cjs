'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const TIMER = path.resolve(__dirname, '..', 'tools', 'ci-step-timer.cjs');

function makeReportDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vm-ci-step-time-'));
}

function runTimer(dir, args) {
  return spawnSync(process.execPath, [TIMER, ...args], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    timeout: 10000,
  });
}

test('计时器只执行命令一次，并记录 monotonic wall-clock 与退出码', () => {
  const dir = makeReportDir();
  try {
    const result = runTimer(dir, [
      '--name', 'probe command',
      '--report-dir', dir,
      '--', process.execPath, '-e', 'process.stdout.write("ran-once")',
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'ran-once');
    const rows = fs.readFileSync(path.join(dir, 'step-times.jsonl'), 'utf8').trim().split('\n');
    assert.equal(rows.length, 1, '同一命令只能写一条计时记录');
    const record = JSON.parse(rows[0]);
    assert.equal(record.name, 'probe command');
    assert.equal(record.exitCode, 0);
    assert.equal(record.signal, null);
    assert.ok(Number.isFinite(record.elapsedMs) && record.elapsedMs >= 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('计时器保留失败命令的真实退出码，不掩盖 CI 失败', () => {
  const dir = makeReportDir();
  try {
    const result = runTimer(dir, [
      '--name', 'failing probe',
      '--report-dir', dir,
      '--', process.execPath, '-e', 'process.exit(17)',
    ]);
    assert.equal(result.status, 17);
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'step-times.jsonl'), 'utf8').trim());
    assert.equal(record.name, 'failing probe');
    assert.equal(record.exitCode, 17);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('步骤摘要按记录生成表格，不启动或重跑任何被计时命令', () => {
  const dir = makeReportDir();
  try {
    fs.writeFileSync(path.join(dir, 'step-times.jsonl'), [
      JSON.stringify({ name: 'Install', elapsedMs: 1234.5, exitCode: 0, signal: null, error: '' }),
      JSON.stringify({ name: 'Core tests', elapsedMs: 6789.1, exitCode: 0, signal: null, error: '' }),
    ].join('\n') + '\n');
    const result = runTimer(dir, ['--summary', dir]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\| Install \| 1234.5 \| 0 \|/);
    assert.match(result.stdout, /\| Core tests \| 6789.1 \| 0 \|/);
    assert.match(result.stdout, /没有重跑/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
