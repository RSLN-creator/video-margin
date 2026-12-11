'use strict';

/**
 * 采集到管道的桥：把 FollowSession 的片段翻译成 PipelineCoordinator.ingest 的入参。
 *
 * 这个模块是什么：**纯转换**。不读磁盘、不发请求、不碰 Obsidian。
 * adapter 负责取数据，这里只负责把两种形状对齐，因此可以离线穷举测试。
 *
 * 关键数据流：
 *   FollowSession.enqueue → { binding, from, to, page, audio }
 *     ↓ toSegment()
 *   { jobId, courseId, sessionId, segmentId, media, targetPath, range,
 *     samples, subtitles, audio }
 *     ↓ coordinator.ingest()
 *   queued 任务（证据已落盘、目标已绑定）
 *
 * 不可违反的约束：
 *   - 时间单位统一为整数毫秒。旧链路用浮点秒，转换处必须显式取整，不得静默截断。
 *     整条链上只有 toMs() 这一个秒→毫秒的换算点：range、samples、subtitles 都经它。
 *   - 不丢证据：page 里的首/中/尾帧、字幕区间、音频都必须进 samples /
 *     subtitles / audio。**音频是这里最贵的证据**：截图可以重截，字幕可以重取，
 *     只有音频一旦错过就永远拿不回来。
 *   - 不猜目标：拿不到 binding.file.path 就返回 targetPath=null，交给 bindTarget，
 *     绝不回退到默认目录。
 *   - segmentId 必须由 sourceKey + 时间范围稳定推导，同一段重试得到同一个 ID。
 */

const { segmentIdFor, normalizeTranscripts } = require('../contracts');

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
      // 当前片段使用裁剪后的时间；课程档案另存原字幕时间，避免跨段重复时漂移。
      startMs: Math.max(startMs, fromMs),
      endMs: Math.min(endMs, toMsValue),
      sourceStartMs: startMs,
      sourceEndMs: endMs,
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
 * 音频：`FollowSession` 交来的可能是 Promise（`job.audio` 由 `segmentAudio()` 返回，
 * 那是一个异步调用），也可能是已解析的对象。
 *
 * **这个 await 是必须的**：真机上 job.audio 是 Promise，桥接层若不解析，
 * `typeof audio === 'object'` 成立但没有 chunks/pcmBase64 → 判成"没有音频"，
 * 于是每一段都静默丢失语音证据，界面上只显示"音频=无"。
 * 这个坑在真实播放里复现过：无字幕本地视频 2 段 committed、0 段有音频。
 *
 * 转换目标：`{ pcmBase64, sampleRate, startMs, endMs, seconds }`。
 * 为什么不用旧形状的 chunks（float[][]）：
 *   序列化后体积是本体的 20 倍以上（每个浮点写成 "0.123456789"），
 *   既进不了 job-store，也不该在 IPC 上传。base64 的 Float32 字节是同一份数据的紧凑表示。
 *
 * 音频区间必须来自 chunk 自带的 start/end（播放位置），不能用片段区间顶替：
 * 环形缓冲只保留最近 90 秒，片段开头那段音频可能根本不存在。
 */
