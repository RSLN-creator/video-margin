'use strict';

/**
 * 性能基线测量：用真实模块跑真实工作负载，不做估算（Issue #18）。
 *
 * 为什么需要这个脚本：
 * issue #18 的核心要求是"先测峰值和趋势，不凭代码观感声称优化成功"。
 * 之前仓库里关于性能的说法都是零散的（单帧版面提取 17.9ms、单次端到端 21–45s），
 * 没有一个可重复、能对比修改前后、能说明"哪条路径随规模增长"的基线。
 *
 * 它 O 测什么（都是 issue 里点名的热点，且能在 Node 里真实复现的）：
 *   1. JobStore.all() / counts() / nextQueued() 随历史任务数量的增长曲线；
 *   2. 笔记文件扫描（noteFileFor 的候选匹配）随 Vault Markdown 数量的增长；
 *   3. 帧选择与证据组装的单段成本随帧数 / 字幕数；
 *   4. 音频 base64 编解码与落盘前的字节量；
 *   5. 图像 dataURL 的内存副本（截图 → 落盘 → 再读）。
 *
 * 它不测什么（必须诚实标注）：
 *   - Electron 的 RSS / V8 heap：需要真实 Obsidian 进程，Node 里的 process.memoryUsage()
 *     不能代表 Electron 渲染进程；
 *   - 真实网络请求与模型延迟；
 *   - 真实视频解码与截图。
 *   这几项只能在真机跑，脚本会把它们列为"未测量"，不编数字。
 *
 * 用法：
 *   node tools/perf-baseline.cjs                # 默认 1k/10k 任务、1k/10k 文件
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

/** 计时一次同步/异步调用，返回毫秒。预热一次再测，避免把 JIT 算进首个样本。 */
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

/** 造 N 条历史任务：大部分 committed，少量 pending/blocked，贴近真实长期使用。 */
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
/* 1. Job 账本随历史规模增长                                            */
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
    // 批量入账：一条条 enqueue 会走 10k 次 flush，这里直接构造账本文本，
    // 测的是"已有长期历史时的查询成本"，不是"写入成本"。
    const jobs = {};
    const order = [];
    for (let i = 0; i < count; i += 1) {
      // 留 2% 待处理，其余已提交：真实使用中绝大多数是历史记录。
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
/* 2. Vault 笔记扫描                                                    */
/* ------------------------------------------------------------------ */

/**
 * 复刻 `MediaAdapter.noteFileFor` 的候选匹配：遍历所有 Markdown，
 * 读 frontmatter，比较身份。这是"首次绑定时扫全库"的真实成本。
 *
 * 用真实数组模拟，不启动 Obsidian：成本的主要部分是 O(files) 的遍历与
 * frontmatter 访问，这部分在 Node 里可以如实反映。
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
/* 3. 证据组装与帧选择                                                  */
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
/* 4. 音频编码                                                          */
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
      /** base64 会让传输体积涨到 4/3，加上 JSON 转义还会更多。 */
      base64Overhead: round(base64.length / wav.length),
    });
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/* 5. dataURL 解码的副本成本                                            */
/* ------------------------------------------------------------------ */

async function measureDataUrl() {
  // 一张 1280×720 PNG 的 base64 大致量级（用随机字节模拟，不依赖真实编码器）。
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
      /** 同一张图在"dataURL 字符串 + 解码后 Buffer"同时存在时的峰值倍数。 */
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
