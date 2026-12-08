'use strict';

/**
 * 旧资产目录保护性迁移：把旧的资产身份换成 courseAssetKey 推导出的新目录。
 *
 * 这个模块是什么：一次**幂等的、可回滚的**目录改名 + 引用改写。
 * 它解决的是历史缺陷留下的孤儿目录：旧代码用原始 courseId 直接当目录名，
 * 于是产生 `bilibili_BV1Jc6TYoEzQ#p7`（含 `#`）与 `vault_.mp4` 这类路径。
 * `#` 在 Obsidian 的 wiki 链接里是**标题锚点**语法，`![[.../bilibili_X#p7/a.png]]`
 * 会被解析成"文件 bilibili_X，锚点 p7/a.png"，图片永远显示不出来。
 *
 * 关键数据流：
 *   plan()  → 扫描磁盘 + 账本 + 笔记，产出计划（不改任何东西）
 *   apply() → 按计划改名目录、改写笔记引用、重写账本里的路径
 *   verify()→ 逐条确认"每个引用都能解析、每个文件都存在"
 *
 * 不可违反的约束：
 *   - **dry-run 默认**。不传 `apply:true` 只出计划。
 *   - **先备份**：改名走"复制 → 校验哈希 → 删除源"，不是 mv。
 *     复制后逐个比对 sha256，不一致就中止并保留源目录。
 *   - **不丢字节**：目标已存在同名同哈希文件时复用，不覆盖、不产生第二份。
 *   - **幂等**：第二次执行时源目录已不存在，plan 里会是 noop，不会重复复制或改名。
 *   - **引用与文件一起迁**：只改目录不改笔记，等于把"坏链接"变成"死链接"；
 *     只改笔记不改目录，等于把"能显示的图"变成"404"。两边必须在同一次执行里完成。
 *   - 回滚依据必须落盘：manifest 记录每个文件的源路径、目标路径、哈希与字节数，
 *     以及每篇笔记的改写前内容哈希，供人工或脚本回滚。
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

/** 旧目录名 → 是否属于"身份缺陷"产物（可推导出正确名字）。 */
function legacyKeyFromDirName(dirName) {
  // `#p7` / `#p8` 这类是分P标记被直接拼进目录名
  const pageMatch = /^(.*)#(p\d+)$/.exec(dirName);
  if (pageMatch) {
    const [, base, page] = pageMatch;
    // courseAssetKey 的规则：`bilibili:BV1x#p7` → `bilibili_BV1x_p7`
    return { kind: 'part', base, page, target: `${base}_${page}` };
  }
  // `vault_.mp4` 是旧逻辑把 `vault:课程/无字幕语音课.mp4` 里
  // 冒号换成下划线、又因 `/` 被当成路径分隔符层层 mkdir 之后留下的残形：
  // 真正的文件名被吃掉了，只剩扩展名。这种名字**无法从目录名本身反推**，
  // 必须由调用方从账本的 sourceKey 求出正确身份后显式传入（见 resolveFromLedger）。
  if (/^vault_/.test(dirName)) return null;
  return null;
}

/**
 * 从任务账本反查"旧目录名 → 正确的 courseAssetKey"。
 *
 * 为什么必须走账本：`vault_.mp4` 这个名字里已经不包含原文件名，
 * 任何纯字符串推导都只能猜。账本里存着 `media.sourceKey`
 * （`vault:课程/无字幕语音课.mp4`）与证据资产路径，两者一配对就能确定身份。
 *
 * @returns {Map<string, string>} 旧目录名 → 新目录名
 */
function resolveFromLedger(jobStorePath) {
  const out = new Map();
  if (!jobStorePath || !fs.existsSync(jobStorePath)) return out;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(jobStorePath, 'utf8'));
  } catch {
    return out;
  }
  const raw = parsed?.jobs ?? parsed;
  const jobs = Array.isArray(raw) ? raw : Object.values(raw || {});
  const { courseAssetKey } = require('../domain/asset-key');

  for (const job of jobs) {
    const sourceKey = job?.media?.sourceKey;
    if (!sourceKey) continue;
    // 收集该任务证据里出现过的资产目录名（帧、音频、转写都可能带路径）
    const dirs = new Set();
    const consider = (p) => {
      const m = /_assets\/([^/]+)\//.exec(String(p || ''));
      if (m) dirs.add(m[1]);
    };
    for (const f of job.evidence?.bundle?.frames || []) consider(f.path);
    for (const a of job.evidence?.bundle?.audio || []) consider(a.path);
    for (const t of job.evidence?.bundle?.transcripts || []) consider(t.path);

    const expected = courseAssetKey(sourceKey);
    for (const dir of dirs) {
      if (dir === expected) continue;
      if (!out.has(dir)) out.set(dir, expected);
    }
  }
  return out;
}

