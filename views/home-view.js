'use strict';

const { ItemView, setIcon } = require('obsidian');
const { isVideoFile } = require('../player');
const {
  getQuickActionStates,
  homeStatusViewModel,
  latestWriteViewModel,
  playbackResumeViewModel,
  getRecentCourseFiles,
  getRecentMarkdownFiles,
  getDueReviewFiles,
  isMarkdownVaultChange,
  relativeTime,
} = require('../ui/home-model');

class VideoMarginHomeView extends ItemView {
  constructor(leaf, plugin, viewType) {
    super(leaf);
    this.plugin = plugin;
    this.viewType = viewType;
  }

  getViewType() { return this.viewType; }
  getDisplayText() { return 'Video Margin'; }
  getIcon() { return 'home'; }

  async onOpen() {
    this.render();
    const state = this.plugin.pipeline2?.state;
    if (state?.subscribe) {
      this.unsubscribePipeline = state.subscribe((snapshot) => this.renderPipelineStatus(snapshot));
    }
    this.unsubscribePlaybackCheckpoint = this.plugin.subscribePlaybackCheckpoint?.(
      () => this.renderResumePlayback(),
    );
    const refreshRecentForMarkdown = (file, oldPath) => {
      if (isMarkdownVaultChange(file, oldPath)) this.scheduleRecentRefresh();
    };
    this.registerEvent(this.app.vault.on('create', refreshRecentForMarkdown));
    this.registerEvent(this.app.vault.on('modify', refreshRecentForMarkdown));
    this.registerEvent(this.app.vault.on('delete', refreshRecentForMarkdown));
    this.registerEvent(this.app.vault.on('rename', refreshRecentForMarkdown));
  }

  async onClose() {
    this.unsubscribePipeline?.();
    this.unsubscribePipeline = null;
    this.unsubscribePlaybackCheckpoint?.();
    this.unsubscribePlaybackCheckpoint = null;
    if (this.recentRefreshTimer) {
      clearTimeout(this.recentRefreshTimer);
      this.recentRefreshTimer = null;
    }
    this.contentEl.empty();
    this.contentEl.removeClass('vm-home');
  }

  /**
   * A vault save may emit several markdown events. Coalesce them into one
   * refresh so Home does not repeatedly scan the entire vault for one edit.
   */
  scheduleRecentRefresh() {
    if (this.recentRefreshTimer) clearTimeout(this.recentRefreshTimer);
    this.recentRefreshTimer = setTimeout(() => {
      this.recentRefreshTimer = null;
      if (!this.contentEl?.isConnected) return;
      this.renderRecent();
      this.renderRecentCourses();
      this.renderReviewDue();
    }, 150);
  }

  // Resolve every quick action against the host at render/click time; unavailable core commands remain visible but disabled.
  runCommand(id) {
    const command = this.app.commands?.findCommand?.(id);
    if (!command) return false;
    return this.app.commands.executeCommandById(id);
  }

  action(parent, action, callback) {
    const button = parent.createEl('button', {
      cls: `vm-home-action${action.primary ? ' is-primary' : ''}${action.available ? '' : ' is-unavailable'}`,
      attr: { type: 'button' },
    });
    button.disabled = !action.available;
    button.title = action.available ? action.hint : action.unavailableReason;
    button.setAttribute('aria-disabled', action.available ? 'false' : 'true');
    button.setAttribute('aria-label', `${action.title}。 ${action.available ? action.hint : action.unavailableReason}`);
    const iconEl = button.createSpan({ cls: 'vm-home-action-icon' });
    setIcon(iconEl, action.icon);
    const copy = button.createDiv({ cls: 'vm-home-action-copy' });
    copy.createDiv({ cls: 'vm-home-action-title', text: action.title });
    copy.createDiv({ cls: 'vm-home-action-desc', text: action.available ? action.description : action.unavailableReason });
    if (action.available) button.addEventListener('click', callback);
    return button;
  }

