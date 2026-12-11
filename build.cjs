'use strict';

/**
 * 构建入口：把 main.js 及其本地依赖打成 Obsidian 可加载的单文件。
 *
 * 除了打包，它还做一件容易被忽略但很重要的事：**给产物写上可追溯标识**。
 *
 * 为什么需要（真实踩坑）：正式库安装的插件与仓库构建可以长期分叉，而两边
 * `manifest.json` 的版本号完全相同（都是 0.4.12）。实测过一次：安装的是 169 KB
 * 的 1.x 单文件，仓库构建是 710 KB 的 2.0 —— 光看版本号毫无察觉。
 *
 * 于是构建时把 commit、构建时间、产物哈希写进：
 *   - dist.main.js 文件头的注释（打开文件就能看到）
 *   - BUILD.json（给 tools/verify-deploy.cjs 与人工对账用）
 * 安装到库里的 main.js 只要看一眼第一行，就能判断它是不是这份构建。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildSync } = require('esbuild');

const ROOT = __dirname;
const OUT = path.join(ROOT, 'dist.main.js');

/** 当前 commit；无 git 或未提交时如实标注，不假装有值。 */
function currentCommit() {
  try {
    const hash = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    // 只看已跟踪文件的改动：仓库根目录长期存在 _diag/ _work/ 之类的排查产物，
    // 用默认的 --porcelain 会把每次构建都标成 -dirty，反而让"这份产物对应哪个提交"
    // 失去意义。未跟踪文件不影响构建内容，不该参与溯源标记。
    const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ROOT, encoding: 'utf8' }).trim();
    return dirty ? `${hash}-dirty` : hash;
  } catch (_) {
    return 'unknown';
  }
}

buildSync({
  absWorkingDir: ROOT,
  entryPoints: ['main.js'],
  outfile: OUT,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2022',
  external: ['obsidian', 'electron', '@electron/remote'],
  legalComments: 'inline',
  logLevel: 'info',
});

// 打包完成后再写标识：哈希必须覆盖最终字节，写完之后正文不再变动。
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')).version;
const commit = currentCommit();
const builtAt = new Date().toISOString();
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(OUT)).digest('hex').toUpperCase();

const buildTag = `/* video-margin build ${version} commit=${commit} built=${builtAt} sha256=${sha256} */`;
const body = fs.readFileSync(OUT, 'utf8');
fs.writeFileSync(OUT, `${buildTag}\n${body}`, 'utf8');

// 标识写进文件后哈希会变，所以记录的是"安装侧可直接比对"的最终哈希。
const finalSha = crypto.createHash('sha256').update(fs.readFileSync(OUT)).digest('hex').toUpperCase();
const report = { version, commit, builtAt, bodySha256: sha256, fileSha256: finalSha, bytes: fs.statSync(OUT).size };
fs.writeFileSync(path.join(ROOT, 'BUILD.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

console.log(`BUILD.json  ${version} @ ${commit}  最终哈希 ${finalSha.slice(0, 16)}…`);