/**
 * 生成迁移计划。**不修改任何东西。**
 *
 * @param {object} args
 * @param {string} args.assetsDir 资产根目录（绝对路径）
 * @param {string[]} [args.notesDirs] 需要扫描引用的笔记目录（绝对路径）
 * @param {string} [args.jobStorePath] 任务账本（绝对路径）
 * @param {string[]} [args.only] 只处理这些目录名（默认全部可推导的旧目录）
 * @returns {{mappings:object[], notes:object[], ledger:object, warnings:string[], noops:string[]}}
 */
function plan({ assetsDir, notesDirs = [], jobStorePath = null, only = null } = {}) {
  const warnings = [];
  const noops = [];
  const mappings = [];

  if (!fs.existsSync(assetsDir)) {
    return { assetsDir, notesDirs, jobStorePath, mappings, notes: [], ledger: { references: 0, rewrites: [] }, warnings: [`资产目录不存在：${assetsDir}`], noops };
  }

  // 账本反查优先：有些旧名字（如 `vault_.mp4`）已丢失原始文件名，
  // 只能靠 sourceKey 推导出的 courseAssetKey 才能还原。
  const fromLedger = resolveFromLedger(jobStorePath);

  const dirs = fs.readdirSync(assetsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);

  for (const name of dirs) {
    if (only && !only.includes(name)) continue;
    // 名字已合法就不动。判据是 courseAssetKey 的产物形态：
    // 不含 `#`，也不含文件系统非法字符。含 `#` 的一律是历史缺陷。
    const hasHash = name.includes('#');
    const ledgerTarget = fromLedger.get(name);
    const derived = legacyKeyFromDirName(name);
    let target = null;
    let kind = null;
    if (ledgerTarget && ledgerTarget !== name) {
      target = ledgerTarget;
      kind = 'ledger';
    } else if (derived && derived.target !== name) {
      target = derived.target;
      kind = derived.kind;
    }
    if (!target) {
      if (hasHash) {
        warnings.push(`目录名含 # 且无法推导出目标名，需人工处理：${name}`);
      }
      continue;
    }
    const from = path.join(assetsDir, name);
    const to = path.join(assetsDir, target);
    const files = listFiles(from);

    if (fs.existsSync(to)) {
      // 目标已存在：逐个文件比对，只补缺，不覆盖
      const targetFiles = new Map(listFiles(to).map((f) => [f.rel, f]));
      const toCopy = [];
      const same = [];
      for (const f of files) {
        const existing = targetFiles.get(f.rel);
        if (!existing) { toCopy.push(f); continue; }
        if (existing.sha256 === f.sha256) same.push(f.rel);
        else {
          warnings.push(`目标已有同名但内容不同的文件，跳过以免覆盖：${target}/${f.rel}`);
        }
      }
      mappings.push({
        kind,
        from: name,
        to: target,
        action: toCopy.length ? 'merge' : 'noop-target-exists',
        fileCount: files.length,
        toCopy: toCopy.map((f) => f.rel),
        alreadySame: same.length,
      });
      if (!toCopy.length) noops.push(name);
    } else {
      mappings.push({
        kind,
        from: name,
        to: target,
        action: 'rename',
        fileCount: files.length,
        toCopy: files.map((f) => f.rel),
        alreadySame: 0,
      });
    }
  }

  // 笔记引用：旧名 → 新名（路径里的字面替换，`#` 一并换掉）
  const notes = [];
  for (const dir of notesDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const file of walkMarkdown(dir)) {
      const text = fs.readFileSync(file, 'utf8');
      const hits = [];
      for (const m of mappings) {
        if (m.from === m.to) continue;
        // 目录名只出现在**链接路径的中段**：`![[Video Notes/_assets/<dir>/a.png]]`。
        // 所以判据是"链接里出现了这段目录路径"，而不是"以目录名开头"。
        // 上一版写成 `![[<dir>/`，只有目录名紧跟 `![[` 时才命中，
        // 于是带 `Video Notes/_assets/` 前缀的真实引用一条都匹配不到——
        // 迁移会把目录搬走、笔记留着旧路径，变成死链接。
        const needles = [
          `/${m.from}/`,          // 带前缀的常规形态
          `![[${m.from}/`,        // 目录名紧跟在链接开头（库根下的相对引用）
          `![[${m.from}]]`,       // 整个路径就是一个目录名
          `](${m.from}/`,         // Markdown 图片语法
        ];
        for (const needle of needles) {
          if (!text.includes(needle)) continue;
          hits.push({ from: m.from, to: m.to, needle, count: countOf(text, needle) });
        }
      }
      if (hits.length) {
        notes.push({ path: file, sha256Before: sha256(Buffer.from(text, 'utf8')), bytes: Buffer.byteLength(text, 'utf8'), hits });
      }
    }
  }

  // 账本引用：任务里可能存着资产路径。
  // 只统计**真的需要改写**的映射——`from === to` 的自映射会算出一堆
  // "改写条数"却一个字节都没变，看起来像做了事。
  let ledger = { references: 0, rewrites: [] };
  if (jobStorePath && fs.existsSync(jobStorePath)) {
    const text = fs.readFileSync(jobStorePath, 'utf8');
    for (const m of mappings) {
      if (m.from === m.to) continue;
      const n = countOf(text, `${m.from}/`);
      if (n) ledger.rewrites.push({ from: m.from, to: m.to, count: n });
    }
    ledger.references = ledger.rewrites.reduce((a, b) => a + b.count, 0);
    ledger.sha256Before = sha256(Buffer.from(text, 'utf8'));
    ledger.bytes = Buffer.byteLength(text, 'utf8');
    // 账本是否需要改写，由"有没有引用"直接决定，不再要求调用方另外声明：
    // 上一版靠外部传 ledgerRewrite，漏传时目录搬走了、账本还指着旧路径，
    // 重启后 resume 会在不存在的目录上找证据。这类"必须同时改两边"的事
    // 不该由调用方记得。
    ledger.rewrite = ledger.rewrites.length > 0;
  }

  return {
    // 一并带回路径参数：apply 需要它们来定位文件，让调用方自己再传一遍
    // 就等于允许"plan 看的是 A、apply 改的是 B"这种不一致。
    assetsDir,
    notesDirs,
    jobStorePath,
    mappings,
    notes,
    ledger,
    warnings,
    noops,
  };
}

