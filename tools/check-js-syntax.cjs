'use strict';

/**
 * Parse every tracked JavaScript file with `node --check`.
 *
 * Why this is separate from the comment checker: the comment checker only reads
 * text, so it cannot catch a comment that accidentally terminates an enclosing
 * template literal. The English-comment migration produced exactly that failure
 * in diagnostic tools, and the workflow did not execute those files.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const root = process.cwd();
const files = execFileSync('git', ['ls-files', '*.js', '*.cjs'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && fs.existsSync(path.join(root, line)));

const failures = [];
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) {
    failures.push({ file, detail: (result.stderr || result.stdout || '').trim().split('\n')[0] });
  }
}

if (failures.length) {
  console.error(`JavaScript syntax check failed for ${failures.length} file(s):`);
  for (const failure of failures) console.error(`- ${failure.file}: ${failure.detail}`);
  process.exitCode = 1;
} else {
  console.log(`JavaScript syntax OK for ${files.length} tracked file(s).`);
}
