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
   * 合并短时间内的多次 vault 事件，再刷新两个最近列表。
   *
   * 每次刷新都会扫描全库 Markdown 并读 metadata；一次保存/同步可能连续触发
   * create/modify/rename 多个事件，逐条刷新就是多次全库扫描。150ms 合并足够
   * 让一次用户操作只扫一遍，又不会让列表显得迟钝。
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
     * 最近课程与继续播放**直接展开**——它们是"接着学"的入口，
     * 用户打开工作台最可能就是为这两件事。
     *
     * 最近更新的笔记与学习状态收进折叠区：这两块内容长（截图实测
     * Home 在 300px 侧栏里总高 1579px，需要滚两屏），但每次打开都要看的是
     * 上面那两块。折叠不是删内容，展开后一样在。
     *
     * 真机数据：改前"最近课程"在 y=779，已经掉出 802 的首屏；
     * "继续播放"在 y=1106。所以不是"再加紧凑样式"能解决的，
     * 必须让次要区块默认不占首屏。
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
   * review_due 是完成判定的唯一读取方：到期课程必须在 Home 首屏可见，
   * 否则“下次复习”只是写进 frontmatter 的死字段。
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
        cls: 'vm-home-due-item', attr: { type: 'button' },
      });
      button.createSpan({ cls: 'vm-home-due-name', text: item.file.basename || item.file.path });
      button.createSpan({ cls: 'vm-home-due-date', text: item.due });
      button.title = `打开 ${item.file.path}（复习到期 ${item.due}${item.plan ? `；复习节奏 ${item.plan}` : ''}）`;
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

    /*
     * 复习卡操作属于「当前选中的课程」，不是每一门课都要摆一颗相同按钮。
     * 顶部只保留一个动作；列表负责打开课程与切换当前目标。
     */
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
