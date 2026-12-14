'use strict';

const { localDateString } = require('../domain/completion-policy');

function getRecentMarkdownFiles(vault, limit = 8) {
  return [...vault.getMarkdownFiles()]
    .sort((a, b) => b.stat.mtime - a.stat.mtime)
    .slice(0, Math.max(0, limit));
}

/*
 * The six quick actions on Home.
 *
 * `ids` contains **candidate command IDs**, not a single command name. Reason (observed on Obsidian 1.15.1):
 * Core command IDs can change between versions; hard-coding one can leave the button disabled on another version.
 * For example, the "Create database" action used `bases:create-new-base`, while 1.15.1 actually uses
 * `bases:new-file`; the button remained unavailable and simply appeared unresponsive.
 *
 * Resolution rule: select the first candidate command that actually exists in the host. The action is unavailable only if none exist.
 * In that case, `reason` must identify the required core plugin instead of merely saying that the command is not registered.
 */
const HOME_ACTIONS = Object.freeze([
  {
    ids: ['video-margin:open-player'],
    icon: 'play-square', title: '打开媒体', description: '播放视频',
    hint: '打开本地视频，或在 Obsidian 网页浏览器中打开视频。',
    primary: true,
  },
  {
    ids: ['file-explorer:new-file', 'file-explorer:new-file-in-current-tab'],
    icon: 'file-plus', title: '新建笔记', description: 'Ctrl+N',
    hint: '使用 Obsidian 原生命令新建 Markdown 笔记。',
  },
  {
    ids: ['bases:new-file', 'bases:create-new-base'],
    icon: 'database', title: '新建数据库', description: '新建 Bases',
    hint: '使用 Obsidian Bases 创建数据库。',
  },
  {
    ids: ['canvas:new-file'],
    icon: 'layout-dashboard', title: '新建白板', description: '画布',
    hint: '使用 Obsidian Canvas 创建白板。',
  },
  {
    ids: ['app:open-file'],
    icon: 'folder-open', title: '打开文件', description: '浏览文件',
    hint: '打开 Obsidian 文件选择器。',
  },
  {
    ids: ['webviewer:open'],
    icon: 'globe', title: '网页浏览器', description: '打开网页',
    hint: '在 Obsidian 网页浏览器中打开网页。',
  },
]);

/**
 * Resolve whether the action is available.
 *
 * The returned `id` is **the command that actually matched**. The host may expose only one of the candidates,
 * so the click handler must execute the existing command; otherwise the button looks enabled but does nothing.
 */
function getQuickActionStates(findCommand) {
  return HOME_ACTIONS.map((action) => {
    const candidates = Array.isArray(action.ids) ? action.ids : [action.id];
    const resolved = typeof findCommand === 'function'
      ? candidates.find((id) => {
        try { return Boolean(findCommand(id)); } catch (_) { return false; }
      })
      : undefined;
    const available = Boolean(resolved);
    return {
      id: resolved || candidates[0],
      candidates,
      icon: action.icon,
      title: action.title,
      description: action.description,
      hint: action.hint || action.description,
      primary: action.primary === true,
      available,
      unavailableReason: available ? '' : unavailableReasonFor(candidates[0]),
    };
  });
}

function unavailableReasonFor(id) {
  const first = String(id || '');
  if (first.startsWith('bases:')) return '需要 Obsidian 自带「数据库 / Bases」；请在核心插件里启用它。';
  if (first.startsWith('webviewer:')) return '需要启用 Obsidian 核心插件「网页浏览器」。';
  if (first.startsWith('canvas:')) return '需要 Obsidian 自带「白板 / Canvas」；请在核心插件里启用它。';
  if (first.startsWith('video-margin:')) return 'Video Margin 播放器命令尚未注册，请重载插件。';
  return '当前 Obsidian 未注册此命令；可从命令面板检查对应核心功能。';
}

function getRecentCourseFiles(vault, metadataCache, noteBindings = {}, limit = 8) {
  const boundPaths = new Set(Object.values(noteBindings || {}).filter((value) => typeof value === 'string'));
  return [...vault.getMarkdownFiles()]
    .filter((file) => {
      if (!file || file.extension !== 'md') return false;
      if (boundPaths.has(file.path)) return true;
      const frontmatter = metadataCache?.getFileCache?.(file)?.frontmatter || {};
      return Boolean(frontmatter.video || frontmatter.media || frontmatter.src || frontmatter.courseId);
    })
    .sort((a, b) => b.stat.mtime - a.stat.mtime)
    .slice(0, Math.max(0, limit));
}


