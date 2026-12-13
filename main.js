'use strict';
/*
 * Video Margin — video lesson notes
 *
 * Tested capture baseline (2026-11-30):
 * - Bilibili videos are hosted in Obsidian webviews. Their webContents can be
 *   accessed through @electron/remote.
 * - wc.capturePage() captures a 1381x1529 frame in about 92 ms without pausing playback.
 * - This avoids iframe cross-origin restrictions and shadow DOM access. It is the
 *   supported in-app capture path that does not interrupt playback.
 * - Local videos use canvas.drawImage as the fallback.
 *
 * Module boundaries:
 * - logic.js: pure timeline, item-parsing, and WAV-encoding functions.
 * - adapters/: host integrations for capture, media (MX), and model (DeepSeek).
 * - main.js: plugin lifecycle, sessions, UI, and scheduling.
 */

const { Plugin, Setting, Notice, MarkdownView, Modal, requestUrl } = require('obsidian');
const { toggleTimelineMarkers } = require('./note-presentation');

const L = require('./logic');
const { paintGuestEdges, paintVideoEdges, naturalPictureRect } = require('./glass');
const { PlayerCapture } = require('./capture');
const { VIEW_TYPE, PlayerView, PlayerPicker, openVideo, isVideoFile } = require('./player');
const { FollowSession, recordInterval } = require('./follow');
const { NoteLedger, digest } = require('./note-ledger');
const { PlaybackCheckpointStore } = require('./infrastructure/playback-checkpoint-store');
const { createPipeline2 } = require('./adapters/obsidian-pipeline');
const visualDiagnostics = require('./application/visual-diagnostics');
const { describePipelineLink, LINK_KIND } = require('./ui/settings-pipeline');
const { compactErrorDetail, formatErrorNotice } = require('./ui/message-policy');
const { buildFollowDiagnostic, classifyFollowSession } = require('./ui/follow-diagnostic');

const HOME_VIEW_TYPE = 'video-margin-home';
const { chooseHomeLeaf } = require('./ui/home-model');
const { chooseFitStep } = require('./ui/toolbar-layout');
const captureBridge = require('./adapters/capture-bridge');
const cards = require('./note/cards');
const studyUnits = require('./note/study-units');
const { rebuildFromMarkdown: rebuildContextFromMarkdown } = require('./domain/course-context');
const { JOB_STATUS, NOTE_STATUS } = require('./contracts');
const { evaluateFileCompletion, completionBlockedReason } = require('./application/completion-service');
const { toFrontmatterFields, localDateString, reviewDueFrom } = require('./domain/completion-policy');
const { CaptureAdapter } = require('./adapters/obsidian-capture');
const { MediaAdapter } = require('./adapters/obsidian-media');
const { Secrets } = require('./adapters/obsidian-secrets');
const { ModelAdapter } = require('./adapters/obsidian-model');
const {
  DEFAULT_PROMPT, LEGACY_DEFAULT_PROMPT, PREVIOUS_DEFAULT_PROMPT, V041_DEFAULT_PROMPT,
  customPromptFrom, DEFAULTS, STYLES,
} = require('./ui/settings-schema');
const { VMSettingTab } = require('./ui/settings-tab');
const { NotePreview } = require('./ui/note-preview');
const { NoteRollupService } = require('./application/note-rollup-service');
const { SemanticTimelineModal } = require('./ui/semantic-timeline-modal');
const { buildRecoveryView } = require('./ui/task-recovery');
const { TaskRecoveryModal, NotePickerModal } = require('./ui/task-recovery-modal');
const { CoverageAuditModal } = require('./ui/coverage-audit-modal');
const { resolveModelRequestConfig } = require('./ai/model-request-config');
const { estimateInputTokens } = require('./ai/model-capabilities');

/* ============================ Constants ============================ */

/**
 * Maximum time a session may remain in the checking state.
 *
 * If the selector never opens or the probe never settles, start() can remain
 * suspended and the session would stay in checking forever. Expire the state so
 * the user can retry instead of leaving an unrecoverable "checking" status.
 *
 * The normal startup path (preflight, probe, and note binding) takes seconds.
 * The probe itself times out after five seconds; twenty seconds covers slow
 * connections without making users wait unnecessarily.
 */
const START_CHECKING_TIMEOUT_MS = 20000;

/**
 * Fairy H.D.D eye icon.
 *
 * Asset: dsh-fairy-zzz-for-jediliu (MIT, Copyright 2026 Chengzhibense):
 * https://github.com/jediliu005/dsh-fairy-zzz-for-jediliu/blob/main/icon.svg
 * The upstream Fairy-DSH project is Apache-2.0. Fairy and Zenless Zone Zero
 * character names and trademarks remain the property of their respective owners.
 *
 * This adaptation keeps the eye geometry and colors, removes the background
 * rectangle and glow, and lets CSS control the open/closed states.
 *
 * Multiple toolbars may exist on one page, so every gradient ID must include
 * a suffix to avoid collisions.
 */
function fairyEye(suffix) {
  const sfx = String(suffix || 'x');
  const g = (n) => `vmf-${n}-${sfx}`;
  return `<svg class="vm-eye" viewBox="0 0 64 64" width="32" height="32" aria-hidden="true">
  <defs>
    <linearGradient id="${g('disc')}" x1="0.5" y1="0" x2="0.5" y2="1">
      <stop offset="0" stop-color="#3248d6"/>
      <stop offset="0.55" stop-color="#2938c0"/>
      <stop offset="1" stop-color="#222f9d"/>
    </linearGradient>
    <linearGradient id="${g('plate')}" x1="0.3" y1="0.15" x2="0.7" y2="1">
      <stop offset="0" stop-color="#363a86"/>
      <stop offset="1" stop-color="#2a2d70"/>
    </linearGradient>
    <radialGradient id="${g('white')}" cx="0.5" cy="0.35" r="0.75">
      <stop offset="0" stop-color="#fbfcff"/>
      <stop offset="0.6" stop-color="#eef0f6"/>
      <stop offset="1" stop-color="#e3e7f3"/>
    </radialGradient>
    <radialGradient id="${g('irisOuter')}" cx="0.5" cy="0.35" r="0.7">
      <stop offset="0" stop-color="#c6d2ef"/>
      <stop offset="1" stop-color="#8fa2d7"/>
    </radialGradient>
    <radialGradient id="${g('iris')}" cx="0.5" cy="0.34" r="0.72">
      <stop offset="0" stop-color="#5494d8"/>
      <stop offset="0.45" stop-color="#2f74c9"/>
      <stop offset="1" stop-color="#3f84cf"/>
    </radialGradient>
    <radialGradient id="${g('pupil')}" cx="0.42" cy="0.3" r="0.85">
      <stop offset="0" stop-color="#34357f"/>
      <stop offset="1" stop-color="#292a6d"/>
    </radialGradient>
    <radialGradient id="${g('catch')}" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="0.62" stop-color="#f5f8fd"/>
      <stop offset="1" stop-color="#f5f8fd" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <g transform="translate(32 32)">
    <circle class="vm-eye-halo" r="29" fill="none" stroke="currentColor" stroke-opacity="0.55" stroke-width="2.2"/>
    <circle class="vm-eye-disc" r="25.5" fill="url(#${g('disc')})" stroke="#eef4ff" stroke-width="0.9"/>
    <g class="vm-eye-plate" transform="rotate(45)">
      <rect x="-18.4" y="-18.4" width="36.8" height="36.8" rx="13" fill="url(#${g('plate')})" opacity="0.95"/>
    </g>
    <g class="vm-eye-lid">
      <circle class="vm-eye-sclera" r="17" fill="url(#${g('white')})"/>
      <g class="vm-eye-gaze">
        <circle class="vm-eye-iris-outer" r="13" fill="url(#${g('irisOuter')})"/>
        <circle class="vm-eye-iris" r="11.5" fill="url(#${g('iris')})" stroke="#7fb0dd" stroke-opacity="0.5" stroke-width="0.6"/>
        <circle class="vm-eye-pupil" r="6.2" fill="url(#${g('pupil')})"/>
        <circle class="vm-eye-catch" cx="4.6" cy="5.2" r="3.1" fill="#ffffff"/>
      </g>
    </g>
  </g>
</svg>`;
}

/* ============================ Frame-capture adapter ============================ */

/**
 * Capture a video frame using these sources in priority order:
 * 1. webview webContents.capturePage() for Bilibili/online video without interrupting playback.
 * 2. video element plus canvas for local files.
 * 3. Return null when neither source is available.
 */

/* ============================ Plugin ============================ */

