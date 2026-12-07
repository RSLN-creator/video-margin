'use strict';

/**
 * 采集到管道的桥：把旧 FollowSession 的片段翻译成 PipelineCoordinator.ingest 的入参。
 *
 * 这个模块是什么：**纯转换**。不读磁盘、不发请求、不碰 Obsidian。
 * adapter 负责取数据，这里只负责把两种形状对齐，因此可以离线穷举测试。
 *
 * 关键数据流：
 *   FollowSession.enqueue → { binding, from, to, page, audio }
 *     ↓ toSegment()
 *   { jobId, courseId, sessionId, segmentId, media, targetPath, range, samples, subtitles }
 *     ↓ coordinator.ingest()
 *   queued 任务（证据已落盘、目标已绑定）
 *
 * 不可违反的约束：
 *   - 时间单位统一为整数毫秒。旧链路用浮点秒，转换处必须显式取整，不得静默截断。
 *     整条链上只有 toMs() 这一个秒→毫秒的换算点：range、samples、subtitles 都经它。
 *   - 不丢证据：page 里的首/中/尾帧与字幕区间都必须进 samples / subtitles。
 *   - 不猜目标：拿不到 binding.file.path 就返回 targetPath=null，交给 bindTarget，
 *     绝不回退到默认目录。
 *   - segmentId 必须由 sourceKey + 时间范围稳定推导，同一段重试得到同一个 ID。
 *   - 音频证据当前不入包：job.audio 在 2.0 里没有对应字段，见 toSegment 的 asrDropped。
 */

const { segmentIdFor } = require('../contracts');

/** 秒 → 整数毫秒。负值与 NaN 一律按 0 处理，不让坏数据污染契约。 */
function toMs(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 1000);
}

