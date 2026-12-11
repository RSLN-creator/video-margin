'use strict';

/**
 * Video Margin 2.0 核心契约。
 *
 * 这个模块是什么：状态枚举、标识生成、以及五个核心数据对象的校验器。
 *
 * 关键数据流：任何模块产生或接收 Course / Session / Segment / EvidenceBundle /
 * Job / NoteDraft，都必须先过这里的校验。领域层与基础设施层只能从这里取枚举，
 * 不得各自复制字符串字面量。
 *
 * 不可违反的约束：
 *   - 媒体时间一律用整数毫秒 mediaMs；墙上时钟单独用 wallClockMs，两者不得混用。
 *   - 本模块不依赖 Obsidian，也不依赖任何 DOM 或网络。
 *   - 校验器只做结构校验，不推断缺失值；字段缺失即失败，不静默补默认。
 */

const SCHEMA_VERSION = 2;

/*
 * 插件自建播放器视图的类型标识。
 *
 * 归属在契约层而不是 player.js：识别"什么算媒体视图"的适配器不依赖 Obsidian，
 * 而 player.js 在模块顶层就 require('obsidian')。把字符串留在 player.js 会逼着
 * 适配器去 require 它，纯 Node 环境直接崩（拆分时真机与 Node 各撞了一次）。
 * 现在 player.js 与适配器都从这里取，只有一处定义。
 */
const PLAYER_VIEW_TYPE = 'video-margin-player';

/**
 * 持久化任务状态机。
 *
 * 关键区分（不可合并成"失败"一个状态）：
 *   - FAILED    不可恢复，需人工判断是否丢弃。
 *   - BLOCKED   需要人处理才能继续（输出截断、证据缺失、鉴权失效、笔记冲突）。
 *               自动调度器**绝不**重试 BLOCKED，否则模型持续截断会无限消耗额度。
 *   - CANCELLED 用户明确取消。卸载插件不算取消，那是中断，仍可恢复。
 *
 * RETRY_WAIT 用 queued + nextAttemptAtMs 表示，不单独设状态：两者语义相同
 * （等待下一次自动执行），只是后者带时间闸门。
 */
const JOB_STATUS = Object.freeze({
  CAPTURED: 'captured',
  PERSISTED: 'persisted',
  QUEUED: 'queued',
  GENERATING: 'generating',
  GENERATED: 'generated',
  COMMITTING: 'committing',
  COMMITTED: 'committed',
  FAILED: 'failed',
  BLOCKED: 'blocked',
  CANCELLED: 'cancelled',
});

/**
 * 必须带目标笔记路径的状态。这是 targetPath 必填性的**唯一权威定义**。
 *
 * 分界线在 persisted 与 queued 之间：
 *   - captured / persisted 允许没有路径（采集了、还没绑定到笔记，合法暂存）；
 *   - queued 及其之后一律必须有路径——进入排队就意味着迟早要写文件，
 *     没有路径的任务只可能写错文件或写空路径。
 *   - blocked / failed / cancelled 不需要：它们是停靠态，不会自行落笔。
 *
 * 因此"必填"不是入参规则，而是状态规则。适配器不得为缺失的路径猜默认值。
 */
const TARGET_REQUIRED_STATUSES = Object.freeze([
  'queued',
  'generating',
  'generated',
  'committing',
  'committed',
]);

/**
 * 阻塞原因。BLOCKED 必须带原因，否则用户无法判断该改设置还是该重新采集。
 */
const BLOCK_REASON = Object.freeze({
  TRUNCATED: 'truncated',
  EVIDENCE_MISSING: 'evidence-missing',
  NOTE_CONFLICT: 'note-conflict',
  AUTH: 'auth',
  TARGET_MISSING: 'target-missing',
  DRAFT_INVALID: 'draft-invalid',
  /** 自动重试轮次耗尽：网络长期不可用，需要人确认网络/配置后再排。 */
  RETRY_EXHAUSTED: 'retry-exhausted',
  /** 独立课程字幕/ASR 档案无法持久化。 */
  TRANSCRIPT_ARCHIVE: 'transcript-archive',
});

/** 允许的状态迁移。未列出的迁移一律拒绝，不允许"差不多"地放行。 */
const JOB_TRANSITIONS = Object.freeze({
  captured: ['persisted', 'blocked', 'failed', 'cancelled'],
  persisted: ['queued', 'blocked', 'failed', 'cancelled'],
  queued: ['generating', 'blocked', 'failed', 'cancelled'],
  // 生成中途被中断（卸载、崩溃）回 queued 重新生成；模型允许重复调用，提交幂等
  generating: ['generated', 'queued', 'blocked', 'failed', 'cancelled'],
  // generated 允许回 queued：草稿缺失或损坏时才重新生成，有草稿则直接提交
  generated: ['committing', 'queued', 'blocked', 'failed', 'cancelled'],
  committing: ['committed', 'queued', 'blocked', 'failed', 'cancelled'],
  committed: [],
  failed: ['queued', 'cancelled'],
  blocked: ['queued', 'failed', 'cancelled'],
  cancelled: [],
});

/** 终态：不再自动推进，只有用户操作才可能离开。 */
const JOB_TERMINAL = Object.freeze(['committed', 'cancelled']);

/**
 * 失败分类。同一套异常在不同 HTTP 状态下的处理完全不同，
 * 因此这里把"错误种类"与"重试动作"分开，动作由 ai/retry-policy.js 决定。
 */
const ERROR_KIND = Object.freeze({
  AUTH: 'auth',
  BALANCE: 'balance',
  BAD_REQUEST: 'bad-request',
  TIMEOUT: 'timeout',
  RATE_LIMIT: 'rate-limit',
  SERVER: 'server',
  NETWORK: 'network',
  TRUNCATED: 'truncated',
  EMPTY: 'empty',
  CANCELLED: 'cancelled',
});

/** 章节动作：continue 表示接续既有章节，start 才允许新建标题。 */
const SECTION_ACTION = Object.freeze({
  START: 'start',
  CONTINUE: 'continue',
});

/** 学习状态与观看状态分离——视频看完不等于学会。 */
const WATCH_STATUS = Object.freeze({
  UNKNOWN: 'unknown',
  PARTIAL: 'partial',
  MAIN_CONTENT: 'main-content',
  COMPLETE: 'complete',
});

const NOTE_STATUS = Object.freeze({
  PENDING: 'pending',
  COMPLETE: 'complete',
  FAILED: 'failed',
});