/**
 * Return course notes that are already due. Read only `review_due`, which the plugin writes,
 * and do not present the advisory `review_plan` as an implemented automatic spaced-repetition scheduler.
 */
function getDueReviewFiles(vault, metadataCache, now = Date.now(), limit = 5) {
  const today = localDateString(now);
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Infinity;
  const files = vault?.getMarkdownFiles?.() || [];

  return [...files]
    .map((file) => {
      let frontmatter = {};
      try {
        frontmatter = metadataCache?.getFileCache?.(file)?.frontmatter || {};
      } catch (_) {
        return null;
      }
      const raw = frontmatter.review_due;
      if (!raw) return null;

      const due = raw instanceof Date
        ? (Number.isFinite(raw.getTime()) ? localDateString(raw.getTime()) : '')
        : String(raw).trim().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return null;

      const [year, month, day] = due.split('-').map(Number);
      const calendarDate = new Date(Date.UTC(year, month - 1, day));
      if (calendarDate.getUTCFullYear() !== year
        || calendarDate.getUTCMonth() !== month - 1
        || calendarDate.getUTCDate() !== day) return null;

      return {
        file,
        due,
        plan: String(frontmatter.review_plan || '').trim(),
      };
    })
    .filter((item) => item && item.due <= today)
    .sort((a, b) => a.due.localeCompare(b.due) || b.file.stat.mtime - a.file.stat.mtime)
    .slice(0, max);
}

function chooseHomeLeaf(workspace, viewType) {
  const existing = workspace.getLeavesOfType(viewType);
  return existing[0] || workspace.getLeftLeaf(false) || workspace.getRightLeaf(false) || workspace.getLeaf('tab');
}

function homeStatusViewModel({ activeFollowCount = 0, pipelineLink = null, pipelineSnapshot = null } = {}) {
  const followText = activeFollowCount > 0
    ? `正在跟随 ${activeFollowCount} 路媒体`
    : '当前没有正在跟随的媒体';
  if (pipelineLink?.kind !== 'ready') {
    const detail = String(pipelineLink?.detail || '').trim();
    return {
      followText,
      queueText: detail ? `Pipeline 未就绪：${detail}` : 'Pipeline 未就绪；当前不能确认任务队列状态',
      warning: true,
    };
  }
  const pipeline = pipelineSnapshot?.pipeline;
  if (!pipeline) {
    return { followText, queueText: '正在读取任务队列状态…', warning: false };
  }
  const parts = [];
  if (pipeline.generating > 0 || pipeline.running > 0) parts.push('生成中');
  if (pipeline.pending > 0) parts.push(`待处理 ${pipeline.pending}`);
  if (pipeline.blocked > 0) parts.push(`阻塞 ${pipeline.blocked}`);
  if (pipeline.failed > 0) parts.push(`失败 ${pipeline.failed}`);
  if (pipeline.committed > 0) parts.push(`已提交 ${pipeline.committed}`);
  return {
    followText,
    queueText: parts.length ? parts.join(' · ') : '队列为空',
    warning: Number(pipeline.blocked || 0) > 0 || Number(pipeline.failed || 0) > 0,
  };
}

function latestWriteViewModel({ pipelineLink = null, pipelineSnapshot = null } = {}, now = Date.now()) {
  if (pipelineLink?.kind !== 'ready') {
    return { kind: 'unavailable', text: 'Pipeline 未就绪，暂时无法确认最近写入' };
  }
  const pipeline = pipelineSnapshot?.pipeline;
  if (!pipeline) return { kind: 'loading', text: '正在读取最近写入状态…' };
  const latest = pipeline.latestCommitted;
  const targetPath = String(latest?.targetPath || '').trim();
  if (!targetPath) return { kind: 'empty', text: '暂无已提交写入记录' };
  const noteName = targetPath.split(/[\\/]/).filter(Boolean).pop() || targetPath;
  const updatedAtMs = Number.isInteger(latest.updatedAtMs) && latest.updatedAtMs >= 0
    ? latest.updatedAtMs
    : null;
  return {
    kind: 'ready',
    targetPath,
    noteName,
    updatedAtMs,
    relativeText: updatedAtMs === null ? '' : relativeTime(updatedAtMs, now),
  };
}

