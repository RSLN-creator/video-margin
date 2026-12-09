'use strict';

/**
 * noteFileFor 扫描优化的前后对照（#40）。
 *
 * 判据不是"代码看起来更快"，而是在同一份假 Vault 上实测：
 *   - 10000 个 Markdown，其中只有 3 个带 video 字段；
 *   - 对比"全量 noteKey"与"先廉价排除"两种实现的耗时。
 *
 * 同时必须证明匹配结果**完全一致**——优化不能改变语义。
 */

const { MediaAdapter } = require('../adapters/obsidian-media');

/** 造一个假 Vault：少量带 video 字段，其余是普通笔记。 */
function makeVault(fileCount, videoCount) {
  const files = [];
  for (let i = 0; i < fileCount; i += 1) {
    const hasVideo = i < videoCount;
    const path = `notes/note-${i}.md`;
    files.push({
      path,
      extension: 'md',
      basename: `note-${i}`,
      frontmatter: hasVideo ? { video: `https://www.bilibili.com/video/BV1xx411c7m${String.fromCharCode(68 + i)}/?p=${i + 1}` } : {},
    });
  }
  const byPath = new Map(files.map((f) => [f.path, f]));
  const vault = {
    getMarkdownFiles: () => files,
    getAbstractFileByPath: (p) => byPath.get(p) ?? null,
    getFileByPath: (p) => byPath.get(p) ?? null,
  };
  const metadataCache = {
    getFileCache(file) {
      // 模拟 Obsidian：每次调用返回同一个对象（真实实现也是缓存）
      return { frontmatter: file.frontmatter };
    },
  };
  return { files, vault, metadataCache };
}

/** 旧实现：对每个文件都算 noteKey。 */
function scanFull(files, metadataCache, noteKey) {
  return files.filter((file) => {
    const fm = metadataCache.getFileCache(file)?.frontmatter;
    return noteKey({ video: fm?.video || fm?.media || fm?.src });
  });
}

/** 新实现：先廉价排除没有 video/media/src 的文件。 */
function scanCheap(files, metadataCache, noteKey) {
  const out = [];
  for (const file of files) {
    const fm = metadataCache.getFileCache(file)?.frontmatter;
    const raw = fm?.video || fm?.media || fm?.src;
    if (!raw) continue;
    if (noteKey({ video: raw })) out.push(file);
  }
  return out;
}

const timeIt = (fn, rounds = 5) => {
  const times = [];
  for (let i = 0; i < rounds; i += 1) {
    const t0 = process.hrtime.bigint();
    fn();
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  return { median: Number(times[Math.floor(times.length / 2)].toFixed(3)), min: Number(times[0].toFixed(3)) };
};

const adapter = new MediaAdapter({ app: {}, settings: {}, playerCapture: {}, capture: {} });
// noteKey 走真实实现（它会解析 URL 并算分组键）
const realNoteKey = (meta) => {
  try { return adapter.noteKey({ video: meta.video }); } catch (_) { return ''; }
};

console.log('文件数'.padEnd(10) + 'videofile'.padEnd(12) + '旧实现(ms)'.padEnd(14) + '新实现(ms)'.padEnd(14) + '提速');
for (const [count, videos] of [[1000, 3], [10000, 3], [50000, 3]]) {
  const { files, metadataCache } = makeVault(count, videos);
  const a = timeIt(() => scanFull(files, metadataCache, realNoteKey));
  const b = timeIt(() => scanCheap(files, metadataCache, realNoteKey));
  const speedup = b.median > 0 ? (a.median / b.median).toFixed(1) + 'x' : '∞';
  console.log(
    String(count).padEnd(10) + String(videos).padEnd(12)
    + String(a.median).padEnd(14) + String(b.median).padEnd(14) + speedup,
  );
}

// 语义一致性：两种实现找到的文件必须完全相同
const { files, metadataCache } = makeVault(5000, 3);
const full = scanFull(files, metadataCache, realNoteKey);
const cheap = scanCheap(files, metadataCache, realNoteKey);
console.log('\n匹配结果一致:', JSON.stringify(full.map((f) => f.path)) === JSON.stringify(cheap.map((f) => f.path)));
console.log('匹配到:', full.length, '个文件');