const LEARNING_STATUS = Object.freeze({
  NOT_REVIEWED: 'not-reviewed',
  IN_PROGRESS: 'in-progress',
  REVIEWED: 'reviewed',
});

const PROVIDER = Object.freeze({
  BILIBILI: 'bilibili',
  VAULT: 'vault',
});

/* ------------------------------------------------------------------ */
/* 基础断言                                                            */
/* ------------------------------------------------------------------ */

class ContractError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'ContractError';
    this.field = field;
  }
}

const fail = (field, message) => { throw new ContractError(message, field); };

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || !value.trim()) fail(field, `${field} 必须是非空字符串`);
  return value;
}

/** 媒体时间必须是有限、非负的整数毫秒。浮点秒一律视为契约违约。 */
function requireMediaMs(value, field) {
  if (!Number.isInteger(value) || value < 0) fail(field, `${field} 必须是非负整数毫秒`);
  return value;
}

function requireRange(range, field = 'range') {
  if (!range || typeof range !== 'object') fail(field, `${field} 缺失`);
  requireMediaMs(range.startMs, `${field}.startMs`);
  requireMediaMs(range.endMs, `${field}.endMs`);
  if (range.endMs < range.startMs) fail(`${field}.endMs`, `${field}.endMs 不得早于 startMs`);
  return range;
}

/** 增量时间片必须按时间排序、互不重叠且具有正时长。 */
function validateMediaRanges(ranges, field = 'ranges') {
  if (!Array.isArray(ranges) || ranges.length === 0) fail(field, `${field} 必须是非空数组`);
  let previousEnd = -1;
  for (const [index, range] of ranges.entries()) {
    requireRange(range, `${field}[${index}]`);
    if (range.endMs <= range.startMs) fail(`${field}[${index}]`, '增量时间片必须具有正时长');
    if (range.startMs < previousEnd) fail(`${field}[${index}]`, '增量时间片必须按时间排序且不得重叠');
    previousEnd = range.endMs;
  }
  return ranges;
}

function validateRangesWithin(container, ranges, field = 'ranges') {
  requireRange(container, `${field}.container`);
  validateMediaRanges(ranges, field);
  for (const [index, range] of ranges.entries()) {
    if (range.startMs < container.startMs || range.endMs > container.endMs) {
      fail(`${field}[${index}]`, '增量时间片必须位于原始片段范围内');
    }
  }
  return ranges;
}

function validateAudioSegments(segments, field = 'audioSegments') {
  if (!Array.isArray(segments)) fail(field, `${field} 必须是数组`);
  const ranges = segments.map((segment) => segment?.range);
  if (ranges.length > 0) validateMediaRanges(ranges, `${field}.ranges`);
  for (const [index, segment] of segments.entries()) {
    if (!segment || typeof segment !== 'object') fail(`${field}[${index}]`, '音频片段必须是对象');
    requireNonEmptyString(segment.audioPath, `${field}[${index}].audioPath`);
    requireRange(segment.range, `${field}[${index}].range`);
    if (segment.range.endMs <= segment.range.startMs) {
      fail(`${field}[${index}].range`, '音频片段必须具有正时长');
    }
  }
  return segments;
}

/* ------------------------------------------------------------------ */
/* 媒体指纹                                                            */
/* ------------------------------------------------------------------ */

/**
 * 媒体来源指纹。B 站分 P 与字幕归属都靠它区分，切换分 P 时必须换指纹。
 * sourceKey 是跨重启稳定的身份串，形如 `bilibili:BV1xx#p3` 或 `vault:<path>`。
 */
function createMediaFingerprint({ provider, sourceKey, videoId = null, pageId = null, durationMs }) {
  requireNonEmptyString(provider, 'provider');
  requireNonEmptyString(sourceKey, 'sourceKey');
  requireMediaMs(durationMs, 'durationMs');
  return Object.freeze({ provider, sourceKey, videoId, pageId, durationMs });
}

function validateMediaFingerprint(media) {
  if (!media || typeof media !== 'object') fail('media', 'media 缺失');
  const allowed = Object.values(PROVIDER);
  if (!allowed.includes(media.provider)) fail('media.provider', `media.provider 必须是 ${allowed.join(' / ')}`);
  requireNonEmptyString(media.sourceKey, 'media.sourceKey');
  requireMediaMs(media.durationMs, 'media.durationMs');
  if (media.videoId !== null && media.videoId !== undefined) requireNonEmptyString(media.videoId, 'media.videoId');
  if (media.pageId !== null && media.pageId !== undefined) requireNonEmptyString(media.pageId, 'media.pageId');
  return media;
}

/* ------------------------------------------------------------------ */
/* Course / Session / Segment                                          */
/* ------------------------------------------------------------------ */

/**
 * 一门课。身份由媒体指纹决定，不随笔记改名而变。
 * 同一门课可以有多条 Session（今天看一半、明天继续、再次回看）。
 */
function createCourse({ courseId, media, notePath = null, title = '' }) {
  requireNonEmptyString(courseId, 'courseId');
  validateMediaFingerprint(media);
  return Object.freeze({ schemaVersion: SCHEMA_VERSION, courseId, media, notePath, title });
}

function validateCourse(course) {
  if (!course || typeof course !== 'object') fail('course', 'course 缺失');
  if (course.schemaVersion !== SCHEMA_VERSION) fail('course.schemaVersion', `course.schemaVersion 必须是 ${SCHEMA_VERSION}`);
  requireNonEmptyString(course.courseId, 'courseId');
  validateMediaFingerprint(course.media);
  if (course.notePath !== null) requireNonEmptyString(course.notePath, 'course.notePath');
  return course;
}

/** 一次实际跟随行为。没有 sessionId 就分不清重复观看与连续进度。 */
function createSession({ sessionId, courseId, startedAtMs, finishedAtMs = null }) {
  requireNonEmptyString(sessionId, 'sessionId');
  requireNonEmptyString(courseId, 'courseId');
  requireMediaMs(startedAtMs, 'startedAtMs');
  if (finishedAtMs !== null) requireMediaMs(finishedAtMs, 'finishedAtMs');
  return Object.freeze({ schemaVersion: SCHEMA_VERSION, sessionId, courseId, startedAtMs, finishedAtMs });
}

