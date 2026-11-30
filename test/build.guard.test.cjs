'use strict';
/* 证明 build.cjs 的导出防线真的会拦住漏掉的符号 */
const fs = require('fs');
const { execFileSync } = require('child_process');

const orig = fs.readFileSync('build.cjs', 'utf8');
const needle = "  'videoKey',\n";
if (!orig.includes(needle)) {
  console.error('找不到要剔除的行');
  process.exit(2);
}

let failedAsExpected = false;
try {
  fs.writeFileSync('build.cjs', orig.replace(needle, ''), 'utf8');
  try {
    execFileSync(process.execPath, ['build.cjs'], { stdio: 'pipe' });
    console.log('FAIL: 剔除 videoKey 后构建仍然成功（防线没生效）');
  } catch (e) {
    const msg = String(e.stderr || '');
    if (msg.includes('L.videoKey')) {
      console.log('OK: 构建被拦住 ->', msg.trim().split('\n')[0]);
      failedAsExpected = true;
    } else {
      console.log('FAIL: 构建失败但不是因为 videoKey ->', msg.trim().slice(0, 200));
    }
  }
} finally {
  fs.writeFileSync('build.cjs', orig, 'utf8');
}

if (!failedAsExpected) process.exit(1);
// 复原后必须能正常构建
execFileSync(process.execPath, ['build.cjs'], { stdio: 'inherit' });