class VideoMarginPlugin extends Plugin {
  async onload() {
    const saved = await this.loadData();
    this.settings = Object.assign({}, DEFAULTS, saved || {});
    // Existing installations stored `balanced` before whole-note context became
    // the product default. Migrate that legacy value once; a later user choice
    // is preserved because the migration marker stays on disk.
    const migratedWholeNoteContext = Boolean(saved
      && saved.contextStrategyMigratedFullV1 !== true
      && saved.contextStrategy === 'balanced');
    if (migratedWholeNoteContext) {
      this.settings.contextStrategy = 'full';
      this.settings.contextStrategyMigratedFullV1 = true;
    }
    this.settings.noteBindings = Object.assign(Object.create(null), this.settings.noteBindings);
    this.unloading = false;
    // Follow-enabled state is runtime-only; reloading the plugin must not start API usage automatically.
    delete this.settings.enabled;
    // Silently upgrade legacy built-in prompts when the user has not customized them; they do not define a usable note structure.
    const oldPrompt = String(saved?.prompt || '');
    const legacyPrompt =
      [LEGACY_DEFAULT_PROMPT, PREVIOUS_DEFAULT_PROMPT, V041_DEFAULT_PROMPT].includes(oldPrompt);
    if (legacyPrompt) this.settings.prompt = DEFAULT_PROMPT;
    if (!this.settings.noteHeading) this.settings.noteHeading = DEFAULTS.noteHeading;
    const adapter = this.app.vault.adapter;
    const ledgerPath = `${this.app.vault.configDir}/plugins/video-margin/note-ledger.json`;
    this.noteLedger = new NoteLedger(
      async () => await adapter.exists(ledgerPath) ? JSON.parse(await adapter.read(ledgerPath)) : { version: 1, notes: Object.create(null) },
      (data) => adapter.write(ledgerPath, JSON.stringify(data)),
    );

    const playbackCheckpointPath = `${this.app.vault.configDir}/plugins/video-margin/playback-checkpoint.json`;
    this.playbackCheckpointStore = new PlaybackCheckpointStore({
      read: async () => await adapter.exists(playbackCheckpointPath)
        ? adapter.read(playbackCheckpointPath)
        : null,
      write: (text) => adapter.write(playbackCheckpointPath, text),
    });
    this.playbackCheckpoint = null;
    this.playbackCheckpointError = null;
    this.playbackCheckpointStoreUnavailable = false;
    this.playbackCheckpointListeners = new Set();
    try {
      this.playbackCheckpoint = await this.playbackCheckpointStore.load();
    } catch (error) {
      this.playbackCheckpointError = error;
      this.playbackCheckpointStoreUnavailable = true;
      console.error('[video-margin] 最近播放记录不可用，原文件未覆盖', error);
      this.notifyError('读取播放记录', error, '原文件已保留', 9000);
    }
    this.secrets = new Secrets(this);
    await this.migrateKey();
    if (!saved) await this.saveData(this.settings);
    else if (legacyPrompt || !saved.noteHeading || migratedWholeNoteContext) await this.saveData(this.settings);

    this.capture = new CaptureAdapter(this);
    this.playerCapture = new PlayerCapture();
    this.followers = new Set();
    this.registerView(VIEW_TYPE, (leaf) => new PlayerView(leaf, this));
    const { VideoMarginHomeView } = require('./views/home-view');
    this.registerView(HOME_VIEW_TYPE, (leaf) => new VideoMarginHomeView(leaf, this, HOME_VIEW_TYPE));
    this.addRibbonIcon('home', '打开 Video Margin 工作台', () => { void this.activateHomeView(); });
    // Keep a persistent status-bar entry that remains accessible when the toolbar is collapsed or hidden.
    //
    // The toolbar collapses after follow starts, so users need a persistent way to reopen it without searching the command palette.
    // The status bar is the always-visible Obsidian entry point; use it to show follow state and stop follow.
    // Use the status bar to display the current follow state and stop follow.
    // Create sessions before syncing the status bar because synchronization runs before pipeline assembly.
    // Bind methods used as event/timer callbacks because Obsidian does not guarantee that callback `this` is preserved.
    this.sessions = new Map();
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass('vm-status-bar');
    this.statusBarEl.setAttribute('aria-label', 'Video Margin 跟随状态');
    this.registerDomEvent(this.statusBarEl, 'click', () => this.statusBarClick());
    this.syncStatusBar();
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      if (this.playbackCheckpoint?.path === oldPath) {
        const checkpoint = { ...this.playbackCheckpoint, path: file.path, updatedAtMs: Date.now() };
        const task = isVideoFile(file)
          ? this.savePlaybackCheckpoint(checkpoint)
          : this.clearPlaybackCheckpoint();
        void task.catch((error) => this.reportPlaybackCheckpointError(error));
      }
      const bindings = this.settings.noteBindings || {};
      let changed = false;
      for (const key of Object.keys(bindings)) {
        if (bindings[key] === oldPath) { bindings[key] = file.path; changed = true; }
      }
      if (changed) void this.saveData(this.settings);
      if (file.extension === 'md') void this.noteLedger.rename(oldPath, file.path).catch((e) => new Notice(this.short(e)));
    }));
    this.registerEvent(this.app.vault.on('delete', (file) => {
      if (this.playbackCheckpoint?.path === file.path) {
        void this.clearPlaybackCheckpoint().catch((error) => this.reportPlaybackCheckpointError(error));
      }
      if (file.extension !== 'md') return;
      const bindings = this.settings.noteBindings;
      let changed = false;
      for (const key of Object.keys(bindings)) {
        if (bindings[key] !== file.path) continue;
        bindings[key] = null;
        changed = true;
      }
      if (changed) void this.saveData(this.settings).catch((error) => this.notifyError('保存绑定', error, '检查设置'));
    }));
    this.media = new MediaAdapter(this, { requestUrlImpl: requestUrl });
    this.model = new ModelAdapter(this);
    this.audio = null;
    this.usage = Object.create(null);
    // If settings opens before assembly completes, report that assembly is in progress rather than showing an empty or falsely ready state.
    this.pipelineLink = { kind: LINK_KIND.PENDING };

    this.addSettingTab(new VMSettingTab(this));
    this.registerObsidianProtocolHandler('video-margin', (params) => this.openLocalTimestamp(params));
    this.registerCommands();

    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.sync()));
    this.registerEvent(this.app.workspace.on('layout-change', () => this.sync()));
    this.viewerListeners = new Map();
    this.register(() => { for (const remove of this.viewerListeners.values()) remove(); });
    this.registerInterval(window.setInterval(() => this.tick(), 500));
    this.registerEvent(this.app.workspace.on('css-change', () => this.reapplyStyle()));
    this.app.workspace.onLayoutReady(() => {
      this.sync();
      void this.setupPipeline2();
    });
  }

  /**
   * Migrate the internal pipeline assembly flag silently.
   *
   * settings.pipeline2 is not a user-facing toggle and has no settings control.
   * It exists so adapters/obsidian-pipeline can reject callers that assemble the
   * pipeline before configuration migration has completed.
   *
   * Older data.json files may contain false from the former old/new pipeline switch.
   * Since the legacy write path was removed, false now means "not migrated", not
   * "use another pipeline". Upgrade it to true and persist without prompting:
   * users still have one supported pipeline.
   *
   * Idempotency: avoid a disk write when the value is already true.
   */
  async migratePipelineFlag() {
    if (this.settings.pipeline2 === true) return false;
    this.settings.pipeline2 = true;
    await this.saveData(this.settings);
    return true;
  }

  /**
   * Return the original user writing preference, or an empty string when it equals
   * the built-in default prompt.
   *
   * This is the single source of truth for both setupPipeline2 dependency injection
   * and the settings preview. Duplicating the DEFAULT_PROMPT comparison would allow
   * the preview and production request to drift apart.
   */
  customPrompt() {
    return customPromptFrom(this.settings);
  }

  /**
   * Assemble and manage the 2.0 pipeline lifecycle.
   *
   * This method creates the pipeline, restores persisted state, and lets user actions
   * decide when queued jobs are drained. Evidence, model, and note-writing logic stay
   * in adapters/obsidian-pipeline.js and application/; do not move business logic into
   * main.js.
   *
   * The 2.0 pipeline is now the only supported path, not an optional switch. Preserve
   * two safety boundaries:
   * - Real vaults require explicit settings.pipeline2AllowRealVault authorization.
   * - Assembly failures must be reported clearly; never fall back silently to a
   *   different system.
   *
   * Store a structured result in this.pipelineLink rather than a concatenated message.
   * The settings UI must distinguish authorization required, assembly failure, and
   * ready state because each requires a different user action.
   */
  async setupPipeline2() {
    if (this.pipeline2) return;
    await this.migratePipelineFlag();
    try {
      const created = createPipeline2({
        app: this.app,
        settings: this.settings,
        getModel: () => this.model,
        // User writing preferences (F-02) were previously missing from production requests.
        // The settings text affected only the retired pipeline and Golden Set evaluation.
        // This layer decides whether the user supplied a custom preference; the pipeline receives only the original preference text.
        //
        // Match the legacy behavior: a value equal to the built-in default is not a custom preference.
        // Injecting the built-in prompt again after the system constraints would waste tokens and change the request tone.
        // Injecting the built-in prompt again after system constraints wastes tokens and changes the request tone.
        getPreferences: () => this.customPrompt(),
        onState: (snapshot) => { this.lastPipelineState = snapshot; },
      });
      if (!created.enabled) {
        // At this point, the only remaining disallowed case is a real user vault without explicit authorization.
        // This is a security boundary, not an assembly error; tell the user that follow will not write notes.
        // Explain the authorization boundary before the user starts follow rather than showing an unexplained failure afterward.
        this.pipelineLink = { kind: LINK_KIND.UNAUTHORIZED, detail: created.reason };
        new Notice(`Video Margin：${created.reason}。跟随不会写入笔记，请在设置里确认库授权。`);
        return;
      }
      this.pipeline2 = created;
      this.noteRollupService = new NoteRollupService({
        jobStore: created.jobStore,
        model: created.coordinator.model,
        outlineCache: created.coordinator.outlineCache,
        getFile: (targetPath) => this.app.vault.getAbstractFileByPath(targetPath),
        readNote: (file) => this.readNote(file),
        commitNote: async (file, before, after, signal) => {
          await this.noteLedger.commit(
            () => file.path,
            () => this.readNote(file),
            async (raw, text) => {
              await this.backupNote(file, raw, true);
              await this.updateNote(file, raw, text, signal);
            },
            (latest) => {
              if (latest !== before) throw new Error('笔记在整理期间已改变');
              return { text: after };
            },
          );
        },
        saveSettings: (settings) => this.saveData(settings),
        isInactive: () => this.unloading === true,
      });
      this.pipelineLink = { kind: LINK_KIND.READY, scope: created.scope };
      // Restore persisted state only; opening Obsidian must not trigger model requests or spend API credits.
      const resumed = await created.resume();
      this.pipeline2Resume = resumed;
      if (resumed.errors?.length) {
        console.warn('[video-margin] 2.0 恢复异常', resumed.errors);
        new Notice(`Video Margin：有 ${resumed.errors.length} 项恢复异常，已有笔记未受影响。`);
      }
    } catch (error) {
      this.pipelineLink = { kind: LINK_KIND.FAILED, detail: error.message };
      console.error('[video-margin] 2.0 装配失败', error);
      // Report failure to assemble the only supported pipeline immediately so users do not assume notes are being written.
      // Otherwise users may assume the plugin is working until an entire lesson has gone unwritten.
      this.notifyError('插件启动', error, '检查授权与设置', 9000);
    }
  }

  /**
   * Manually drain the 2.0 job queue.
   *
   * Report the number of processed jobs, remaining pending jobs, and jobs that
   * require user action. Never describe "the queue was checked" as "everything completed".
   */
  async drainPipeline2() {
    if (!this.pipeline2) {
      // Do not refer to the removed pipeline-enable setting; report the actual reason for the unavailable action.
      // Do not direct users to a settings control that no longer exists; report the actual reason.
      new Notice(describePipelineLink(this.pipelineLink, { vaultName: this.app?.vault?.getName?.() }).title);
      return;
    }
    try {
      const summary = await this.pipeline2.drain();
      const counts = await this.pipeline2.jobStore.counts();
      const parts = [`处理 ${summary.processed} 段`];
      if (counts.pending) parts.push(`待处理 ${counts.pending}`);
      if (counts.blocked) parts.push(`需处理 ${counts.blocked}`);
      if (counts.failed) parts.push(`失败 ${counts.failed}`);
      new Notice(`2.0 · ${parts.join(' · ')}`);
    } catch (error) {
      new Notice(`2.0 处理失败：${this.short(error)}`);
    }
  }

  /**
   * Open the manual recovery entry point for blocked and failed segments.
   *
   * List recoverable jobs without retrying them automatically. Only after the user
   * chooses an action should the command call requeue or bindTarget; drain the queue
   * only after that action succeeds.
   *
   * This is the user-facing recovery path for BLOCKED/FAILED jobs. The command palette
   * and future recovery UI must share this implementation.
   */
  async openRecoveryDialog() {
    if (!this.pipeline2) {
      new Notice(describePipelineLink(this.pipelineLink, { vaultName: this.app?.vault?.getName?.() }).title);
      return;
    }
    let jobs;
    try {
      jobs = await this.pipeline2.jobStore.all();
    } catch (error) {
      new Notice(`读取任务失败：${this.short(error)}`);
      return;
    }
    const view = buildRecoveryView(jobs);
    if (!view.rows.length) {
      new Notice('没有阻塞或失败的片段');
      return;
    }
    new TaskRecoveryModal(this.app, view, {
      requeue: (jobId) => this.pipeline2.coordinator.requeue(jobId),
      bindTarget: (jobId, targetPath) => this.pipeline2.coordinator.bindTarget(jobId, targetPath),
      drain: () => this.drainPipeline2(),
      pickTarget: () => new Promise((resolve) => new NotePickerModal(this.app, resolve).open()),
    }).open();
  }

  /**
   * Reconcile coverage against the current note without modifying either.
   *
   * Show only records whose expected draft cannot be found in the note. Do not delete
   * them automatically because the missing content may have been manually edited.
   * Clearing records requires a second confirmation in a modal.
   */
  async openCoverageAuditDialog() {
    if (!this.pipeline2) {
      new Notice(describePipelineLink(this.pipelineLink, { vaultName: this.app?.vault?.getName?.() }).title);
      return;
    }
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== 'md') {
      new Notice('请先打开要检查的笔记');
      return;
    }
    try {
      const audit = await this.pipeline2.coordinator.auditCoverage(file.path);
      if (!audit.ok) {
        new Notice(`对账失败：${audit.reason}`);
        return;
      }
      if (!audit.summary.jobs) {
        new Notice('当前笔记没有覆盖记录');
        return;
      }
      new CoverageAuditModal(this.app, audit, {
        clear: (jobIds) => this.pipeline2.coordinator.clearStaleCoverage(file.path, jobIds),
      }).open();
    } catch (error) {
      new Notice(`对账失败：${this.short(error)}`);
    }
  }

  subscribePlaybackCheckpoint(listener) {
    if (typeof listener !== 'function') throw new Error('播放进度订阅者必须是函数');
    this.playbackCheckpointListeners.add(listener);
    listener(this.playbackCheckpoint, this.playbackCheckpointError);
    return () => this.playbackCheckpointListeners.delete(listener);
  }

  notifyPlaybackCheckpoint() {
    for (const listener of this.playbackCheckpointListeners) {
      try { listener(this.playbackCheckpoint, this.playbackCheckpointError); }
      catch (error) { console.error('[video-margin] Home 播放进度订阅者异常', error); }
    }
  }

  async savePlaybackCheckpoint(checkpoint) {
    if (this.playbackCheckpointStoreUnavailable) {
      throw new Error('最近播放记录不可用；为保护原文件，本次未写入');
    }
    try {
      const saved = await this.playbackCheckpointStore.save(checkpoint);
      this.playbackCheckpoint = saved;
      this.playbackCheckpointError = null;
      this.notifyPlaybackCheckpoint();
      return saved;
    } catch (error) {
      this.reportPlaybackCheckpointError(error);
      throw error;
    }
  }

  async clearPlaybackCheckpoint() {
    if (this.playbackCheckpointStoreUnavailable) {
      throw new Error('最近播放记录不可用；为保护原文件，本次未清除');
    }
    await this.playbackCheckpointStore.clear();
    this.playbackCheckpoint = null;
    this.playbackCheckpointError = null;
    this.notifyPlaybackCheckpoint();
    return true;
  }

  reportPlaybackCheckpointError(error) {
    this.playbackCheckpointError = error instanceof Error ? error : new Error(String(error));
    console.warn('[video-margin] 最近播放进度保存失败', this.playbackCheckpointError);
    this.notifyPlaybackCheckpoint();
    const now = Date.now();
    if (!this.lastPlaybackCheckpointNoticeAt || now - this.lastPlaybackCheckpointNoticeAt > 60000) {
      this.lastPlaybackCheckpointNoticeAt = now;
      this.notifyError('保存进度', this.playbackCheckpointError, '检查库权限', 9000);
    }
  }

  async resumeLastPlayback() {
    const checkpoint = this.playbackCheckpoint;
    if (!checkpoint) {
      const detail = this.playbackCheckpointError?.message || '还没有可恢复的本地视频播放记录';
      new Notice(detail, 7000);
      return false;
    }
    const file = this.app.vault.getAbstractFileByPath(checkpoint.path);
    if (!isVideoFile(file)) {
      new Notice(`上次播放的视频当前不可用：${checkpoint.path}`, 9000);
      return false;
    }
    try {
      await openVideo(this.app, {
        kind: 'file',
        path: checkpoint.path,
        position: checkpoint.positionMs / 1000,
        native: true,
      });
      this.sync();
      return true;
    } catch (error) {
      new Notice(`无法恢复上次播放：${this.short(error)}`, 9000);
      return false;
    }
  }

  /** Return the number of videos currently being followed; settings uses it to decide whether Stop Follow is available. */
  activeFollowCount() {
    let count = 0;
    for (const s of this.sessions.values()) if (s.enabled && s.follow) count += 1;
    return count;
  }

  /**
   * Stop follow for every active media session.
   *
   * This is not a pipeline shutdown. The pipeline remains assembled, and queued jobs
   * stay in the ledger for the next drain. Expose this action in settings as an
   * immediate safety control when the queue starts growing.
   */
  stopAllFollows() {
    let stopped = 0;
    for (const s of this.sessions.values()) {
      if (!s.enabled) continue;
      this.stop(s);
      stopped += 1;
    }
    new Notice(stopped ? `已停止 ${stopped} 路跟随；已排队片段仍保留` : '当前没有正在跟随的视频');
    return stopped;
  }

  /**
   * Open the note associated with the current video, similar to Media Extended:
   * create a Markdown leaf on the right without replacing the video pane, or activate
   * the existing note leaf when one is already open.
   */
  addUsage(cost, keys) {
    for (const key of keys) {
      const row = this.usage[key] ??= { low: 0, high: 0, count: 0, unknown: 0 };
      const estimate = cost?.[key];
      if (!estimate) { row.unknown++; continue; }
      row.count++;
      row.low += estimate[0];
      row.high += estimate[1];
    }
    this.usageChanged?.();
  }

  async openSemanticTimeline(view) {
    if (!this.pipeline2?.semanticTimelineStore
      || typeof this.pipeline2.coordinator?.backfillSemanticTimeline !== 'function') {
      new Notice('课程语义时间轴尚未就绪；请先检查 Video Margin 2.0 链路状态。');
      return;
    }
    try {
      const meta = this.media.meta(view);
      if (!meta || meta.partUnstable) {
        new Notice('当前媒体分P身份尚未稳定，暂不能安全定位时间轴。');
        return;
      }
      const sourceKey = this.media.identity(meta);
      if (!sourceKey) {
        new Notice('无法确认当前视频来源，暂不能打开课程时间轴。');
        return;
      }
      const noteKey = this.media.noteKey(meta);
      const boundPath = this.settings.noteBindings?.[noteKey];
      const file = boundPath ? this.app.vault.getFileByPath(boundPath) : null;
      if (!file || file.extension !== 'md') {
        new Notice('请先为当前课程选择并绑定随堂笔记，再打开语义时间轴。');
        return;
      }

      const media = captureBridge.mediaFromBinding({ key: sourceKey }, {
        durationMs: Number.isFinite(Number(meta.duration))
          ? Math.max(0, Math.round(Number(meta.duration) * 1000))
          : 0,
      });
      const courseId = media.provider === 'bilibili' && media.videoId
        ? `bilibili:${media.videoId}`
        : sourceKey;

      const backfill = await this.pipeline2.coordinator.backfillSemanticTimeline({
        courseId,
        targetPath: file.path,
      });
      if (backfill.errors?.length) {
        new Notice(`有 ${backfill.errors.length} 个已提交片段的时间轴回填失败；已保存记录仍可查看。`, 9000);
        console.warn('[video-margin] 语义时间轴回填异常', backfill.errors);
      }
      const entries = await this.pipeline2.semanticTimelineStore.all({
        courseId,
        targetPath: file.path,
      });
      new SemanticTimelineModal(this.app, {
        entries,
        courseTitle: meta.title || file.basename,
      }).open();
    } catch (error) {
      console.error('[video-margin] 打开语义时间轴失败', error);
      new Notice(`打开课程语义时间轴失败：${this.short(error)}`, 8000);
    }
  }

  async openLocalTimestamp(params) {
    const position = Number(params.t);
    if (params.vault !== this.app.vault.getName() || typeof params.path !== 'string'
      || !params.path || typeof params.t !== 'string' || !params.t || !Number.isFinite(position) || position < 0) return;
    const file = this.app.vault.getFileByPath(params.path);
    if (!isVideoFile(file)) { new Notice('找不到这条时间链接对应的库内视频'); return; }
    try { await openVideo(this.app, { kind: 'file', path: file.path, native: true, position }); }
    catch (error) { new Notice(this.short(error)); }
  }

  async openNoteFor(view, { focus = false, file = null, preview = false } = {}) {
    try {
      file ??= await this.media.noteFileFor(view);
    } catch (e) {
      console.warn('[VM] 打开笔记失败', e);
      return null;
    }
    if (!file) {
      if (preview) new Notice('开始跟随并绑定随堂笔记后，即可预览。');
      return null;
    }
    if (preview) {
      const raw = await this.readNote(file);
      let markdown = raw;
      if (!this.settings.showTimeline) {
        const known = await this.noteLedger.run((data) => new Set(data.notes[file.path]?.blocks)).catch(() => new Set());
        const counts = new Map();
        for (const { text } of L.scanBlocks(raw, { includeFencedBody: true }).blocks) {
          const hash = digest(text);
          counts.set(hash, (counts.get(hash) ?? 0) + 1);
        }
        markdown = L.withoutPreviewTimeline(raw, this.settings.noteHeading, (text) => {
          const hash = digest(text);
          return known.has(hash) && counts.get(hash) === 1;
        });
      }
      this.notePreview?.close();
      this.notePreview = new NotePreview(this.app, file, markdown, (params) => this.openLocalTimestamp(params));
      this.notePreview.open();
      return file;
    }

    const ws = this.app.workspace;
    // Activate the existing leaf when the note is already open.
    const open = ws.getLeavesOfType('markdown').find((l) => l.view?.file?.path === file.path);
    if (open) {
      if (focus) ws.setActiveLeaf(open, { focus: true });
      return file;
    }

    try {
      const leaf = ws.getLeaf('split', 'vertical');
      await leaf.openFile(file, { active: focus });
      return file;
    } catch (e) {
      console.warn('[VM] 打开笔记叶子失败', e);
      return file;
    }
  }

  /**
   * Migrate the legacy plaintext apiKey into SecretStorage and clear the plaintext
   * value only after the secure write succeeds.
   *
   * Keep the plaintext value in memory only for the duration of this operation.
   * On failure, preserve the original value and record the error so settings can
   * explain that the migration did not complete.
   */
  async migrateKey() {
    const legacy = String(this.settings.apiKey || '').trim();
    this.secrets.load();
    const inStore = this.secrets.cached;

    if (inStore) {
      // If SecretStorage already contains the key, remove the redundant plaintext copy.
      if (legacy) {
        this.settings.apiKey = '';
        await this.saveData(this.settings);
      }
      return;
    }
    if (!legacy) return;

    const r = await this.secrets.set(legacy);
    if (r.ok && r.storage === 'secret-storage') {
      this.settings.apiKey = '';
      await this.saveData(this.settings);
      console.log('[VM] 明文密钥已迁入 SecretStorage 并清除');
    } else if (!r.ok) {
      console.warn('[VM] 密钥迁移失败，暂留明文：', r.error);
    }
  }

  onunload() {
    this.unloading = true;
    // On unload, abort in-flight requests and release runtime resources; keep persisted jobs for recovery at the next startup.
    if (this.pipeline2) {
      this.pipeline2.dispose();
      this.pipeline2 = null;
    }
    this.noteRollupService = null;
    this.notePreview?.close();
    for (const follow of this.followers) follow.dispose();
    for (const s of this.sessions.values()) this.destroy(s);
    this.sessions.clear();
    if (this.audio) this.audio.pause();
    document.querySelectorAll('.vm-panel').forEach((e) => e.remove());
    document.querySelectorAll('.vm-host').forEach((e) => e.classList.remove('vm-host'));
  }

  /* ---------------- Commands ---------------- */
  async activateHomeView() {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(HOME_VIEW_TYPE);
    const leaf = chooseHomeLeaf(workspace, HOME_VIEW_TYPE);
    if (!existing.length) await leaf.setViewState({ type: HOME_VIEW_TYPE, active: true });
    workspace.revealLeaf(leaf);
    return leaf;
  }

  registerCommands() {
    this.addCommand({ id: 'open-home', name: '打开 Video Margin 工作台', callback: () => this.activateHomeView() });
    this.addCommand({ id: 'open-player', name: '打开视频', callback: () => {
      new PlayerPicker(this.app, async (source) => {
        await openVideo(this.app, source);
        this.sync();
      }).open();
    } });
    const when = (fn) => (checking) => {
      const v = this.activeView();
      if (!v) return false;
      if (!checking) fn(this.sessionFor(v), v);
      return true;
    };

    this.addCommand({ id: 'toggle', name: '开关随堂笔记', checkCallback: when((s) => this.toggle(s)) });
    this.addCommand({ id: 'follow-diagnostic', name: '跟随诊断', callback: () => this.copyFollowDiagnostic() });
    this.addCommand({ id: 'bind-note', name: '选择课程笔记', checkCallback: when((session) => this.chooseMediaNote(session)) });
    this.addCommand({ id: 'link-today', name: '将随堂笔记链接到今天', checkCallback: when((_, view) => this.linkCurrentMediaNote(view)) });
    this.addCommand({ id: 'capture-once', name: '立即记一条', checkCallback: when((s) => this.step(s, { force: true })) });
    this.addCommand({ id: 'dump-subtitles', name: '写入整段字幕', checkCallback: when((s, v) => this.dumpSubtitles(v)) });
    this.addCommand({ id: 'tidy-note', name: '整理本篇笔记（去重、统一结构）', checkCallback: when((s) => this.tidy(s)) });
    // Review workflow: build card files from course context and open the review entry point.
    // These commands expose the review-card capability to users; the underlying modules previously had no user-facing entry point.
    // note/cards.js was previously exercised only by tests.
    //
    // Do not reuse when(): it requires the active leaf to be a media view.
    // Review cards are normally opened from the course Markdown note, after the media pane may have been closed.
    // At that point the active leaf is a Markdown view and no media view may exist.
    // Reusing when() would hide the command at the exact time the user needs it.
    // The command would disappear from the palette without an actionable explanation.
    this.addCommand({
      id: 'make-review-cards',
      name: '生成本课程的复习卡',
      checkCallback: (checking) => {
        const file = this.reviewTargetFile();
        if (!file) return false;
        if (!checking) void this.makeReviewCards(file);
        return true;
      },
    });
    this.addCommand({
      id: 'review-cards',
      name: '打开本课程的复习卡',
      checkCallback: (checking) => {
        const file = this.reviewTargetFile();
        if (!file) return false;
        if (!checking) void this.openReviewCards(file);
        return true;
      },
    });
    this.addCommand({
      id: 'complete-course',
      name: '标记本课程完成（检查观看与笔记）',
      checkCallback: (checking) => {
        const file = this.reviewTargetFile() || this.app.workspace.getActiveFile();
        if (!file || file.extension !== 'md') return false;
        if (!checking) void this.markCourseComplete(file, { manual: true }).catch((error) => new Notice(this.short(error)));
        return true;
      },
    });
    this.addCommand({ id: 'toggle-timeline', name: '切换课程笔记时间轴显示', callback: () => this.toggleTimelineInActiveEditor() });
    this.addCommand({ id: 'open-semantic-timeline', name: '打开本课程的语义时间轴', checkCallback: when((_, view) => this.openSemanticTimeline(view)) });
    // Manually drain pending 2.0 jobs; do not auto-run on vault open because each model request may incur API costs.
    this.addCommand({
      id: 'pipeline2-drain',
      name: '2.0：处理待记录片段',
      callback: () => this.drainPipeline2(),
    });
    this.addCommand({
      id: 'pipeline2-recover',
      name: '2.0：处理阻塞/失败片段',
      callback: () => this.openRecoveryDialog(),
    });
    this.addCommand({
      id: 'pipeline2-coverage-audit',
      name: '2.0：检查当前笔记覆盖索引',
      callback: () => this.openCoverageAuditDialog(),
    });
    this.addCommand({ id: 'clean-legacy-note', name: '备份当前笔记并清理旧版标记', checkCallback: (checking) => {
      const file = this.app.workspace.getActiveFile();
      if (file?.extension !== 'md') return false;
      if (!checking) void this.cleanLegacyNote(file).catch((e) => new Notice(this.short(e)));
      return true;
    } });
    this.addCommand({ id: 'test-connection', name: '测试 DeepSeek 连接', callback: () => this.ping() });
  }

  activeView() {
    const v = this.app.workspace.activeLeaf?.view;
    return this.media.isMediaView(v) ? v : null;
  }

  /**
   * Build a machine-readable follow diagnostic.
   *
   * Read only media identity, runtime phase, target path, and ledger counts. Never
   * include subtitles, screenshots, credentials, or request bodies. Automation tools
   */
  async followDiagnostic(view = null) {
    view ??= this.activeView() || this.allMediaViews()[0] || null;
    let meta = null;
    let sourceKey = null;
    let noteKey = null;
    if (view) {
      try {
        meta = this.media.meta(view);
        sourceKey = this.media.identity(meta);
        noteKey = this.media.noteKey(meta);
      } catch (error) {
        console.warn('[video-margin] 读取媒体诊断失败', error);
      }
    }

    const leafId = view?.leaf?.id || null;
    const session = leafId ? this.sessions.get(leafId) || null : null;
    const follow = session?.follow || null;
    let counts = null;
    let recentJobs = [];
    if (this.pipeline2?.jobStore) {
      try {
        counts = await this.pipeline2.jobStore.counts();
        const jobs = await this.pipeline2.jobStore.all();
        recentJobs = jobs
          .slice(-8)
          .reverse()
          .map((job) => ({
            id: job.jobId,
            status: job.status,
            startMs: job.range?.startMs ?? null,
            endMs: job.range?.endMs ?? null,
            targetPath: job.targetPath || null,
            promptVersion: job.promptVersion || null,
            notePlanMode: job.notePlanMode || null,
            attempts: job.attempts ?? null,
            reason: job.blockReason?.message || job.lastError?.reason || null,
          }));
      } catch (error) {
        console.warn('[video-margin] 读取任务诊断失败', error);
      }
    }

    let webviewConnected = false;
    let videoConnected = false;
    let url = '';
    try {
      const guest = view?.containerEl?.querySelector?.('webview');
      const video = view?.containerEl?.querySelector?.('video');
      webviewConnected = Boolean(guest?.isConnected);
      videoConnected = Boolean(video?.isConnected);
      url = guest?.getURL?.() || '';
    } catch (error) {
      console.warn('[video-margin] 读取视图诊断失败', error);
    }

    return buildFollowDiagnostic({
      vault: this.app.vault.getName(),
      pluginVersion: this.manifest?.version || null,
      pluginEnabled: this.app.plugins?.isEnabled?.('video-margin') === true,
      pipelineReady: Boolean(this.pipeline2),
      hasApiKey: Boolean(this.model?.key?.()),
      activeLeafId: this.app.workspace.activeLeaf?.id || null,
      mediaViewCount: this.allMediaViews().length,
      view: view ? {
        type: view.getViewType?.() || view.leaf?.getViewType?.() || null,
        connected: Boolean(view.containerEl?.isConnected),
        webviewConnected,
        videoConnected,
        url,
      } : null,
      meta,
      sourceKey,
      noteKey,
      session: session ? {
        ...session,
        bindingKey: follow?.binding?.key || null,
        targetPath: follow?.binding?.file?.path || null,
        followSessionId: follow?.sessionId || null,
        pendingInMemory: follow?.jobs?.length ?? 0,
        stallReason: follow?.stallError?.message || null,
        subtitleStatus: follow?.binding?.subtitleStatus || null,
      } : null,
      counts,
      recentJobs,
      rollupState: follow?.binding?.file?.path
        ? this.settings.noteRollupState?.[follow.binding.file.path] || null
        : null,
      intervalSeconds: this.settings.recordIntervalSec,
    });
  }

  async copyFollowDiagnostic() {
    try {
      const diagnostic = await this.followDiagnostic();
      const text = JSON.stringify(diagnostic, null, 2);
      console.log('[video-margin] follow-diagnostic', diagnostic);
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      new Notice('跟随诊断已复制');
      return diagnostic;
    } catch (error) {
      console.error('[video-margin] 跟随诊断失败', error);
      new Notice(`诊断失败：${this.short(error)}`);
      return null;
    }
  }

  /* ---------------- Sessions ---------------- */
  sessionFor(view) {
    const id = view.leaf?.id || view.containerEl?.id || 'leaf';
    let s = this.sessions.get(id);
    if (!s) {
      s = {
        id,
        view,
        enabled: false,
        state: 'idle',
        label: '',
        panel: null,
        overLight: true,
      };
      this.sessions.set(id, s);
    }
    s.view = view;
    return s;
  }

  destroy(s) {
    if (this.unloading) s.follow?.dispose();
    else s.follow?.stop();
    if (!s.follow?.draining) this.followers.delete(s.follow);
    cancelAnimationFrame(s.fitRaf);
    s.runToken = (s.runToken || 0) + 1; // 作废在途的 start / step
    s.enabled = false;
    s.pending = false;
    s.stopFairy?.();
    try { s.ro?.disconnect() } catch (_) {}
    cancelAnimationFrame(s.lightRaf);
    this.invalidateGuestGlass(s);
    s.bar?.remove();
    s.ownedSlot?.parentElement?.classList.remove('vm-overlay-host');
    s.ownedSlot?.remove();
    if (s.settingsModal) s.settingsModal.close();
    else s.panel?.remove();
    s.view?.containerEl?.classList.remove('vm-host');
  }

  /* ---------------- UI synchronization ---------------- */
  /**
   * Find every media view in the workspace, not only the active leaf.
   *
   * MediaAdapter owns the authoritative implementation used by viewOfBinding().
   * Keep this plugin method as a forwarding facade; duplicating the scan here
   * would allow two implementations to drift and silently miss views.
   */
  allMediaViews() {
    // The media adapter may not exist before pipeline assembly; the status bar can synchronize before assembly runs.
    return this.media?.allMediaViews?.() ?? [];
  }

  watchWebViewers() {
    const active = new Set();
    for (const { view } of this.app.workspace.getLeavesOfType('webviewer')) {
      const guest = view.containerEl.querySelector('webview');
      if (!guest) continue;
      active.add(guest);
      if (this.viewerListeners.has(guest)) continue;
      const events = ['dom-ready', 'did-navigate', 'did-navigate-in-page'];
      const update = () => {
        const session = this.sessions.get(view.leaf?.id);
        if (session) this.invalidateGuestGlass(session);
        this.sync();
      };
      for (const event of events) guest.addEventListener(event, update);
      this.viewerListeners.set(guest, () => {
        for (const event of events) guest.removeEventListener(event, update);
      });
    }
    for (const [guest, remove] of this.viewerListeners) {
      if (!active.has(guest)) { remove(); this.viewerListeners.delete(guest); }
    }
  }

  sync() {
    this.watchWebViewers();
    const views = this.allMediaViews();
    const seen = new Set();
    for (const view of views) {
      const s = this.sessionFor(view);
      seen.add(s.id);
      if (!s.bar?.isConnected) {
        if (s.settingsModal) s.settingsModal.close();
        s.panel?.remove();
        s.panel = null;
        s.ro?.disconnect();
        cancelAnimationFrame(s.fitRaf);
        cancelAnimationFrame(s.lightRaf);
        s.fitRaf = s.lightRaf = null;
        s.stopFairy?.();
        this.mount(s);
      }
      this.paint(s);
    }
    for (const [id, s] of [...this.sessions]) {
      if (seen.has(id)) continue;
      // Dispose a session when its view has disappeared, even if the session still reports enabled.
      // Retaining enabled sessions after their views disappear would leak sessions and keep the 1,200-frame buffer in memory.
      if (s.enabled) {
        new Notice('视频页已关闭，跟随笔记已停止', 3000);
      }
      this.destroy(s);
      this.sessions.delete(id);
    }
    this.syncStatusBar();
  }

  /**
   * Mount the toolbar as one compact top row above the media view content.
   */
  mount(s) {
    const host = s.view.containerEl;
    host.classList.add('vm-host');

    const bar = document.createElement('div');
    bar.className = 'vm-bar';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Video Margin 播放器控件');
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-orientation', 'horizontal');
    bar.dataset.style = this.settings.style;

    /* Keep the glass-warp layer separate: the container stays transparent and only the warp layer distorts the background.
       这是 rdev/liquid-glass-react（6.8k★）的结构：backdrop 层可以“起波纹”，
       内容层永远清晰；之前整块 bar 刷 backdrop-filter，底部自然像实心板。 */
    const warp = document.createElement('span');
    warp.className = 'vm-glass-warp';
    warp.setAttribute('aria-hidden', 'true');
    bar.appendChild(warp);

    /* Liquid highlight sheet that slides between buttons as the pointer moves across controls. */
    const lens = document.createElement('span');
    lens.className = 'vm-lens';
    lens.setAttribute('aria-hidden', 'true');
    bar.appendChild(lens);
    s.barWarp = warp;
    s.barLens = lens;

    /* Main follow toggle: Fairy H.D.D eye icon. */
       素材见 assets/fairy-eye.svg，来源 dsh-fairy-zzz-for-jediliu（MIT）。
       关闭时眼睛合上（只有一圈外环 + 一道眼线），开启时睁开并有呼吸光圈。 */
    const sw = document.createElement('button');
    sw.className = 'vm-rec';
    sw.type = 'button';
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', 'false');
    sw.setAttribute('aria-label', '跟随笔记开关');
    sw.innerHTML = fairyEye(String(s.id || 'x').replace(/[^a-zA-Z0-9]/g, ''));
    sw.onclick = (e) => {
      e.stopPropagation();
      this.toggle(s);
    };

    /* Status label */
    const status = document.createElement('button');
    status.type = 'button';
    status.tabIndex = -1;
    status.className = 'vm-status';
    status.textContent = '未开启';

    /* Secondary label (countdown / last capture), shown with reduced emphasis. */
    const sub = document.createElement('span');
    sub.className = 'vm-sub';

    /* Timeline progress marker */
    const orb = document.createElement('span');
    orb.className = 'vm-orb';

    /* Divider */
    const sep = () => {
      const d = document.createElement('i');
      d.className = 'vm-sep';
      return d;
    };

    /* Group container */
    const group = (...kids) => {
      const g = document.createElement('span');
      g.className = 'vm-group';
      g.append(...kids);
      return g;
    };

    /*
     * Icons use Lucide line artwork (24x24 viewBox, stroke width 2, currentColor) to match Obsidian's icon style and remain clear at small sizes.
     * Use Lucide line icons (24x24 viewBox, stroke width 2, currentColor) to match Obsidian's icon system and remain clear at small sizes.
     */
    const svgIcon = (paths) =>
      `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
    const ICONS = {
      capture: svgIcon('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>'),
      tidy: svgIcon('<path d="M4 7h16M4 12h10M4 17h13"/>'),
      settings: svgIcon('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
    };

    /* Icon button: 44 px hit area and 36 px visual size. */
    const icon = (glyph, tip, fn) => {
      const b = document.createElement('button');
      b.className = 'vm-ibtn';
      b.innerHTML = glyph;
      b.title = tip;
      b.setAttribute('aria-label', tip);
      b.onclick = (e) => {
        e.stopPropagation();
        fn();
      };
      return b;
    };

    /* Inline media-time value */
    const stepper = () => {
      const wrap = document.createElement('span');
      wrap.className = 'vm-step';
      const minus = document.createElement('button');
      minus.className = 'vm-ibtn vm-step-btn';
      minus.textContent = '−';
      minus.title = '缩短记录间隔';
      const val = document.createElement('button');
      val.type = 'button';
      val.className = 'vm-step-val';
      val.textContent = `${this.settings.recordIntervalSec}s`;
      val.title = '记录间隔，点击切换预设';
      const plus = document.createElement('button');
      plus.className = 'vm-ibtn vm-step-btn';
      plus.textContent = '+';
      plus.title = '延长记录间隔';

      const apply = async (v) => {
        const next = recordInterval(v);
        this.settings.recordIntervalSec = next;
        val.textContent = `${next}s`;
        await this.saveData(this.settings);
      };
      minus.onclick = async (e) => {
        e.stopPropagation();
        await apply(this.settings.recordIntervalSec - 5);
      };
      plus.onclick = async (e) => {
        e.stopPropagation();
        await apply(this.settings.recordIntervalSec + 5);
      };
      val.onclick = async (e) => {
        e.stopPropagation();
        const presets = [15, 30, 45, 60, 90, 120];
        const i = presets.indexOf(this.settings.recordIntervalSec);
        await apply(presets[(i + 1) % presets.length]);
      };
      wrap.append(minus, val, plus);
      return wrap;
    };

    bar.append(
      group(sw, orb, status, sub),
      sep(),
      group(stepper()),
      sep(),
      group(
        icon(ICONS.capture, '立即记一条', () => this.step(s, { force: true })),
        icon(ICONS.tidy, '整理本篇（去重、统一结构）', () => this.tidy(s)),
        icon(ICONS.settings, '设置', () => this.togglePanel(s)),
      ),
    );

    s.bar = bar;
    s.stepperEl = bar.querySelector('.vm-step-val');
    s.statusEl = status;
    s.subEl = sub;
    s.recEl = sw;
    s.lastInteractAt = Date.now();
    s.hoverBar = false;
    s.collapsed = false;

    // Reset the auto-collapse timer on pointer entry, pointer down, or keyboard focus.
    const touched = () => {
      s.lastInteractAt = Date.now();
      this.expandBar(s);
    };
    bar.addEventListener('pointerenter', (event) => {
      if (event.pointerType === 'touch') return;
      s.hoverBar = true;
      touched();
      this.refreshGuestGlass(s);
    });
    bar.addEventListener('pointerleave', () => {
      s.hoverBar = false;
      /*
       * Keep the refraction layer mounted rather than removing it.
       *
       * The toolbar is normally visible. Removing the canvas when the pointer leaves would leave it as a CSS backdrop blur most of the time.
       * That would present an ordinary translucent blur instead of the requested Liquid Glass refraction.
       * Refresh the sample after pointer exit because the video keeps changing; do not retain a stale frame or clear the canvas.
       * Keep the bar layer available while the panel is open as well.
       */
      s.lastInteractAt = Date.now();
      if (!s.panel) this.refreshGuestGlass(s);
    });
    bar.addEventListener('pointerdown', (event) => { if (event.pointerType !== 'touch' || !s.collapsed) touched(); });
    bar.addEventListener('focusin', touched);

    // In collapsed mode, the status bar expands the toolbar; the eye icon continues to control follow only.
    status.setAttribute('aria-label', '展开跟随工具栏');
    status.addEventListener('click', (e) => {
      if (!s.collapsed) return;
      e.stopPropagation();
      this.expandBar(s);
    });

    this.bindLens(s);
    this.bindFairy(s);

    /*
     * The title bar is a solid color (white in light themes), so a glass layer over it has no background detail to refract.
     * Float and center the toolbar over the video so the refraction samples meaningful pixels.
     */
    this.applyLayout(s);
    /*
     * Do not trigger glass refraction only once during mount.
     *
     * The DOM may be rebuilt after mount(), detaching the captured video element before loadeddata fires.
     * A one-shot timeout may run while readyState is still zero, leaving no later opportunity to capture a frame.
     * A one-shot timeout may run while readyState is still zero, leaving no later opportunity to capture a frame.
     * Without a later retry, the toolbar would remain a CSS backdrop blur rather than sampling the live video for refraction.
     * Users explicitly distinguish real refraction from ordinary blur (Issue #22).
     * Let tick() retry whenever the toolbar is visible but the warp canvas is missing.
     */
    let hold;
    s.recEl.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'touch' && s.collapsed) hold = setTimeout(() => {
        s.skipToggle = true;
        this.expandBar(s);
      }, 500);
    });
    for (const name of ['pointerup', 'pointercancel', 'pointerleave']) s.recEl.addEventListener(name, () => clearTimeout(hold));
    s.recEl.addEventListener('click', (event) => {
      if (s.skipToggle) { s.skipToggle = false; event.preventDefault(); event.stopImmediatePropagation(); }
    }, true);

    /* Apply the refraction filter after the filter resource is ready. */
    this.applyGlass(s);

    // Coalesce the moving edge highlight to one update per frame.
    let pointer;
    bar.addEventListener('pointermove', (event) => {
      pointer = event.clientX;
      if (s.lightRaf) return;
      s.lightRaf = requestAnimationFrame(() => {
        s.lightRaf = null;
        const rect = bar.getBoundingClientRect();
        const percent = 100 * (pointer - rect.left) / Math.max(1, rect.width);
        bar.style.setProperty('--vm-mx', `${Math.max(0, Math.min(100, percent))}%`);
      });
    });
    bar.addEventListener('pointerleave', () => {
      cancelAnimationFrame(s.lightRaf);
      s.lightRaf = null;
      bar.style.removeProperty('--vm-mx');
    });

    // Recompute the toolbar fit when the viewport changes.
    if (s.ro) s.ro.disconnect();
    try {
      s.ro = new ResizeObserver(() => {
        // fitBar changes its own dimensions through data-fit;
        // "ResizeObserver loop completed with undelivered notifications"。
        // measure on the next frame and schedule at most one measurement per frame.
        if (s.fitRaf) return;
        s.fitRaf = requestAnimationFrame(() => {
          s.fitRaf = null;
          this.fitBar(s);
          this.applyGlass(s);
        });
      });
      s.ro.observe(bar);
      // Refit the toolbar when the parent container narrows (split panes or an expanded sidebar).
      const parentEl = bar.parentElement;
      if (parentEl) s.ro.observe(parentEl);
    } catch (_) {}
  }

  /**
   * Liquid highlight sheet that moves between buttons.
   * When the pointer enters a control, the highlight slides from the previous control to it.
   */
  bindLens(s) {
    const bar = s.bar;
    const lens = s.barLens;
    if (!bar || !lens) return;
    const move = (el) => {
      if (!el || !el.isConnected) return;
      const br = bar.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      if (!r.width) return;
      lens.style.left = `${Math.round(r.left - br.left)}px`;
      lens.style.width = `${Math.round(r.width)}px`;
      lens.dataset.on = '1';
    };
    const highlight = (event) => {
      const target = event.target.closest('button.vm-rec, button.vm-ibtn, .vm-step');
      if (target && bar.contains(target)) move(target);
    };
    bar.addEventListener('pointerover', highlight);
    bar.addEventListener('focusin', highlight);
    bar.addEventListener('pointerleave', () => {
      lens.dataset.on = '0';
    });
    bar.addEventListener('focusout', () => {
      lens.dataset.on = '0';
    });
  }

  /** Keep Fairy's eye open; rotate the pupil only while follow is enabled. */
  bindFairy(s) {
    const eye = s.recEl?.querySelector('.vm-eye');
    const gaze = s.recEl?.querySelector('.vm-eye-gaze');
    if (!eye || !gaze) return;

    const setLook = (x, y) => {
      gaze.style.transform = `translate(${Number(x).toFixed(2)}px, ${Number(y).toFixed(2)}px)`;
    };
    const schedule = () => {
      clearTimeout(s.eyeIdleTimer);
      s.eyeIdleTimer = setTimeout(() => {
        if (s.enabled && !s.eyeHover && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
          if (Math.random() < 0.55) {
            const dir = Math.random() < 0.5 ? -1 : 1;
            setLook(dir * (2.2 + Math.random() * 1.6), (Math.random() - 0.5) * 1.4);
            clearTimeout(s.eyeReturnTimer);
            s.eyeReturnTimer = setTimeout(() => {
              if (!s.eyeHover) setLook(0, 0);
            }, 620);
          }
        }
        schedule();
      }, 3200 + Math.random() * 4200);
    };

    s.eyeGaze = gaze;
    s.startFairy = () => {
      if (s.eyeStarted) return;
      s.eyeStarted = true;
      schedule();
    };
    s.stopFairy = () => {
      s.eyeStarted = false;
      s.eyeHover = false;
      clearTimeout(s.eyeIdleTimer);
      clearTimeout(s.eyeReturnTimer);
      setLook(0, 0);
    };

    s.recEl.addEventListener('pointermove', (e) => {
      if (!s.enabled || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      s.eyeHover = true;
      const r = eye.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const nx = Math.max(-1, Math.min(1, (e.clientX - cx) / Math.max(1, r.width / 2)));
      const ny = Math.max(-1, Math.min(1, (e.clientY - cy) / Math.max(1, r.height / 2)));
      setLook(nx * 3.4, ny * 2.2);
    });
    s.recEl.addEventListener('pointerleave', () => {
      s.eyeHover = false;
      setLook(0, 0);
    });
  }

  applyLayout(s) {
    const host = s.view.containerEl;
    const content = host.querySelector('.view-content') || host;
    let slot = content.querySelector('.vm-toolbar-slot');
    if (!slot) {
      slot = document.createElement('div');
      slot.className = 'vm-toolbar-slot';
      content.classList.add('vm-overlay-host');
      content.prepend(slot);
      s.ownedSlot = slot;
    }
    if (s.bar.parentElement !== slot) slot.append(s.bar);
    s.overLight = !host.ownerDocument.body.classList.contains('theme-dark');
    s.bar.dataset.overLight = s.overLight ? '1' : '0';
    this.alignBarToPicture(s);
    this.fitBar(s);
  }

  /**
   * Position the toolbar at the top edge of the actual video image, not at the top edge of view-content.
   *
   * This alignment is required because object-fit: contain may leave black bars inside the video element.
   * For example, a 656x680 video element displaying a 640x360 source can leave 156 px letterboxes above and below.
   * The actual image may therefore occupy a much smaller vertical region than the element.
   * The toolbar and actual image do not overlap; refraction samples only the white background or letterbox area.
   * Sampling the toolbar over a white background or black letterbox produces no visible video refraction.
   *
   * The issue is not the refraction algorithm; the toolbar has no video pixels beneath its sampling area.
   * The refraction layer has no video pixels beneath its sampling region.
   *
   * Apply this adjustment only to local video elements; webview content already fills its capture area.
   // A completed drain invocation does not imply that every queued job completed successfully.
   */
  alignBarToPicture(s) {
    const bar = s.bar;
    if (!bar) return;
    const video = s.view?.containerEl?.querySelector?.('video');
    if (!video) {
      // For webviews, clear any inline positioning left by the local-video path and restore the CSS top position.
      if (bar.style.top) bar.style.removeProperty('top');
      return;
    }
    const slot = bar.parentElement;
    if (!slot) return;
    const videoRect = video.getBoundingClientRect();
    const slotRect = slot.getBoundingClientRect();
    if (!videoRect.height || !slotRect.height) return;

    const natural = this.naturalPictureRect(video, videoRect);
    if (!natural) return;

    // Place the toolbar slightly inside the image's top edge so the entire warp sampling region stays within the video.
    const inset = 10;
    const desiredViewportY = natural.top + inset;
    // Convert the target position to an offset relative to the positioning slot.
    const top = Math.round(desiredViewportY - slotRect.top);
    // Clamp the position to the slot bounds to avoid overflow clipping or overlap with adjacent content.
    const maxTop = Math.max(0, Math.round(slotRect.height - bar.getBoundingClientRect().height - 2));
    const clamped = Math.max(0, Math.min(top, maxTop));
    bar.style.top = `${clamped}px`;
  }

  /**
   * Return the rectangle occupied by the actual video image, accounting for object-fit letterboxing.
   *
   * glass.js owns this logic so it can be covered by unit tests; this method only forwards the required values.
   * Keep this calculation in glass.js so unit tests can cover it directly; this method only forwards values.
   *
   * Do not spread the video element: videoWidth/videoHeight are prototype getters and would be omitted.
   * Passing undefined dimensions would silently break image alignment; pass a minimal explicit object instead.
   * Pass a minimal explicit shape object instead of spreading the DOM video element.
   */
  naturalPictureRect(video, rect) {
    if (!video) return null;
    const fit = video.ownerDocument?.defaultView?.getComputedStyle?.(video)?.objectFit || 'contain';
    return naturalPictureRect({
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      objectFit: fit,
    }, rect);
  }

  /** Rebuild the glass layer after appearance changes; sync only mounts and redraws it. */
  reapplyStyle() {
    for (const s of this.sessions.values()) {
      if (!s.bar || !s.bar.isConnected) continue;
      s.fitWidths = null; // 主题字体 / CSS 变量变化后重新测量一次
      this.applyLayout(s);
      this.applyGlass(s);
      this.paint(s);
    }
  }

  /**
   * Adapt the toolbar width to the available media-pane width.
   *
   * A split pane may leave only 290 px for video while the full toolbar requires 350 px.
   * Overflow clipping can make the toolbar appear cut off on the left.
   *
   * Move through compact layouts until the toolbar fits the actual container width.
   * Comparing thresholds against the full width after shrinking can prevent the toolbar from expanding again.
   */
  fitBar(s) {
    const bar = s.bar;
    if (!bar) return;
    const parent = bar.parentElement;
    if (!parent) return;
    const avail = parent.clientWidth || parent.getBoundingClientRect().width || 0;
    if (avail <= 0) {
      // A hidden/zero-width host has no valid measurements to cache. Keep the
      // toolbar in its smallest state and measure again when the pane is visible.
      bar.dataset.fit = 'micro';
      s.fit = 'micro';
      return;
    }

    // Measure width only on first mount or CSS changes; ResizeObserver callbacks then perform numeric comparisons only.
    // The previous implementation repeatedly wrote data-fit and read offsetWidth five times per resize, forcing synchronous layout.
    if (!s.fitWidths) {
      const previous = bar.dataset.fit || 'full';
      const widths = Object.create(null);
      for (const step of ['full', 'compact', 'tight', 'mini', 'micro']) {
        bar.dataset.fit = step;
        widths[step] = Math.max(bar.offsetWidth, bar.scrollWidth);
      }
      bar.dataset.fit = previous;
      s.fitWidths = widths;
    }
    const chosen = chooseFitStep(avail, s.fitWidths, 12);
    bar.dataset.fit = chosen;
    s.fit = chosen;
  }

  invalidateGuestGlass(s, clearPanel = true) {
    s.glassEpoch = (s.glassEpoch || 0) + 1;
    s.glassNext = null;
    s.barGlassCapture?.then(() => s.barWarp?.querySelector('canvas')?.remove());
    s.panelGlassCapture?.then(() => s.panel?.querySelector('.vm-glass-warp canvas')?.remove());
    s.barWarp?.querySelector('canvas')?.remove();
    if (clearPanel) s.panel?.querySelector('.vm-glass-warp canvas')?.remove();
  }

  refreshGuestGlass(s) {
    if (this.settings.style !== 'liquid' || this.unloading) return;
    const guest = s.view.containerEl.querySelector('webview');
    // Local vault videos have no webview; use the video element to sample pixels for refraction.
    // Without this path, local video would show only a CSS blur rather than real refraction.
    // Users explicitly require real refraction to be distinguishable from ordinary blur (Issue #22).
    if (!guest) {
      const video = s.view.containerEl.querySelector('video');
      if (!video) return;
      if (video.ownerDocument.defaultView.matchMedia('(prefers-reduced-transparency: reduce)').matches) return;
      // The toolbar is always visible, so refraction cannot depend on pointer hover alone.
      // The default target is the toolbar; switch to the panel layer only while the panel is open.
      // Use the panel as the refraction target only while it is open; otherwise keep the toolbar as the target.
      const target = s.panel ? 'panel' : 'bar';
      const warp = target === 'panel' ? s.panel.querySelector('.vm-glass-warp') : s.barWarp;
      if (!warp) return;
      const epoch = s.glassEpoch;
      const currentWarp = () => (s.panel ? s.panel.querySelector('.vm-glass-warp') : s.barWarp);
      const isCurrent = () => !this.unloading && this.settings.style === 'liquid'
        && s.glassEpoch === epoch && currentWarp() === warp
        && s.view.containerEl.querySelector('video') === video && video.isConnected;
      const captureKey = target === 'panel' ? 'panelGlassCapture' : 'barGlassCapture';
      if (s.glassCapture) {
        if (s.glassTarget !== warp) s.glassNext = target;
        return;
      }
      s.glassTarget = warp;
      const capture = paintVideoEdges(warp, video, isCurrent)
        .then((result) => {
          /*
           * Choose text contrast from the actual sampled image luminance.
           *
           * The previous overLight flag considered only the Obsidian theme, leaving dark text over dark video in light themes.
           * Dark text became nearly invisible over dark red video frames.
           * This made the disabled label almost invisible when placed over a dark red video frame.
           *
           * A luminance threshold of 0.55 distinguishes dark backgrounds and switches to light text.
           * This threshold favors readable text over dark video imagery while avoiding low contrast on mid-tone backgrounds.
           * The slightly higher threshold keeps text bright enough over dark video content.
           */
          if (target === 'bar' && result && typeof result.luminance === 'number') {
            const dark = result.luminance < 0.55;
            s.barTextDark = dark;
            if (s.bar) s.bar.dataset.overLight = dark ? '0' : '1';
          }
          return result;
        })
        .catch(() => false)
        .finally(() => {
          if (s[captureKey] === capture) s[captureKey] = null;
          if (s.glassCapture === capture) s.glassCapture = s.glassTarget = null;
          const next = s.glassNext;
          s.glassNext = null;
          if (next) this.refreshGuestGlass(s);
        });
      s[captureKey] = s.glassCapture = capture;
      return;
    }
    if (!this.playerCapture.trustedGuest(guest)) return;
    if (guest.ownerDocument.defaultView.matchMedia('(prefers-reduced-transparency: reduce)').matches) return;
    // As with local video, the toolbar is always visible; the default refraction target is the bar.
    // Do not fall back to CSS blur just because the pointer is not hovering.
    const target = s.panel ? 'panel' : 'bar';
    const warp = target === 'panel' ? s.panel.querySelector('.vm-glass-warp') : s.barWarp;
    if (!warp) return;
    let source;
    try { source = guest.getURL(); } catch (_) { return; }
    const epoch = s.glassEpoch;
    const currentWarp = () => (s.panel ? s.panel.querySelector('.vm-glass-warp') : s.barWarp);
    const isCurrent = () => !this.unloading && this.settings.style === 'liquid'
      && s.glassEpoch === epoch && currentWarp() === warp
      && s.view.containerEl.querySelector('webview') === guest && guest.isConnected && guest.getURL() === source;
    const captureKey = target === 'panel' ? 'panelGlassCapture' : 'barGlassCapture';
    if (s.glassCapture) {
      if (s.glassTarget !== warp) s.glassNext = target;
      return;
    }
    s.glassTarget = warp;
    const capture = paintGuestEdges(warp, guest, this.capture.webContentsFor(s.view), isCurrent)
      .catch(() => false)
      .finally(() => {
        if (s[captureKey] === capture) s[captureKey] = null;
        if (s.glassCapture === capture) s.glassCapture = s.glassTarget = null;
        const next = s.glassNext;
        s.glassNext = null;
        if (next) this.refreshGuestGlass(s);
      });
    s[captureKey] = s.glassCapture = capture;
  }

  applyGlass(s) {
    const light = s.overLight !== false ? '1' : '0';
    if (s.bar) s.bar.dataset.overLight = light;
    if (s.panel) s.panel.dataset.overLight = light;
  }

  /** Update only the status text (used by the 1 Hz countdown) to avoid re-rendering the whole toolbar. */
  paintStatus(s) {
    const bar = s.bar;
    if (!bar) return;
    if (s.statusEl) {
      const statusText = String(s.label || (s.enabled ? '跟随中' : '未开启'));
      s.statusEl.textContent = statusText;
      // CSS may ellipsize the visible label in a narrow pane; keep the full
      // dynamic status available to pointer users and assistive technology.
      s.statusEl.title = statusText;
      s.statusEl.setAttribute('aria-label', statusText);
    }
    if (s.subEl) {
      const bits = [];
      if (Number.isFinite(s.lastWriteAt)) bits.push(`上次 ${L.formatTime(s.lastWriteAt)}`);
      // Show the persisted queue length: it means the segment is safely captured but has not yet become a note.
      // Without this indicator, users may assume capture is not working and start follow again.
      const queued = this.lastPipelineState?.pipeline?.pending;
      if (Number.isFinite(queued) && queued > 0) bits.push(`待整理 ${queued} 段`);
      // Capture-side backpressure is the only state that degrades visual sampling; report it separately from pending note generation.
      if (Number.isFinite(s.pendingSegments) && s.pendingSegments > 0) bits.push(`采集中断 ${s.pendingSegments} 段`);
      const subText = bits.join(' · ');
      s.subEl.textContent = subText;
      // The secondary line is also ellipsized by CSS, so expose its full text.
      s.subEl.title = subText;
      if (subText) s.subEl.setAttribute('aria-label', subText);
      else s.subEl.removeAttribute('aria-label');
    }
  }

  /**
   * Collapse into the Fairy icon and a compact follow-status strip.
   * Set data-collapsed on the bar; CSS hides the timeline, secondary icons, and subtitle.
   * Keep the eye and status indicator visible so clicking the status bar can restore the full toolbar.
   */
  collapseBar(s) {
    if (!s.bar || s.collapsed) return;
    if (!s.enabled || s.panel) return;
    s.collapsed = true;
    s.bar.dataset.collapsed = '1';
    s.bar.dataset.collapseMode = this.settings.collapseMode;
    s.statusEl.tabIndex = this.settings.collapseMode === 'status' ? 0 : -1;
    this.applyGlass(s);
  }

  expandBar(s) {
    if (!s.bar) return;
    s.lastInteractAt = Date.now();
    if (!s.collapsed) return;
    s.collapsed = false;
    s.bar.dataset.collapsed = '0';
    s.statusEl.tabIndex = -1;
    this.applyGlass(s);
  }

  paint(s) {
    const bar = s.bar;
    if (!bar) return;
    this.syncStatusBar();
    bar.dataset.style = this.settings.style;
    bar.dataset.phase = s.phase || 'idle';

    const on = Boolean(s.enabled);
    if (!on) this.expandBar(s);
    if (s.recEl) {
      s.recEl.setAttribute('aria-checked', String(on));
      s.recEl.dataset.on = on ? '1' : '0';
      s.recEl.title = on ? '停止跟随' : '开始跟随';
      if (on) s.startFairy?.();
      else s.stopFairy?.();
    }

    if (s.stepperEl) s.stepperEl.textContent = `${recordInterval(this.settings.recordIntervalSec)}s`;
    this.paintStatus(s);
    if (s.panel) s.panel.dataset.style = this.settings.style;
  }
  toggle(s) {
    if (s.enabled || s.phase === 'checking') this.stop(s);
    else this.start(s);
  }

  /** Status-bar label: show the entry point when idle and 
  syncStatusBar() {
    const el = this.statusBarEl;
    if (!el) return;
    const active = [...(this.sessions instanceof Map ? this.sessions : new Map()).values()].find((item) => item.enabled);
    const anyView = this.allMediaViews().length > 0;
    if (active) {
      const runtime = classifyFollowSession(active, { intervalSeconds: this.settings.recordIntervalSec });
      const waiting = runtime.phase === 'waiting-first-capture';
      const degraded = ['sample-stalled', 'first-capture-timeout', 'degraded'].includes(runtime.phase);
      el.setText(waiting ? '等待首段 · 点此停止'
        : degraded ? '跟随需处理 · 点此停止'
          : runtime.phase === 'paused' ? '跟随暂停 · 点此停止'
            : '跟随中 · 点此停止');
      el.setAttribute('aria-label', `Video Margin：${runtime.reason}；点击停止`);
      el.dataset.state = 'on';
    } else if (anyView) {
      el.setText('Video Margin · 开始跟随');
      el.setAttribute('aria-label', 'Video Margin 已就绪，点击开始跟随');
      el.dataset.state = 'ready';
    } else {
      el.setText('Video Margin');
      el.setAttribute('aria-label', '打开 Video Margin 工作台');
      el.dataset.state = 'idle';
    }
  }

  /** Status-bar click behavior: stop when following, start when a media view is active, or open the workspace otherwise. */
  statusBarClick() {
    const active = [...this.sessions.values()].find((item) => item.enabled);
    if (active) { this.stop(active); return; }
    const view = this.allMediaViews()[0] || null;
    if (view) {
      const session = this.sessionFor(view);
      if (session) { this.start(session); return; }
    }
    void this.activateHomeView();
  }

  rejectStart(s, result) {
    s.enabled = false;
    s.phase = result.code === 'nokey' ? 'nokey' : 'error';
    s.label = result.message;
    this.paint(s);
    new Notice(result.message);
  }

  async start(s) {
    // Prevent concurrent starts while checking so two calls cannot create separate FollowSession instances.
    //
    // The checking state must recover if a selector fails to open or never settles.
    // Otherwise the state remains stuck and every subsequent start attempt returns immediately.
    // Users experience this as an unresponsive plugin.
    // Expire the previous check after a bounded interval so the user can start again.
    if (s.phase === 'checking') {
      const age = Date.now() - (s.phaseAt || 0);
      if (age < START_CHECKING_TIMEOUT_MS) return;
      s.phase = 'idle';
      s.label = '';
      this.paint(s);
    }
    if (s.enabled || s.follow?.draining || s.choosingNote) return;
    const token = s.runToken = (s.runToken || 0) + 1;
    s.phase = 'checking';
    s.phaseAt = Date.now();
    s.label = '检查中…';
    this.paint(s);
    const view = s.view;
    const identify = () => {
      const meta = this.media.meta(view);
      return { key: this.media.identity(meta), meta };
    };
    try {
      // A season URL does not identify the currently playing Cheese episode.
      // Resolve it before creating a note; last_ep_id alone is only a resume hint.
      const initialMeta = this.media.meta(view);
      const initialVideoKey = L.videoKey(initialMeta?.video || '');
      if (initialVideoKey.startsWith('bilibili:cheese:')) {
        const resolved = await this.media.cheeseParams(view, initialMeta, initialVideoKey);
        if (token !== s.runToken) return;
        if (!resolved || resolved.cheese?.guessed) {
          return this.rejectStart(s, {
            message: '无法确认当前播放的付费课程集数。请打开明确的 /cheese/play/ep… 单集链接后再开始跟随，避免把其他集的内容写入同一篇笔记。',
          });
        }
        if (resolved.cheese.purchase !== 'purchased') {
          return this.rejectStart(s, {
            message: resolved.cheese.purchase === 'preview-only'
              ? 'B 站确认这集仅可试看，不能按完整课程生成笔记；购买后再开始跟随。'
              : 'B 站暂未确认这集已购买。为避免把试看内容误记为完整课程，请确认购买状态后重试。',
          });
        }
      }
      const base = L.preflightReason({
        hasKey: Boolean(this.model.key()), model: this.settings.model,
        withImages: this.settings.withImages, hasFile: true, hasView: view.containerEl.isConnected,
      });
      if (!base.ok) return this.rejectStart(s, base);
      const probe = await this.model.probe();
      if (token !== s.runToken) return;
      if (!probe.ok) return this.rejectStart(s, probe);
      const source = identify();
      // Note binding may open a separate picker. The toolbar should not continue to show 
      checking while the picker is waiting for user input.
      // Determine whether this invocation will actually ask the user and show the matching status.
      const willAsk = this.needsNoteChoice(view, source.meta);
      if (willAsk) {
        s.phase = 'choosing';
        s.label = '请在上方选择笔记…';
        this.paint(s);
      }
      const binding = source.key && await this.bindSource(view, source, true);
      if (token !== s.runToken) return;
      // If the user closes the picker without selecting a note, return to retryable idle instead of leaving the session in choosing.
      if (!binding || identify().key !== source.key) {
        s.phase = 'idle';
        s.label = '已取消';
        this.paint(s);
        return this.rejectStart(s, { message: '请打开视频并选择目标笔记' });
      }
      // Each start action creates a new viewing session.
      //
      // A binding object is shared across segments and may retain a sessionId from the previous follow run.
      // Clear the old value before creating the new FollowSession; otherwise every new segment could inherit the previous session identity.
      // Reusing the old ID would attach the previous session identity to every new segment.
      // Clear the stale ID, create the session, then explicitly assign the new identity.
      if (binding) delete binding.sessionId;
      const followSessionId = `sess:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const follow = new FollowSession({
        identify,
        bind: (next) => this.bindSource(view, next, true),
        snapshot: (force) => this.playerCapture.snapshot(view, {
          // When capture backpressure is active, stop sampling new frames rather than discarding already captured segments.
          // Keep the capture clock running so segment boundaries and the timeline remain accurate.
          frame: !follow.backpressured, force, audio: this.settings.asrFallback, scene: this.settings.adaptiveInterval,
          maxWidth: this.settings.frameMaxWidth, quality: this.settings.imageQuality,
        }, this.capture.contentsForCapture(view)),
        audio: (from, to) => this.playerCapture.audio(view, from, to),
        resetAudio: () => this.playerCapture.audio(view, 0, 0, true).catch(() => {}),
        // Refresh the actual playing Bilibili part before sampling; the URL may lag by about 1.5 seconds during automatic part changes.
        // Without this refresh, new-part frames and subtitles could be attributed to the previous part.
        onBeforeSample: () => this.media.refreshPlayedPart(view),
        // Capture has one responsibility: turn evidence into a persisted job.
        //
        // The previous generate path combined capture, an immediate model request, and note writing.
        // A slow model request blocked capture, and a full queue could drop the segment.
        // The legacy queue had a 12-segment limit and rejected further captures as generation backlog.
        // Capture and generation are now decoupled: persistence is local and does not require a network request.
        // Model latency affects when the note is finished, not whether the segment has been safely recorded.
        //
        // Both persistence and generation still use the same coordinator; there is no second note-writing entry point.
        persist: (job) => this.persistSegment(job),
        report: (state) => {
          if (s.follow === follow && !this.unloading) this.reportFollow(s, state);
          if (state.generating === false && follow.stopped) this.followers.delete(follow);
        },

        // ASR enablement is independent of which pipeline writes the note.
        //
        // Do not gate audio capture on pipeline selection; the previous condition disabled audio whenever pipeline 2.0 was active.
        // That left subtitle-free lessons with screenshots only, without notifying the user.
        // That would turn a capture limitation into product behavior without telling the user.
        // Subtitle-free lessons would silently degrade to screenshots even when the user enabled audio transcription.
        // Audio now enters EvidenceBundle for persistence and transcription, following the user's setting.
        speechEnabled: () => this.settings.asrFallback === true,
        intervalSeconds: () => this.settings.recordIntervalSec,
        adaptive: () => this.settings.adaptiveInterval,
        sessionId: followSessionId,
        // Retry Bilibili subtitle retrieval once before settling the segment so a transient failure does not leave the entire lesson without subtitles.
        onBeforeSettle: (binding) => this.ensureSubtitles(binding),
        onEnded: (snapshot, outcome) => { void this.handleFollowEnded(follow, snapshot, outcome); },
      });
      follow.binding = binding;
      this.followers.add(follow);
      s.follow = follow;
      s.enabled = true;
      s.startedAt = Date.now();
      s.lastSampleAttemptAt = null;
      s.lastReportAt = null;
      s.lastPersistAt = null;
      s.lastPersistMediaAt = null;
      s.lastPlaying = null;
      s.phase = 'waiting-first-capture';
      s.label = '已启动，等待首段';
      this.expandBar(s);
      this.paint(s);
      await this.openNoteFor(view, { file: binding.file });
    } catch (error) {
      if (token === s.runToken) {
        this.stop(s);
        this.rejectStart(s, { message: `启动失败：${this.short(error)}` });
      }
    }
  }

  /**
   * Predict whether this follow start will open the note picker.
   *
   * This affects only the toolbar label (checking vs. choose a note);
   * noteFileFor() remains the single source of truth for note selection.
   *
   * This method belongs to the host plugin, so use this.app rather than this.plugin.app.
   * this.plugin.app is the adapter-layer access pattern, not the plugin's own API.
   *
   * Using this.plugin.app throws a TypeError; the catch below would misclassify it as a failed prediction.
   This would throw a TypeError that the catch below would misclassify as a failed prediction.
   * The picker would be required while the toolbar remained stuck on the checking label.
   */
  needsNoteChoice(view, meta) {
    try {
      if (!this.media.identity(meta)) return false;
      const key = this.media.noteKey(meta);
      const app = this.app;
      // Legacy settings may not contain noteBindings; Object.hasOwn(undefined) would throw.
      // This is only a label prediction and must never interrupt follow startup.
      const bindings = this.settings?.noteBindings || {};
      const hasExplicit = Object.hasOwn(bindings, key);
      if (hasExplicit && app.vault.getFileByPath(bindings[key] || '')?.extension === 'md') return false;
      const cached = this.media.noteBindings?.get?.(key);
      if (cached && app.vault.getFileByPath(cached.path) === cached) return false;
      if (this.settings?.autoCreateNotes) {
        const files = app.vault.getMarkdownFiles();
        const exact = files.filter((file) => {
          const fm = app.metadataCache.getFileCache(file)?.frontmatter;
          return this.media.noteKey({ video: fm?.video || fm?.media || fm?.src }) === key;
        });
        // Match noteFileFor(): create a note automatically when there are no candidates and no path collision.
        // Without notePathCollision(), the toolbar could promise automatic creation while the code opens the picker.
        if (!exact.length && !this.media.notePathCollision(meta)) return false;
      }
      return true;
    } catch (_) {
      // If prediction fails, keep the existing label rather than letting a cosmetic message interrupt startup.
      // Record the exception because this catch once hid a real this.plugin/TypeError bug.
      // Keep the failure visible to diagnostics instead of swallowing it silently.
      if (!this.needsNoteChoiceErrors) this.needsNoteChoiceErrors = [];
      this.needsNoteChoiceErrors.push(_);
      if (this.needsNoteChoiceErrors.length > 10) this.needsNoteChoiceErrors.shift();
      return false;
    }
  }

  async bindSource(view, { key, meta }, choose) {
    // Use the API title when creating a note; the DOM title may briefly belong to the previous video after in-site navigation.
    let chosenMeta = meta;
    if (this.media.noteTitleFor) {
      const apiTitle = await this.media.noteTitleFor(view, meta).catch(() => '');
      if (apiTitle) chosenMeta = { ...meta, title: apiTitle };
    }
    const file = await this.media.noteFileFor(view, { choose, meta: chosenMeta });
    if (!file || this.media.identity(this.media.meta(view)) !== key) return null;    const binding = { key, meta, file, cues: [], subtitleStatus: 'loading' };
    // Category, uploader, and description help the model choose between explanatory and record-style note organization.
    binding.videoMeta = this.media.videoMeta ? this.media.videoMeta(view, meta) : Promise.resolve(null);
    binding.subtitles = (this.settings.useSubtitles ? this.media.cues(view, meta) : Promise.resolve([]))
      .then((cues) => {
        binding.cues = L.dedupeCues(cues);
        binding.subtitleStatus = cues.status || (binding.cues.length ? 'available' : 'empty');
        binding.subtitleAttemptedAt = Date.now();
        // When the full course transcript is available, prime the course outline so the first segment can use it.
        this.primeCourseOutline(binding);
      }).catch(() => {
        binding.subtitleStatus = 'error';
        binding.subtitleAttemptedAt = Date.now();
      });
    return binding;
  }

  /**
   * Retry subtitle retrieval only after a source has been bound.
   *
   * Initial subtitle retrieval runs once during bindSource(), but the Bilibili API can intermittently return no track, unrelated subtitles, or a timeout.
   The Bilibili API may return no subtitle track, unrelated subtitles, or a timeout; a recent sample failed two of five times.
   * Treating one failed attempt as permanent would make all later segments fall back to screenshots only.
   * Users would see a video with no subtitles even though the initial failure was transient.
   *
   * Retry only while subtitles are still missing and apply a cooldown per binding.
   * Do not issue another subtitle request on every capture tick.
   */
  async ensureSubtitles(binding) {
    if (!this.settings.useSubtitles) return;
    if (!binding || binding.cues?.length) return;
    const now = Date.now();
    const last = binding.subtitleAttemptedAt || 0;
    // Retry at most every 20 seconds; the Bilibili subtitle endpoint itself caches responses for 15 seconds.
    if (now - last < 20000) return;
    binding.subtitleAttemptedAt = now;
    try {
      // Clear the subtitle cache to force a new request instead of reusing the previous failed 15-second cache entry.
      this.media.subtitleRequests?.delete?.(binding.key);
      const cues = await this.media.cues(this.viewOfBinding(binding) || undefined, binding.meta);
      const list = L.dedupeCues(cues);
      if (list.length) {
        binding.cues = list;
        binding.subtitleStatus = cues.status || 'available';
      } else {
        binding.subtitleStatus = cues.status || 'empty';
      }
    } catch (_) {
      binding.subtitleStatus = 'error';
    }
  }

  /** Find the media view associated with a binding; subtitle retrieval needs the webview instance. */
  viewOfBinding(binding) {
    // allMediaViews() returns an array of view objects, not wrappers shaped as { view }.
    // Incorrect destructuring would silently produce undefined and prevent subtitle retrieval.
    // This kind of mismatch may not throw; it simply makes the feature appear inactive.
    for (const view of this.media.allMediaViews?.() ?? []) {
      try {
        if (this.media.identity(this.media.meta(view)) === binding.key) return view;
      } catch (_) { /* 视图可能正在销毁 */ }
    }
    return null;
  }

  stop(s) {
    s.runToken = (s.runToken || 0) + 1;
    s.enabled = false;
    s.follow?.stop();
    if (!s.follow?.draining) this.followers.delete(s.follow);
    s.phase = s.follow?.draining ? 'sending' : 'idle';
    s.label = s.follow?.draining ? '正在结算尾段…' : '已停止';
    this.expandBar(s);
    this.paint(s);
  }

  tick() {
    for (const s of this.sessions.values()) {
      if (!s.enabled) continue;
      const idle = Number(this.settings.collapseAfterSec) * 1000;
      if (idle && !s.hoverBar && !s.bar?.contains(document.activeElement) && Date.now() - s.lastInteractAt >= idle) this.collapseBar(s);
      if (!s.follow) {
        s.phase = 'error';
        s.label = '跟随会话丢失';
        this.paint(s);
        continue;
      }
      void Promise.resolve(s.follow.sample())
        .catch((error) => this.reportFollow(s, { error }))
        .finally(() => { s.lastSampleAttemptAt = Date.now(); });
    }
    // Refresh glass refraction as the video changes rather than capturing only one frame.
    //
    // Cover two runtime cases:
    // 1. Reused views do not rerun mount(), so do not rely on a one-time capture.
    // 2. A one-time sample becomes stale while playback continues.
    // Stale samples misalign the refracted edges with the current video image.
    // A real run showed playback advancing from 2.5 s to 5.0 s while the refraction pixels remained unchanged.
    //
    // Throttle to one sample every 500 ms and redraw only during playback.
    // A paused frame does not change; redrawing only wastes CPU and pixel-capture work.
    if (this.settings.style === 'liquid') {
      for (const s of this.sessions.values()) {
        if (!s.bar?.isConnected || s.bar.getBoundingClientRect().width <= 0) continue;
        const video = s.view?.containerEl?.querySelector?.('video');
        const guest = s.view?.containerEl?.querySelector?.('webview');
        /*
         * Recalculate layout alignment on each sample rather than only once in applyLayout().
         *
         * Letterbox geometry becomes known only after the video metadata loads.
         * For example, the visible image top may move to y=245 after object-fit: contain is applied.
         * If applyLayout() ran before metadata was available, videoHeight was zero and alignment was skipped with no automatic retry.
         * The toolbar could then remain at the container top and sample the white background instead of video pixels.
         */
        if (video && video.videoHeight > 0) this.alignBarToPicture(s);
        // Local video: refresh only during playback; preserve the existing canvas while paused or when no video is present.
        if (video && (video.paused || video.ended)) {
          if (s.barWarp?.querySelector?.('canvas')) continue;
        }
        // Webviews do not expose a reliable playback signal; sampling on every tick would be expensive.
        // Treat an existing canvas as already sampled and let hover/panel interactions trigger updates.
        if (!video && guest && s.barWarp?.querySelector?.('canvas')) continue;
        this.refreshGuestGlass(s);
      }
    }
  }

  async step(s) {
    if (!s.enabled) await this.start(s);
    if (s.enabled) s.follow.captureNow();
  }

  /**
   * Map follow state to toolbar labels.
   *
   * Capture and generation are independent paths, so expose their states separately:
   * Capture-side backpressure (segments waiting in memory) means frames are at risk of being dropped.
   * Generation backlog (persisted queue length) means notes are not finished yet, but evidence is not lost.
   * Combining them would hide the only state that can lose captured classroom evidence.
   */
  reportFollow(s, state) {
    if (state.position !== undefined) {
      s.now = state.position;
      s.duration = state.duration;
      s.lastPosition = state.position;
      s.lastPlaying = state.playing;
      s.lastReportAt = Date.now();
      if (!s.follow.draining && s.phase !== 'error') {
        if (!state.playing) { s.phase = 'paused'; s.label = '播放已暂停'; }
        else if (s.phase === 'paused') {
          s.phase = s.lastPersistAt ? 'armed' : 'waiting-first-capture';
          s.label = s.lastPersistAt ? '等待记录间隔' : '已启动，等待首段';
        }
      }
    }
    if (state.backpressure !== undefined) s.pendingSegments = state.backpressure;
    if (state.generating) {
      s.phase = 'sending';
      s.label = state.pending ? `整理中 · 待处理 ${state.pending}` : '整理中…';
    }
    if (state.error) {
      s.phase = 'error';
      // Persistence failure requires immediate action to avoid losing evidence; generation failure can usually wait for retry.
      s.label = `本段未保存 · ${this.shortCode(L.errorCode(state.error))}`;
    }
    if (state.persisted !== undefined) {
      s.phase = s.enabled ? 'armed' : 'idle';
      s.lastPersistAt = Date.now();
      s.lastPersistMediaAt = state.persisted;
      s.label = `已保存 ${L.formatTime(state.persisted)} · ${state.source}`;
    }
    if (state.written !== undefined) {
      s.phase = s.enabled ? 'armed' : 'idle';
      s.lastWriteAt = state.written;
      s.label = `已记 ${L.formatTime(state.written)} · ${state.source}`;
    }
    this.paint(s);
  }

  /**
   * Persist and enqueue a captured segment without making a model request.
   *
   * Capture and generation are separate because model latency must not block the capture queue.
   * When the two paths were coupled, slow generation filled the queue and dropped segments.
   * Whether evidence was captured and when it becomes a note are separate concerns.
   * Capture guarantees evidence retention; generation controls processing throughput.
   * Letting network conditions decide whether a lesson is retained is unacceptable.
   *
   * This method converts the segment, persists evidence (frames/audio), and enqueues the job.
   * pumpGeneration() later processes persisted jobs; slow generation only delays the note.
   *
   @returns {Promise<string>} Evidence-source label used by the UI
   */
  async persistSegment(job, signal) {
    if (!this.pipeline2) throw new Error(describePipelineLink(this.pipelineLink, { vaultName: this.app?.vault?.getName?.() }).title);
    // toSegment() is async because it must resolve the job.audio Promise.
    // Without await, segment would itself be a Promise and later code would treat it as an object.
    const segment = await captureBridge.toSegment(job, {
      durationMs: this.durationMsOf(job),
      nowMs: Date.now(),
    });

    if (signal?.aborted) throw new Error('用户取消');
    const ingested = await this.pipeline2.coordinator.ingest(segment);
    const { bundle, job: queued } = ingested;

    // Short-circuit when the course interval has already been written; do not persist, enqueue, or request the model again.
    // A repeated view is a normal outcome, not a failure; make the already-recorded state visible to the user.
    // Silent no-op behavior could otherwise look like the plugin did nothing.
    // This branch has no new job, so it cannot be interpreted through a job status.
    if (ingested.covered) {
      new Notice('这一段已经记过，本次重播不重复写入');
      return '已覆盖 · 未重复写入';
    }

    // A drifted replay may match an already queued/generating task rather than
    // a committed coverage record. Do not enqueue or spend model quota again.
    if (ingested.inFlight) {
      const activeStatus = ingested.job?.status || 'processing';
      new Notice(`这一段已有任务正在处理中（${activeStatus}），本次不重复采集或生成`);
      return '处理中 · 未重复入队';
    }

    // Exact job IDs can still resolve to terminal tasks. Surface their real state:
    // BLOCKED/FAILED need recovery; CANCELLED is not successful coverage.
    if (ingested.needsAttention) {
      const status = ingested.job?.status || 'unknown';
      new Notice(`这一段已有任务处于 ${status}，没有当作已完成；请在任务队列中恢复或检查`);
      return `需要处理 · ${status}`;
    }

    // Do not guess a destination when no note is bound; keep the job persisted until the user binds it.
    if (queued?.status === JOB_STATUS.PERSISTED) {
      new Notice('这一段已保存，但还没有绑定目标笔记；绑定后会自动补齐');
    }

    // Start the background generation pump after persistence. Capture and generation are independent asynchronous paths.
    // A slow pump increases the persisted queue but does not block capture; queued jobs survive plugin restarts.
    this.pumpGeneration(signal);
    return this.evidenceLabel(segment, bundle);
  }

  /**
   * Background generation pump: read due jobs from the persistent ledger, then
   * generate and commit them one at a time.
   *
   * This pump is fully decoupled from capture. It works from the disk-backed ledger,
   * not an in-memory capture queue, so plugin reloads, stopped follow sessions, and
   * closed media views do not lose unfinished segments.
   *
   * It is single-concurrency and idempotent: only one pump runs at a time, and
   * concurrent calls await the same Promise. Failures do not propagate into capture;
   * capture already succeeded, while generation outcome is recorded on the job.
   */
  pumpGeneration(signal = null) {
    if (!this.pipeline2) return null;
    if (this.generationPump) return this.generationPump;
    const run = (async () => {
      try {
        // drain() selects the oldest eligible job by createdAtMs and respects REQUEUE backoff.
        const summary = await this.pipeline2.drain({ signal: signal || undefined });
        for (const result of summary.results || []) {
          if (result.ok) this.afterSegmentCommitted(result.jobId, signal);
          else if (result.status === JOB_STATUS.BLOCKED) {
            new Notice(`有片段已保留待处理：${this.short({ message: result.reason || '' })}`, 6000);
          }
        }
        return summary;
      } catch (error) {
        // Record pump-level failures. The pump is no longer attached to capture, so a silent failure would leave notes unwritten forever.
        console.warn('[video-margin] 生成泵异常', error);
        if (!this.unloading) new Notice(`生成队列处理失败：${this.short(error)}`, 8000);
        return null;
      } finally {
        this.generationPump = null;
      }
    })();
    this.generationPump = run;
    return run;
  }

  /** Compatibility entry point for legacy callers: persist the segment, then await this pump cycle. */
  async ingestIntoSegment(job, signal) {
    const label = await this.persistSegment(job, signal);
    await this.pumpGeneration(signal);
    return label;
  }

  /**
   * Run post-commit side effects after a segment is written: daily-note linking and TTS.
   *
   * These operations previously lived only in the legacy generateSegment path. Move
   * them before removing that path so the migration does not silently remove features
   * users already rely on.
   *
   * Both side effects are non-blocking: their failure must not turn a committed note
   * into a failed job, but each failure must remain visible to the user.
   */

  /**
   * Prime the course outline after the full subtitle set is available.
   *
   * Planning during segment generation would use only the transcript ranges already
   * processed, leaving the first segment without a course-wide outline. Start planning
   * here without waiting; failure must not block follow.
   */
  primeCourseOutline(binding) {
    const coordinator = this.pipeline2?.coordinator;
    if (!coordinator || typeof coordinator.primeCourseOutline !== 'function') return;
    const cues = Array.isArray(binding?.cues) ? binding.cues : [];
    if (cues.length < 20) return;
    try {
      const task = Promise.resolve(binding?.videoMeta)
        .catch(() => null)
        .then((videoMeta) => coordinator.primeCourseOutline({
          courseId: String(binding?.key || '').split('#')[0],
          rows: cues,
          title: binding?.meta?.title || '',
          videoMeta,
        }));
      if (task && typeof task.catch === 'function') {
        task.catch((error) => this.notifyError('生成课程大纲', error, '不影响继续跟随'));
      }
    } catch (error) {
      this.notifyError('生成课程大纲', error, '不影响继续跟随');
    }
  }

  afterSegmentCommitted(jobId, signal) {
    if (signal?.aborted || this.unloading) return;
    if (!jobId) return;
    // All three post-commit actions require a destination note path; read it from the job ledger and skip when unavailable.
    // A partially completed side effect must not make a committed job look failed.
    const wantsFollowScrolled = this.settings.followScroll !== false;
    const wantsRollup = Number(this.settings.autoRollupEverySegments) > 0;
    if (!this.settings.linkDailyNotes && !this.settings.ttsEnabled && !wantsFollowScrolled && !wantsRollup) return;
    void this.pipeline2.jobStore.get(jobId).then((record) => {
      const targetPath = record?.targetPath ?? null;
      if (!targetPath) return;
      const file = this.app.vault.getAbstractFileByPath(targetPath);
      if (!file) return;

      if (wantsFollowScrolled) this.revealLatestSegment(file, signal);
      if (wantsRollup) {
        void this.maybeAutoRollup(record, signal).catch((error) => {
          console.warn('[video-margin] 整篇检查点整理失败', error);
        });
      }

      if (this.settings.linkDailyNotes) {
        void this.linkToDailyNote(file, signal).catch((error) => {
          if (!signal?.aborted && !this.unloading) this.notifyError('关联日记', error, '检查日记插件');
        });
      }
      if (this.settings.ttsEnabled) {
        void this.app.vault.cachedRead(file)
          .then((raw) => this.speak(raw))
          .catch((error) => {
            if (!this.unloading) this.notifyError('朗读', error, '检查语音设置');
          });
      }
    }).catch((error) => {
      // A ledger-read failure affects only post-commit side effects; keep the committed job state and record the error.
      if (!this.unloading) this.notifyError('收尾处理', error, '检查任务状态');
    });
  }

  /**
   * Roll up only paragraphs traceable to plugin drafts/assets. Any unknown
   * paragraph defers the checkpoint, because automatic full-note reordering
   * must never risk user-written text.
   */
  async maybeAutoRollup(record, signal = null) {
    if (!this.noteRollupService) return null;
    return this.noteRollupService.maybeRun({ record, settings: this.settings, signal });
  }

  /**
   * Scroll the newly written segment into view without stealing focus.
   *
   * During follow, the user may be operating the video (seeking or changing parts) or
   * reading another pane. Calling setActiveLeaf() or focus() would steal the keyboard
   * from the user, which is worse than not auto-scrolling.
   *
   * Use only the source-mode editor's own scroll API and never change activeLeaf:
   * - Do nothing when the editor leaf is not active.
   * - Detect manual upward scrolling from the actual viewport position, not only the
   *   cursor. Appending text does not move the cursor, and users may read older content
   *   while the cursor remains at the end.
   * - Reading mode has no reliable "scroll to this line" API, so skip it.
   */
  revealLatestSegment(file, signal) {
    if (signal?.aborted || this.unloading) return;
    const leaf = this.app.workspace.getLeavesOfType('markdown')
      .find((item) => item.view?.file?.path === file.path);
    if (!leaf) return;
    // The user is not working in this leaf; do not activate it just to scroll.
    if (this.app.workspace.activeLeaf !== leaf) return;
    const editor = leaf.view?.editor;
    if (!editor) return;
    try {
      const lastLine = Math.max(0, editor.lineCount() - 1);
      const cursorLine = Number(editor.getCursor?.()?.line);
      const cursorNearEnd = !Number.isFinite(cursorLine) || lastLine - cursorLine <= 20;

      // Use the viewport as the source of truth: do not interrupt the user while they are reading above the bottom.
      const info = editor.getScrollInfo?.();
      const totalHeight = editor.getDoc?.()?.height;
      const hasScrollInfo = info && Number.isFinite(info.top) && Number.isFinite(info.height) && Number.isFinite(totalHeight);
      if (hasScrollInfo) {
        const atBottom = info.top + info.height >= totalHeight - 24;
        if (!atBottom) return;
      } else if (!cursorNearEnd) {
        // Fall back to cursor position when scroll metrics are unavailable; this is weaker but better than no protection.
        return;
      }
      // Pass center=false to scroll only far enough to reveal the line; center=true would leave half a screen of blank space.
      // Scrolling does not move the cursor; this method never changes activeLeaf or explicitly focuses the editor.
      // This method never changes the active leaf or explicitly focuses the editor.
      editor.scrollIntoView({ from: { line: lastLine, ch: 0 }, to: { line: lastLine, ch: 0 } }, false);
    } catch (_) {
      // Scroll failures do not affect note persistence and should not interrupt the user.
    }
  }

  /** Return total video duration in milliseconds. Use zero when unavailable; the media fingerprint accepts zero and must not invent a duration. */
  durationMsOf(job) {
    const d = Number(job?.page?.last?.duration ?? job?.page?.first?.duration);
    return Number.isFinite(d) && d > 0 ? Math.round(d * 1000) : 0;
  }

  /**
   * Return a source label that distinguishes transcript evidence from other capture
   * sources. ASR is evidence like a screenshot, but less reliable than native subtitles.
   *
   * Labeling it only as a screenshot would hide that speech evidence exists; labeling
   * it as subtitles would incorrectly imply the text came directly from the instructor.
   */
  evidenceLabel(segment, bundle) {
    const hasText = Boolean(bundle?.subtitles?.length);
    const hasSpeech = Boolean(bundle?.transcripts?.length);
    const hasFrames = Boolean(bundle?.frames?.length);
    if (hasText && hasFrames) return '字幕＋截图';
    if (hasText) return '字幕';
    if (hasSpeech && hasFrames) return '转写＋截图';
    if (hasSpeech) return '语音转写';
    if (hasFrames && segment?.audio) return '截图 · 语音转写未完成';
    if (hasFrames) return '截图';
    return '无证据';
  }


  /** Map error codes to concise UI messages without exposing credential material. */
  shortCode(code) {
    return (
      {
        nokey: '需要配置密钥',
        auth: '密钥无效',
        quota: '额度受限',
        timeout: '连接超时',
        network: '网络不可达',
        server: '服务端错误',
        empty: '返回为空',
        novision: '模型不支持图片',
        nofile: '笔记文件异常',
        noview: '不是视频页',
        error: '生成失败',
      }[code] || '生成失败'
    );
  }

  short(error) {
    return compactErrorDetail(error);
  }

  notifyError(action, error, nextStep = '', duration = 7000) {
    new Notice(formatErrorNotice(action, error, nextStep), duration);
  }

  editorViewFor(file) {
    return this.app.workspace.getLeavesOfType('markdown').map((leaf) => leaf.view)
      .find((view) => view instanceof MarkdownView && view.file === file && view.getMode() === 'source');
  }

  editorFor(file) { return this.editorViewFor(file)?.editor; }

  async linkToDailyNote(file, signal) {
    signal?.throwIfAborted();
    const daily = this.app.internalPlugins?.getPluginById?.('daily-notes');
    if (!daily?.enabled || typeof daily.instance?.getDailyNote !== 'function') {
      throw new Error('请启用 Obsidian 核心插件「每日笔记」');
    }
    const target = await daily.instance.getDailyNote();
    if (!target || target.extension !== 'md') throw new Error('无法打开今天的每日笔记');
    if (target.path === file.path) throw new Error('课程笔记已经是今天的每日笔记');
    return this.noteLedger.run(async () => {
      const raw = await this.readNote(target);
      const link = this.app.fileManager.generateMarkdownLink(file, target.path);
      const text = L.addDailyNoteLink(raw, link);
      if (text === raw) return false;
      await this.updateNote(target, raw, text, signal);
      return true;
    });
  }

  async chooseMediaNote(s) {
    if (s.enabled || s.phase === 'checking' || s.follow?.draining || s.choosingNote) {
      new Notice('请停止跟随并等待当前笔记写完，再更换绑定');
      return;
    }
    s.choosingNote = true;
    try {
      const file = await this.media.noteFileFor(s.view, { choose: true, force: true });
      if (file) new Notice(`已绑定课程笔记：${file.path}`);
    } catch (error) { new Notice(this.short(error)); }
    finally { s.choosingNote = false; }
  }

  toggleTimelineInActiveEditor() {
    const view = this.app.workspace.activeLeaf?.view;
    if (!(view instanceof MarkdownView) || !view.file) return;
    this.settings.showTimeline = !this.settings.showTimeline;
    const editor = view.editor;
    editor.setValue(toggleTimelineMarkers(editor.getValue(), this.settings.noteHeading, this.settings.showTimeline));
    void this.saveData(this.settings);
    new Notice(this.settings.showTimeline ? '已显示课程笔记时间轴' : '已隐藏课程笔记时间轴；时间与回放信息仍保留在文件中');
  }

  async linkCurrentMediaNote(view) {
    try {
      const file = await this.media.noteFileFor(view);
      if (!file) { new Notice('请先绑定随堂笔记'); return; }
      const added = await this.linkToDailyNote(file);
      new Notice(added ? '已添加到今天的每日笔记' : '今天的每日笔记已有该链接');
    } catch (error) { this.notifyError('创建日记链接', error, '检查目标笔记'); }
  }

  async readNote(file) {
    if (this.app.vault.getFileByPath(file.path) !== file) throw new Error('目标笔记已删除或被替换');
    return this.editorFor(file)?.getValue() ?? this.app.vault.read(file);
  }

  async updateNote(file, raw, text, signal) {
    const apply = (latest) => {
      signal?.throwIfAborted();
      if (this.app.vault.getFileByPath(file.path) !== file) throw new Error('目标笔记已删除或被替换');
      if (latest !== raw) throw new Error('笔记保存前已改变，请重试');
      return text;
    };
    const view = this.editorViewFor(file);
    if (view) {
      this.applyEditor(view.editor, apply(view.editor.getValue()));
      if (typeof view.save === 'function') await view.save();
    } else await this.app.vault.process(file, apply);
  }

  async cleanLegacyNote(file) {
    const didWrite = await this.noteLedger.commit(() => file.path, () => this.readNote(file), async (raw, text) => {
      await this.backupNote(file, raw, true);
      await this.updateNote(file, raw, text);
    }, (raw) => {
      const result = L.legacyNoteMarkers(raw, this.settings.noteHeading || L.NOTE_HEADING);
      if (result.text === raw) return null;
      const heads = new Set(result.heads);
      return { text: result.text, segments: result.segments, blocks: L.scanBlocks(result.text).blocks
        .filter((block) => heads.has(block.start)).map((block) => digest(block.text)) };
    });
    new Notice(didWrite ? '已备份并清理旧版 Video Margin 标记' : '当前随堂笔记未发现旧版标记');
  }

  applyEditor(editor, text) {
    const original = editor.getValue();
    if (original === text) return;
    let start = 0;
    while (start < original.length && original[start] === text[start]) start += 1;
    let end = 0;
    while (end < original.length - start && end < text.length - start && original.at(-1 - end) === text.at(-1 - end)) end += 1;
    editor.transaction({ changes: [{ from: editor.offsetToPos(start), to: editor.offsetToPos(original.length - end), text: text.slice(start, text.length - end) }] });
  }


  /** Persist the complete subtitle set. */
  noSubtitleReason(status) {
    if (status === 'locked') return '这集还没购买，只能看到试看内容；购买后才能获取完整字幕与笔记';
    if (status === 'login') return 'B 站字幕接口需要登录态，请确认当前 Web Viewer 已登录';
    if (status === 'unknown-episode') return '当前课程页无法确认正在播放的集数；请打开明确的单集链接后再跟随，避免字幕串集';
    if (status === 'error') return '字幕获取或归属核验失败；未写入无法确认属于当前视频的字幕。可稍后重试，或启用语音补充。'
    return '没读到可用字幕：B 站可能没有字幕，或当前播放器未提供字幕轨';
  }

  async dumpSubtitles(view) {
    try {
      const rawCues = await this.media.cues(view);
      const cues = L.dedupeCues(rawCues);
      if (!cues.length) {
        new Notice(this.noSubtitleReason(rawCues?.status), 7000);
        return;
      }
      const file = await this.media.noteFileFor(view);
      if (!file) return;
      const next = (raw) => L.upsertFullTranscript(raw, cues);
      await this.noteLedger.commit(() => file.path, () => this.readNote(file), async (raw, next, signal) => {
        await this.updateNote(file, raw, next, signal);
      }, (raw) => {
        const latest = this.editorFor(file)?.getValue() ?? raw;
        const text = next(latest);
        return text === latest ? null : { text, segments: [], blocks: [] };
      });
      new Notice(`已写入 ${cues.length} 条字幕`);
    } catch (e) {
      new Notice(`写字幕失败：${this.short(e)}`);
    }
  }

  /** Manually reorganize all plugin-owned entries with deduplication and a consistent structure. */
  /**
   * Reorganize only entries owned by this plugin in the current note.
   *
   * User-triggered operation. Never ask the model to rewrite the entire note.
   *
   * Safety boundary:
   * - Process only entries with a legacy ownership marker or a unique matching ledger digest.
   * - Preserve MX manual screenshot blocks, handwritten paragraphs, headings, and frontmatter.
   * - Remove the managed blocks first, then insert the reorganized result by timestamp;
   *   never replace the surrounding note.
   * - Back up the original note under the plugin directory before writing so the user
   *   can roll back if anything goes wrong.
   */
  async tidy(s) {
    const view = s.view;
    const file = view ? await this.media.noteFileFor(view) : null;
    if (!file) return;
    const raw = this.editorFor(file)?.getValue() ?? await this.app.vault.read(file);
    const { blocks } = L.scanBlocks(raw);

    const known = await this.noteLedger.run((data) => new Set(data.notes[file.path]?.blocks));
    const counts = new Map();
    for (const block of blocks) {
      const hash = digest(block.text);
      counts.set(hash, (counts.get(hash) ?? 0) + 1);
    }
    const managed = blocks.filter((b) => b.managed && (b.text.split('\n')[0].includes(L.VM_MARK)
      || (counts.get(digest(b.text)) === 1 && known.has(digest(b.text)))));
    if (managed.length < 2) {
      new Notice(`只有 ${managed.length} 条本插件笔记，无需整理（手动截图与手写内容不参与）`, 5000);
      return;
    }
    new Notice(`正在整理 ${managed.length} 条…`);
    try {
      const payload = managed
        .map((b) => {
          const { head, body } = L.splitBlockText(b.text);
          return `${head}\n${body}`;
        })
        .join('\n\n');

      const tidyMessage = `下面是同一段视频的 ${managed.length} 条随堂笔记。请合并去重、统一格式，保留全部时间戳与顺序。

要求：
- 每条必须以 "- **mm:ss**" 开头（保留原时间戳）
- 删掉重复表述，合并同一知识点
- 公式用 $...$，表格用标准 Markdown
- 不要新增原文没有的内容

原文：
${payload}`;
      const requestConfig = resolveModelRequestConfig({ task: 'tidy', settings: this.settings });
      const estimate = estimateInputTokens({
        text: `${this.settings.prompt || ''}\n${tidyMessage}`,
      });
      const budgetDirective = requestConfig.inputBudgetTokens !== null
        ? `\n\n本次输入预算约 ${requestConfig.inputBudgetTokens} tokens，输入估算约 ${estimate.estimatedTotalTokens}（启发式，不是官方 tokenizer）；输出 max_tokens 硬上限为 ${requestConfig.maxTokens}。请按笔记实际内容决定输出长度，不要为了用满预算而扩写，也不要静默省略原有知识或时间信息。`
        : `\n\n当前未取得模型官方上下文元数据；本次使用保守回退 max_tokens=${requestConfig.maxTokens}。`;
      const finalEstimate = estimateInputTokens({
        text: `${this.settings.prompt || ''}\n${tidyMessage}\n${budgetDirective}`,
      });
      if (requestConfig.inputBudgetTokens !== null
        && finalEstimate.estimatedTotalTokens > requestConfig.inputBudgetTokens) {
        throw new Error(`整理请求输入估算约 ${finalEstimate.estimatedTotalTokens} tokens，超过输入预算 ${requestConfig.inputBudgetTokens}；未缩短原文或静默丢弃笔记，请调整预算后重试。`);
      }
      const data = await this.model.post('/chat/completions', {
        model: this.pluginSafeModel(),
        messages: [
          { role: 'system', content: `${this.settings.prompt || ''}${budgetDirective}` },
          { role: 'user', content: tidyMessage },
        ],
        max_tokens: requestConfig.maxTokens,
        thinking: { type: 'disabled' },
        temperature: 0.2,
      });
      const out = data?.choices?.[0]?.message?.content;
      if (!out || !out.trim()) throw new Error('整理结果为空');

      const next = this.applyTidy(raw, managed, L.sanitizeModelText(out));
      if (next === raw) {
        new Notice('整理结果与原文一致，未改动');
        return;
      }
      await this.noteLedger.commit(() => file.path, () => this.readNote(file), async (before, after) => {
        await this.backupNote(file, before, true);
        await this.updateNote(file, before, after);
      }, (latest) => {
        if (latest !== raw) throw new Error('笔记在整理期间已改变，请重新整理');
        return { text: next };
      });
      new Notice('已整理本篇笔记');
    } catch (e) {
      new Notice(`整理失败：${this.short(e)}`, 7000);
    }
  }

  /** Back up the original note in the plugin directory so a failed reorganization can be rolled back. */
  async backupNote(file, raw, required = false) {
    try {
      const dir = `${this.app.vault.configDir}/plugins/video-margin/_backup`;
      if (!(await this.app.vault.adapter.exists(dir))) await this.app.vault.adapter.mkdir(dir);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      await this.app.vault.adapter.write(`${dir}/${stamp}-${file.basename}.md`, raw);
    } catch (e) {
      if (required) throw e;
      console.warn('[VM] 备份失败', e);
    }
  }

  /**
   * Write the reorganized managed content back into the note.
   *
   * Remove only the original plugin-owned blocks, then insert the new entries in
   * timestamp order. Preserve handwritten content, MX screenshots, and headings in
   * their original positions.
   */
  applyTidy(raw, managed, cleaned) {
    // Remove only the lines belonging to plugin-owned blocks.
    let text = L.removeBlocks(raw, managed.map((b) => ({ start: b.start, bodyEnd: b.bodyEnd })));

    // Split model output into entries and reinsert each item in timestamp order.
    const pieces = [];
    const lines = cleaned.replace(/\r\n/g, '\n').split('\n');
    let cur = null;
    for (const line of lines) {
      const m = /^\s*-\s+\*\*((?:\d+:)?\d{1,2}:\d{2})\*\*(.*)$/.exec(line);
      if (m) {
        if (cur) pieces.push(cur);
        cur = { sec: L.parseTime(m[1]), head: `- **${m[1]}**${m[2]}`, body: [] };
      } else if (cur) {
        if (!line.trim()) {
          if (cur.body.length && cur.body[cur.body.length - 1] !== '') cur.body.push('');
        } else {
          cur.body.push(line.replace(/^\s{2}/, ''));
        }
      }
    }
    if (cur) pieces.push(cur);

    if (!pieces.length || new Set(managed.map((block) => block.sec)).size !== managed.length
      || new Set(pieces.map((piece) => piece.sec)).size !== pieces.length
      || pieces.length !== managed.length || pieces.some((piece) => !managed.some((block) => block.sec === piece.sec))) {
      throw new Error('整理结果缺少唯一且可核对的时间戳');
    }

    for (const p of pieces.sort((a, b) => a.sec - b.sec)) {
      const original = managed.find((block) => block.sec === p.sec).text.split('\n')[0];
      const head = original.replace(/(?: +·)? +(?:\\)?<!-- vm(?:-segment:[^>]+)? -->/g, '').trimEnd();
      text = L.upsertEntry(text, p.sec, p.body.join('\n'), { head, insertOnly: true }).text;
    }
    return text;
  }

  pluginSafeModel() {
    return this.settings.model === 'deepseek-v4-pro' ? 'deepseek-v4-pro' : 'deepseek-flash';
  }

  /* ---------------- Review cards (Issue #16) ---------------- */

  /**
   * Store review cards in a separate file beside the course note, using a filename suffix.
   *
   * Do not put card content in the course note body. The Spaced Repetition plugin uses
   * a standalone line containing `?` as a question/answer separator; embedding cards
   * in the course note would turn ordinary questions in the prose into card separators.
   */
  reviewCardsPath(file) {
    const dir = file.parent?.path && file.parent.path !== '/' ? `${file.parent.path}/` : '';
    const base = String(file.basename || '课程').replace(/\.md$/i, '');
    return `${dir}${base} · 复习卡.md`;
  }

  /**
   * Determine whether a file is already a review-card file rather than a course note.
   *
   * Users may naturally open a card file and invoke "Generate Review Cards" again.
   * Prevent this from creating a doubled suffix and treating every existing `?`
   * separator as course-note content.
   *
   * Check the plugin-owned filename suffix rather than searching for #flashcards in
   * the body, since a user may add that tag to an ordinary note.
   */
  isReviewCardsFile(file) {
    return / · 复习卡$/.test(String(file?.basename || ''));
  }

  /**
   * Resolve the course note targeted by a review-card command.
   *
   * Consider the user's current context in this order:
   * 1. The active Markdown file, which is the natural source when the user is reviewing a course note.
   * 2. The note bound to the active media view, allowing generation while watching a video.
   * 3. Return null when neither exists, so the command is hidden rather than appearing inert.
   *
   * Prefer the active Markdown note: the shared when() predicate only recognizes media
   * views, but review cards are commonly generated while the user is reading a note.
   */
  reviewTargetFile() {
    const active = this.app.workspace.getActiveFile?.();
    if (active?.extension === 'md') {
      // Do not use an active review-card file as its own source; that would create a doubled suffix and reprocess its '?' separators.
      // The card file's question separators would be treated as course-note content and expand into malformed cards.
      if (this.isReviewCardsFile(active)) return this.reviewCardsSourceOf(active);
      return active;
    }
    const view = this.activeView();
    if (!view) return null;
    // Use the note bound to the active media view; offer binding once when no note is attached (choose=false avoids a picker).
    const meta = this.media.meta(view);
    const key = this.media.identity(meta);
    if (!key) return null;
    const bound = this.media.noteBindings?.get?.(this.media.noteKey(meta));
    if (bound && this.app.vault.getFileByPath(bound.path) === bound) return bound;
    const explicit = this.settings.noteBindings?.[this.media.noteKey(meta)];
    if (explicit) {
      const file = this.app.vault.getFileByPath(explicit);
      if (file?.extension === 'md') return file;
    }
    return null;
  }

  followForFile(file) {
    const path = file?.path;
    if (!path) return null;
    for (const follow of this.followers) {
      if (follow?.binding?.file?.path === path) return follow;
    }
    for (const session of this.sessions.values()) {
      if (session?.follow?.binding?.file?.path === path) return session.follow;
    }
    return null;
  }

  /** Validate the completion conditions without writing files; shared by commands, natural playback end, and tests. */
  async evaluateCourseCompletion(file, { manual = false, timeline = null } = {}) {
    if (!file || file.extension !== 'md') return null;
    const follow = this.followForFile(file);
    const snapshot = timeline || follow?.completionSnapshot?.() || null;
    const jobs = this.pipeline2?.jobStore?.all ? await this.pipeline2.jobStore.all() : [];
    return evaluateFileCompletion({ targetPath: file.path, timeline: snapshot, jobs, manual });
  }

  /**
   * Determine course completion, update frontmatter, and notify the user about the next review.
   *
   * Do not treat video playback reaching the end as sufficient. Completion also requires
   * adequate coverage, an empty queue, and no failed jobs. Manual confirmation may waive
   * the requirement to finish playback naturally, but never waives coverage or job-state checks.
   */
  async markCourseComplete(file, { manual = false, quiet = false } = {}) {
    const result = await this.evaluateCourseCompletion(file, { manual });
    if (!result) {
      if (!quiet) new Notice('请先打开一篇课程笔记。');
      return null;
    }
    if (!result.courseCompleted) {
      if (!quiet) new Notice(`还不能标记完成：${completionBlockedReason(result)}`, 9000);
      return result;
    }
    await this.writeCourseFrontmatter(file, result);
    if (!quiet) new Notice(`课程已完成 · 下次复习 ${reviewDueFrom()}`, 8000);
    this.sync();
    return result;
  }

  /**
   * Update frontmatter atomically, changing only fields owned by this plugin and
   * preserving user properties and tags.
   */
  async writeCourseFrontmatter(file, result) {
    const fileManager = this.app.fileManager;
    if (!fileManager?.processFrontMatter) throw new Error('当前 Obsidian 不支持写入笔记属性');
    const fields = toFrontmatterFields(result);
    const today = localDateString();
    const due = reviewDueFrom();
    await fileManager.processFrontMatter(file, (frontmatter) => {
      Object.assign(frontmatter, fields);
      // Fill completion and review fields only when absent; repeated execution must not overwrite the original completion date or a user-edited next-review date.
      // Preserve a next-review date already changed by the user or the review workflow.
      // Use the date of the first real playback sample for started_at; fall back to today only when no sample exists.
      // Do not substitute the completion date for the course start date; cross-day learning would become inaccurate.
      const startedAt = Number.isFinite(result.startedAtMs) ? localDateString(result.startedAtMs) : today;
      frontmatter.started_at = frontmatter.started_at || startedAt;
      frontmatter.completed_at = frontmatter.completed_at || today;
      frontmatter.review_due = frontmatter.review_due || due;
      frontmatter.review_plan = frontmatter.review_plan || '1,3,7,14';
      const tags = Array.isArray(frontmatter.tags)
        ? frontmatter.tags.slice()
        : (frontmatter.tags ? String(frontmatter.tags).split(/[,\s]+/).filter(Boolean) : []);
      if (!tags.includes('已完成')) tags.push('已完成');
      frontmatter.tags = tags;
    });
  }

  /**
   * Finalize a naturally completed playback only after capture persistence has settled.
   *
   * FollowSession.whenIdle() guarantees the last segment's persist() has reached a
   * terminal state (success or explicit failure), so it is visible in JobStore.
   * This is a semantic barrier, not an arbitrary delay. The previous queueMicrotask
   * and polling approach could miss a final segment that was still being persisted.
   *
   * If outcome.stalled is true, persistence failed and work remains queued. Do not
   * write completion metadata or tell the user all notes are finished; report the
   * actual failure reason instead.
   */
  async handleFollowEnded(follow, snapshot, outcome = null) {
    const file = follow?.binding?.file;
    if (!file || this.unloading) return;
    try {
      if (outcome?.stalled) {
        const reason = outcome.error?.message ? `：${this.short(outcome.error.message)}` : '';
        new Notice(`课程未标记完成：还有 ${outcome.pending} 段未能保存${reason}`, 9000);
        return;
      }
      for (let i = 0; i < 30; i += 1) {
        if (this.unloading) return;
        const result = await this.evaluateCourseCompletion(file, { timeline: snapshot });
        if (!result) return;
        if (result.courseCompleted) {
          await this.writeCourseFrontmatter(file, result);
          new Notice(`课程已完成 · 下次复习 ${reviewDueFrom()}`, 8000);
          this.sync();
          return;
        }
        if (result.noteStatus === NOTE_STATUS.FAILED || result.jobs?.blocked > 0) {
          new Notice(`课程未标记完成：${completionBlockedReason(result)}`, 9000);
          return;
        }
        // When no jobs remain, waiting longer cannot change the outcome: insufficient coverage, reaching the end, or cancelled segments are deterministic results.
        // 都是确定性结论，必须立刻把真实原因告诉用户，不能空转 60 秒后说“仍在处理”。
        // Capture persistence has settled; any remaining pending work belongs to the generation pump.
        if (!(result.jobs?.pending > 0)) {
          new Notice(`课程未标记完成：${completionBlockedReason(result)}`, 9000);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      new Notice('课程已自然播完，但仍有片段在处理中；完成后可再次运行「标记本课程完成」。', 9000);
    } catch (error) {
      if (!this.unloading) new Notice(`完成判定失败：${this.short(error)}`, 8000);
    }
  }

  /**
   * Resolve the course note associated with a review-card file.
   *
   * Use only deterministic information already stored in the card file:
   * 1. The `> Source note: [[path]]` reference written by buildCardsFile().
   * 2. The filename suffix, mapping `X · Review Cards.md` back to `X.md` in the same folder.
   *
   * Return null when neither source resolves. Never treat the card file itself as the
   * course note.
   */
  reviewCardsSourceOf(cardsFile) {
    const dir = cardsFile.parent?.path && cardsFile.parent.path !== '/' ? `${cardsFile.parent.path}/` : '';
    const base = String(cardsFile.basename || '').replace(/ · 复习卡$/, '');
    if (!base) return null;
    const guessed = this.app.vault.getFileByPath(`${dir}${base}.md`);
    if (guessed?.extension === 'md') return guessed;
    return null;
  }

  /**
   * Rebuild course context from the course-note Markdown body before generating cards.
   *
   * Do not use an in-memory index: the production coordinator rebuilds context from
   * rawSnapshot on every generation and does not retain a long-lived context instance.
   * Using a separate in-memory source here would create two authorities; after restart,
   * the index could be empty while the note still contains all course content.
   *
   * The Markdown body is the source of truth.
   *
   * @param {TFile} file Target course note resolved by reviewTargetFile(); do not guess a path.
   */
  async makeReviewCards(file) {
    try {
      if (!file) { new Notice('请先打开课程笔记，或在视频页绑定目标笔记'); return; }
      if (this.app.vault.getFileByPath(file.path) !== file) { new Notice('目标笔记已移走或删除'); return; }
      const raw = this.editorFor(file)?.getValue() ?? await this.app.vault.read(file);
      const frontmatter = this.app.metadataCache?.getFileCache?.(file)?.frontmatter || {};
      const sourceUrl = String(frontmatter.video || frontmatter.media || frontmatter.src || frontmatter.bvid || '').trim();
      const courseId = String(frontmatter.courseId || frontmatter.course_id || sourceUrl || file.path).trim();
      // Pass the same stable course identity used by the generated card file so
      // Markdown-rebuilt concept/formula/example IDs remain stable per course.
      const context = rebuildContextFromMarkdown(raw, { courseId });
      /*
       * Review cards may reference only local image files that exist in the current Vault.
       *
       * An Obsidian embed such as ![[figure.png]] is a wikilink, not a filesystem path.
       * Images often live in subfolders such as assets/.
       * getAbstractFileByPath('figure.png') may return null because the link path must be resolved relative to the source note.
       * A real run reproduced this: the note contained an image embed, but the generated card file had no image links.
       * The original note contained valid image embeds, but the generated card file had none even though imagePaths was populated during context rebuilding.
       *
       * Resolve embeds with getFirstLinkpathDest(linkpath, sourcePath), which follows Obsidian's own link-resolution rules.
       * This checks the source folder first and then resolves matching files across the Vault.
       * Resolve the link to a real Vault-relative path before writing the embed so the card remains clickable.
       */
      const resolveImage = (candidate) => {
        const raw = String(candidate || '').trim().replace(/\\/g, '/');
        if (!raw) return null;
        const isImage = (p) => /\.(?:png|jpe?g|webp)$/i.test(String(p || ''));
        // 1. Try it as a complete path first (for example, ![](attachments/x.png)).
        const direct = this.app.vault.getAbstractFileByPath(raw);
        if (direct && isImage(direct.path || raw)) return direct.path || raw;
        // 2. Resolve an Obsidian wikilink (for example, ![[x.png]]) relative to the source note.
        const linkpath = raw.replace(/^\.\//, '');
        const resolved = this.app.metadataCache?.getFirstLinkpathDest?.(linkpath, file.path)
          || this.app.vault.getFirstLinkpathDest?.(linkpath, file.path)
          || null;
        if (resolved && isImage(resolved.path)) return resolved.path;
        // 3. Discard unresolved links; a broken embed is worse than omitting the image.
        return null;
      };
      for (const collection of [context.concepts, context.formulas, context.examples]) {
        for (const unit of collection || []) {
          const candidates = [...new Set([...(Array.isArray(unit.imagePaths) ? unit.imagePaths : []), unit.imagePath].filter(Boolean))];
          unit.imagePaths = candidates.map(resolveImage).filter(Boolean);
          unit.imagePath = unit.imagePaths[0] || '';
        }
      }
      const units = studyUnits.toStudyUnits(context, {
        courseTitle: file.basename,
        courseId,
        sourceUrl,
      });
      if (!units.length) {
        // Empty context is valid for handwritten notes or notes without concept/formula/example sections.
        // Report that no reviewable content was found instead of creating an empty file that looks like a plugin failure.
        //
        // Still reconcile an existing card file: the course note may have been reorganized or edited so that none of the previous review units remain.
        // Remove stale cards rather than letting the user study material that no longer exists in the current note.
        // The ten existing cards were stale; the current note no longer contained any reviewable units.
        // Outdated cards can teach incorrect content and are worse than having no cards.
        const stale = this.app.vault.getAbstractFileByPath(this.reviewCardsPath(file));
        if (stale) {
          await this.app.vault.delete(stale);
          new Notice('这篇笔记没有可复习的知识单元，已删除过期的复习卡文件。', 8000);
          return;
        }
        new Notice('这篇笔记里没有找到可复习的概念、公式或例题。复习卡只从已写入的知识单元生成。', 8000);
        return;
      }

      const deck = studyUnits.deckNameFor(file.basename);
      const built = cards.renderCards(units, { deck, courseTitle: file.basename, courseId, sourceUrl });
      if (!built.cards.length) {
        new Notice(`有 ${units.length} 个知识单元，但都缺少足够内容出卡（没有定义/条件/步骤）`, 8000);
        return;
      }

      const path = this.reviewCardsPath(file);
      const existing = this.app.vault.getAbstractFileByPath(path);
      let preservedState = {
        cards: built.cards,
        preservedUnitIds: 0,
        preservedScheduleCards: 0,
        ambiguousMatches: 0,
      };
      const buildValidatedContent = (previousContent) => {
        // Spaced Repetition stores SM-2/FSRS due state in <!--SR:!...--> comments.
        // Vault.process supplies the latest on-disk content atomically, so a review
        // performed while card generation is running is not silently overwritten.
        preservedState = cards.preserveExistingCardState(built.cards, previousContent);
        const nextContent = cards.buildCardsFile({
          cards: preservedState.cards,
          deck,
          courseTitle: file.basename,
          notePath: file.path,
          courseId,
          sourceUrl,
        });
        const check = cards.validateCards(nextContent, preservedState.cards.length);
        if (!check.ok) {
          // A validation failure means the Spaced Repetition plugin may parse the card file incorrectly (for example, an extra '?' could create an empty card).
          // Prefer not writing the file to producing cards that appear valid but are misaligned.
          throw new Error(`卡片格式校验未通过：${check.reasons.join('；')}`);
        }
        return nextContent;
      };

      if (existing) {
        await this.app.vault.process(existing, (previousContent) => buildValidatedContent(previousContent));
      } else {
        await this.app.vault.create(path, buildValidatedContent(''));
      }

      const preserved = preservedState.preservedScheduleCards > 0
        ? `；保留 ${preservedState.preservedScheduleCards} 张卡的原复习排期`
        : '';
      const ambiguous = preservedState.ambiguousMatches > 0
        ? `；${preservedState.ambiguousMatches} 个知识单元匹配有歧义，未强行复用旧排期`
        : '';
      const tail = (built.truncated ? `（单元过多，按权重保留 ${built.cards.length} 张）` : '') + preserved + ambiguous;
      new Notice(`已生成 ${built.cards.length} 张复习卡：${path}${tail}`, 8000);
      if (built.skipped.length) {
        console.warn('[video-margin] 跳过的复习单元', built.skipped.map((item) => item.reason));
      }
    } catch (error) {
      new Notice(`生成复习卡失败：${this.short(error)}`, 8000);
    }
  }

  /**
   * Open the review-card file associated with this course.
   *
   * Do not guess the user's review plugin or command ID; Spaced Repetition/FSRS integrations may expose different commands.
   * A guessed command would produce a button that appears to do nothing.
   * Tell the user which review plugin should handle the next step.
   *
   @param {TFile} file Course note resolved by reviewTargetFile()
   */
  async openReviewCards(file) {
    try {
      if (!file) { new Notice('请先打开课程笔记，或在视频页绑定目标笔记'); return; }
      const path = this.reviewCardsPath(file);
      const target = this.app.vault.getAbstractFileByPath(path);
      if (!target) {
        new Notice('还没有这门课的复习卡。请先执行「生成本课程的复习卡」。', 6000);
        return;
      }
      await this.app.workspace.getLeaf('tab').openFile(target);
      new Notice('复习卡已打开。评分与排期由你安装的复习插件负责（Spaced Repetition 或 FSRS），'
        + 'Video Margin 只生成卡片，不重复实现调度算法。', 10000);
    } catch (error) {
      new Notice(`打开复习卡失败：${this.short(error)}`, 8000);
    }
  }


  /* ---------------- TTS ---------------- */
  async speak(text) {
    if (!this.settings.ttsEnabled || !text) return;
    const clean = text.replace(/[#*`>()[\]!|$\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 260);
    if (!clean) return;
    const buf = await this.model.tts(clean, this.settings.ttsVoice);
    const url = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    if (this.audio) {
      this.audio.pause();
      if (this.audio.src) URL.revokeObjectURL(this.audio.src);
    }
    this.audio = new Audio(url);
    this.audio.onended = () => URL.revokeObjectURL(url);
    await this.audio.play().catch(() => {});
  }

  /* ---------------- API credentials ---------------- */
  /** Save the API key and verify it by reading it back; return the actual reason for any failure. */
  async saveKey(value) {
    const r = await this.secrets.set(value);
    if (!r.ok) return r;

    if (r.storage === 'settings') {
      // Older Obsidian versions do not expose SecretStorage; preserve compatibility through data.json and show the plaintext warning in settings.
      this.settings.apiKey = String(value || '').trim();
      await this.saveData(this.settings);
    } else if (this.settings.apiKey) {
      // Remove the legacy plaintext copy only after SecretStorage write and read-back verification both succeed.
      this.settings.apiKey = '';
      await this.saveData(this.settings);
    }
    return r;
  }

  async clearKey() {
    const result = await this.secrets.clear();
    if (!result.ok) return result;

    // Clear the plaintext copy only after SecretStorage deletion or the legacy data.json fallback has succeeded.
    // Only then remove the plaintext copy and persist the updated settings.
    if (this.settings.apiKey || result.storage === 'settings') {
      this.settings.apiKey = '';
      await this.saveData(this.settings);
    }
    return result;
  }

  /* ---------------- Diagnostics and tests ---------------- */
  async debugDump() {
    const view = this.activeView();
    const out = { active: Boolean(view), at: new Date().toISOString() };
    // The diagnostic export is a user-shareable file, not an internal log. Raw URLs may contain bvid/cid/auth_key.
    // Subtitle URLs and cookie names are private and must not be exported verbatim.
    // Troubleshooting needs to answer whether login failed, which host failed, and whether subtitles were retrieved.
    // Hostnames, counts, and sizes provide that information without exposing private data.
    const safeHost = (value) => {
      try {
        const url = new URL(String(value || ''));
        return url.protocol === 'http:' || url.protocol === 'https:' ? url.hostname.toLowerCase() : '';
      } catch (_) {
        return '';
      }
    };
    const safeError = (error) => {
      const safe = (value) => {
        const text = String(value || '');
        return /^[A-Za-z0-9_.:-]{1,80}$/.test(text) ? text : '';
      };
      return { name: safe(error?.name) || 'Error', code: safe(error?.code) };
    };
    try {
      const host = view?.containerEl;
      const content = host?.querySelector('.view-content');
      const wv = content?.querySelector('webview');
      const iframe = content?.querySelector('iframe');
      const localVideo = content?.querySelector('video');
      out.viewType = typeof view?.getViewType === 'function' ? view.getViewType() : '';
      out.contentRect = content?.getBoundingClientRect().toJSON?.() || null;
      out.webviewRect = wv?.getBoundingClientRect().toJSON?.() || null;
      out.iframeRect = iframe?.getBoundingClientRect().toJSON?.() || null;
      out.localVideoRect = localVideo?.getBoundingClientRect().toJSON?.() || null;
      out.hasWebview = Boolean(wv);
      try {
        const currentUrl = wv && typeof wv.getURL === 'function' ? wv.getURL() : '';
        out.webviewHost = safeHost(currentUrl);
      } catch (_) {}
      try {
        const meta = this.media.meta(view) || {};
        out.meta = {
          sourceHost: safeHost(meta.video),
          duration: Number.isFinite(meta.duration) ? meta.duration : 0,
          part: Number.isInteger(meta.p) ? meta.p : null,
          titlePresent: Boolean(meta.title),
        };
      } catch (_) {}
      const wc = this.capture.webContentsFor(view);
      out.hasWebContents = Boolean(wc);
      if (wc) {
        out.inner = await wc.executeJavaScript(`(function(){
          var v=document.querySelector('video');
          var r=v?v.getBoundingClientRect():null;
          var sels=['.bpx-player-video-wrap','.bpx-player-container','.bilibili-player-video','#bilibili-player'];
          var rects={};
          for (var i=0;i<sels.length;i++){var el=document.querySelector(sels[i]);if(el){var q=el.getBoundingClientRect();rects[sels[i]]={top:q.top,left:q.left,width:q.width,height:q.height}}}
          var st=window.__INITIAL_STATE__||{};var vd=st.videoData||{};
          return {host:location.host,ready:v?v.readyState:-1,
            video:r?{top:r.top,left:r.left,width:r.width,height:r.height}:null,
            rects:rects,
            videoData:{part:Number(vd.p)||1,pages:(vd.pages||[]).length},
            textTracks:v?v.textTracks.length:-1,
            hasCookies:Boolean(document.cookie.length)};
        })()`);
        try {
          const info = await this.media.biliParams(view);
          out.biliParams = info ? { part: Number(info.p) || 1 } : null;
          if (info) {
            const raw = await this.media.fetchJson(
              wc,
              `https://api.bilibili.com/x/player/v2?bvid=${info.bvid}&cid=${info.cid}`,
            );
            const subtitles = raw?.data?.subtitle?.subtitles || [];
            out.biliSubs = {
              count: subtitles.length,
              languages: [...new Set(subtitles.map((item) => String(item?.lan || '').slice(0, 16)).filter(Boolean))].slice(0, 12),
            };
            out.biliNeedLogin = Boolean(raw?.data?.need_login_subtitle);
          }
        } catch (e) {
          out.biliErr = safeError(e);
        }
        try {
          const cookies = await wc.session.cookies.get({ domain: '.bilibili.com' });
          out.biliCookies = { count: cookies.length, present: cookies.length > 0 };
        } catch (e) {
          out.cookieError = safeError(e);
        }
      }
      if (view) {
        const s = this.sessionFor(view);
        const cues = await this.media.cues(view).catch(() => []);
        out.cueSamples = cues.slice(0, 5).map((cue) => ({
          startMs: Number.isFinite(cue.startMs) ? cue.startMs : null,
          endMs: Number.isFinite(cue.endMs) ? cue.endMs : null,
          textLength: String(cue.text || '').length,
        }));
        out.cueCount = cues.length;
        out.barTop = s.bar?.style.top || '';
        out.warpFilter = s.barWarp?.style.backdropFilter || '';
      }
      out.promptConfigured = Boolean(this.settings.prompt);
      out.mediaDiagnostics = this.media.diagnostics();
      try {
        const visualJobs = this.pipeline2?.jobStore?.all
          ? await this.pipeline2.jobStore.all()
          : [];
        const visualBridge = this.pipeline2?.coordinator?.visualBridge || null;
        out.visualPipeline = {
          settings: {
            visualAssets: this.settings.visualAssets === true,
            imageSearchText: this.settings.imageSearchText === true,
            imageSearchByImage: this.settings.imageSearchByImage === true,
          },
          bridgeConfigured: Boolean(visualBridge),
          bridgeEnabled: Boolean(visualBridge?.enabled),
          lastAttempt: visualBridge?.last
            ? visualDiagnostics.summarizeVisualAttempt(visualBridge.last, null)
            : null,
          jobs: visualDiagnostics.summarizeVisualJobs(visualJobs),
        };
      } catch (error) {
        out.visualPipelineError = visualDiagnostics.redactDiagnosticText(error?.message ?? error, 300);
      }
    } catch (e) {
      out.error = safeError(e);
    }
    try {
      await this.app.vault.adapter.write('_vm-debug.json', JSON.stringify(out, null, 2));
      new Notice('调试信息已写入 _vm-debug.json');
    } catch (e) {
      new Notice(`调试写入失败：${this.short(e)}`);
    }
  }

  async ping() {
    try {
      const u = await this.model.ping();
      new Notice(`连接正常 · cache_hit=${u.prompt_cache_hit_tokens || 0}`, 6000);
      return { ok: true, usage: u };
    } catch (e) {
      const code = L.errorCode(e);
      new Notice(`连接失败：${this.shortCode(code)}`, 8000);
      return { ok: false, code, message: this.short(e) };
    }
  }

  /* ---------------- Expandable panel ---------------- */
  togglePanel(s) {
    if (s.settingsModal) { s.settingsModal.close(); return; }
    if (s.panel) {
      this.invalidateGuestGlass(s);
      s.panel.remove();
      s.panel = null;
      return;
    }
    const slot = s.bar.parentElement;
    // The native modal keeps settings usable when the pane cannot fit a label and control.
    const modal = slot.clientWidth < 240 || slot.clientHeight < 300 ? new Modal(this.app) : null;
    if (modal) {
      modal.setTitle('播放器设置');
      modal.onClose = () => {
        s.panel = null;
        s.settingsModal = null;
        s.recEl?.focus();
      };
      s.settingsModal = modal;
      modal.open();
      s.panel = modal.contentEl;
      this.renderPlayerSettings(s, modal.contentEl);
      return;
    }
    const p = document.createElement('div');
    p.className = 'vm-panel';
    p.dataset.style = this.settings.style;
    const warp = document.createElement('span');
    warp.className = 'vm-glass-warp';
    warp.setAttribute('aria-hidden', 'true');
    p.appendChild(warp);

    const hd = document.createElement('div');
    hd.className = 'vm-panel-title';
    hd.innerHTML = '<span>Video Margin</span>';
    const x = document.createElement('button');
    x.className = 'vm-icon-btn';
    x.textContent = '✕';
    x.setAttribute('aria-label', '关闭播放器设置');
    x.onclick = () => this.togglePanel(s);
    hd.appendChild(x);
    p.appendChild(hd);

    this.renderPlayerSettings(s, p);
    s.bar.parentElement.appendChild(p);
    s.panel = p;
    p.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      p.remove();
      s.panel = null;
      s.recEl?.focus();
    });
    this.applyGlass(s);
    this.refreshGuestGlass(s);
  }
  renderPlayerSettings(s, container) {
    const content = container.createDiv({ cls: 'vm-panel-settings' });
    const add = (name) => new Setting(content).setName(name);
    const refresh = async () => {
      this.paint(s);
      await this.saveData(this.settings);
    };
    add('记录间隔').setDesc('按播放时间计（秒）').addSlider((slider) => slider
      .setLimits(5, 300, 5).setValue(recordInterval(this.settings.recordIntervalSec)).setDynamicTooltip()
      .onChange(async (value) => { this.settings.recordIntervalSec = value; await refresh(); }));
    add('智能截图间隔').setDesc('画面稳定换页时提前记录').addToggle((toggle) => toggle
      .setValue(this.settings.adaptiveInterval).onChange(async (value) => { this.settings.adaptiveInterval = value; await refresh(); }));
    add('播放').addButton((button) => button.setButtonText('立即记一条').onClick(() => this.step(s)));
    add('随堂笔记').addButton((button) => button.setButtonText('选择笔记').onClick(() => this.chooseMediaNote(s)))
      .addButton((button) => button.setButtonText('预览').onClick(() => this.openNoteFor(s.view, { focus: true, preview: true })));
    add('每日笔记').addButton((button) => button.setButtonText('链接到今天').onClick(async () => {
      button.setDisabled(true);
      try { await this.linkCurrentMediaNote(s.view); }
      finally { button.setDisabled(false); }
    }));
    add('预览显示时间轴').addToggle((toggle) => toggle.setValue(this.settings.showTimeline)
      .onChange(async (value) => { this.settings.showTimeline = value; await refresh(); }));
    content.createEl('h4', { text: '悬浮窗' });
    add('空闲收起').setDesc('0 秒时保持展开').addSlider((slider) => slider
      .setLimits(0, 60, 5).setValue(this.settings.collapseAfterSec).setDynamicTooltip()
      .onChange(async (value) => { this.settings.collapseAfterSec = value; await refresh(); }));
    add('收起样式').addDropdown((dropdown) => dropdown
      .addOption('status', 'Fairy 小球＋短状态栏').addOption('orb', '仅 Fairy 小球')
      .setValue(this.settings.collapseMode).onChange(async (value) => {
        this.settings.collapseMode = value;
        for (const session of this.sessions.values()) {
          if (!session.collapsed) continue;
          session.bar.dataset.collapseMode = value;
          session.statusEl.tabIndex = value === 'status' ? 0 : -1;
          this.applyGlass(session);
        }
        await refresh();
      }));
    add('材质').addDropdown((dropdown) => {
      for (const style of STYLES) dropdown.addOption(style.id, style.label);
      dropdown.setValue(this.settings.style).onChange(async (value) => {
        this.settings.style = value;
        this.reapplyStyle();
        await refresh();
      });
    });
  }

}

/* ============================ Settings tab ============================ */



module.exports = VideoMarginPlugin;
