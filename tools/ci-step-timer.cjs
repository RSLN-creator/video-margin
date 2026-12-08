'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

function readOption(args, name, fallback = '') {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}

function safeCell(value) {
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function appendSummary(reportDir, stdout = process.stdout) {
  const reportPath = path.join(path.resolve(reportDir), 'step-times.jsonl');
  if (!fs.existsSync(reportPath)) {
    stdout.write('没有找到 CI 步骤计时记录。\n');
    return 0;
  }
  const records = fs.readFileSync(reportPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const rows = [
    '## CI 单次步骤计时',
    '',
    '| 步骤 | 耗时（ms） | 退出码 |',
    '| --- | ---: | ---: |',
    ...records.map((item) => `| ${safeCell(item.name)} | ${item.elapsedMs} | ${item.exitCode} |`),
    '',
    '> 每一步只计时原本就会执行的那一次命令；Core/Future 测试没有重跑。数据基于当前 runner 的 monotonic clock，单次样本不能代表优化倍率。',
    '',
  ];
  const markdown = rows.join('\n');
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) fs.appendFileSync(summaryPath, markdown, 'utf8');
  stdout.write(markdown);
  return 0;
}

function record(reportDir, name, elapsedMs, exitCode, signal = null, error = '') {
  const dir = path.resolve(reportDir);
  fs.mkdirSync(dir, { recursive: true });
  const item = {
    name,
    elapsedMs: Math.max(0, Number(elapsedMs) || 0),
    exitCode: Number.isInteger(exitCode) ? exitCode : 1,
    signal: signal || null,
    error: error ? String(error) : '',
  };
  fs.appendFileSync(path.join(dir, 'step-times.jsonl'), JSON.stringify(item) + '\n', 'utf8');
  return item;
}

function main(argv) {
  if (argv[0] === '--summary') {
    return appendSummary(argv[1] || '.test-reports');
  }

  const separator = argv.indexOf('--');
  if (separator < 0) {
    process.stderr.write('用法：node tools/ci-step-timer.cjs --name <步骤名> --report-dir <目录> -- <命令> [参数...]\n');
    process.stderr.write('或：node tools/ci-step-timer.cjs --summary <目录>\n');
    return 2;
  }
  const options = argv.slice(0, separator);
  const command = argv[separator + 1];
  const commandArgs = argv.slice(separator + 2);
  const name = readOption(options, '--name', command || 'unnamed');
  const reportDir = readOption(options, '--report-dir', '.test-reports');
  const exitCodeFile = readOption(options, '--exit-code-file', '');
  if (!command) {
    process.stderr.write('计时命令不能为空。\n');
    return 2;
  }

  const started = process.hrtime.bigint();
  let child;
  try {
    child = spawn(command, commandArgs, { stdio: 'inherit', env: process.env });
  } catch (error) {
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    record(reportDir, name, elapsedMs, 127, null, error.message);
    process.stderr.write(`无法启动步骤「${name}」：${error.message}\n`);
    return 127;
  }

  let spawnError = null;
  child.on('error', (error) => { spawnError = error; });
  child.on('close', (code, signal) => {
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    const exitCode = Number.isInteger(code) ? code : (signal ? 128 : 1);
    let reportedExitCode = exitCode;
    if (exitCodeFile) {
      try {
        const raw = fs.readFileSync(path.resolve(exitCodeFile), 'utf8').trim();
        if (/^\d+$/.test(raw)) reportedExitCode = Number(raw);
      } catch (error) {
        // A command without a readable sidecar uses its actual process status.
        process.stderr.write(`无法读取步骤退出码文件 ${exitCodeFile}：${error.message}\n`);
      }
    }
    record(reportDir, name, elapsedMs, reportedExitCode, signal, spawnError?.message || '');
    if (spawnError) process.stderr.write(`无法启动步骤「${name}」：${spawnError.message}\n`);
    // Keep the wrapper's real command exit status; sidecar status is for reporting only.
    process.exitCode = exitCode;
  });
  return null;
}

const result = main(process.argv.slice(2));
if (result !== null) process.exitCode = result;
