'use strict';

function getRecentMarkdownFiles(vault, limit = 8) {
  return [...vault.getMarkdownFiles()]
    .sort((a, b) => b.stat.mtime - a.stat.mtime)
    .slice(0, Math.max(0, limit));
}

const HOME_ACTIONS = Object.freeze([
  { id: 'file-explorer:new-file', icon: 'file-plus', title: '新建笔记', description: 'Ctrl+N · Obsidian 原生命令' },
  { id: 'bases:create-new-base', icon: 'database', title: '新建数据库', description: '使用 Obsidian Bases' },
  { id: 'canvas:new-file', icon: 'layout-dashboard', title: '新建白板', description: '使用 Obsidian Canvas' },
  { id: 'app:open-file', icon: 'folder-open', title: '打开文件', description: '使用 Obsidian 文件打开器' },
  { id: 'webviewer:open', icon: 'globe', title: '网页浏览器', description: '打开 Obsidian 网页浏览器' },
  { id: 'video-margin:open-player', icon: 'play-square', title: '打开媒体', description: '本地视频或网页视频' },
]);

function getQuickActionStates(findCommand) {
  return HOME_ACTIONS.map((action) => {
    const available = typeof findCommand === 'function' && Boolean(findCommand(action.id));
    return {
      ...action,
      available,
      unavailableReason: available ? '' : unavailableReasonFor(action.id),
    };
  });
}

function unavailableReasonFor(id) {
  if (id === 'bases:create-new-base') return '需要当前 Obsidian 版本提供 Bases 命令；请启用/更新 Bases。';
  if (id === 'webviewer:open') return '需要启用 Obsidian 核心插件「网页浏览器」。';
  if (id === 'canvas:new-file') return '需要当前 Obsidian 版本提供 Canvas 命令。';
  if (id === 'video-margin:open-player') return 'Video Margin 媒体播放器命令尚未注册。';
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
  playbackResumeViewModel,
  formatPlaybackPosition,
  getQuickActionStates,
  getRecentCourseFiles,
  chooseHomeLeaf,
  getRecentMarkdownFiles,
  isMarkdownVaultChange,
  relativeTime,
};
