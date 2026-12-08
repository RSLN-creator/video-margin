'use strict';

/**
 * 旧资产目录迁移的命令行入口。
 *
 * 用法：
 *   node tools/migrate-legacy-assets.cjs --vault <库根>            # 默认 dry-run
 *   node tools/migrate-legacy-assets.cjs --vault <库根> --apply    # 真正执行
 *   node tools/migrate-legacy-assets.cjs --vault <库根> --verify   # 只做完整性校验
 *
 * 回滚依据写到 <库根>/.obsidian/plugins/video-margin/pipeline2/migrations/ 下，
 * 每个文件记录源路径、目标路径、哈希与字节数；笔记记录改写前哈希。
 *
 * 为什么默认 dry-run：这一步会删源目录。默认就该是"说出来要做什么"，
 * 而不是"已经做完了"。执行必须显式加 --apply。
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
    console.error('需要 --vault <库根>');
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

  // 笔记目录：库根下所有非隐藏目录（资产目录本身除外）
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

  // 回滚依据落盘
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

  // 执行完立刻校验：迁移的验收标准是"每个引用都能解析、每个文件都存在"
  const v = migrator.verify({ assetsDir, notesDirs });
  console.log('\n=== 校验 ===');
  console.log(JSON.stringify(v, null, 2));
  process.exitCode = v.ok ? 0 : 1;
}

main();
