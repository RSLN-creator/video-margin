'use strict';

/**
 * Build entry point: bundle `main.js` and its local dependencies into a single file loadable by Obsidian.
 *
 * In addition to bundling, it performs another easily overlooked but important task: **write a traceable build identity into the artifact**.
 *
 * Why this is needed (a real regression): the plugin installed in a production vault can drift from the repository build even when both
 * have the same `manifest.json` version (0.4.12). One observed installation used a 169 KB
 * 1.x monolith while the repository built a 710 KB 2.0 bundle; the version number alone did not reveal the mismatch.
 *
 * The build therefore records the commit, build time, and artifact hash in:
 *   - A comment at the top of `dist/main.js`, visible when the file is opened.
 *   - `BUILD.json`, used by `tools/verify-deploy.cjs` and manual deployment reconciliation.
 * The first line of the installed `main.js` is enough to determine whether it matches this build.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildSync } = require('esbuild');

const ROOT = __dirname;
const OUT = path.join(ROOT, 'dist.main.js');

/** Current commit; report honestly when Git is unavailable or changes are uncommitted. */
function currentCommit() {
  try {
    const hash = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    // Consider only changes to tracked files. Diagnostic artifacts such as `_diag/` and `_work/` persist in the repository root,
    // so the default `--porcelain` output would mark every build as `-dirty`, making it impossible to tell which commit the artifact corresponds to.
    // Untracked files do not affect the build output and must not influence the traceability marker.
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

// Write the identity after bundling so the hash covers the final bytes; do not modify the artifact afterward.
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')).version;
const commit = currentCommit();
const builtAt = new Date().toISOString();
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(OUT)).digest('hex').toUpperCase();

const buildTag = `/* video-margin build ${version} commit=${commit} built=${builtAt} sha256=${sha256} */`;
const body = fs.readFileSync(OUT, 'utf8');
fs.writeFileSync(OUT, `${buildTag}\n${body}`, 'utf8');

// Adding the identity changes the file hash, so record the final hash that can be compared directly with the installed artifact.
const finalSha = crypto.createHash('sha256').update(fs.readFileSync(OUT)).digest('hex').toUpperCase();
const report = { version, commit, builtAt, bodySha256: sha256, fileSha256: finalSha, bytes: fs.statSync(OUT).size };
fs.writeFileSync(path.join(ROOT, 'BUILD.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');

console.log(`BUILD.json  ${version} @ ${commit}  最终哈希 ${finalSha.slice(0, 16)}…`);