function validateSession(session) {
  if (!session || typeof session !== 'object') fail('session', 'session 缺失');
  if (session.schemaVersion !== SCHEMA_VERSION) fail('session.schemaVersion', `session.schemaVersion 必须是 ${SCHEMA_VERSION}`);
  requireNonEmptyString(session.sessionId, 'sessionId');
  requireNonEmptyString(session.courseId, 'courseId');
  requireMediaMs(session.startedAtMs, 'startedAtMs');
  if (session.finishedAtMs !== null) requireMediaMs(session.finishedAtMs, 'session.finishedAtMs');
  return session;
}

/**
 * 片段身份。segmentId 必须由媒体指纹 + 时间范围稳定推导，
 * 这样同一段重试时得到同一个 ID，笔记提交才能幂等。
 */
function segmentIdFor(sourceKey, startMs, endMs) {
  requireNonEmptyString(sourceKey, 'sourceKey');
  requireMediaMs(startMs, 'startMs');
  requireMediaMs(endMs, 'endMs');
  return `seg:${sourceKey}:${startMs}-${endMs}`;
}

function createSegment({ sourceKey, sessionId, startMs, endMs, ordinal = 0 }) {
  const segmentId = segmentIdFor(sourceKey, startMs, endMs);
  requireNonEmptyString(sessionId, 'sessionId');
  if (!Number.isInteger(ordinal) || ordinal < 0) fail('ordinal', 'ordinal 必须是非负整数');
  return Object.freeze({ schemaVersion: SCHEMA_VERSION, segmentId, sessionId, sourceKey, startMs, endMs, ordinal });
}

function validateSegment(segment) {
  if (!segment || typeof segment !== 'object') fail('segment', 'segment 缺失');
  if (segment.schemaVersion !== SCHEMA_VERSION) fail('segment.schemaVersion', `segment.schemaVersion 必须是 ${SCHEMA_VERSION}`);
  requireNonEmptyString(segment.segmentId, 'segmentId');
  requireNonEmptyString(segment.sessionId, 'sessionId');
  requireNonEmptyString(segment.sourceKey, 'sourceKey');
  if (segment.segmentId !== segmentIdFor(segment.sourceKey, segment.startMs, segment.endMs)) {
    fail('segmentId', 'segmentId 必须与 sourceKey 和时间范围一致');
  }
  return segment;
}

/* ------------------------------------------------------------------ */
/* EvidenceBundle                                                      */
/* ------------------------------------------------------------------ */

/**
 * 证据包：字幕（连续区间）、语音转写（连续区间）与截图（离散时刻）
 * 共享同一条媒体时间轴。它们不要求一一对应——45 秒里可能有十几条字幕但只留三张图。
 *
 * 截图的两种身份必须分开：
 *   evidenceId 由时间点决定（同一画面在 02:00 与 02:30 是两次不同证据）
 *   assetId    由内容哈希决定（同一画面复用同一个文件）
 * 只存路径与哈希，不存 Base64。图片必须先落盘成功，Markdown 才允许引用。
 *
 * 转写为什么是"区间"而不是"逐词"：
 *   DeepSeek ASR 返回的是整段文本，没有词级时间戳。任何 `words: [{t, w}]`
 *   都只能是编造的。因此这里只记录「这段文本覆盖哪一段播放位置」，
 *   并强制要求 startMs/endMs 与音频实际覆盖区间一致。
 */
function createEvidenceBundle({
  segmentId, range, subtitles = [], frames = [], transcripts = [],
  audioPath = null, audioSegments = [], incrementalRanges = null, sourceFingerprint,
}) {
  requireNonEmptyString(segmentId, 'segmentId');
  requireRange(range);
  requireNonEmptyString(sourceFingerprint, 'sourceFingerprint');
  const subs = subtitles.map((cue, i) => {
    requireNonEmptyString(cue.id, `subtitles[${i}].id`);
    requireMediaMs(cue.startMs, `subtitles[${i}].startMs`);
    requireMediaMs(cue.endMs, `subtitles[${i}].endMs`);
    if (cue.sourceStartMs !== undefined || cue.sourceEndMs !== undefined) {
      requireMediaMs(cue.sourceStartMs, `subtitles[${i}].sourceStartMs`);
      requireMediaMs(cue.sourceEndMs, `subtitles[${i}].sourceEndMs`);
      if (cue.sourceEndMs <= cue.sourceStartMs) {
        fail(`subtitles[${i}].sourceEndMs`, '原始字幕结束时间必须晚于开始时间');
      }
    }
    requireNonEmptyString(cue.text, `subtitles[${i}].text`);
    if (cue.endMs < cue.startMs) fail(`subtitles[${i}].endMs`, '字幕结束时间不得早于开始时间');
    return { id: cue.id, startMs: cue.startMs, endMs: cue.endMs, text: cue.text };
  }).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const pics = frames.map((f, i) => {
    requireMediaMs(f.atMs, `frames[${i}].atMs`);
    requireNonEmptyString(f.path, `frames[${i}].path`);
    requireNonEmptyString(f.sha256, `frames[${i}].sha256`);
    // 缺省时按时间推导证据 ID，兼容只传时间的调用方
    const evidenceId = f.evidenceId ?? `evidence-frame-${f.atMs}`;
    const assetId = f.assetId ?? `sha256-${f.sha256.slice(0, 16)}`;
    requireNonEmptyString(evidenceId, `frames[${i}].evidenceId`);
    requireNonEmptyString(assetId, `frames[${i}].assetId`);
    const rawSourceTimes = f.sourceTimes === undefined ? [f.atMs] : f.sourceTimes;
    if (!Array.isArray(rawSourceTimes) || !rawSourceTimes.length) {
      fail(`frames[${i}].sourceTimes`, 'sourceTimes 必须是非空毫秒数组');
    }
    const sourceTimes = [...new Set(rawSourceTimes)].sort((a, b) => a - b);
    for (const [j, atMs] of sourceTimes.entries()) requireMediaMs(atMs, `frames[${i}].sourceTimes[${j}]`);
    if (sourceTimes.length !== rawSourceTimes.length) {
      fail(`frames[${i}].sourceTimes`, 'sourceTimes 不得包含重复时间');
    }
    if (!sourceTimes.includes(f.atMs)) {
      fail(`frames[${i}].sourceTimes`, 'sourceTimes 必须包含代表帧 atMs');
    }
    return { evidenceId, assetId, atMs: f.atMs, sourceTimes, path: f.path, sha256: f.sha256 };
  }).sort((a, b) => a.atMs - b.atMs);
  const speech = normalizeTranscripts(transcripts);
  if (incrementalRanges !== null) validateRangesWithin(range, incrementalRanges, 'incrementalRanges');
  validateAudioSegments(audioSegments, 'audioSegments');
  if (audioSegments.length) {
    validateRangesWithin(range, audioSegments.map((segment) => segment.range), 'audioSegments.ranges');
  }
  return Object.freeze({
    segmentId,
    range,
    subtitles: subs,
    frames: pics,
    transcripts: speech,
    audioPath,
    ...(audioSegments.length ? { audioSegments: audioSegments.slice() } : {}),
    ...(incrementalRanges !== null ? { incrementalRanges: incrementalRanges.slice() } : {}),
    sourceFingerprint,
  });
}

