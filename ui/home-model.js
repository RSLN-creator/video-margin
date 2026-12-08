'use strict';

function getRecentMarkdownFiles(vault, limit = 8) {
  return [...vault.getMarkdownFiles()]
    .sort((a, b) => b.stat.mtime - a.stat.mtime)
    .slice(0, Math.max(0, limit));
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

module.exports = { getRecentMarkdownFiles, isMarkdownVaultChange, relativeTime };
