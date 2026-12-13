'use strict';

/**
 * CLI entry point for migrating legacy asset directories.
 *
 * Usage:
 *   node tools/migrate-legacy-assets.cjs --vault <vault-root>            # default dry run
 *   node tools/migrate-legacy-assets.cjs --vault <vault-root> --apply    # apply the migration
 *   node tools/migrate-legacy-assets.cjs --vault <vault-root> --verify   # verify integrity only
 *
 * Rollback metadata is written under `<vault-root>/.obsidian/plugins/video-margin/pipeline2/migrations/`.
 * Each file record includes the source path, destination path, hash, and byte count; note records include the hash before rewriting.
 *
 * Why dry-run is the default: this operation deletes the source directory. The default should describe what would happen,
 * not perform it. Execution requires the explicit `--apply` flag.
 */

const fs = require('node:fs');
const path = require('node:path');

const migrator = require('./asset-migrator.cjs');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
}
const has = (name) => process.argv.includes(name);

function main() {
  const vault = arg('--vault');
  if (!vault) {
    console.error('需要 --vault <vault-root>');
    process.exitCode = 2;
    return;
  }
  const vaultRoot = path.resolve(vault);
  const assetsDir = path.join(vaultRoot, 'Video Notes', '_assets');
  const p2 = path.join(vaultRoot, '.obsidian', 'plugins', 'video-margin', 'pipeline2');
  const jobStorePath = path.join(p2, 'job-store.json');

  if (!fs.existsSync(assetsDir)) {
    console.error(`资产目录不存在：${assetsDir}`);
    process.exitCode = 1;
    return;
  }

  // Note directories: all non-hidden directories under the vault root, excluding the asset directory itself.
  const notesDirs = [vaultRoot];
  const planned = migrator.plan({ assetsDir, notesDirs, jobStorePath });

  if (has('--verify')) {
    const v = migrator.verify({ assetsDir, notesDirs });
    console.log(JSON.stringify(v, null, 2));
    process.exitCode = v.ok ? 0 : 1;
    return;
  }

  const doApply = has('--apply');
  console.log('=== 计划 ===');
  console.log(JSON.stringify({
    mappings: planned.mappings,
    notes: planned.notes.map((n) => ({ path: path.relative(vaultRoot, n.path), hits: n.hits })),
    ledger: { references: planned.ledger.references, rewrites: planned.ledger.rewrites },
    warnings: planned.warnings,
    noops: planned.noops,
  }, null, 2));

  if (!planned.mappings.length) {
    console.log('\n没有需要迁移的旧目录。');
    return;
  }

  const result = migrator.apply(planned, { dryRun: !doApply });

  if (!doApply) {
    console.log('\n=== dry-run（未改任何东西）===');
    console.log(JSON.stringify({ renamed: result.renamed, merged: result.merged, notesRewritten: result.notesRewritten, ledgerRewritten: result.ledgerRewritten }, null, 2));
    console.log('\n加 --apply 才会真正执行。');
    return;
  }

  if (result.errors.length) {
    console.log('\n=== 执行中止（源目录已保留）===');
    console.log(JSON.stringify(result.errors, null, 2));
    process.exitCode = 1;
    return;
  }

  // Persist rollback metadata.
  const migDir = path.join(p2, 'migrations');
  fs.mkdirSync(migDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const manifestPath = path.join(migDir, `migration-${stamp}.json`);
  fs.writeFileSync(manifestPath, JSON.stringify(result.manifest, null, 2));

  console.log('\n=== 已执行 ===');
  console.log(JSON.stringify({
    renamed: result.renamed,
    merged: result.merged,
    notesRewritten: result.notesRewritten.map((n) => path.relative(vaultRoot, n.path)),
    ledgerRewritten: result.ledgerRewritten,
    deletedSources: result.deletedSources,
    manifest: manifestPath,
  }, null, 2));

  // Verify immediately after execution: every reference must resolve and every file must exist.
  const v = migrator.verify({ assetsDir, notesDirs });
  console.log('\n=== 校验 ===');
  console.log(JSON.stringify(v, null, 2));
  process.exitCode = v.ok ? 0 : 1;
}

main();