/**
 * 语音转写证据。字段不可省：
 *   id        稳定 ID，必须含区间（同一段重试得同一个 ID，提交幂等才成立）
 *   startMs   / endMs   这段文本覆盖的播放区间——由音频实际样本推算，不是片段区间
 *   text      转写正文
 *   source    'asr' | 'manual'。手工粘贴的转写也要能进来，但必须自报来源
 */
function normalizeTranscripts(transcripts) {
  if (!Array.isArray(transcripts)) {
    if (transcripts === undefined || transcripts === null) return [];
    fail('transcripts', 'transcripts 必须是数组');
  }
  return transcripts.map((t, i) => {
    requireNonEmptyString(t?.text, `transcripts[${i}].text`);
    requireMediaMs(t.startMs, `transcripts[${i}].startMs`);
    requireMediaMs(t.endMs, `transcripts[${i}].endMs`);
    if (t.endMs < t.startMs) fail(`transcripts[${i}].endMs`, '转写结束时间不得早于开始时间');
    const source = t.source === 'manual' ? 'manual' : 'asr';
    const id = t.id ?? `asr-${t.startMs}-${t.endMs}`;
    requireNonEmptyString(id, `transcripts[${i}].id`);
    return { id, startMs: t.startMs, endMs: t.endMs, text: String(t.text), source };
  }).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

/** 所有证据 ID 的集合，用于校验模型返回的 evidenceRefs 是否合法。 */
function evidenceIds(bundle) {
  const ids = new Set();
  for (const cue of bundle.subtitles) ids.add(cue.id);
  for (const frame of bundle.frames) ids.add(frame.evidenceId);
  for (const t of bundle.transcripts ?? []) ids.add(t.id);
  return ids;
}

function validateEvidenceBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') fail('bundle', 'evidence bundle 缺失');
  requireNonEmptyString(bundle.segmentId, 'segmentId');
  requireRange(bundle.range);
  requireNonEmptyString(bundle.sourceFingerprint, 'sourceFingerprint');
  if (!Array.isArray(bundle.subtitles)) fail('subtitles', 'subtitles 必须是数组');
  if (!Array.isArray(bundle.frames)) fail('frames', 'frames 必须是数组');
  for (const [i, cue] of bundle.subtitles.entries()) {
    requireNonEmptyString(cue.id, `subtitles[${i}].id`);
    requireMediaMs(cue.startMs, `subtitles[${i}].startMs`);
    requireMediaMs(cue.endMs, `subtitles[${i}].endMs`);
    requireNonEmptyString(cue.text, `subtitles[${i}].text`);
  }
  for (const [i, frame] of bundle.frames.entries()) {
    requireNonEmptyString(frame.evidenceId ?? frame.id, `frames[${i}].evidenceId`);
    requireMediaMs(frame.atMs, `frames[${i}].atMs`);
    requireNonEmptyString(frame.path, `frames[${i}].path`);
    requireNonEmptyString(frame.sha256, `frames[${i}].sha256`);
    if (frame.assetId !== undefined) requireNonEmptyString(frame.assetId, `frames[${i}].assetId`);
    if (frame.sourceTimes !== undefined) {
      if (!Array.isArray(frame.sourceTimes) || !frame.sourceTimes.length) {
        fail(`frames[${i}].sourceTimes`, 'sourceTimes 必须是非空毫秒数组');
      }
      let previous = -1;
      let includesRepresentative = false;
      for (const [j, atMs] of frame.sourceTimes.entries()) {
        requireMediaMs(atMs, `frames[${i}].sourceTimes[${j}]`);
        if (atMs <= previous) fail(`frames[${i}].sourceTimes`, 'sourceTimes 必须严格递增且不重复');
        previous = atMs;
        if (atMs === frame.atMs) includesRepresentative = true;
      }
      if (!includesRepresentative) fail(`frames[${i}].sourceTimes`, 'sourceTimes 必须包含代表帧 atMs');
    }
  }
  // transcripts 是 2.0 后加的字段：旧账本没有它，读入时按"无转写"处理，
  // 不因为缺少字段就判证据损坏——那会把已采集的课堂内容判成不可用。
  if (bundle.transcripts !== undefined && bundle.transcripts !== null) {
    if (!Array.isArray(bundle.transcripts)) fail('transcripts', 'transcripts 必须是数组');
    for (const [i, t] of bundle.transcripts.entries()) {
      requireNonEmptyString(t.id, `transcripts[${i}].id`);
      requireMediaMs(t.startMs, `transcripts[${i}].startMs`);
      requireMediaMs(t.endMs, `transcripts[${i}].endMs`);
      requireNonEmptyString(t.text, `transcripts[${i}].text`);
    }
  }
  // 有 audioPath 就必须有对应转写或至少说明它还没转：音频本身是证据，
  // 但"有音频没文本"必须在界面与提示词里如实呈现，不能当作有正文来源。
  if (bundle.audioPath !== undefined && bundle.audioPath !== null) {
    requireNonEmptyString(bundle.audioPath, 'audioPath');
  }
  if (bundle.audioSegments !== undefined) {
    validateAudioSegments(bundle.audioSegments, 'audioSegments');
    if (bundle.audioSegments.length) {
      validateRangesWithin(bundle.range, bundle.audioSegments.map((segment) => segment.range), 'audioSegments.ranges');
    }
  }
  if (bundle.incrementalRanges !== undefined) {
    validateRangesWithin(bundle.range, bundle.incrementalRanges, 'incrementalRanges');
  }
  return bundle;
}

/* ------------------------------------------------------------------ */
/* Job                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 持久化任务。只允许可序列化数据与本地资源引用：
 * 禁止 DOM、Promise、播放器实例、函数。
 */