  render() {
    const root = this.contentEl;
    root.empty();
    root.addClass('vm-home');
    const header = root.createDiv({ cls: 'vm-home-header' });
    const heading = header.createDiv();
    heading.createDiv({ cls: 'vm-home-eyebrow', text: 'VIDEO MARGIN' });
    heading.createEl('h1', { cls: 'vm-home-title', text: '学习工作台' });
    heading.createDiv({ cls: 'vm-home-subtitle', text: '接着上次的课程继续，或打开一篇课程笔记。' });

    this.reviewDueEl = root.createDiv({ cls: 'vm-home-due' });
    this.renderReviewDue();

    const quick = root.createDiv({ cls: 'vm-home-section' });
    quick.createEl('h3', { text: '快速操作' });
    const actions = quick.createDiv({ cls: 'vm-home-actions' });
    const candidates = getQuickActionStates((id) => this.app.commands?.findCommand?.(id));
    for (const action of candidates) {
      this.action(actions, action, () => this.runCommand(action.id));
    }

    /*
     * Recent courses and Continue Watching are **expanded by default** because they are the primary entry points for resuming study.
     * These are the two actions users are most likely to need when opening the workspace.
     *
     * Recently updated notes and study status are placed in collapsible sections. These sections are long (a screenshot measured
     * the Home view at 1,579 px tall in a 300 px sidebar, requiring two screens of scrolling), while the content users need on every visit is
     * in the two sections above. Collapsing does not remove content; it remains available when expanded.
     *
     * Real-device measurements before the change: Recent courses began at y=779, already below the 802 px first viewport.
     * Continue Watching began at y=1106. More compact styling alone could not solve this.
     * Secondary sections therefore must not occupy the first viewport by default.
     */
    const courses = root.createDiv({ cls: 'vm-home-section' });
    courses.createEl('h3', { text: '最近课程' });
    this.recentCoursesEl = courses.createDiv({ cls: 'vm-home-recent' });
    this.renderRecentCourses();

    const playback = root.createDiv({ cls: 'vm-home-section' });
    playback.createEl('h3', { text: '继续播放' });
    this.resumePlaybackEl = playback.createDiv({ cls: 'vm-home-recent' });
    this.renderResumePlayback();

    const more = root.createEl('details', { cls: 'vm-home-more' });
    more.createEl('summary', { text: '更多：最近笔记与学习状态' });

    const recent = more.createDiv({ cls: 'vm-home-section' });
    recent.createEl('h3', { text: '最近更新的笔记' });
    this.recentEl = recent.createDiv({ cls: 'vm-home-recent' });
    this.renderRecent();

    const status = more.createDiv({ cls: 'vm-home-section vm-home-status' });
    status.createEl('h3', { text: '当前学习状态' });
    this.pipelineStatusEl = status.createDiv({ cls: 'vm-home-status-summary' });
    this.renderPipelineStatus(this.plugin.pipeline2?.state?.snapshot?.() || null);
  }

  /**
   * `review_due` is the due date written by the course-completion flow. Showing it on Home
   * makes "Next review" an actionable entry point instead of a field visible only in frontmatter.
   */
  renderReviewDue() {
    if (!this.reviewDueEl?.isConnected) return;
    this.reviewDueEl.empty();
    const due = getDueReviewFiles(this.app.vault, this.app.metadataCache, Date.now(), Infinity);
    this.reviewDueEl.hidden = due.length === 0;
    if (!due.length) return;

    const head = this.reviewDueEl.createDiv({ cls: 'vm-home-due-head' });
    head.createSpan({ cls: 'vm-home-due-count', text: `待复习 · ${due.length}` });
    head.createSpan({ cls: 'vm-home-due-hint', text: '按到期日排序' });
    for (const item of due.slice(0, 3)) {
      const button = this.reviewDueEl.createEl('button', {
        cls: 'vm-home-due-item',
        attr: { type: 'button' },
      });
      button.createSpan({ cls: 'vm-home-due-name', text: item.file.basename || item.file.path });
      button.createSpan({ cls: 'vm-home-due-date', text: item.due });
      button.title = `打开 ${item.file.path}（复习到期 ${item.due}${item.plan ? `；记录的复习计划 ${item.plan}` : ''}）`;
      button.addEventListener('click', () => {
        const leaf = this.app.workspace.getLeaf(false);
        void leaf.openFile(item.file);
      });
    }
  }