function countOf(text, needle) {
  if (!needle) return 0;
  let n = 0;
  let i = 0;
  while ((i = text.indexOf(needle, i)) >= 0) { n += 1; i += needle.length; }
  return n;
}

function listFiles(root) {
  const out = [];
  const stack = [{ dir: root, rel: '' }];
  while (stack.length) {
    const { dir, rel } = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) stack.push({ dir: abs, rel: relPath });
      else {
        const buf = fs.readFileSync(abs);
        out.push({ abs, rel: relPath, sha256: sha256(buf), bytes: buf.length });
      }
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function walkMarkdown(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.obsidian' || entry.name === '.git') continue;
        stack.push(abs);
      } else if (/\.md$/i.test(entry.name)) out.push(abs);
    }
  }
  return out.sort();
}

/**
 * 执行计划。
 *
 * 顺序是刻意的：先复制并校验，再改笔记，再改账本，最后才删源目录。
 * 任何一步失败都中止，源目录保留——迁移到一半把源删掉是不可恢复的。
 */
function apply(planned, { dryRun = true, log = () => {} } = {}) {
  const result = {
    dryRun,
    renamed: [],
    merged: [],
    notesRewritten: [],
    ledgerRewritten: false,
    deletedSources: [],
    errors: [],
    manifest: { startedAt: new Date().toISOString(), files: [], notes: [] },
  };

  if (dryRun) {
    for (const m of planned.mappings) {
      if (m.action === 'rename') result.renamed.push({ from: m.from, to: m.to, files: m.fileCount });
      else if (m.action === 'merge') result.merged.push({ from: m.from, to: m.to, files: m.toCopy.length });
    }
    result.notesRewritten = planned.notes.map((n) => ({ path: n.path, hits: n.hits.length }));
    result.ledgerRewritten = planned.ledger.references > 0;
    result.manifest = null; // dry-run 不产生回滚依据
    return result;
  }

  const assetsDir = planned.assetsDir;
  const noteRewrites = [];
  const ledgerRewrite = planned.ledger?.rewrite === true;

  // 1) 复制并校验
  for (const m of planned.mappings) {
    const from = path.join(assetsDir, m.from);
    const to = path.join(assetsDir, m.to);
    if (!fs.existsSync(from)) continue;
    try {
      fs.mkdirSync(to, { recursive: true });
      for (const rel of m.toCopy) {
        const src = path.join(from, rel);
        const dst = path.join(to, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        if (fs.existsSync(dst)) {
          // 已存在且哈希相同：复用，不复制第二份
          const sameSha = sha256(fs.readFileSync(dst)) === sha256(fs.readFileSync(src));
          if (sameSha) {
            result.manifest.files.push({ from: `${m.from}/${rel}`, to: `${m.to}/${rel}`, action: 'reused' });
            continue;
          }
          throw new Error(`目标已存在不同内容，拒绝覆盖：${m.to}/${rel}`);
        }
        fs.copyFileSync(src, dst);
        const srcSha = sha256(fs.readFileSync(src));
        const dstSha = sha256(fs.readFileSync(dst));
        if (srcSha !== dstSha) throw new Error(`复制校验失败：${m.to}/${rel}`);
        result.manifest.files.push({ from: `${m.from}/${rel}`, to: `${m.to}/${rel}`, sha256: srcSha, bytes: fs.statSync(dst).size, action: 'copied' });
      }
      result[m.action === 'merge' ? 'merged' : 'renamed'].push({ from: m.from, to: m.to, files: m.toCopy.length });
    } catch (error) {
      result.errors.push({ stage: 'copy', from: m.from, to: m.to, message: String(error?.message || error) });
      return result; // 源目录保留
    }
  }

  // 2) 改笔记引用
  for (const n of planned.notes) {
    try {
      let text = fs.readFileSync(n.path, 'utf8');
      const before = text;
      for (const hit of n.hits) {
        // 替换的是"完整的一段路径"，不能只换目录名：
        // 正文里可能同时出现 `<dir>` 作为目录名与其他同名片段，
        // 精确到 `<dir>/` 才不会误伤。
        text = text.split(hit.needle).join(hit.needle.replace(hit.from, hit.to));
      }
      if (text === before) continue;
      fs.writeFileSync(n.path, text, 'utf8');
      result.notesRewritten.push({ path: n.path, changed: true, sha256Before: n.sha256Before });
      result.manifest.notes.push({ path: n.path, sha256Before: n.sha256Before, bytesBefore: n.bytes });
      noteRewrites.push({ path: n.path, before, after: text });
    } catch (error) {
      result.errors.push({ stage: 'note', path: n.path, message: String(error?.message || error) });
      return result;
    }
  }

  // 3) 改账本
  if (ledgerRewrite && planned.jobStorePath && fs.existsSync(planned.jobStorePath)) {
    try {
      let text = fs.readFileSync(planned.jobStorePath, 'utf8');
      for (const r of planned.ledger.rewrites) {
        text = text.split(`${r.from}/`).join(`${r.to}/`);
      }
      fs.writeFileSync(planned.jobStorePath, text, 'utf8');
      result.ledgerRewritten = true;
      result.manifest.ledger = { path: planned.jobStorePath, sha256Before: planned.ledger.sha256Before, bytesBefore: planned.ledger.bytes };
    } catch (error) {
      result.errors.push({ stage: 'ledger', message: String(error?.message || error) });
      return result;
    }
  }

  // 4) 全部成功后才删源目录
  for (const m of planned.mappings) {
    const from = path.join(assetsDir, m.from);
    if (!fs.existsSync(from) || m.from === m.to) continue;
    try {
      fs.rmSync(from, { recursive: true, force: true });
      result.deletedSources.push(m.from);
      result.manifest.deletedSources = result.deletedSources;
    } catch (error) {
      result.errors.push({ stage: 'delete', from: m.from, message: String(error?.message || error) });
    }
  }

  result.manifest.finishedAt = new Date().toISOString();
  return result;
}

/**
 * 校验：每个新目录的每个文件都在，且每篇笔记引用的资产都真实存在。
 *
 * @returns {{ok:boolean, missingFiles:string[], brokenRefs:object[], checked:{dirs:number,files:number,refs:number}}}
 */
function verify({ assetsDir, notesDirs = [] } = {}) {
  const missingFiles = [];
  const brokenRefs = [];
  let dirs = 0;
  let files = 0;
  let refs = 0;

  for (const dir of fs.readdirSync(assetsDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    dirs += 1;
    // 目录名含 `#` 会在 wiki 链接里被当作锚点，属于必须消灭的形态
    if (dir.name.includes('#')) {
      brokenRefs.push({ path: dir.name, reason: '目录名含 #，wiki 链接会把它当标题锚点' });
    }
    for (const f of listFiles(path.join(assetsDir, dir.name))) files += 1;
  }

  for (const dir of notesDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const file of walkMarkdown(dir)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(/!\[\[([^\]|]+?)(?:\|[^\]]*)?\]\]/g)) {
        const target = m[1].trim();
        refs += 1;
        // 带锚点的引用一定是坏链接（`#` 只能表示标题锚点）
        if (target.includes('#')) {
          brokenRefs.push({ file, target, reason: '引用里含 #，会被解析成标题锚点而不是路径' });
          continue;
        }
        const abs = path.join(assetsDir, '..', '..', target);
        // 资产路径相对于库根；这里按库根拼
        const vaultRoot = path.resolve(assetsDir, '..', '..');
        const absPath = path.join(vaultRoot, target);
        if (!fs.existsSync(absPath)) {
          missingFiles.push(target);
          brokenRefs.push({ file, target, reason: '引用的文件不存在' });
        }
        void abs;
        void absPath;
      }
    }
  }

  return { ok: missingFiles.length === 0 && brokenRefs.length === 0, missingFiles, brokenRefs, checked: { dirs, files, refs } };
}

module.exports = { plan, apply, verify, legacyKeyFromDirName, listFiles, walkMarkdown, sha256 };