function createJob({ jobId, courseId, sessionId, segmentId, media, range, evidence, status = JOB_STATUS.CAPTURED, nowMs = 0, targetPath = null }) {
  requireNonEmptyString(jobId, 'jobId');
  requireNonEmptyString(courseId, 'courseId');
  requireNonEmptyString(sessionId, 'sessionId');
  requireNonEmptyString(segmentId, 'segmentId');
  validateMediaFingerprint(media);
  requireRange(range);
  if (!evidence || typeof evidence !== 'object') fail('evidence', 'evidence 缺失');
  if (!Object.values(JOB_STATUS).includes(status)) fail('status', 'status 非法');
  requireMediaMs(nowMs, 'nowMs');
  return Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    jobId,
    courseId,
    sessionId,
    segmentId,
    media,
    range,
    evidence,
    targetPath,
    status,
    attempts: 0,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    lastError: null,
    promptVersion: null,
    model: null,
  });
}

function validateJob(job) {
  if (!job || typeof job !== 'object') fail('job', 'job 缺失');
  if (job.schemaVersion !== SCHEMA_VERSION) fail('job.schemaVersion', `job.schemaVersion 必须是 ${SCHEMA_VERSION}`);
  requireNonEmptyString(job.jobId, 'jobId');
  requireNonEmptyString(job.courseId, 'courseId');
  requireNonEmptyString(job.sessionId, 'sessionId');
  requireNonEmptyString(job.segmentId, 'segmentId');
  validateMediaFingerprint(job.media);
  requireRange(job.range);
  if (job.coverageRanges !== undefined) {
    validateMediaRanges(job.coverageRanges, 'job.coverageRanges');
    validateRangesWithin(job.range, job.coverageRanges, 'job.coverageRanges');
  }
  if (!Object.values(JOB_STATUS).includes(job.status)) fail('job.status', `job.status 非法：${job.status}`);
  if (!Number.isInteger(job.attempts) || job.attempts < 0) fail('job.attempts', 'job.attempts 必须是非负整数');
  requireMediaMs(job.createdAtMs, 'createdAtMs');
  requireMediaMs(job.updatedAtMs, 'updatedAtMs');
  if (job.lastError !== null && typeof job.lastError !== 'object') fail('job.lastError', 'job.lastError 必须是对象或 null');

  // ---- 可选字段：旧账本没有它们，读入后由处理流程判定是否需要人工介入 ----
  if (job.targetPath !== undefined && job.targetPath !== null) {
    requireNonEmptyString(job.targetPath, 'targetPath');
  }
  // targetPath 必填由**状态**决定，不由入参决定：queued 之后没有路径的任务
  // 只可能写错文件或写空路径。captured/persisted 允许暂存，由流程在入队前补齐。
  if (TARGET_REQUIRED_STATUSES.includes(job.status)) {
    requireNonEmptyString(job.targetPath, 'targetPath');
  }
  if (job.noteBaseDigest !== undefined && job.noteBaseDigest !== null) {
    requireNonEmptyString(job.noteBaseDigest, 'noteBaseDigest');
  }
  // 提交前记下的"写完之后正文应有的摘要"。恢复时凭它认账：
  // 磁盘正文与之相等，就说明上次写入已成功，无需再写一遍。
  if (job.expectedNoteDigest !== undefined && job.expectedNoteDigest !== null) {
    requireNonEmptyString(job.expectedNoteDigest, 'expectedNoteDigest');
  }
  if (job.nextAttemptAtMs !== undefined && job.nextAttemptAtMs !== null) {
    requireMediaMs(job.nextAttemptAtMs, 'nextAttemptAtMs');
  }
  if (job.coverageRecordedAtMs !== undefined && job.coverageRecordedAtMs !== null) {
    requireMediaMs(job.coverageRecordedAtMs, 'coverageRecordedAtMs');
  }
  if (job.semanticTimelineRecordedAtMs !== undefined && job.semanticTimelineRecordedAtMs !== null) {
    requireMediaMs(job.semanticTimelineRecordedAtMs, 'semanticTimelineRecordedAtMs');
  }
  if (job.semanticTimelineRejectedCount !== undefined && job.semanticTimelineRejectedCount !== null
    && (!Number.isSafeInteger(job.semanticTimelineRejectedCount) || job.semanticTimelineRejectedCount < 0)) {
    fail('semanticTimelineRejectedCount', 'semanticTimelineRejectedCount 必须是非负安全整数');
  }
  if (job.contextSectionPath !== undefined) {
    if (!Array.isArray(job.contextSectionPath)
      || job.contextSectionPath.length > 8
      || job.contextSectionPath.some((part) => typeof part !== 'string' || !part.trim())) {
      fail('contextSectionPath', 'contextSectionPath 必须是最多 8 项的非空字符串数组');
    }
  }
  if (job.writingMetrics !== undefined && job.writingMetrics !== null) {
    const metrics = job.writingMetrics;
    if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) {
      fail('writingMetrics', 'writingMetrics 必须是对象');
    }
    requireMediaMs(metrics.measuredAtMs, 'writingMetrics.measuredAtMs');
    for (const key of ['durationMs', 'draftChars', 'subtitleChars', 'transcriptChars', 'evidenceChars']) {
      if (!Number.isSafeInteger(metrics[key]) || metrics[key] < 0) {
        fail(`writingMetrics.${key}`, `writingMetrics.${key} 必须是非负安全整数`);
      }
    }
    for (const key of ['charsPerMinute', 'evidenceRatio']) {
      if (metrics[key] !== null && (!Number.isFinite(metrics[key]) || metrics[key] < 0)) {
        fail(`writingMetrics.${key}`, `writingMetrics.${key} 必须是非负有限数字或 null`);
      }
    }
  }
  if (job.blockReason !== undefined && job.blockReason !== null) {
    const allowed = Object.values(BLOCK_REASON);
    if (!allowed.includes(job.blockReason)) fail('job.blockReason', `job.blockReason 必须是 ${allowed.join(' / ')}`);
  }
  // BLOCKED 必须能解释原因，否则用户只能看到"卡住了"却无从下手
  if (job.status === JOB_STATUS.BLOCKED && !job.blockReason) {
    fail('blockReason', 'blocked 状态必须带 blockReason');
  }
  return job;
}

