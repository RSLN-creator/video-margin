'use strict';

/**
 * Tests for protective migration of legacy assets.
 *
 * These tests protect against four irreversible failures, not just whether a file can be moved:
 *   1. A dry run must change nothing; otherwise "preview" is misleading.
 *   2. The copied file hash must match. Abort on mismatch and preserve the source directory.
 *   3. Delete the source directory only after the entire migration succeeds; a mid-run failure must remain recoverable.
 *   4. A second run must be a no-op (idempotent; do not copy or rename again).
 * Also protect data integrity: every reference must resolve after migration.
 *
 * Run everything in temporary directories; never touch a real vault.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const migrator = require('../tools/asset-migrator.cjs');

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** Create a minimal vault with a legacy asset directory, a note that references it, and a ledger. */
function makeVault({ dirs = {}, noteBody = null, jobStore = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-migrate-'));
  const assets = path.join(root, 'Video Notes', '_assets');
  fs.mkdirSync(assets, { recursive: true });
  for (const [name, files] of Object.entries(dirs)) {
    const dir = path.join(assets, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, file), content);
    }
  }
  if (noteBody !== null) {
    fs.mkdirSync(path.join(root, '课程'), { recursive: true });
    fs.writeFileSync(path.join(root, '课程', 'n.md'), noteBody, 'utf8');
  }
  const p2 = path.join(root, '.obsidian', 'plugins', 'video-margin', 'pipeline2');
  fs.mkdirSync(p2, { recursive: true });
  if (jobStore !== null) fs.writeFileSync(path.join(p2, 'job-store.json'), JSON.stringify(jobStore), 'utf8');
  return { root, assets, jobStorePath: path.join(p2, 'job-store.json'), notesDirs: [root] };
}

const cleanup = (root) => fs.rmSync(root, { recursive: true, force: true });

test('旧目录名能推导出新身份：分P标记的 # 换成下划线', () => {
  const d = migrator.legacyKeyFromDirName('bilibili_BV1Jc6TYoEzQ#p7');
  assert.equal(d.target, 'bilibili_BV1Jc6TYoEzQ_p7');
  assert.equal(d.kind, 'part');
  // A name that is already valid must not be treated as a migration candidate.
  assert.equal(migrator.legacyKeyFromDirName('bilibili_BV1Jc6TYoEzQ_p7'), null);
});

test('丢失了原文件名的旧目录（vault_.mp4）只能靠账本反查', () => {
  // The original filename is no longer present in this name, so string-based inference would be guesswork; derive it from `sourceKey`.
  assert.equal(migrator.legacyKeyFromDirName('vault_.mp4'), null);
  const v = makeVault({
    dirs: { 'vault_.mp4': { 'sha256-aa.jpg': 'x' }, 'vault_课程_无字幕语音课.mp4': {} },
    jobStore: {
      jobs: [{
        media: { sourceKey: 'vault:课程/无字幕语音课.mp4' },
        evidence: { bundle: { frames: [{ path: 'Video Notes/_assets/vault_.mp4/sha256-aa.jpg' }] } },
      }],
    },
  });
  try {
    const planned = migrator.plan({ assetsDir: v.assets, jobStorePath: v.jobStorePath });
    const m = planned.mappings.find((x) => x.from === 'vault_.mp4');
    assert.ok(m, '必须能从账本反查出映射');
    assert.equal(m.to, 'vault_课程_无字幕语音课.mp4');
    assert.equal(m.kind, 'ledger');
  } finally { cleanup(v.root); }
});

test('dry-run 不改任何东西：目录、笔记、账本逐字节不变', () => {
  const note = '![[Video Notes/_assets/bilibili_BV1Jc6TYoEzQ#p7/sha256-aa.jpg]]';
  const v = makeVault({
    dirs: { 'bilibili_BV1Jc6TYoEzQ#p7': { 'sha256-aa.jpg': 'AAAA' } },
    noteBody: note,
    jobStore: { jobs: [{ evidence: { bundle: { frames: [{ path: 'Video Notes/_assets/bilibili_BV1Jc6TYoEzQ#p7/sha256-aa.jpg' }] } } }] },
  });
  try {
    const before = {
      note: fs.readFileSync(path.join(v.root, '课程', 'n.md'), 'utf8'),
      ledger: fs.readFileSync(v.jobStorePath, 'utf8'),
      dirs: fs.readdirSync(v.assets).sort(),
    };
    const planned = migrator.plan({ assetsDir: v.assets, notesDirs: v.notesDirs, jobStorePath: v.jobStorePath });
    const result = migrator.apply(planned, { dryRun: true });

    assert.equal(result.dryRun, true);
    assert.equal(result.manifest, null, 'dry-run 不该产生回滚依据（没有可回滚的东西）');
    assert.equal(fs.readFileSync(path.join(v.root, '课程', 'n.md'), 'utf8'), before.note, '笔记不得被改');
    assert.equal(fs.readFileSync(v.jobStorePath, 'utf8'), before.ledger, '账本不得被改');
    assert.deepEqual(fs.readdirSync(v.assets).sort(), before.dirs, '目录不得被改');
  } finally { cleanup(v.root); }
});

