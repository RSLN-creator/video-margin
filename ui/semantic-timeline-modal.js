'use strict';

const { Modal, Notice } = require('obsidian');
const { openVideo, biliURL, isVideoFile } = require('../player');
const { pageOrdinal, playbackTarget, formatMediaTime } = require('../domain/semantic-timeline-links');

const KIND_LABELS = Object.freeze({
  concept: '概念',
  formula: '公式',
  example: '例题',
});

function groupLabel(entry) {
  const page = pageOrdinal(entry.pageId);
  if (entry.provider === 'bilibili' && page !== null) return 'P' + page;
  if (entry.provider === 'vault') {
    const path = String(entry.sourceKey || '').replace(/^vault:/, '');
    return path.split('/').filter(Boolean).pop() || '本地视频';
  }
  return '媒体来源待确认';
}

function sortEntries(entries) {
  return entries.slice().sort((a, b) => {
    const aPage = pageOrdinal(a.pageId) ?? 0;
    const bPage = pageOrdinal(b.pageId) ?? 0;
    return aPage - bPage || a.startMs - b.startMs || a.label.localeCompare(b.label);
  });
}

class SemanticTimelineModal extends Modal {
  constructor(app, { entries = [], courseTitle = '' } = {}) {
    super(app);
    this.entries = sortEntries(entries);
    this.courseTitle = String(courseTitle || '').trim();
  }

  onOpen() {
    this.setTitle('课程语义时间轴');
    const root = this.contentEl;
    root.empty();
    root.addClass('vm-semantic-timeline-modal');

    const intro = root.createDiv({ cls: 'vm-semantic-timeline-intro' });
    intro.createDiv({ cls: 'vm-semantic-timeline-heading', text: this.courseTitle || '按课堂媒体时间回看知识' });
    intro.createDiv({
      cls: 'vm-semantic-timeline-caption',
      text: '每个标记都来自已提交笔记中的概念、公式或例题，并绑定本段真实字幕、ASR 或截图证据。',
    });

    if (!this.entries.length) {
      root.createDiv({
        cls: 'vm-semantic-timeline-empty',
        text: '暂时没有可回看的语义标记。完成一段笔记生成后，只有带有效直接证据引用的概念、公式和例题才会出现在这里。',
      });
      return;
    }

    const groups = new Map();
    for (const entry of this.entries) {
      const key = String(entry.sourceKey || 'unknown');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }

    const viewport = root.createDiv({ cls: 'vm-semantic-timeline-viewport' });
    for (const groupEntries of groups.values()) {
      const section = viewport.createDiv({ cls: 'vm-semantic-timeline-source' });
      const heading = section.createDiv({ cls: 'vm-semantic-timeline-source-heading' });
      heading.createSpan({ cls: 'vm-semantic-timeline-source-name', text: groupLabel(groupEntries[0]) });
      heading.createSpan({
        cls: 'vm-semantic-timeline-source-count',
        text: groupEntries.length + ' 个知识标记',
      });

      const track = section.createDiv({ cls: 'vm-semantic-timeline-track' });
      for (const entry of groupEntries) this.renderEntry(track, entry);
    }
  }

  renderEntry(track, entry) {
    const card = track.createDiv({ cls: 'vm-semantic-timeline-card' });
    const kind = card.createDiv({
      cls: 'vm-semantic-timeline-kind',
      text: KIND_LABELS[entry.kind] || '知识',
    });
    kind.setAttribute('aria-hidden', 'true');

    card.createDiv({ cls: 'vm-semantic-timeline-topic', text: entry.label });
    const section = Array.isArray(entry.sectionPath) ? entry.sectionPath.filter(Boolean).join(' / ') : '';
    if (section) card.createDiv({ cls: 'vm-semantic-timeline-section', text: section });

    const anchors = card.createDiv({ cls: 'vm-semantic-timeline-anchors' });
    const visibleAnchors = (Array.isArray(entry.anchors) ? entry.anchors : []).slice(0, 8);
    const evidenceLabels = { subtitle: '字幕', transcript: 'ASR', frame: '截图' };
    for (const anchor of visibleAnchors) {
      const target = playbackTarget(entry, anchor);
      const time = formatMediaTime(anchor.startMs);
      const evidenceLabel = evidenceLabels[anchor.evidenceType] || '证据';
      const button = anchors.createEl('button', {
        cls: 'vm-semantic-timeline-jump',
        text: time + ' · ' + evidenceLabel,
        attr: {
          type: 'button',
          'aria-label': '回看 ' + entry.label + '，' + evidenceLabel + '，' + time,
        },
      });
      button.disabled = !target || (target.kind === 'file'
        && !isVideoFile(this.app.vault.getAbstractFileByPath(target.path)));
      button.title = button.disabled ? '当前来源无法确认可精确跳转的媒体位置' : '回看此' + evidenceLabel + '时间';
      button.addEventListener('click', () => {
        if (button.disabled) return;
        void this.openTarget(target);
      });
    }
    if (!visibleAnchors.length) {
      anchors.createSpan({ cls: 'vm-semantic-timeline-unavailable', text: '无可用时间锚点' });
    }
  }

  async openTarget(target) {
    this.close();
    try {
      if (target.kind === 'bilibili') {
        const url = biliURL(target.url);
        if (!url) throw new Error('Bilibili 分P链接未通过官方地址校验');
        await openVideo(this.app, { kind: 'bilibili', url });
        return;
      }
      if (target.kind === 'file') {
        const file = this.app.vault.getAbstractFileByPath(target.path);
        if (!isVideoFile(file)) throw new Error('对应的库内视频不存在或格式不受支持');
        await openVideo(this.app, {
          kind: 'file',
          path: file.path,
          native: true,
          position: target.position,
        });
        return;
      }
      throw new Error('不支持的媒体来源');
    } catch (error) {
      new Notice('时间轴跳转失败：' + String(error?.message || error));
    }
  }
}

module.exports = {
  SemanticTimelineModal,
  groupLabel,
  sortEntries,
};