  renderPipelineStatus(snapshot) {
    if (!this.pipelineStatusEl?.isConnected) return;
    this.pipelineStatusEl.empty();
    const model = homeStatusViewModel({
      activeFollowCount: this.plugin.activeFollowCount?.() || 0,
      pipelineLink: this.plugin.pipelineLink,
      pipelineSnapshot: snapshot,
    });
    const follow = this.pipelineStatusEl.createDiv({ cls: 'vm-home-status-line' });
    follow.createSpan({ text: model.followText });
    const queue = this.pipelineStatusEl.createDiv({
      cls: `vm-home-queue-line${model.warning ? ' is-warning' : ''}`,
      text: model.queueText,
    });
    queue.setAttribute('aria-live', 'polite');

    const recentWrite = this.pipelineStatusEl.createDiv({ cls: 'vm-home-recent' });
    const latest = latestWriteViewModel({
      pipelineLink: this.plugin.pipelineLink,
      pipelineSnapshot: snapshot,
    });
    if (latest.kind === 'ready') {
      const file = this.app.vault.getAbstractFileByPath(latest.targetPath);
      if (file?.extension === 'md') {
        const button = recentWrite.createEl('button', { attr: { type: 'button' } });
        button.createSpan({ cls: 'vm-home-recent-name', text: '最近写入：' + (file.basename || latest.noteName) });
        if (latest.relativeText) {
          button.createSpan({ cls: 'vm-home-recent-time', text: latest.relativeText });
        }
        button.addEventListener('click', () => {
          const leaf = this.app.workspace.getLeaf(false);
          void leaf.openFile(file);
        });
      } else {
        recentWrite.createDiv({
          cls: 'vm-home-empty',
          text: '最近写入：' + latest.noteName + ' · 文件当前不可用',
        });
      }
    } else {
      recentWrite.createDiv({ cls: 'vm-home-empty', text: latest.text });
    }
  }

  renderResumePlayback() {
    if (!this.resumePlaybackEl?.isConnected) return;
    this.resumePlaybackEl.empty();
    const checkpoint = this.plugin.playbackCheckpoint;
    const file = checkpoint
      ? this.app.vault.getAbstractFileByPath(checkpoint.path)
      : null;
    const model = playbackResumeViewModel({
      checkpoint,
      fileAvailable: isVideoFile(file),
      error: this.plugin.playbackCheckpointError,
    });
    if (model.kind === 'ready') {
      const button = this.resumePlaybackEl.createEl('button', { attr: { type: 'button' } });
      button.title = `${file.path} · ${model.positionText}`;
      button.createSpan({ cls: 'vm-home-recent-name', text: `继续播放：${file.basename || model.noteName}` });
      const detail = model.updatedText
        ? `${model.positionText} · ${model.updatedText}`
        : model.positionText;
      button.createSpan({ cls: 'vm-home-recent-time', text: detail });
      button.addEventListener('click', () => {
        void this.plugin.resumeLastPlayback();
      });
      return;
    }
    this.resumePlaybackEl.createDiv({ cls: 'vm-home-empty', text: model.text });
  }