/** 迁移校验：from → to 是否被允许。拒绝时返回原因，由调用方决定是否放弃。 */
function canTransition(from, to) {
  const allowed = JOB_TRANSITIONS[from];
  if (!allowed) return { ok: false, reason: `未知的起始状态：${from}` };
  if (!allowed.includes(to)) return { ok: false, reason: `不允许 ${from} → ${to}` };
  return { ok: true };
}

function assertTransition(from, to) {
  const result = canTransition(from, to);
  if (!result.ok) fail('status', result.reason);
  return to;
}

/* ------------------------------------------------------------------ */
/* NoteDraft（模型响应）                                                */
/* ------------------------------------------------------------------ */

/**
 * 待核实项的 id 保留前缀：带此前缀的条目表示"说明已经写在正文原位"，
 * 由渲染端跳过，避免同一件事在笔记里出现两遍。
 *
 * 当前唯一生产者是公式护栏（ai/formula-guard）：它把被改写的公式说明
 * 紧贴在正文末尾，比汇总到"待核实"区块更能对上"哪条公式被动过"。
 * 这条约定放在 contracts 而不是任一实现里，是因为两侧
 * （ai/formula-guard 写、note/markdown-assembler 读）都必须认同同一串字符。
 */
const INLINE_CLAIM_ID_PREFIX = 'uc-inline-';

/**
 * 单条待核实项。
 *
 * 为什么必须是对象而不是一句话：一句话只能给人看，程序无法据它决定
 * "这条要不要渲染、引用了哪条证据、缺的是哪一部分"。旧版只校验元素是数组，
 * 于是这个字段既进不了正文也没有渲染出口，写进去等于扔进没人看的地方。
 *
 * 字段取舍：
 *   - claim 必填：说不出"哪一处不确定"的条目没有核对价值。
 *   - evidenceRefs 必填数组，但**允许为空**：公式护栏判的是"整段证据里一次都没出现"，
 *     那是否定证据，没有任何一条证据 ID 能佐证它；编一个出来会让人误以为可回溯。
 *     空数组是"明确声明无可引用证据"，与省略字段不同，所以字段本身仍要求存在。
 *   - reason / impact / verificationHint 可选：只要给出就必须是非空字符串，
 *     给出空串等于假装交代了原因。
 *   - 未知字段忽略：与 validateNoteDraft 对 draft 其余字段的处理一致（不拒绝、不复制），
 *     避免为将来加字段而制造一次全量不兼容。
 */
function validateUncertainClaim(item, field = 'uncertainClaims[0]', { allowedEvidenceIds = null } = {}) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    fail(field, `${field} 必须是对象（旧版纯字符串写法已不再接受）`);
  }
  requireNonEmptyString(item.claim, `${field}.claim`);
  if (!Array.isArray(item.evidenceRefs)) {
    fail(`${field}.evidenceRefs`, `${field}.evidenceRefs 必须是数组；没有可引用证据时写空数组`);
  }
  if (allowedEvidenceIds) {
    for (const ref of item.evidenceRefs) {
      if (!allowedEvidenceIds.has(ref)) fail(`${field}.evidenceRefs`, `引用了不存在的证据：${ref}`);
    }
  }
  for (const key of ['id', 'reason', 'impact', 'verificationHint']) {
    if (item[key] !== undefined && item[key] !== null) requireNonEmptyString(item[key], `${field}.${key}`);
  }
  return item;
}

/**
 * 模型返回的结构化草稿。正文仍然是自然 Markdown，
 * 但章节归属、证据引用与上下文增量必须结构化，否则无法本地校验。
 */
function validateNoteDraft(draft, { allowedEvidenceIds = null } = {}) {
  if (!draft || typeof draft !== 'object') fail('draft', 'draft 缺失');
  const section = draft.section;
  if (!section || typeof section !== 'object') fail('section', 'section 缺失');
  const actions = Object.values(SECTION_ACTION);
  if (!actions.includes(section.action)) fail('section.action', `section.action 必须是 ${actions.join(' / ')}`);
  requireNonEmptyString(section.sectionId, 'section.sectionId');
  if (section.action === SECTION_ACTION.START) requireNonEmptyString(section.title, 'section.title');
  requireNonEmptyString(draft.markdown, 'markdown');
  if (!Array.isArray(draft.evidenceRefs) || draft.evidenceRefs.length === 0) {
    fail('evidenceRefs', 'evidenceRefs 必须是非空数组——无证据的正文不允许落笔');
  }
  if (allowedEvidenceIds) {
    for (const ref of draft.evidenceRefs) {
      if (!allowedEvidenceIds.has(ref)) fail('evidenceRefs', `引用了不存在的证据：${ref}`);
    }
  }
  if (draft.visualRequests !== undefined) {
    if (!Array.isArray(draft.visualRequests)) fail('visualRequests', 'visualRequests 必须是数组');
    if (draft.visualRequests.length > 3) {
      fail('visualRequests', '每段最多只能请求三张图；同一对象的重复需求请合并');
    }
    draft.visualRequests.forEach((request, i) => {
      const field = 'visualRequests[' + i + ']';
      if (!request || typeof request !== 'object' || Array.isArray(request)) {
        fail(field, field + ' 必须是对象');
      }
      if (request.kind !== undefined && request.kind !== null
        && !Object.values(VISUAL_SOURCE).includes(request.kind)) {
        fail(field + '.kind', field + '.kind 必须是 video_crop 或 external');
      }
      for (const key of ['relatedTopic', 'purpose', 'alt']) {
        if (request[key] !== undefined && request[key] !== null) {
          requireNonEmptyString(request[key], field + '.' + key);
        }
      }
      if (request.problemId !== undefined && request.problemId !== null) {
        requireNonEmptyString(request.problemId, field + '.problemId');
        if (String(request.problemId).length > 64) {
          fail(field + '.problemId', field + '.problemId 最长 64 字符');
        }
      }
      if (request.sourceInterval !== undefined && request.sourceInterval !== null) {
        const interval = request.sourceInterval;
        if (!interval || typeof interval !== 'object' || Array.isArray(interval)) {
          fail(field + '.sourceInterval', field + '.sourceInterval 必须是 {startMs,endMs} 对象');
        }
        if (!Number.isInteger(interval.startMs) || interval.startMs < 0) {
          fail(field + '.sourceInterval.startMs', 'startMs 必须是非负整数毫秒');
        }
        if (!Number.isInteger(interval.endMs) || interval.endMs < interval.startMs) {
          fail(field + '.sourceInterval.endMs', 'endMs 必须是不早于 startMs 的整数毫秒');
        }
      }
      if (request.sourceEvidenceRefs !== undefined) {
        if (!Array.isArray(request.sourceEvidenceRefs)) {
          fail(field + '.sourceEvidenceRefs', field + '.sourceEvidenceRefs 必须是数组');
        }
        if (allowedEvidenceIds) {
          for (const ref of request.sourceEvidenceRefs) {
            if (!allowedEvidenceIds.has(ref)) {
              fail(field + '.sourceEvidenceRefs', '引用了不存在的证据：' + ref);
            }
          }
        }
      }
    });
  }
  if (draft.uncertainClaims !== undefined) {
    if (!Array.isArray(draft.uncertainClaims)) {
      fail('uncertainClaims', 'uncertainClaims 必须是数组');
    }
    draft.uncertainClaims.forEach((item, i) => {
      validateUncertainClaim(item, `uncertainClaims[${i}]`, { allowedEvidenceIds });
    });
  }
  if (draft.contextDelta !== undefined) {
    const d = draft.contextDelta;
    if (!d || typeof d !== 'object') fail('contextDelta', 'contextDelta 必须是对象');
    for (const key of ['concepts', 'formulas', 'examples']) {
      if (d[key] !== undefined && !Array.isArray(d[key])) fail(`contextDelta.${key}`, `contextDelta.${key} 必须是数组`);
    }
  }
  return draft;
}