test('执行后：文件到位、引用被改写、源目录删除、哈希一致', () => {
  const oldDir = 'bilibili_BV1Jc6TYoEzQ#p7';
  const newDir = 'bilibili_BV1Jc6TYoEzQ_p7';
  const img = Buffer.from('PNGDATA-1234');
  const note = `正文。\n\n![[Video Notes/_assets/${oldDir}/sha256-aa.jpg]]\n`;
  const v = makeVault({
    dirs: { [oldDir]: { 'sha256-aa.jpg': img } },
    noteBody: note,
    jobStore: { jobs: [{ evidence: { bundle: { frames: [{ path: `Video Notes/_assets/${oldDir}/sha256-aa.jpg` }] } } }] },
  });
  try {
    const planned = migrator.plan({ assetsDir: v.assets, notesDirs: v.notesDirs, jobStorePath: v.jobStorePath });
    const result = migrator.apply(planned, { dryRun: false });

    assert.deepEqual(result.errors, [], `不该有错误：${JSON.stringify(result.errors)}`);
    // 1. The file exists at the destination and its contents match.
    const newFile = path.join(v.assets, newDir, 'sha256-aa.jpg');
    assert.ok(fs.existsSync(newFile), '新目录里必须有文件');
    assert.equal(sha256(fs.readFileSync(newFile)), sha256(img), '字节必须完全一致');
    // 2. The source directory has been removed.
    assert.equal(fs.existsSync(path.join(v.assets, oldDir)), false, '成功后源目录应被删除');
    // 3. The note reference uses the new path and no longer contains `#`.
    const after = fs.readFileSync(path.join(v.root, '课程', 'n.md'), 'utf8');
    assert.ok(after.includes(`${newDir}/sha256-aa.jpg`), '引用必须指向新路径');
    assert.equal(after.includes('#p7'), false, '引用里不得残留 #');
    assert.ok(after.includes('正文。'), '正文其他内容不得被改');
    // 4. The ledger path has also been updated.
    const ledger = fs.readFileSync(v.jobStorePath, 'utf8');
    assert.ok(ledger.includes(`${newDir}/`), '账本路径必须一起改');
    // 5. Rollback metadata has been persisted.
    assert.ok(result.manifest.files.length >= 1, 'manifest 必须记录每个文件');
    assert.ok(result.manifest.notes.length >= 1, 'manifest 必须记录被改的笔记');
  } finally { cleanup(v.root); }
});

test('幂等：第二次执行没有可迁移目标，不会重复复制或改名', () => {
  const oldDir = 'bilibili_BV1Jc6TYoEzQ#p8';
  const v = makeVault({
    dirs: { [oldDir]: { 'sha256-bb.jpg': 'BBBB' } },
    jobStore: { jobs: [] },
  });
  try {
    const p1 = migrator.plan({ assetsDir: v.assets, jobStorePath: v.jobStorePath });
    migrator.apply(p1, { dryRun: false });
    const dirsAfterFirst = fs.readdirSync(v.assets).sort();

    const p2 = migrator.plan({ assetsDir: v.assets, jobStorePath: v.jobStorePath });
    assert.deepEqual(p2.mappings, [], '第二次不该再有迁移目标');
    const r2 = migrator.apply(p2, { dryRun: false });
    assert.deepEqual(r2.renamed, []);
    assert.deepEqual(r2.merged, []);
    assert.deepEqual(r2.deletedSources, []);
    assert.deepEqual(fs.readdirSync(v.assets).sort(), dirsAfterFirst, '目录结构不得变化');
  } finally { cleanup(v.root); }
});

test('目标已存在时只补缺文件，不覆盖已有内容', () => {
  const oldDir = 'bilibili_BV1Jc6TYoEzQ#p9';
  const newDir = 'bilibili_BV1Jc6TYoEzQ_p9';
  const v = makeVault({
    dirs: {
      [oldDir]: { 'sha256-same.jpg': 'SAME', 'sha256-only-old.jpg': 'OLDONLY' },
      [newDir]: { 'sha256-same.jpg': 'SAME' },
    },
    jobStore: { jobs: [] },
  });
  try {
    const planned = migrator.plan({ assetsDir: v.assets, jobStorePath: v.jobStorePath });
    const m = planned.mappings.find((x) => x.from === oldDir);
    assert.equal(m.action, 'merge');
    assert.deepEqual(m.toCopy, ['sha256-only-old.jpg'], '只补目标缺的那一个');

    migrator.apply(planned, { dryRun: false });
    assert.ok(fs.existsSync(path.join(v.assets, newDir, 'sha256-only-old.jpg')), '缺的文件要补上');
    assert.equal(fs.readFileSync(path.join(v.assets, newDir, 'sha256-same.jpg'), 'utf8'), 'SAME', '已有内容不得被覆盖');
  } finally { cleanup(v.root); }
});

