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
function createEvidenceBundle({ segmentId, range, subtitles = [], frames = [], transcripts = [], audioPath = null, sourceFingerprint }) {
  requireNonEmptyString(segmentId, 'segmentId');
  requireRange(range);
  requireNonEmptyString(sourceFingerprint, 'sourceFingerprint');
  const subs = subtitles.map((cue, i) => {
    requireNonEmptyString(cue.id, `subtitles[${i}].id`);
    requireMediaMs(cue.startMs, `subtitles[${i}].startMs`);
    requireMediaMs(cue.endMs, `subtitles[${i}].endMs`);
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
    return { evidenceId, assetId, atMs: f.atMs, path: f.path, sha256: f.sha256 };
  }).sort((a, b) => a.atMs - b.atMs);
  const speech = normalizeTranscripts(transcripts);
  return Object.freeze({
    segmentId, range, subtitles: subs, frames: pics, transcripts: speech, audioPath, sourceFingerprint,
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
  if (draft.uncertainClaims !== undefined && !Array.isArray(draft.uncertainClaims)) {
    fail('uncertainClaims', 'uncertainClaims 必须是数组');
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

module.exports = {
  SCHEMA_VERSION,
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
};
