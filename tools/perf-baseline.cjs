'use strict';

/**
 * Performance baseline: run real workloads through real modules; do not estimate results (issue #18).
 *
 * Why this script is needed:
 * The core requirement in issue #18 is to measure peaks and trends before claiming an optimization based on code appearance.
 * Earlier performance notes were scattered (17.9 ms for single-frame layout extraction and 21–45 seconds for one end-to-end run),
 * with no repeatable baseline that could compare revisions or show which paths grow with workload size.
 *
 * What it measures (hot paths named in the issue that can be reproduced accurately in Node):
 * 1. Growth of JobStore.all(), counts(), and nextQueued() as the historical job count increases.
 * 2. Note-file scanning (candidate matching in noteFileFor) as the number of Markdown files in the vault increases.
 * 3. Per-segment frame-selection and evidence-assembly cost as frame and subtitle counts increase.
 * 4. Audio base64 encoding/decoding and the byte volume before persistence.
 * 5. In-memory image dataURL copies across capture, persistence, and re-reading.
 *
 * What it does not measure and must report honestly:
 * - Electron RSS and V8 heap: these require a real Obsidian process; Node's process.memoryUsage()
 *   does not represent the Electron renderer process.
 * - Real network requests and model latency.
 * - Real video decoding and screenshot capture.
 *   These require a real device. The script reports them as unmeasured and does not invent numbers.
 *
 * Usage:
 *   node tools/perf-baseline.cjs                # Default: 1k/10k jobs and 1k/10k files
 *   node tools/perf-baseline.cjs --json out.json
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const { JobStore } = require(path.join(ROOT, 'infrastructure', 'job-store.js'));
const { PipelineCoordinator } = require(path.join(ROOT, 'application', 'pipeline-coordinator.js'));
const { AssetStore } = require(path.join(ROOT, 'infrastructure', 'asset-store.js'));
const evidenceLib = require(path.join(ROOT, 'ai', 'evidence-builder.js'));
const { encodeWavPcm16 } = require(path.join(ROOT, 'logic.js'));
const { JOB_STATUS, createMediaFingerprint } = require(path.join(ROOT, 'contracts.js'));

const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Time one synchronous or asynchronous call in milliseconds. Warm up once so JIT compilation is not included in the first sample. */
async function timeIt(fn, { warmup = 1, rounds = 5 } = {}) {
  for (let i = 0; i < warmup; i += 1) await fn();
  const samples = [];
  for (let i = 0; i < rounds; i += 1) {
    const start = process.hrtime.bigint();
    await fn();
    const end = process.hrtime.bigint();
    samples.push(Number(end - start) / 1e6);
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  return {
    medianMs: round(median),
    minMs: round(samples[0]),
    maxMs: round(samples[samples.length - 1]),
    rounds,
  };
}

const round = (value) => Math.round(value * 1000) / 1000;

/** Create N historical jobs, mostly committed with a small number of pending/blocked jobs, to approximate long-term usage. */
function makeJob(index, status = JOB_STATUS.COMMITTED) {
  const at = 1_700_000_000_000 + index * 45_000;
  return {
    schemaVersion: 2,
    jobId: `job:seg-${String(index).padStart(6, '0')}`,
    courseId: `bilibili:BV${String(index % 20).padStart(10, '0')}`,
    sessionId: `sess:${index % 50}`,
    segmentId: `seg:bilibili:BV${index}:${index * 45000}-${index * 45000 + 45000}`,
    media: createMediaFingerprint({ provider: 'bilibili', sourceKey: `bilibili:BV${index}#p1`, durationMs: 3600000 }),
    range: { startMs: index * 45000, endMs: index * 45000 + 45000 },
    targetPath: `Video Notes/课程 ${index % 20}.md`,
    courseAssetKey: `bilibili_BV${index}`,
    evidence: {
      bundle: {
        segmentId: `seg-${index}`,
        range: { startMs: 0, endMs: 45000 },
        subtitles: [{ id: `sub-${index}`, startMs: 0, endMs: 45000, text: '示例字幕' }],
        frames: [],
        transcripts: [],
        audioPath: null,
        sourceFingerprint: `bilibili:BV${index}#p1`,
      },
      subtitleIds: [`sub-${index}`],
      frameEvidenceIds: [],
      framePaths: [],
      audioRange: null,
    },
    status,
    attempts: 0,
    createdAtMs: at,
    updatedAtMs: at,
    lastError: null,
    promptVersion: 'test',
    model: null,
  };
}

/* ------------------------------------------------------------------ */
/* 1. Job ledger scaling with history size                               */
/* ------------------------------------------------------------------ */

async function measureJobScaling() {
  const rows = [];
  for (const count of [100, 1000, 10000]) {
    let text = null;
    const jobStore = new JobStore({
      read: async () => text,
      write: async (next) => { text = next; },
      backup: async () => {},
    });
    await jobStore.load();
    // Build the ledger in one batch: calling enqueue for every item would perform 10k flushes.
    // This measures query cost with a large existing history, not write cost.
    const jobs = {};
    const order = [];
    for (let i = 0; i < count; i += 1) {
      // Keep 2% pending and mark the rest committed; most jobs in long-term use are historical records.
      const status = i % 50 === 0 ? JOB_STATUS.QUEUED : JOB_STATUS.COMMITTED;
      const job = makeJob(i, status);
      jobs[job.jobId] = job;
      order.push(job.jobId);
    }
    text = JSON.stringify({ schemaVersion: 1, jobs, order });
    await jobStore.load();

    const coordinator = new PipelineCoordinator({
      jobStore,
      assetStore: new AssetStore({
        exists: async () => true,
        mkdir: async () => {},
        writeBinary: async () => {},
        usedBytes: async () => 0,
        baseDir: 'assets',
      }),
      model: { name: 'noop', generate: async () => ({ raw: '{}', finishReason: 'stop' }) },
      assembler: require(path.join(ROOT, 'note', 'markdown-assembler.js')),
      context: require(path.join(ROOT, 'domain', 'course-context.js')),
      notes: { read: async () => '', commit: async () => {} },
      evidence: evidenceLib,
      parser: require(path.join(ROOT, 'ai', 'response-parser.js')),
      retry: require(path.join(ROOT, 'ai', 'retry-policy.js')),
      prompt: require(path.join(ROOT, 'ai', 'prompts', 'follow-note.js')),
      sleep: async () => {},
      embedSanitizer: require(path.join(ROOT, 'note', 'embed-sanitizer.js')),
    });

    const all = await timeIt(() => jobStore.all());
    const counts = await timeIt(() => jobStore.counts());
    const next = await timeIt(() => coordinator.nextQueued());
    const bytes = Buffer.byteLength(text, 'utf8');

    rows.push({
      jobs: count,
      ledgerBytes: bytes,
      allMs: all.medianMs,
      countsMs: counts.medianMs,
      nextQueuedMs: next.medianMs,
    });
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/* 2. Vault note scanning                                                 */
/* ------------------------------------------------------------------ */

/**
 * Reproduce candidate matching in MediaAdapter.noteFileFor: iterate over all Markdown files,
 * read frontmatter, and compare identities. This measures the real cost of scanning the vault during first-time binding.
 *
 * Use real arrays without starting Obsidian. The dominant cost is the O(files) traversal and
 * frontmatter access, which Node can measure faithfully.
 */
async function measureVaultScan() {
  const rows = [];
  for (const count of [1000, 10000]) {
    const files = Array.from({ length: count }, (_, i) => ({
      path: `Video Notes/课程 ${i}.md`,
      extension: 'md',
      frontmatter: { video: `https://www.bilibili.com/video/BV${String(i % 500).padStart(10, '0')}?p=1` },
    }));
    const target = `bilibili:BV${String(count - 1).padStart(10, '0')}#p1`;

    const identity = (raw) => {
      const m = /(BV[0-9A-Za-z]{10})/.exec(String(raw || ''));
      if (!m) return '';
      const p = /[?&]p=(\d+)/.exec(String(raw));
      return `bilibili:${m[1]}#p${p ? p[1] : 1}`;
    };

    const scan = await timeIt(() => {
      const exact = files.filter((file) => identity(file.frontmatter.video) === target);
      return exact.length;
    });

    rows.push({ markdownFiles: count, scanMs: scan.medianMs, minMs: scan.minMs, maxMs: scan.maxMs });
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/* 3. Evidence assembly and frame selection                               */
/* ------------------------------------------------------------------ */

async function measureEvidenceAssembly() {
  const rows = [];
  for (const frames of [3, 5, 12, 30]) {
    const samples = Array.from({ length: frames }, (_, i) => ({
      t: i * 3000,
      dataUrl: PNG_1X1,
      feature: Array(576).fill(i % 2 ? 120 : 20),
    }));
    const subtitles = Array.from({ length: 40 }, (_, i) => ({
      id: `sub-${i}`, startMs: i * 1000, endMs: i * 1000 + 900, text: '示例字幕内容',
    }));

    const timing = await timeIt(() => {
      const picked = evidenceLib.selectFrames(samples);
      const text = evidenceLib.buildEvidenceText
        ? evidenceLib.buildEvidenceText({ subtitles, frames: picked })
        : JSON.stringify(picked);
      return text.length;
    });
    rows.push({ frames, subtitles: subtitles.length, buildMs: timing.medianMs });
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/* 4. Audio encoding                                                       */
/* ------------------------------------------------------------------ */

async function measureAudio() {
  const rows = [];
  for (const seconds of [45, 90]) {
    const sampleRate = 16000;
    const pcm = new Float32Array(seconds * sampleRate);
    for (let i = 0; i < pcm.length; i += 1) pcm[i] = Math.sin(i / 20) * 0.3;

    const timing = await timeIt(() => encodeWavPcm16([pcm], sampleRate));
    const wav = encodeWavPcm16([pcm], sampleRate);
    const base64 = Buffer.from(wav).toString('base64');

    rows.push({
      seconds,
      sampleRate,
      pcmBytes: pcm.byteLength,
      wavBytes: wav.length,
      base64Bytes: base64.length,
      encodeMs: timing.medianMs,
      /** Base64 increases payload size by 4/3, with additional overhead from JSON escaping. */
      base64Overhead: round(base64.length / wav.length),
    });
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/* 5. Copy overhead from data URL decoding                                */
/* ------------------------------------------------------------------ */

async function measureDataUrl() {
  // Approximate base64 size for a 1280x720 PNG using random bytes rather than a real encoder.
  const rows = [];
  for (const bytes of [100 * 1024, 500 * 1024, 1.5 * 1024 * 1024]) {
    const buffer = Buffer.alloc(bytes, 7);
    const dataUrl = `data:image/png;base64,${buffer.toString('base64')}`;

    const timing = await timeIt(() => {
      const decoded = Buffer.from(dataUrl.split(',')[1], 'base64');
      return decoded.length;
    });

    rows.push({
      rawBytes: bytes,
      dataUrlBytes: Buffer.byteLength(dataUrl, 'utf8'),
      decodeMs: timing.medianMs,
      /** Peak memory multiplier when the same image exists as both a dataURL string and a decoded Buffer. */
      peakMultiplier: round((Buffer.byteLength(dataUrl, 'utf8') + bytes) / bytes),
    });
  }
  return rows;
}

/* ------------------------------------------------------------------ */

function machineInfo() {
  const cpus = os.cpus();
  return {
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    cpu: cpus[0]?.model ?? 'unknown',
    cpuCount: cpus.length,
    totalMemGB: round(os.totalmem() / 1024 ** 3),
    node: process.version,
    measuredAt: new Date().toISOString(),
    repoHead: (() => {
      try {
        return require('node:child_process')
          .execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' })
          .trim();
      } catch (_) { return 'unknown'; }
    })(),
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const jsonIndex = argv.indexOf('--json');
  const jsonPath = jsonIndex >= 0 ? argv[jsonIndex + 1] : null;

  const report = {
    machine: machineInfo(),
    jobScaling: await measureJobScaling(),
    vaultScan: await measureVaultScan(),
    evidence: await measureEvidenceAssembly(),
    audio: await measureAudio(),
    dataUrl: await measureDataUrl(),
    notMeasured: [
      'Electron 渲染进程 RSS / V8 heap / ArrayBuffer：需要真实 Obsidian 进程，Node 的 process.memoryUsage() 不可代表',
      '真实网络请求与模型首字延迟',
      '真实视频解码与截图（依赖 Electron webContents）',
    ],
  };

  console.log('=== 机器 ===');
  console.log(JSON.stringify(report.machine, null, 2));

  console.log('\n=== 任务账本随历史规模 ===');
  console.log('jobs\tledgerKB\tall(ms)\tcounts(ms)\tnextQueued(ms)');
  for (const row of report.jobScaling) {
    console.log(`${row.jobs}\t${round(row.ledgerBytes / 1024)}\t\t${row.allMs}\t${row.countsMs}\t\t${row.nextQueuedMs}`);
  }

  console.log('\n=== Vault 笔记扫描 ===');
  console.log('files\tscan(ms)\tmin\tmax');
  for (const row of report.vaultScan) {
    console.log(`${row.markdownFiles}\t${row.scanMs}\t\t${row.minMs}\t${row.maxMs}`);
  }

  console.log('\n=== 证据组装 ===');
  console.log('frames\tsubtitles\tbuild(ms)');
  for (const row of report.evidence) console.log(`${row.frames}\t${row.subtitles}\t\t${row.buildMs}`);

  console.log('\n=== 音频编码 ===');
  console.log('sec\tpcmKB\twavKB\tbase64KB\tencode(ms)\toverhead');
  for (const row of report.audio) {
    console.log(`${row.seconds}\t${round(row.pcmBytes / 1024)}\t${round(row.wavBytes / 1024)}\t${round(row.base64Bytes / 1024)}\t\t${row.encodeMs}\t\t${row.base64Overhead}x`);
  }

  console.log('\n=== dataURL 解码 ===');
  console.log('rawKB\tdataUrlKB\tdecode(ms)\tpeak(x)');
  for (const row of report.dataUrl) {
    console.log(`${round(row.rawBytes / 1024)}\t${round(row.dataUrlBytes / 1024)}\t\t${row.decodeMs}\t\t${row.peakMultiplier}x`);
  }

  console.log('\n=== 未测量（需要真机） ===');
  for (const item of report.notMeasured) console.log(`- ${item}`);

  if (jsonPath) {
    fs.writeFileSync(path.resolve(jsonPath), JSON.stringify(report, null, 2));
    console.log(`\n已写出：${path.resolve(jsonPath)}`);
  }
  return report;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

module.exports = { measureJobScaling, measureVaultScan, measureEvidenceAssembly, measureAudio, measureDataUrl };