function formatPlaybackPosition(positionMs) {
  const totalSeconds = Math.floor(Math.max(0, Number(positionMs) || 0) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

function playbackResumeViewModel({ checkpoint = null, fileAvailable = false, error = null } = {}) {
  if (!checkpoint) {
    if (error) return { kind: 'unavailable', text: `最近播放记录暂不可用：${String(error.message || error)}` };
    return {
      kind: 'empty',
      text: '播放库内本地视频后，可在这里继续上次进度；Bilibili / Web Viewer 的播放进度暂不支持恢复。',
    };
  }
  const targetPath = String(checkpoint.path || '').trim();
  const noteName = targetPath.split(/[\\/]/).filter(Boolean).pop() || targetPath;
  if (!fileAvailable) {
    return { kind: 'missing', text: `上次播放的本地视频当前不可用：${noteName}`, noteName };
  }
  return {
    kind: 'ready',
    targetPath,
    noteName,
    positionText: formatPlaybackPosition(checkpoint.positionMs),
    updatedText: Number.isSafeInteger(checkpoint.updatedAtMs)
      ? relativeTime(checkpoint.updatedAtMs)
      : '',
  };
}

function engineSnapshot(engine) {
  try {
    const status = typeof engine?.getStatus === 'function' ? engine.getStatus() : null;
    return { status, state: engine?.state || {} };
  } catch (_) {
    return null;
  }
}

/** Status projection for the single active course-flow engine (never the retired pipeline). */
function courseFlowStatusViewModel({ activeFollowCount = 0, engines = [] } = {}) {
  const followText = activeFollowCount > 0
    ? `正在跟随 ${activeFollowCount} 路媒体`
    : '当前没有正在跟随的媒体';
  const snapshots = [...(engines || [])].map(engineSnapshot).filter((item) => item?.status);
  if (!snapshots.length) {
    return { followText, queueText: '暂无课程整理会话；从视频开始跟随后在这里查看状态。', warning: false };
  }
  const counts = new Map();
  let warning = false;
  for (const { status } of snapshots) {
    const phase = String(status.phase || 'idle');
    if (status.budgetDegraded || phase === 'error') warning = true;
    if (['following', 'preparing', 'finalizing', 'stopped', 'pending_confirm', 'pending_update', 'finalized'].includes(phase)) {
      counts.set(phase, (counts.get(phase) || 0) + 1);
    }
  }
  const labels = [
    ['following', '跟随中'], ['preparing', '准备中'], ['finalizing', '整理中'], ['stopped', '已停止待整理'],
    ['pending_confirm', '待确认'], ['pending_update', '待更新'], ['finalized', '已成稿'],
  ];
  const parts = labels.filter(([phase]) => counts.get(phase)).map(([phase, label]) => `${label} ${counts.get(phase)}`);
  const errors = snapshots.filter(({ status }) => status.phase === 'error').length;
  if (errors && !counts.has('error')) parts.push(`整理未完成 ${errors}`);
  return {
    followText,
    queueText: parts.length ? parts.join(' · ') : '当前没有正在进行的整理任务',
    warning,
  };
}

/** Most recently updated course-flow note, used by Home's "最近整理" entry. */
function latestCourseFlowWriteViewModel({ engines = [] } = {}, now = Date.now()) {
  const candidates = [...(engines || [])].map(engineSnapshot).filter((item) => item?.state).map(({ state }) => ({
    targetPath: String(state.notePath || '').trim(),
    updatedAtMs: Number(state.updatedAtMs),
  })).filter((item) => item.targetPath && Number.isFinite(item.updatedAtMs) && item.updatedAtMs >= 0)
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  if (!candidates.length) return { kind: 'empty', text: '暂无最近整理记录' };
  const latest = candidates[0];
  const noteName = latest.targetPath.split(/[\\/]/).filter(Boolean).pop() || latest.targetPath;
  return {
    kind: 'ready',
    targetPath: latest.targetPath,
    noteName,
    updatedAtMs: latest.updatedAtMs,
    relativeText: relativeTime(latest.updatedAtMs, now),
  };
}

function isMarkdownVaultChange(file, oldPath = '') {
  return file.extension === 'md' || oldPath.toLowerCase().endsWith('.md');
}

function relativeTime(timestamp, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return days < 30 ? `${days} 天前` : new Date(timestamp).toLocaleDateString();
}

module.exports = {
  HOME_ACTIONS,
  homeStatusViewModel,
  latestWriteViewModel,
  courseFlowStatusViewModel,
  latestCourseFlowWriteViewModel,
  playbackResumeViewModel,
  formatPlaybackPosition,
  getQuickActionStates,
  getRecentCourseFiles,
  getDueReviewFiles,
  chooseHomeLeaf,
  getRecentMarkdownFiles,
  isMarkdownVaultChange,
  relativeTime,
};
