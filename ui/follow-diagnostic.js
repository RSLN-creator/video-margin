'use strict';

/**
 * Follow runtime classification and diagnostic projection.
 *
 * Role: turn host/session state into one explainable phase without touching
 * Obsidian, the filesystem, or the job ledger.
 * Invariant: "following" requires at least one persisted segment. Merely
 * enabling FollowSession is not success.
 * Failure: unknown or incomplete input degrades to an explicit diagnostic
 * value instead of guessing success.
 */

const SAMPLE_STALL_MS = 5000;
const FIRST_CAPTURE_GRACE_MS = 10000;

function finite(value) {
  return Number.isFinite(value) ? value : null;
}

/**
 * Classify the user-visible follow state.
 * Input uses only plain values so the same result can feed the toolbar, a
 * command, and an external CDP probe.
 */
function classifyFollowSession(session, { now = Date.now(), intervalSeconds = 45 } = {}) {
  if (!session) {
    return { phase: 'idle', label: '未开启', reason: '当前没有媒体跟随会话' };
  }
  if (session.phase === 'error') {
    return {
      phase: 'degraded',
      label: String(session.label || '跟随异常'),
      reason: '跟随链路已经报告错误',
    };
  }
  if (!session.enabled) {
    return {
      phase: 'idle',
      label: String(session.label || '未开启'),
      reason: '跟随没有开启',
    };
  }

  const startedAt = finite(session.startedAt) ?? now;
  const lastSampleAttemptAt = finite(session.lastSampleAttemptAt);
  if (lastSampleAttemptAt !== null && now - lastSampleAttemptAt > SAMPLE_STALL_MS) {
    return {
      phase: 'sample-stalled',
      label: '采样已停',
      reason: `超过 ${SAMPLE_STALL_MS}ms 没有完成采样`,
    };
  }

  const lastPersistAt = finite(session.lastPersistAt);
  if (!lastPersistAt) {
    if (session.lastPlaying === false && finite(session.lastReportAt)) {
      return { phase: 'paused', label: '播放已暂停', reason: '视频当前未播放' };
    }
    const intervalMs = Math.max(5, Number(intervalSeconds) || 45) * 1000;
    const graceMs = Math.max(15000, intervalMs * 2 + FIRST_CAPTURE_GRACE_MS);
    if (now - startedAt > graceMs) {
      return {
        phase: 'first-capture-timeout',
        label: '已启动但未落段',
        reason: `启动后 ${graceMs}ms 内没有持久化片段`,
      };
    }
    return {
      phase: 'waiting-first-capture',
      label: '已启动，等待首段',
      reason: '尚无持久化片段，不能判定跟随成功',
    };
  }

  if (session.lastPlaying === false) {
    return { phase: 'paused', label: '播放已暂停', reason: '视频当前未播放' };
  }
  return {
    phase: 'following',
    label: '跟随中',
    reason: '已有至少一个片段持久化，采样仍在运行',
  };
}

/**
 * Build the machine-readable diagnostic returned by the plugin command.
 * The shape is intentionally stable enough for tools/real-follow-driver.cjs;
 * it contains identifiers and counters, never credentials or evidence text.
 */
function buildFollowDiagnostic({
  vault = '',
  pluginVersion = null,
  pluginEnabled = false,
  pipelineReady = false,
  hasApiKey = false,
  activeLeafId = null,
  mediaViewCount = 0,
  view = null,
  meta = null,
  sourceKey = null,
  noteKey = null,
  session = null,
  counts = null,
  recentJobs = [],
  rollupState = null,
  now = Date.now(),
  intervalSeconds = 45,
} = {}) {
  const presentation = classifyFollowSession(session, { now, intervalSeconds });
  return {
    at: new Date(now).toISOString(),
    vault,
    plugin: {
      version: pluginVersion,
      enabled: Boolean(pluginEnabled),
      pipelineReady: Boolean(pipelineReady),
      hasApiKey: Boolean(hasApiKey),
    },
    workspace: {
      activeLeafId,
      mediaViewCount,
      viewType: view?.type || null,
      viewConnected: Boolean(view?.connected),
      webviewConnected: Boolean(view?.webviewConnected),
      videoConnected: Boolean(view?.videoConnected),
      url: view?.url || '',
    },
    media: {
      title: meta?.title || '',
      key: sourceKey || null,
      noteKey: noteKey || null,
      durationSec: finite(Number(meta?.duration)),
      partUnstable: Boolean(meta?.partUnstable),
    },
    follow: {
      phase: presentation.phase,
      label: presentation.label,
      reason: presentation.reason,
      enabled: Boolean(session?.enabled),
      sessionId: session?.sessionId || session?.followSessionId || null,
      bindingKey: session?.bindingKey || null,
      targetPath: session?.targetPath || null,
      startedAt: finite(session?.startedAt),
      lastSampleAttemptAt: finite(session?.lastSampleAttemptAt),
      lastReportAt: finite(session?.lastReportAt),
      lastPersistAt: finite(session?.lastPersistAt),
      lastWriteAt: finite(session?.lastWriteAt),
      positionSec: finite(session?.lastPosition),
      durationSec: finite(session?.duration),
      playing: session?.lastPlaying ?? null,
      pendingSegments: finite(session?.pendingSegments),
      pendingInMemory: finite(session?.pendingInMemory),
      subtitleStatus: session?.subtitleStatus || null,
      stallReason: session?.stallReason || null,
    },
    pipeline: {
      counts: counts || null,
      recentJobs: Array.isArray(recentJobs) ? recentJobs : [],
      notePlanMode: recentJobs?.[0]?.notePlanMode || null,
      rollup: rollupState,
    },
  };
}

module.exports = {
  SAMPLE_STALL_MS,
  FIRST_CAPTURE_GRACE_MS,
  classifyFollowSession,
  buildFollowDiagnostic,
};