/* ------------------------------------------------------------------ */
/* 视觉资产（Q2 视频裁切 / Q3 外部图片）                                */
/* ------------------------------------------------------------------ */

/**
 * 学习价值类别。用于候选排序与 UI 展示，**不参与安全判定**：
 * 判"这张图能不能写进笔记"的是完整性与来源校验，不是类别。
 */
const VISUAL_KIND = Object.freeze({
  QUESTION: 'question',
  CIRCUIT: 'circuit',
  EQUATION: 'equation',
  DIAGRAM: 'diagram',
  CHART: 'chart',
  TABLE: 'table',
  TEXT: 'text',
  OTHER: 'other',
});

/**
 * 视觉素材来源。两者的必备证据不同，不能合并成一个 kind：
 *   - video_crop：必须能追到原始帧、时间点、归一化区域与裁剪算法版本；
 *   - external：必须能追到原始页面、图片地址与许可信息。
 * 合并会导致"没有来源的图片"也能通过校验。
 */
const VISUAL_SOURCE = Object.freeze({
  VIDEO_CROP: 'video_crop',
  EXTERNAL: 'external',
});

/** 归一化坐标的容差。0.9999 + 0.0001 这类浮点边界不应被判非法。 */
const REGION_EPSILON = 1e-6;

/**
 * 归一化视觉区域。
 *
 * 坐标相对**原始视频帧**（frameWidth × frameHeight），不是缩放后的显示尺寸——
 * 否则播放器窗口一变，同一区域的物理内容就变了，历史证据全部错位。
 *
 * @param {object} input
 * @param {string} input.frameEvidenceId 原始证据事件 ID（不是资产哈希）
 * @param {number} input.atMs 该帧的媒体时间
 * @param {number} input.x 左边界 0..1
 * @param {number} input.y 上边界 0..1
 * @param {number} input.w 宽 0..1
 * @param {number} input.h 高 0..1
 * @param {number} [input.frameWidth] 原始帧像素宽，仅用于记录与换算
 * @param {number} [input.frameHeight]
 */
function createVisualRegion({ frameEvidenceId, atMs, x, y, w, h, frameWidth = null, frameHeight = null }) {
  requireNonEmptyString(frameEvidenceId, 'frameEvidenceId');
  requireMediaMs(atMs, 'atMs');
  for (const [key, value] of Object.entries({ x, y, w, h })) {
    if (!Number.isFinite(value)) fail(key, `region.${key} 必须是有限数`);
  }
  if (w <= 0 || h <= 0) fail('region', 'region 宽高必须为正数');
  if (x < -REGION_EPSILON || y < -REGION_EPSILON) fail('region', 'region 起点不得为负');
  if (x + w > 1 + REGION_EPSILON || y + h > 1 + REGION_EPSILON) {
    fail('region', 'region 超出画面：x+w 与 y+h 不得超过 1');
  }
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  return Object.freeze({
    frameEvidenceId,
    atMs,
    x: clamp01(x),
    y: clamp01(y),
    w: clamp01(w),
    h: clamp01(h),
    frameWidth: Number.isFinite(frameWidth) && frameWidth > 0 ? Math.round(frameWidth) : null,
    frameHeight: Number.isFinite(frameHeight) && frameHeight > 0 ? Math.round(frameHeight) : null,
  });
}

function validateVisualRegion(region) {
  if (!region || typeof region !== 'object') fail('region', 'region 缺失');
  requireNonEmptyString(region.frameEvidenceId, 'region.frameEvidenceId');
  requireMediaMs(region.atMs, 'region.atMs');
  for (const key of ['x', 'y', 'w', 'h']) {
    if (!Number.isFinite(region[key])) fail(`region.${key}`, `region.${key} 必须是有限数`);
    if (region[key] < -REGION_EPSILON || region[key] > 1 + REGION_EPSILON) {
      fail(`region.${key}`, `region.${key} 必须在 0..1`);
    }
  }
  if (region.w <= 0 || region.h <= 0) fail('region', 'region 宽高必须为正数');
  if (region.x + region.w > 1 + REGION_EPSILON || region.y + region.h > 1 + REGION_EPSILON) {
    fail('region', 'region 超出画面');
  }
  return region;
}

/** 归一化区域 → 原始帧像素矩形。裁剪执行层只认这个结果，自己不做取整。 */
function regionToPixels(region, frameWidth, frameHeight) {
  validateVisualRegion(region);
  const width = Math.round(Number(frameWidth));
  const height = Math.round(Number(frameHeight));
  if (!Number.isInteger(width) || width <= 0) fail('frameWidth', 'frameWidth 必须是正整数');
  if (!Number.isInteger(height) || height <= 0) fail('frameHeight', 'frameHeight 必须是正整数');
  const x = Math.min(width - 1, Math.max(0, Math.floor(region.x * width)));
  const y = Math.min(height - 1, Math.max(0, Math.floor(region.y * height)));
  const right = Math.min(width, Math.max(x + 1, Math.round((region.x + region.w) * width)));
  const bottom = Math.min(height, Math.max(y + 1, Math.round((region.y + region.h) * height)));
  return Object.freeze({ x, y, width: right - x, height: bottom - y });
}

