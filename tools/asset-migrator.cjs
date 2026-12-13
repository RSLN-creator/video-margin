'use strict';

/**
 * Safely migrate legacy asset directories to the names derived from courseAssetKey.
 *
 * This is an idempotent, reversible directory rename combined with note-link rewriting.
 * It repairs orphaned paths created when older code used the raw courseId as a directory name, producing values
 * such as `bilibili_BV1Jc6TYoEzQ#p7` or `vault_.mp4`.
 *
 * In Obsidian wiki links, `#` introduces a heading anchor. A link such as
 * `![[.../bilibili_X#p7/a.png]]` is parsed as file `bilibili_X` with anchor `p7/a.png`, so the image cannot load.
 *
 * Data flow:
 * - plan() scans the filesystem, ledger, and notes, then returns a plan without changing anything.
 * - apply() renames directories, rewrites note references, and updates paths in the job ledger.
 * - verify() confirms that every reference resolves and every referenced file exists.
 *
 * Invariants:
 * - Dry-run is the default. Without `apply: true`, this tool only returns a plan.
 * - Back up before destructive changes: copy files, verify hashes, then delete the source; never use a direct move.
 * - Compare every copied file by SHA-256. On mismatch, stop and preserve the source directory.
 * - Never lose bytes. Reuse an existing destination file only when its name and hash match; do not overwrite it.
 * - The operation is idempotent: after a successful run the source is absent, so the next plan is a no-op.
 * - Move references and files together. Changing only the directory creates dead links; changing only the notes
 *   makes previously working images return 404. Both sides must be updated in one operation.
 * - Persist rollback evidence in a manifest: source and destination paths, hashes, byte counts, and pre-migration
 *   content hashes for every rewritten note.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

/** Classify whether a legacy directory name was produced by the identity bug and can be reconstructed. */
function legacyKeyFromDirName(dirName) {
  // A suffix such as #p7 or #p8 indicates that a multipart marker was incorrectly appended to the directory name.
  const pageMatch = /^(.*)#(p\d+)$/.exec(dirName);
  if (pageMatch) {
    const [, base, page] = pageMatch;
    // courseAssetKey maps `bilibili:BV1x#p7` to the filesystem-safe `bilibili_BV1x_p7`.
    return { kind: 'part', base, page, target: `${base}_${page}` };
  }
  // The legacy path logic replaced the colon in a path such as `vault:course/lecture.mp4` with an underscore,
  // then treated each slash as a directory separator during recursive mkdir calls.
  // The original filename was lost, leaving only the extension. The directory name alone cannot reconstruct it;
  // callers must resolve the canonical identity from the ledger's sourceKey (see resolveFromLedger).
  if (/^vault_/.test(dirName)) return null;
  return null;
}

/**
 * Resolve legacy directory names to canonical courseAssetKey values using the job ledger.
 *
 * The name `vault_.mp4` no longer contains the original filename, so string-based reconstruction can only guess.
 * The ledger retains media.sourceKey and evidence asset paths; matching those records identifies the correct
 * canonical identity.
 *
 * @returns {Map<string, string>} Mapping from legacy directory names to canonical directory names.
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
    // Collect asset directory names referenced by this job's evidence; frame, audio, and transcript paths may all contribute.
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
 * Build a migration plan without modifying any files.
 *
 * @param {string} args.assetsDir Absolute path to the asset root.
 * @param {string[]} [args.notesDirs] Absolute note directories whose references should be scanned.
 * @param {string} [args.jobStorePath] Path to the job ledger.
 * @param {string[]} [args.only] Restrict migration to these directory names; defaults to all reconstructable legacy names.
 */