  renderRecentCourses() {
    if (!this.recentCoursesEl?.isConnected) return;
    this.recentCoursesEl.empty();
    const files = getRecentCourseFiles(this.app.vault, this.app.metadataCache, this.plugin.settings?.noteBindings, 8);
    if (!files.length) {
      this.selectedCoursePath = null;
      this.recentCoursesEl.createDiv({ cls: 'vm-home-empty', text: '还没有绑定课程。开始跟随或打开已有课程笔记后，会在这里显示。' });
      return;
    }

    // Review actions belong to one selected course, not every row in the list.
    const selected = files.find((file) => file.path === this.selectedCoursePath) || files[0];
    this.selectedCoursePath = selected.path;
    const cardsPath = this.plugin.reviewCardsPath?.(selected);
    const cardsFile = cardsPath ? this.app.vault.getAbstractFileByPath(cardsPath) : null;
    const reviewHandler = cardsFile ? this.plugin.openReviewCards : this.plugin.makeReviewCards;

    const actions = this.recentCoursesEl.createDiv({ cls: 'vm-home-review-actions' });
    const target = actions.createDiv({ cls: 'vm-home-review-target' });
    target.createDiv({ cls: 'vm-home-review-label', text: '复习目标' });
    target.createDiv({ cls: 'vm-home-review-name', text: selected.basename || selected.path });
    const review = actions.createEl('button', {
      cls: 'vm-home-review-selected',
      attr: { type: 'button' },
    });
    review.textContent = cardsFile ? '打开复习卡' : '生成复习卡';
    review.title = cardsFile ? '打开当前课程已生成的复习卡' : '为当前课程生成复习卡';
    review.disabled = typeof reviewHandler !== 'function';
    if (reviewHandler) {
      review.addEventListener('click', async () => {
        await reviewHandler.call(this.plugin, selected);
        this.renderRecentCourses();
      });
    }

    for (const file of files) {
      const isSelected = file.path === this.selectedCoursePath;
      const row = this.recentCoursesEl.createDiv({
        cls: `vm-home-course-row${isSelected ? ' is-selected' : ''}`,
      });
      const open = row.createEl('button', { cls: 'vm-home-course-open', attr: { type: 'button' } });
      open.createSpan({ cls: 'vm-home-recent-name', text: file.basename || file.path });
      const frontmatter = this.app.metadataCache?.getFileCache?.(file)?.frontmatter || {};
      if (frontmatter.course_status === 'completed') {
        open.createSpan({ cls: 'vm-home-course-badge', text: '已完成' });
      }
      open.createSpan({ cls: 'vm-home-recent-time', text: relativeTime(file.stat.mtime) });
      open.addEventListener('click', () => {
        this.selectedCoursePath = file.path;
        this.renderRecentCourses();
        const leaf = this.app.workspace.getLeaf(false);
        void leaf.openFile(file);
      });

      const select = row.createEl('button', {
        cls: 'vm-home-course-select',
        attr: { type: 'button' },
      });
      select.textContent = isSelected ? '已选' : '选择';
      select.title = isSelected ? '当前复习目标' : `将「${file.basename || file.path}」设为复习目标`;
      select.setAttribute('aria-pressed', String(isSelected));
      select.addEventListener('click', () => {
        this.selectedCoursePath = file.path;
        this.renderRecentCourses();
      });
    }
  }

  renderRecent() {
    if (!this.recentEl?.isConnected) return;
    this.recentEl.empty();
    const files = getRecentMarkdownFiles(this.app.vault, 8);
    if (!files.length) {
      this.recentEl.createDiv({ cls: 'vm-home-empty', text: '还没有笔记。这里会按 Vault 修改时间列出最近更新的 Markdown 文件。' });
      return;
    }
    for (const file of files) {
      const row = this.recentEl.createEl('button', { attr: { type: 'button' } });
      row.createSpan({ cls: 'vm-home-recent-name', text: file.basename || file.path });
      row.createSpan({ cls: 'vm-home-recent-time', text: relativeTime(file.stat.mtime) });
      row.addEventListener('click', () => {
        const leaf = this.app.workspace.getLeaf(false);
        void leaf.openFile(file);
      });
    }
  }
}

module.exports = { VideoMarginHomeView, getRecentMarkdownFiles, getRecentCourseFiles, getQuickActionStates, relativeTime };