/** 两个归一化区域的交并比。用于候选去重（NMS）与"是否误含相邻题目"判断。 */
function regionIoU(a, b) {
  const ax2 = a.x + a.w;
  const ay2 = a.y + a.h;
  const bx2 = b.x + b.w;
  const by2 = b.y + b.h;
  const iw = Math.min(ax2, bx2) - Math.max(a.x, b.x);
  const ih = Math.min(ay2, by2) - Math.max(a.y, b.y);
  if (iw <= 0 || ih <= 0) return 0;
  const inter = iw * ih;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * 裁剪候选。id 必须**由内容确定**（frameEvidenceId + 量化后的区域），
 * 这样同一帧重复规划得到同一批 id，任务重试才能幂等。
 *
 * 刻意不把 score 放进 id：评分算法换版本会导致 id 漂移，
 * 那样"同一区域"会被重复保存成两张图。
 */
function createCropCandidate({ id, kind, region, score = 0, reasons = [] }) {
  requireNonEmptyString(id, 'candidate.id');
  const allowed = Object.values(VISUAL_KIND);
  if (!allowed.includes(kind)) fail('candidate.kind', `candidate.kind 必须是 ${allowed.join(' / ')}`);
  validateVisualRegion(region);
  if (!Number.isFinite(score)) fail('candidate.score', 'candidate.score 必须是有限数');
  if (!Array.isArray(reasons)) fail('candidate.reasons', 'candidate.reasons 必须是数组');
  return Object.freeze({ schemaVersion: SCHEMA_VERSION, id, kind, region, score, reasons: [...reasons] });
}

/** 候选 id：帧身份 + 量化到 0.1% 的区域。评分变化不影响 id。 */
function cropCandidateId(frameEvidenceId, region) {
  requireNonEmptyString(frameEvidenceId, 'frameEvidenceId');
  const q = (v) => String(Math.round(v * 1000)).padStart(4, '0');
  return `crop:${frameEvidenceId}:${q(region.x)}-${q(region.y)}-${q(region.w)}-${q(region.h)}`;
}

/**
 * 已落盘的视觉资产。
 *
 * 身份三分（与截图一致，不可合并）：
 *   assetId     内容 SHA256，同一张图复用同一文件
 *   evidenceId  证据事件（video_crop 才有），同一画面不同时刻是两次证据
 *   visualId    裁剪决策身份（候选项），同一证据可有多个不同裁剪
 */
function createVisualAsset({
  visualId, source, assetId, evidenceId = null, path, sha256, bytes = 0,
  kind = VISUAL_KIND.OTHER, region = null, atMs = null,
  provenance = null, license = null, alt = '',
}) {
  requireNonEmptyString(visualId, 'visualAsset.visualId');
  const sources = Object.values(VISUAL_SOURCE);
  if (!sources.includes(source)) fail('visualAsset.source', `visualAsset.source 必须是 ${sources.join(' / ')}`);
  requireNonEmptyString(assetId, 'visualAsset.assetId');
  requireNonEmptyString(path, 'visualAsset.path');
  requireNonEmptyString(sha256, 'visualAsset.sha256');
  if (ownerKindInvalid(kind)) fail('visualAsset.kind', `visualAsset.kind 非法：${kind}`);
  if (source === VISUAL_SOURCE.VIDEO_CROP) {
    if (!region) fail('visualAsset.region', 'video_crop 资产必须带 region');
    validateVisualRegion(region);
    if (!Number.isInteger(atMs) || atMs < 0) fail('visualAsset.atMs', 'video_crop 资产必须带 atMs');
    if (!provenance || typeof provenance !== 'object') {
      fail('visualAsset.provenance', 'video_crop 资产必须带裁剪来源（算法与版本）');
    }
    requireNonEmptyString(provenance.algorithm, 'visualAsset.provenance.algorithm');
  }
  if (source === VISUAL_SOURCE.EXTERNAL) {
    // 外部图片没有来源就没有可追溯性，一律拒绝入库
    if (!provenance || typeof provenance !== 'object') {
      fail('visualAsset.provenance', '外部图片必须带来源（页面地址与取得方式）');
    }
    requireNonEmptyString(provenance.pageUrl, 'visualAsset.provenance.pageUrl');
    if (!license || typeof license !== 'object') {
      fail('visualAsset.license', '外部图片必须带许可信息');
    }
    requireNonEmptyString(license.status, 'visualAsset.license.status');
  }
  return Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    visualId, source, assetId, evidenceId, path, sha256,
    bytes: Number.isFinite(bytes) ? bytes : 0,
    kind, region, atMs,
    provenance: provenance ? Object.freeze({ ...provenance }) : null,
    license: license ? Object.freeze({ ...license }) : null,
    alt: String(alt || ''),
  });
}

/** 单独的判定函数，避免 createVisualAsset 里的 fail 顺序影响可读性。 */
function ownerKindInvalid(kind) {
  return !Object.values(VISUAL_KIND).includes(kind);
}

module.exports = {
  SCHEMA_VERSION,
  PLAYER_VIEW_TYPE,
  JOB_STATUS,
  BLOCK_REASON,
  JOB_TRANSITIONS,
  JOB_TERMINAL,
  TARGET_REQUIRED_STATUSES,
  ERROR_KIND,
  SECTION_ACTION,
  WATCH_STATUS,
  NOTE_STATUS,
  LEARNING_STATUS,
  PROVIDER,
  VISUAL_KIND,
  VISUAL_SOURCE,
  REGION_EPSILON,
  ContractError,
  requireNonEmptyString,
  requireMediaMs,
  requireRange,
  createMediaFingerprint,
  validateMediaFingerprint,
  createCourse,
  validateCourse,
  createSession,
  validateSession,
  segmentIdFor,
  createSegment,
  validateSegment,
  createEvidenceBundle,
  normalizeTranscripts,
  evidenceIds,
  validateEvidenceBundle,
  createJob,
  validateJob,
  canTransition,
  assertTransition,
  validateNoteDraft,
  validateUncertainClaim,
  INLINE_CLAIM_ID_PREFIX,
  createVisualRegion,
  validateVisualRegion,
  regionToPixels,
  regionIoU,
  createCropCandidate,
  cropCandidateId,
  createVisualAsset,
};