function plan({ assetsDir, notesDirs = [], jobStorePath = null, only = null } = {}) {
  const warnings = [];
  const noops = [];
  const mappings = [];

  if (!fs.existsSync(assetsDir)) {
    return { assetsDir, notesDirs, jobStorePath, mappings, notes: [], ledger: { references: 0, rewrites: [] }, warnings: [`资产目录不存在：${assetsDir}`], noops };
  }

  // Prefer ledger lookup: legacy names such as `vault_.mp4` have lost the original filename and can only be
  // restored from the canonical courseAssetKey derived from sourceKey.
  const fromLedger = resolveFromLedger(jobStorePath);

  const dirs = fs.readdirSync(assetsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);

  for (const name of dirs) {
    if (only && !only.includes(name)) continue;
    // Leave already valid names unchanged. A canonical directory name contains no `#` or filesystem-forbidden
    // characters; any name containing `#` is a legacy defect.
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
      // If the destination already exists, compare files individually and copy only missing items; never overwrite.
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

  // Note references: replace the old directory name with the new one, including any invalid # marker.
  const notes = [];
  for (const dir of notesDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const file of walkMarkdown(dir)) {
      const text = fs.readFileSync(file, 'utf8');
      const hits = [];
      for (const m of mappings) {
        if (m.from === m.to) continue;
        // The directory name appears in the middle of a link path, for example `![[Video Notes/_assets/<dir>/a.png]]`.
        // Match the full directory path inside the link, not only a directory name at the beginning.
        // The previous implementation matched `![[<dir>/` and therefore missed real links with a
        // `Video Notes/_assets/` prefix. That left notes pointing at the old path after the directory moved.
        const needles = [
          `/${m.from}/`,          // usual form with the prefix
          `![[${m.from}/`,        // directory name right after the link opener (vault-root relative reference)
          `![[${m.from}]]`,       // the whole path is just the directory name
          `](${m.from}/`,         // Markdown image syntax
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

  // The job ledger may also store asset paths.
  // Count only mappings that actually change a path; identity mappings would inflate the rewrite count
  // despite leaving every byte unchanged.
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
    // Determine whether the ledger needs rewriting from the references found, rather than relying on a separate
    // caller-supplied ledgerRewrite flag. If it is omitted, the directory could move while the ledger still
    // points to the old path, breaking recovery after a restart.
    ledger.rewrite = ledger.rewrites.length > 0;
  }

  return {
    // Return the path arguments as part of the plan so apply() can locate the same files.
    // Requiring callers to supply them again would allow planning against one location and applying to another.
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
 * Execute a previously generated migration plan.
 *
 * Keep this order: copy and verify files, rewrite note references, rewrite the ledger, and delete source
 * directories only after every earlier step succeeds. Any failure aborts while source data is still available;
 * deleting a source halfway through the migration would make recovery impossible.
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
    result.manifest = null; // a dry run produces no rollback manifest
    return result;
  }

  const assetsDir = planned.assetsDir;
  const noteRewrites = [];
  const ledgerRewrite = planned.ledger?.rewrite === true;

  // 1) Copy files and verify their hashes.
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
          // Reuse an existing file when its hash matches; do not create a duplicate copy.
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
      return result; // keep the source directory; nothing is deleted on this path
    }
  }

  // 2) Rewrite note references.
  for (const n of planned.notes) {
    try {
      let text = fs.readFileSync(n.path, 'utf8');
      const before = text;
      for (const hit of n.hits) {
        // Replace the complete path segment, not just the directory name. The body may contain the same text
        // outside a path; matching `<dir>/` prevents unrelated content from being changed.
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

  // 3) Rewrite ledger paths.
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

  // 4) Delete source directories only after every previous operation has succeeded.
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
 * Verify that every file in each destination directory exists and every asset referenced by a note is present.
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
    // A directory containing `#` is invalid in an Obsidian wiki-link path because it is parsed as a heading anchor.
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
        // A link containing an anchor in the asset path is invalid; `#` is reserved for heading anchors.
        if (target.includes('#')) {
          brokenRefs.push({ file, target, reason: '引用里含 #，会被解析成标题锚点而不是路径' });
          continue;
        }
        const abs = path.join(assetsDir, '..', '..', target);
        // Asset paths are vault-relative; resolve them from the vault root before checking existence.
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