/** 旧链路的视频源身份 → 2.0 的 media 指纹。 */
function mediaFromBinding(binding, { durationMs = 0 } = {}) {
  const key = String(binding?.key || '');
  if (!key) throw new Error('binding.key 缺失，无法确定视频身份');
  // 旧链路的 key 形如 `bilibili:BV1xx#p3` 或 `vault:课程/a.mp4`
  const provider = key.startsWith('vault:') ? 'vault' : 'bilibili';
  let videoId = null;
  let pageId = null;
  if (provider === 'bilibili') {
    const m = /^bilibili:(BV[0-9A-Za-z]{10})(?:#(.+))?$/.exec(key);
    if (m) { videoId = m[1]; pageId = m[2] ?? null; }
  }
  return {
    provider,
    sourceKey: key,
    videoId,
    pageId,
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
  };
}

/**
 * page 上的候选帧 → samples（毫秒）。
 *
 * 旧链路用 firstImage / middle / lastImage 表达"这段里有哪几张画面"，
 * 顺序即时间顺序，去重后交给 ingest 的 selectFrames 再挑。
 *
 * 单位必须在这里换：capture.js 的 playerSnapshot 用 `t: video.currentTime`（秒），
 * 而 ingest 的 samples[].t 与 bundle.frames[].atMs 一律按毫秒消费，
 * 并直接写进证据文本的时间戳。漏乘 1000 的话，第 24 秒的画面会被标成 00:00，
 * 与同一段的字幕（毫秒）错开约一千倍——模型照样能凭字幕写通，缺陷因此不可见。
 *
 * 越界（超出 [startMs, endMs]）的帧直接丢弃，不允许它悄悄进入证据包：
 * 那说明采样与任务窗口已经不一致，宁可少一张图，也不要一张标错时间的证据。
 */
function samplesFromPage(page, { startMs = null, endMs = null } = {}) {
  const frames = [page?.firstImage ?? page?.first, page?.middle, page?.lastImage ?? page?.last];
  const seen = new Set();
  const out = [];
  for (const frame of frames) {
    if (!frame?.dataUrl) continue;
    const raw = Number(frame.t);
    if (!Number.isFinite(raw) || raw < 0) continue;
    const t = toMs(raw);
    // 同一毫秒同一来源只留一次：重复截图不产生第二条证据
    const key = `${t}:${frame.src || ''}`;
    if (seen.has(key)) continue;
    if (startMs !== null && endMs !== null) {
      // 采样时刻在窗口外 = 采样与窗口不一致，宁可丢弃也不写错时间的证据
      if (t < startMs || t > endMs) continue;
    }
    seen.add(key);
    out.push({ t, dataUrl: frame.dataUrl, feature: frame.feature });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * binding.cues（整门课的字幕）→ 落在 [from, to] 内的字幕区间。
 *
 * 只取与窗口有重叠的部分：完全落在窗口外的字幕不属于这段证据。
 */
function subtitlesInRange(cues, fromMs, toMsValue) {
  if (!Array.isArray(cues) || !cues.length) return [];
  const out = [];
  let i = 0;
  for (const cue of cues) {
    const start = Number(cue.start);
    const end = Number(cue.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const startMs = toMs(start);
    const endMs = toMs(end);
    if (endMs <= fromMs || startMs >= toMsValue) continue;
    i += 1;
    out.push({
      // 稳定 ID：同一段重试时必须得到同一个 ID，否则提交幂等会失效
      id: `sub-${String(i).padStart(3, '0')}-${startMs}`,
      startMs: Math.max(startMs, fromMs),
      endMs: Math.min(endMs, toMsValue),
      text: String(cue.text ?? '').trim(),
    });
  }
  return out.filter((cue) => cue.text);
}

/**
 * 生成稳定 jobId。同一段（同一视频 + 同一时间范围）必须得到同一个 ID，
 * 这样重复处理是幂等的（enqueue 遇到已有 jobId 直接返回既有任务）。
 */
function jobIdFor(sourceKey, startMs, endMs) {
  return `job:${segmentIdFor(sourceKey, startMs, endMs)}`;
}

/**
 * 主转换：旧片段 → ingest 入参。
 *
 * @param {object} job       FollowSession 产出的 { binding, from, to, page, audio }
 * @param {object} [options]
 * @param {number} [options.durationMs] 视频总时长（毫秒），用于媒体指纹
 * @param {number} [options.nowMs]      任务创建时间
 * @returns {object} 可直接传给 coordinator.ingest 的入参；
 *   另带 asrDropped: true 表示这段原本要走音频补充但 2.0 未支持
 */
function toSegment(job, { durationMs = 0, nowMs = Date.now() } = {}) {
  const binding = job?.binding;
  if (!binding) throw new Error('片段缺少 binding，无法确定课程与目标笔记');
  const sourceKey = String(binding.key || '');
  if (!sourceKey) throw new Error('片段缺少 binding.key');

  const startMs = toMs(job.from);
  const endMs = toMs(job.to);
  if (endMs <= startMs) throw new Error(`片段区间非法：${startMs} → ${endMs}`);

  const media = mediaFromBinding(binding, { durationMs });
  const segmentId = segmentIdFor(sourceKey, startMs, endMs);
  const subtitles = subtitlesInRange(binding.cues, startMs, endMs);
  const samples = samplesFromPage(job.page, { startMs, endMs });

  return {
    jobId: jobIdFor(sourceKey, startMs, endMs),
    courseId: sourceKey,
    sessionId: String(binding.sessionId || `session:${sourceKey}`),
    segmentId,
    media,
    // 拿不到就留 null：由 bindTarget 补，绝不猜默认目录
    targetPath: binding.file?.path ?? null,
    range: { startMs, endMs },
    samples,
    subtitles,
    // 旧链路在"无字幕 + 开了语音补充"时会挂 job.audio；2.0 目前没有音频字段，
    // 这里显式记录该能力被丢弃，让调用方能在界面上说明，而不是静默降级。
    asrDropped: Boolean(job.audio),
    nowMs,
  };
}

module.exports = {
  toSegment,
  toMs,
  mediaFromBinding,
  samplesFromPage,
  subtitlesInRange,
  jobIdFor,
};