test('目标同名但内容不同时不覆盖，并给出警告', () => {
  const oldDir = 'bilibili_BV1X#p1';
  const newDir = 'bilibili_BV1X_p1';
  const v = makeVault({
    dirs: {
      [oldDir]: { 'sha256-x.jpg': 'OLDCONTENT' },
      [newDir]: { 'sha256-x.jpg': 'NEWCONTENT' },
    },
    jobStore: { jobs: [] },
  });
  try {
    const planned = migrator.plan({ assetsDir: v.assets, jobStorePath: v.jobStorePath });
    assert.ok(planned.warnings.some((w) => /内容不同/.test(w)), '必须警告而不是静默覆盖');
    migrator.apply(planned, { dryRun: false });
    assert.equal(fs.readFileSync(path.join(v.assets, newDir, 'sha256-x.jpg'), 'utf8'), 'NEWCONTENT', '目标内容必须原样保留');
  } finally { cleanup(v.root); }
});

test('verify 能发现坏链接：引用含 # 或文件不存在', () => {
  const v = makeVault({
    dirs: { ok: { 'sha256-ok.jpg': 'OK' } },
    noteBody: [
      '![[Video Notes/_assets/ok/sha256-ok.jpg]]',
      '![[Video Notes/_assets/bad#p1/sha256-x.jpg]]',
      '![[Video Notes/_assets/ok/sha256-missing.jpg]]',
    ].join('\n'),
  });
  try {
    const r = migrator.verify({ assetsDir: v.assets, notesDirs: v.notesDirs });
    assert.equal(r.ok, false);
    assert.ok(r.brokenRefs.some((b) => /含 #/.test(b.reason)), '必须识别含 # 的引用');
    assert.ok(r.missingFiles.some((f) => /sha256-missing/.test(f)), '必须识别不存在的文件');
    assert.ok(r.checked.refs >= 3, '必须统计引用数');
  } finally { cleanup(v.root); }
});

test('迁移后 verify 通过：每个引用可解析、每个文件存在', () => {
  const oldDir = 'bilibili_BV1X#p2';
  const v = makeVault({
    dirs: { [oldDir]: { 'sha256-cc.jpg': 'CCCC' } },
    noteBody: `![[Video Notes/_assets/${oldDir}/sha256-cc.jpg]]`,
    jobStore: { jobs: [] },
  });
  try {
    const planned = migrator.plan({ assetsDir: v.assets, notesDirs: v.notesDirs, jobStorePath: v.jobStorePath });
    migrator.apply(planned, { dryRun: false });
    const r = migrator.verify({ assetsDir: v.assets, notesDirs: v.notesDirs });
    assert.equal(r.ok, true, `迁移后必须无坏链接：${JSON.stringify(r.brokenRefs)}`);
    assert.deepEqual(r.missingFiles, []);
  } finally { cleanup(v.root); }
});

test('复制校验失败时中止，且源目录保留（不制造不可恢复状态）', () => {
  // Simulate a verification failure by replacing the copy function with one that writes corrupted content.
  // Real causes may include disk failure, permission errors, or antivirus software modifying bytes.
  const oldDir = 'bilibili_BV1X#p3';
  const v = makeVault({
    dirs: { [oldDir]: { 'sha256-dd.jpg': 'DDDD' } },
    jobStore: { jobs: [] },
  });
  try {
    const planned = migrator.plan({ assetsDir: v.assets, jobStorePath: v.jobStorePath });
    const realCopy = fs.copyFileSync;
    fs.copyFileSync = (src, dst) => {
      realCopy(src, dst);
      // Simulate a destination whose written bytes differ from the source.
      fs.writeFileSync(dst, 'CORRUPTED');
    };
    let result;
    try {
      result = migrator.apply(planned, { dryRun: false });
    } finally {
      fs.copyFileSync = realCopy;
    }
    assert.ok(result.errors.some((e) => /复制校验失败/.test(e.message)), '必须报校验失败');
    assert.ok(fs.existsSync(path.join(v.assets, oldDir)), '源目录必须保留');
    assert.deepEqual(result.deletedSources, [], '失败时绝不删源');
  } finally { cleanup(v.root); }
});
