'use strict';

/**
 * Before/after benchmark for the `noteFileFor` scan optimization (#40).
 *
 * The criterion is not whether the code looks faster; measure both implementations against the same mock vault:
 *   - 10,000 Markdown files, of which only three contain a `video` field.
 *   - Compare the runtime of computing `noteKey` for every file against cheaply filtering candidates first.
 *
 * Also prove that the matched results are **identical**; an optimization must not change semantics.
 */

const { MediaAdapter } = require('../adapters/obsidian-media');

/** Create a mock vault with a few notes containing a `video` field and the rest ordinary notes. */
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
      // Simulate Obsidian: each call returns the same object, matching the real cached implementation.
      return { frontmatter: file.frontmatter };
    },
  };
  return { files, vault, metadataCache };
}

/** Previous implementation: compute `noteKey` for every file. */
function scanFull(files, metadataCache, noteKey) {
  return files.filter((file) => {
    const fm = metadataCache.getFileCache(file)?.frontmatter;
    return noteKey({ video: fm?.video || fm?.media || fm?.src });
  });
}

/** Optimized implementation: cheaply exclude files without `video`, `media`, or `src` first. */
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
// Use the real `noteKey` implementation, which parses URLs and computes the grouping key.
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

// Semantic equivalence: both implementations must find exactly the same files.
const { files, metadataCache } = makeVault(5000, 3);
const full = scanFull(files, metadataCache, realNoteKey);
const cheap = scanCheap(files, metadataCache, realNoteKey);
console.log('\n匹配结果一致:', JSON.stringify(full.map((f) => f.path)) === JSON.stringify(cheap.map((f) => f.path)));
console.log('匹配到:', full.length, '个文件');
