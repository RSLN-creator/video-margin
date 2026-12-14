'use strict';

/**
 * Run every project gate in one pass and print a single verdict.
 *
 * Why this exists: the gates already existed as separate npm scripts, but a change could pass one and
 * break another because nothing ran them together. This wrapper gives one objective exit code, which
 * is the part a person or an agent can act on. It adds no new checks and does not change product
 * behaviour; each gate keeps its own logic and its own output.
 *
 * Usage:
 *   node tools/gates.cjs          # run all gates
 *   node tools/gates.cjs --list   # print gate order only
 *
 * Exit code 0 only when every gate exits 0.
 */

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const GATES = [
  { name: 'core tests', command: 'npm', args: ['run', 'test:core'] },
  { name: 'build', command: 'npm', args: ['run', 'build'] },
  { name: 'empty catch', command: 'npm', args: ['run', 'check:catch'] },
  { name: 'stats tables', command: 'npm', args: ['run', 'check:stats'] },
  { name: 'test counts', command: 'node', args: ['tools/test-counts.cjs', '--json'] },
];

function runGate(gate) {
  const startedMs = Date.now();
  const run = spawnSync(gate.command, gate.args, {
    cwd: ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    maxBuffer: 32 * 1024 * 1024,
  });
  const exitCode = run.status === null ? 1 : run.status;
  return {
    name: gate.name,
    exitCode,
    elapsedMs: Date.now() - startedMs,
    output: `${run.stdout || ''}${run.stderr || ''}`,
  };
}

function tail(text, lines) {
  return text.trimEnd().split('\n').slice(-lines).join('\n');
}

function main() {
  const listOnly = process.argv.includes('--list');
  if (listOnly) {
    for (const gate of GATES) console.log(`${gate.command} ${gate.args.join(' ')}`);
    return 0;
  }

  const results = [];
  for (const gate of GATES) {
    const result = runGate(gate);
    results.push(result);
    console.log(`${result.exitCode === 0 ? 'PASS' : 'FAIL'}  ${result.name.padEnd(14)} ${result.elapsedMs}ms`);
  }

  const failed = results.filter((result) => result.exitCode !== 0);
  console.log('');
  if (!failed.length) {
    console.log(`全部 ${results.length} 道闸门通过。`);
    return 0;
  }
  console.log(`失败 ${failed.length}/${results.length} 道闸门：`);
  for (const result of failed) {
    console.log(`\n--- ${result.name} (exit ${result.exitCode})`);
    console.log(tail(result.output, 25));
  }
  return 1;
}

process.exit(main());