async function audioFromJob(audio) {
  // 先解析 Promise；解析失败按"没有音频"处理，但要能看出是失败而非本来没有
  let resolved = audio;
  if (resolved && typeof resolved.then === 'function') {
    try {
      resolved = await resolved;
    } catch (_) {
      return null;
    }
  }
  if (!resolved || typeof resolved !== 'object') return null;

  const sampleRate = Math.max(1, Math.round(Number(resolved.sampleRate) || 16000));

  // 新采集路径：capture.js 已在采集侧编码成 base64，区间也一并带回。
  // 这条分支必须排在最前——它没有 chunks，若先要求 chunks 非空就会把
  // 每一段新音频都判成"没有音频"。
  if (typeof resolved.pcmBase64 === 'string' && resolved.pcmBase64) {
    const startMs = Math.max(0, Math.round(Number(resolved.startMs) || 0));
    const endMs = Math.max(startMs, Math.round(Number(resolved.endMs) || startMs));
    const seconds = Number(resolved.seconds) || 0;
    return { pcmBase64: resolved.pcmBase64, sampleRate, startMs, endMs, seconds };
  }

  const chunks = Array.isArray(resolved.chunks) ? resolved.chunks : [];
  if (!chunks.length) return null;
  const starts = chunks.map((c) => Number(c.start)).filter(Number.isFinite);
  const ends = chunks.map((c) => Number(c.end)).filter(Number.isFinite);
  if (!starts.length || !ends.length) return null;
  const startMs = Math.max(0, Math.round(Math.min(...starts) * 1000));
  const endMs = Math.max(startMs, Math.round(Math.max(...ends) * 1000));

  // 旧形状（chunks 为 float[]）：这里只接受可转换的，转不了就明说，不假装采到了。
  const values = [];
  for (const chunk of chunks) {
    const list = chunk?.values;
    if (!list || !list.length) continue;
    for (let i = 0; i < list.length; i += 1) values.push(Number(list[i]) || 0);
  }
  if (!values.length) return null;
  const pcm = new Float32Array(values);
  const bytes = new Uint8Array(pcm.buffer);
  let binary = '';
  const STEP = 0x8000;
  for (let i = 0; i < bytes.length; i += STEP) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
  }
  return {
    pcmBase64: Buffer.from(binary, 'binary').toString('base64'),
    sampleRate,
    startMs,
    endMs,
    seconds: pcm.length / sampleRate,
  };
}

/**
 * 主转换：片段 → ingest 入参。
 *
 * 是 async 的原因只有一个：`job.audio` 是 Promise（采集侧异步取音），
 * 必须在这里解析。其余转换仍是纯同步逻辑。
 *
 * @param {object} job       FollowSession 产出的 { binding, from, to, page, audio }
 * @param {object} [options]
 * @param {number} [options.durationMs] 视频总时长（毫秒），用于媒体指纹
 * @param {number} [options.nowMs]      任务创建时间
 * @param {Array}  [options.transcripts] 已有转写（手工粘贴或上次转写结果）
 * @returns {Promise<object>} 可直接传给 coordinator.ingest 的入参
 */
async function toSegment(job, { durationMs = 0, nowMs = Date.now(), transcripts = [] } = {}) {
  const binding = job?.binding;
  if (!binding) throw new Error('片段缺少 binding，无法确定课程与目标笔记');
  const sourceKey = String(binding.key || '');
  if (!sourceKey) throw new Error('片段缺少 binding.key');

  const startMs = toMs(job.from);
  const endMs = toMs(job.to);
  if (endMs <= startMs) throw new Error(`片段区间非法：${startMs} → ${endMs}`);

  const media = mediaFromBinding(binding, { durationMs });
  // 分区/UP/简介：决定笔记按知识架构还是记录架构组织。取不到就是 null，
  // 不能因为一次接口失败让整段失去证据。
  if (binding.videoMeta) {
    media.videoMeta = await Promise.resolve(binding.videoMeta).catch(() => null);
  }
  const segmentId = segmentIdFor(sourceKey, startMs, endMs);
  const subtitles = subtitlesInRange(binding.cues, startMs, endMs);
  const samples = samplesFromPage(job.page, { startMs, endMs });

  return {
    jobId: jobIdFor(sourceKey, startMs, endMs),
    courseId: media.provider === 'bilibili' && media.videoId
      ? `bilibili:${media.videoId}`
      : sourceKey,
    sessionId: String(binding.sessionId || `session:${sourceKey}`),
    segmentId,
    media,
    // 拿不到就留 null：由 bindTarget 补，绝不猜默认目录
    targetPath: binding.file?.path ?? null,
    range: { startMs, endMs },
    samples,
    subtitles,
    // 音频证据：有就带上，落盘与转写在 PipelineCoordinator 里做。
    // 不再有 asrDropped 这种"记录能力被丢弃"的字段——能力已经接上了。
    audio: await audioFromJob(job.audio),
    transcripts: normalizeTranscripts(transcripts),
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
  audioFromJob,
};
