'use strict';
/*
 * Video Margin — in-video lesson notes
 *
 * Capture baseline (verified on a real machine, 2026-11-30):
 *   Bilibili videos render inside an Obsidian <webview>; @electron/remote exposes its webContents,
 *   and wc.capturePage() captures a 1381x1529 frame in about 92 ms without pausing playback.
 *   This bypasses iframe cross-origin limits and shadow DOM, and is the only in-app capture path that does not interrupt playback.
 *   Local videos fall back to canvas.drawImage.
 *
 * Module boundaries:
 *   logic.js        pure functions (timeline, item parsing, WAV encoding) - independently testable
 *   adapters/       capture / media (MX) / model (DeepSeek) - one concern each
 *   main.js         plugin shell: sessions, UI, scheduling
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
const { WebviewSurfaceTracker, sameSurface } = require('./ui/webview-surface');
const captureBridge = require('./adapters/capture-bridge');
const cards = require('./note/cards');
const studyUnits = require('./note/study-units');
const { rebuildFromMarkdown: rebuildContextFromMarkdown } = require('./domain/course-context');
const { JOB_STATUS, NOTE_STATUS } = require('./contracts');
const { evaluateFileCompletion, completionBlockedReason } = require('./application/completion-service');
const { toFrontmatterFields, localDateString, reviewDueFrom } = require('./domain/completion-policy');
const courseSummaryLib = require('./ai/course-summary');
const courseRewriteLib = require('./ai/course-rewrite');
const courseFlowModel = require('./ui/course-flow-model');
const { CaptureAdapter } = require('./adapters/obsidian-capture');
const { MediaAdapter } = require('./adapters/obsidian-media');
const { Secrets } = require('./adapters/obsidian-secrets');
const { ModelAdapter } = require('./adapters/obsidian-model');
const { ObsidianCourseFlow, cleanupLegacyArtifacts, safeKey, ensureFolder } = require('./adapters/obsidian-course-flow');
const {
  DEFAULT_PROMPT, LEGACY_DEFAULT_PROMPT, PREVIOUS_DEFAULT_PROMPT, V041_DEFAULT_PROMPT,
  customPromptFrom, DEFAULTS, STYLES,
} = require('./ui/settings-schema');
const { VMSettingTab } = require('./ui/settings-tab-v2');
const { NotePreview } = require('./ui/note-preview');
const { NoteRollupService } = require('./application/note-rollup-service');
const { flushFollowersBeforeDispose } = require('./application/follow-shutdown');
const { RETENTION_POLICY } = require('./application/course-asset-retention');
const { SemanticTimelineModal } = require('./ui/semantic-timeline-modal');
const { buildRecoveryView } = require('./ui/task-recovery');
const { TaskRecoveryModal, NotePickerModal } = require('./ui/task-recovery-modal');
const { CoverageAuditModal } = require('./ui/coverage-audit-modal');
const { resolveModelRequestConfig } = require('./ai/model-request-config');
const { estimateInputTokens } = require('./ai/model-capabilities');

/* ============================ Constants ============================ */

/**
 * Maximum time a session may stay in the checking state.
 *
 * If the picker never opens or never settles, start() stays suspended on await,
 * leaving the state stuck on checking. Expire it so the user can click retry again,
 * instead of turning the checking label into an unrecoverable dead state.
 *
 * Rationale: the normal startup path (preflight, probe, note binding) takes seconds,
 * and the probe itself times out after 5 s; 20 s covers a slow network without a long wait.
 */
const START_CHECKING_TIMEOUT_MS = 20000;

/**
 * Fairy H.D.D eye icon (Zenless Zone Zero).
 *
 * Asset: dsh-fairy-zzz-for-jediliu (MIT, Copyright 2026 Chengzhibense),
 *       https://github.com/jediliu005/dsh-fairy-zzz-for-jediliu/blob/main/icon.svg
 * The upstream Fairy-DSH project is Apache-2.0; Fairy and Zenless Zone Zero names and trademarks remain with their owners.
 * This adaptation keeps the eye geometry and colors, drops the background box and halo, and lets CSS drive the blink.
 *
 * Several toolbars can share one page, so gradient IDs need a suffix or they overwrite each other.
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
 * Frame capture, in priority order:
 *  1. webview webContents.capturePage() - Bilibili/online video without interrupting playback
 *  2. <video> + canvas - local files
 *  3. Give up and return null
 */

/* ============================ Plugin ============================ */

class VideoMarginPlugin extends Plugin {
  async onload() {
    const saved = await this.loadData();
    // Expose to diagnostic commands and device probes: external image, subtitle, and similar requests use the host network stack.
    this.requestUrl = requestUrl;
    // Single-pipeline settings whitelist. Legacy keys are intentionally ignored
    // and dropped on the next save; there is no old-pipeline migration path.
    const freshSettings = {};
    for (const key of [
      'pipeline2RealVault', 'pipeline2AllowRealVault', 'recordIntervalSec', 'courseFlowSmartPacing',
      'courseFlowShowDraft', 'courseFlowAutoFinalize', 'courseFlowSoftCap', 'model', 'noteFolder',
      'noteBindings', 'style', 'noteHeading', 'useSubtitles', 'autoCreateNotes', 'noteNameTemplate',
      'noteGrouping', 'collapseAfterSec', 'collapseMode', 'showTimeline', 'apiKey',
    ]) {
      freshSettings[key] = saved && Object.hasOwn(saved, key) ? saved[key] : DEFAULTS[key];
    }
    this.settings = freshSettings;
    this.settings.noteBindings = Object.assign(Object.create(null), this.settings.noteBindings);
    let prunedBindings = false;
    for (const key of Object.keys(this.settings.noteBindings)) {
      const target = this.settings.noteBindings[key];
      if (typeof target === 'string' && target.trim()) continue;
      delete this.settings.noteBindings[key];
      prunedBindings = true;
    }
    this.unloading = false;
    // Follow-enabled is runtime-only and not persisted: reloading the plugin must not start spending API credits
    delete this.settings.enabled;
    // Legacy built-in prompts ('recorder' or 'teacher speaks/student notes') had no real note structure; upgrade silently when untouched
    const oldPrompt = String(saved?.prompt || '');
    const legacyPrompt =
      [LEGACY_DEFAULT_PROMPT, PREVIOUS_DEFAULT_PROMPT, V041_DEFAULT_PROMPT].includes(oldPrompt);
    if (legacyPrompt) this.settings.prompt = DEFAULT_PROMPT;
    if (!this.settings.noteHeading) this.settings.noteHeading = DEFAULTS.noteHeading;
    const adapter = this.app.vault.adapter;
    try {
      await cleanupLegacyArtifacts(this);
    } catch (error) {
      console.warn('[video-margin] legacy pipeline state cleanup failed', error);
    }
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
    else if (legacyPrompt || !saved.noteHeading || prunedBindings) await this.saveData(this.settings);

    this.capture = new CaptureAdapter(this);
    this.playerCapture = new PlayerCapture();
    this.followers = new Set();
    this.registerView(VIEW_TYPE, (leaf) => new PlayerView(leaf, this));
    const { VideoMarginHomeView } = require('./views/home-view');
    this.registerView(HOME_VIEW_TYPE, (leaf) => new VideoMarginHomeView(leaf, this, HOME_VIEW_TYPE));
    this.addRibbonIcon('home', '打开 Video Margin 工作台', () => { void this.activateHomeView(); });
    this.addRibbonIcon('wand-sparkles', '精简重写当前课程笔记', () => {
      const file = this.reviewTargetFile() || this.app.workspace.getActiveFile();
      if (!file || file.extension !== 'md') { new Notice('请先打开要精简重写的课程笔记。', 6000); return; }
      void this.rewriteCourseNote(file);
    });
    // Persistent entry point: the status bar stays visible and clickable even when the toolbar is an orb or hidden.
    //
    // Device feedback: after follow starts the controls collapse into an orb, and reopening them means searching the palette,
    // so users had to search for VIDEO every time. The status bar is Obsidian's only always-visible spot that needs no command,
    // so it carries both jobs: show the current state and stop follow.
    // The status bar syncs before pipeline assembly, so sessions must exist first; otherwise onload throws and the plugin never loads.
    // These methods run as event/timer callbacks, and Obsidian does not guarantee the `this` binding;
    // without binding, this.allMediaViews inside syncStatusBar throws "reading 'allMediaViews'".
    this.syncStatusBar = this.syncStatusBar.bind(this); // callbacks may lose `this`
    this.allMediaViews = this.allMediaViews.bind(this);
    this.statusBarClick = this.statusBarClick.bind(this);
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
      if (file.extension === 'md') void this.courseFlow?.broadcastRename(oldPath, file.path).catch((e) => console.warn('[video-margin] course-flow rename sync failed', e));
    }));
    this.registerEvent(this.app.vault.on('delete', (file) => {
      if (file.extension === 'md') void this.courseFlow?.broadcastDelete(file.path).catch((e) => console.warn('[video-margin] course-flow delete sync failed', e));
      void this.handleDeletedNote(file).catch((error) => {
        console.error('[video-margin] deleted note cleanup failed', error);
      });
    }));
    this.guestSurfaces = new WebviewSurfaceTracker();
    this.lastSurfaceProbeAt = 0;
    this.media = new MediaAdapter(this, { requestUrlImpl: requestUrl });
    this.model = new ModelAdapter(this);
    // New knowledge-map course flow is namespaced separately from legacy
    // pipeline state so it can be migrated per course without touching old notes.
    this.courseFlow = new ObsidianCourseFlow(this);
    this.audio = null;
    this.usage = Object.create(null);
    // If settings opens before assembly finishes, report assembly in progress instead of blank or falsely enabled.
    this.pipelineLink = { kind: LINK_KIND.PENDING };

    this.settingTab = new VMSettingTab(this);
    this.addSettingTab(this.settingTab);
    this.registerObsidianProtocolHandler('video-margin', (params) => this.openLocalTimestamp(params));
    this.registerCommands();

    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.sync()));
    this.registerEvent(this.app.workspace.on('layout-change', () => this.sync()));
    this.viewerListeners = new Map();
    this.register(() => { for (const remove of this.viewerListeners.values()) remove(); });
    this.registerInterval(window.setInterval(() => this.tick(), 2000));
    this.registerEvent(this.app.workspace.on('css-change', () => this.reapplyStyle()));
    this.app.workspace.onLayoutReady(() => {
      this.sync();
    });
  }

  async saveSettings() {
    await this.saveData(this.settings);
    await this.courseFlow?.applyLiveConfig?.(this.settings);
  }

  openPluginSettings(target = 'general') {
    if (this.settingTab) {
      this.settingTab.activeTabId = target.startsWith('ai') ? 'ai'
        : target.startsWith('general') ? 'general'
          : target.startsWith('notes') ? 'notes'
            : target === 'visual' ? 'visual' : 'advanced';
      this.settingTab.focusTarget = /\-(key|budget|vault)$/.test(target) ? target : null;
    }
    this.app.setting.open();
    this.app.setting.openTabById('video-margin');
    const active = this.app.setting.activeTab;
    if (active && active !== this.settingTab && typeof active.display === 'function') {
      active.activeTabId = this.settingTab.activeTabId;
      active.focusTarget = this.settingTab.focusTarget;
      active.display();
    }
  }

  /**
   * Purge runtime and persisted references to a deleted note.
   *
   * Bindings must disappear rather than become null tombstones: a null value used
   * to count as an explicit binding and kept the deleted course selectable.
   */
  async handleDeletedNote(file) {
    if (!file) return null;
    if (this.playbackCheckpoint?.path === file.path) {
      try { await this.clearPlaybackCheckpoint(); }
      catch (error) { this.reportPlaybackCheckpointError(error); }
    }
    if (file.extension !== 'md') return null;
    const bindings = this.settings.noteBindings || {};
    let changed = false;
    for (const key of Object.keys(bindings)) {
      if (bindings[key] !== file.path) continue;
      delete bindings[key];
      changed = true;
    }
    if (this.media?.noteBindings instanceof Map) {
      for (const [key, bound] of [...this.media.noteBindings]) {
        if (bound?.path === file.path) this.media.noteBindings.delete(key);
      }
    }
    if (this.settings.noteRollupState && Object.hasOwn(this.settings.noteRollupState, file.path)) {
      delete this.settings.noteRollupState[file.path];
      changed = true;
    }
    if (changed) {
      try { await this.saveData(this.settings); }
      catch (error) { this.notifyError('保存绑定', error, '检查设置'); }
    }
    const cleanup = this.pipeline2?.cleanupDeletedCourseAssets;
    if (typeof cleanup !== 'function') return null;
    try {
      return await cleanup({ targetPath: file.path });
    } catch (error) {
      console.error('[video-margin] deleted course asset cleanup failed', error);
      return null;
    }
  }

  /**
   * Migrate the internal assembly flag settings.pipeline2 silently.
   *
   * This field is not a user-facing toggle and has no settings control. It exists for one reason:
   * to let the assembly layer (adapters/obsidian-pipeline) reject callers that assemble before migration runs.
   *
   * History: it used to switch between the old and new pipelines, so older data.json files may hold false.
   * After the legacy write path was removed, false no longer means 'use the other path', only 'not migrated yet'.
   * So false is silently upgraded to true and persisted - no notice, because for the user
   * nothing happened: there is only one pipeline anyway.
   *
   * Idempotent: skip the disk write when already true, avoiding one extra IO on every startup.
   */
  async migratePipelineFlag() {
    if (this.settings.pipeline2 === true) return false;
    this.settings.pipeline2 = true;
    await this.saveData(this.settings);
    return true;
  }

  /**
   * The raw user writing preference; returns an empty string when it equals the built-in default.
   *
   * Single source of truth: both pipeline assembly (setupPipeline2) and the settings preview call this.
   * Duplicating the DEFAULT_PROMPT comparison in both places would eventually drift into
   * 'the preview says it applies but the request omits it' - the exact seam behind F-02.
   */
  customPrompt() {
    return customPromptFrom(this.settings);
  }

  /**
   * Assembly and lifecycle of the 2.0 pipeline.
   *
   * This method only creates the pipeline, restores state, and leaves drain timing to user actions.
   * Evidence, model, and note-writing logic live in adapters/obsidian-pipeline.js and application/;
   * do not move business logic into this file, or main.js becomes a monolith again.
   *
   * It is now the only pipeline, no longer an optional switch. Before consolidation this was
   * `generate: pipeline2 ? ingestIntoSegment : generateSegment`:
   * a long-lived coexistence of two architectures; after deleting the legacy branch the new pipeline must always be installed,
   * otherwise follow fails silently with no execution path.
   * Two hard boundaries remain:
   *   - real vaults still require explicit settings.pipeline2AllowRealVault authorization (vaultAllowed);
   *   - assembly failures must be reported, never a silent fallback to another system.
   *
   * Store the assembly result in this.pipelineLink as a structured value, not a pre-built message:
   * the settings tab must distinguish unauthorized (a security boundary), assembly failure, and ready,
   * because each needs a different user action; parsing a string prefix would eventually break.
   */
  async setupPipeline2() {
    if (this.pipeline2) return;
    await this.migratePipelineFlag();
    try {
      const created = createPipeline2({
        app: this.app,
        settings: this.settings,
        getModel: () => this.model,
        // User writing preference (F-02): production requests never passed it before; the settings prompt
        // only affected the retired pipeline and Golden Set evaluation. This layer now decides
        // whether the user actually wrote a preference, and the pipeline receives only the raw text.
        //
        // Same rule as the legacy path: a value equal to the built-in default counts as 'not written'.
        // The built-in default is a full prompt; injecting it as a preference would restate the default
        // rules after the hard constraints, wasting budget and changing the tone.
        getPreferences: () => this.customPrompt(),
        onState: (snapshot) => { this.lastPipelineState = snapshot; },
        // External image search goes through Obsidian requestUrl (Chromium network stack, system proxy included);
        // plain Node https ignores the proxy on this machine and fails outright.
        requestUrl,
      });
      if (!created.enabled) {
        // At this point the only remaining case is a real vault without explicit authorization.
        // That is a security boundary, not an error, but the user must know follow will not write notes,
        // instead of clicking start and seeing a string of unexplained failures.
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
      // Restore state only; do not fire requests here: opening Obsidian must not immediately spend API credits
      const resumed = await created.resume();
      this.pipeline2Resume = resumed;
      if (resumed.errors?.length) {
        console.warn('[video-margin] 2.0 恢复异常', resumed.errors);
        new Notice(`Video Margin：有 ${resumed.errors.length} 项恢复异常，已有笔记未受影响。`);
      }
    } catch (error) {
      this.pipelineLink = { kind: LINK_KIND.FAILED, detail: error.message };
      console.error('[video-margin] 2.0 装配失败', error);
      // Assembly failure of the only pipeline must surface immediately, or the user assumes the plugin works
      // until a whole lesson turns out to be missing from the note.
      this.notifyError('插件启动', error, '检查授权与设置', 9000);
    }
  }

  /**
   * Manually drain the 2.0 job queue.
   *
   * Report honestly: how many segments were processed, how many remain pending, how many need user action.
   * Never describe 'the queue was checked' as 'everything completed'.
   */
  async drainPipeline2() {
    if (!this.pipeline2) {
      // This used to say '2.0 pipeline is off in settings'; that toggle no longer exists,
      // and the message would send the user to a nonexistent control. Report the real reason only.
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
   * Open the manual recovery entry point for blocked or failed segments.
   *
   * List jobs only, never retry automatically; requeue/bindTarget runs on user choice, and the queue drains only on success.
   * This is the only user-operable exit for BLOCKED/FAILED jobs; commands and future UI share it.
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
   * Read-only coverage reconciliation for the current note; clearing requires a second confirmation in a modal.
   *
   * Report only records whose draft cannot be found in the body; never delete automatically, since the user may have edited them.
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

  /** Number of videos currently being followed; settings uses it to decide whether Stop Follow is available. */
  activeFollowCount() {
    let count = 0;
    for (const s of this.sessions.values()) if (s.enabled && s.follow) count += 1;
    return count;
  }

  /**
   * Stop follow for every active video.
   *
   * This is not a pipeline shutdown: the pipeline stays assembled and queued segments wait in the ledger for the next drain.
   * Settings exposes it because the drain button needs a real emergency stop beside it:
   * when the queue is growing, the first thing a user wants is 'stop recording now'.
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
   * Open the note for the same video the way Media Extended does:
   * create a Markdown leaf on the right without touching the video pane, or switch to it when already open.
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
    // The file is already open in a leaf: activate it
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
   * Move a legacy plaintext apiKey into SecretStorage and clear the plaintext copy on success.
   * The plaintext lives only inside this function; on failure keep it and record the error so settings can show it.
   */
  async migrateKey() {
    const legacy = String(this.settings.apiKey || '').trim();
    this.secrets.load();
    const inStore = this.secrets.cached;

    if (inStore) {
      // The store already has a key: the plaintext is a redundant copy, delete it
      if (legacy) {
        this.settings.apiKey = '';
        await this.saveSettings();
      }
      return;
    }
    if (!legacy) return;

    const r = await this.secrets.set(legacy);
    if (r.ok && r.storage === 'secret-storage') {
      this.settings.apiKey = '';
      await this.saveSettings();
      console.log('[VM] 明文密钥已迁入 SecretStorage 并清除');
    } else if (!r.ok) {
      console.warn('[VM] 密钥迁移失败，暂留明文：', r.error);
    }
  }

  onunload() {
    this.unloading = true;
    if (this.pumpRetryTimer) { clearTimeout(this.pumpRetryTimer); this.pumpRetryTimer = null; }
    const pipeline = this.pipeline2;
    const follows = new Set(this.followers);
    for (const session of this.sessions.values()) {
      if (session.follow) follows.add(session.follow);
      session.follow = null;
      this.destroy(session);
    }
    this.sessions.clear();
    this.noteRollupService = null;
    this.notePreview?.close();
    if (this.audio) this.audio.pause();
    document.querySelectorAll('.vm-panel').forEach((e) => e.remove());
    document.querySelectorAll('.vm-host').forEach((e) => e.classList.remove('vm-host'));

    void flushFollowersBeforeDispose({ followers: [...follows], pipeline, timeoutMs: 1500 })
      .then((result) => {
        if (this.pipeline2 === pipeline) this.pipeline2 = null;
        this.followers.clear();
        if (result.pending > 0) {
          new Notice(`插件卸载时有 ${result.pending} 段未保存，请查看跟随诊断`, 9000);
        }
        if (result.failed > 0) console.warn('[video-margin] unload flush incomplete', result);
      })
      .catch((error) => {
        pipeline?.dispose();
        if (this.pipeline2 === pipeline) this.pipeline2 = null;
        this.followers.clear();
        console.error('[video-margin] unload flush failed', error);
        new Notice('插件卸载时刷盘失败，请查看跟随诊断', 9000);
      });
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
    // Review loop (Issue #16): generate the card file from course context and open the review entry.
    // These commands are the first user-reachable surface for the card feature;
    // before this, only tests called note/cards.js.
    //
    // Why not reuse when(): it requires the active leaf to be a media view.
    // Review cards are the opposite: users open the course note body to review,
    // so the active leaf is Markdown and the media view may already be closed.
    // when() would hide the command exactly when it is needed (checkCallback returns false),
    // leaving no palette entry and no clue; that is how the device test failed.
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
    this.addCommand({
      id: 'rewrite-course',
      name: '精简重写本课笔记（全篇总结、重查配图并清理附件）',
      checkCallback: (checking) => {
        const file = this.reviewTargetFile() || this.app.workspace.getActiveFile();
        if (!file || file.extension !== 'md') return false;
        if (!checking) void this.rewriteCourseNote(file);
        return true;
      },
    });
    this.addCommand({ id: 'toggle-timeline', name: '切换课程笔记时间轴显示', callback: () => this.toggleTimelineInActiveEditor() });
    this.addCommand({ id: 'open-semantic-timeline', name: '打开本课程的语义时间轴', checkCallback: when((_, view) => this.openSemanticTimeline(view)) });
    // 2.0: manually drain pending jobs. Never auto-run on vault open, to avoid spending quota.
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
    this.addCommand({ id: 'test-connection', name: '测试 DeepSeek 连接', callback: () => this.ping() });
  }

  activeView() {
    const v = this.app.workspace.activeLeaf?.view;
    return this.media.isMediaView(v) ? v : null;
  }

  /**
   * Build a machine-readable follow diagnostic.
   *
   * Read only media identity, runtime phase, target path, and ledger counts; never subtitles, screenshots, keys, or
   * request bodies. Automation and the command palette share one set of facts instead of guessing follow state.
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
        // On first sight of a Bilibili webviewer, collapse the toolbar into the Fairy orb: one click starts follow,
        // hovering expands the full toolbar. Local video and player views keep their normal shape.
        autoOrb: view?.getViewType?.() === 'webviewer',
      };
      this.sessions.set(id, s);
    }
    s.view = view;
    return s;
  }

  destroy(s) {
    if (s.courseFlow?.engine) {
      const cf = s.courseFlow;
      cf.active = false;
      const phase = cf.engine.state?.phase;
      if (phase === 'preparing') void cf.engine.cancelPreparation();
      else if (phase === 'following' || phase === 'stopped') void cf.engine.stop().catch((error) => { console.warn('[video-margin] course-flow stop on destroy failed', error); });
    }
    if (this.unloading) s.follow?.dispose();
    else s.follow?.stop();
    if (!s.follow?.draining) this.followers.delete(s.follow);
    cancelAnimationFrame(s.fitRaf);
    s.runToken = (s.runToken || 0) + 1; // invalidate any in-flight start or step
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
   * MediaAdapter owns the only implementation (viewOfBinding calls it directly).
   * This method only forwards; a second copy would drift,
   * and the drift shows up as a silent failure where one caller never finds the view.
   */
  allMediaViews() {
    // media may not exist before assembly; the status-bar sync runs before assembly.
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
        this.guestSurfaces?.invalidate(guest);
        if (session) this.invalidateGuestGlass(session);
        this.sync();
        void this.refreshWebviewSurfaces({ force: true });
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

  /**
   * Probe open Web Viewer guests for a visible HTML5 video.
   *
   * This is the single visibility gate for webview toolbars, including Bilibili:
   * no `<video>` on screen means no toolbar; any site with one becomes eligible.
   */
  async refreshWebviewSurfaces({ force = false } = {}) {
    if (!this.guestSurfaces || this.unloading) return;
    let leaves = [];
    try { leaves = this.app.workspace.getLeavesOfType('webviewer') || []; }
    catch (error) {
      console.warn('[video-margin] webview scan failed', error);
      return;
    }
    for (const leaf of leaves) {
      const view = leaf?.view;
      const guest = view?.containerEl?.querySelector?.('webview');
      if (!guest || !guest.isConnected) continue;
      const previous = this.guestSurfaces.state(guest);
      const next = await this.guestSurfaces.probe(guest, { force });
      if (this.unloading || !guest.isConnected) continue;
      if (!sameSurface(previous, next)) {
        this.sync();
      } else if (next.visible) {
        const session = this.sessions.get(view.leaf?.id);
        if (session?.bar?.isConnected) this.alignBarToPicture(session);
      }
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
      // Reclaim a session once its view is gone, even if it still reports enabled.
      // Skipping enabled sessions used to leak a session and keep the 1,200-frame buffer resident.
      if (s.enabled) {
        new Notice('视频页已关闭，跟随笔记已停止', 3000);
      }
      this.destroy(s);
      this.sessions.delete(id);
    }
    this.syncStatusBar();
  }

  /**
   * Mount the UI as one compact top row.
   * It floats in a reserved strip above the view content.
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

    /* Keep the glass warp on its own layer: the container stays transparent and only the warp distorts the background.
       This follows rdev/liquid-glass-react (6.8k stars): the backdrop layer ripples
       while the content layer stays sharp; applying backdrop-filter to the whole bar made its lower edge look solid. */
    const warp = document.createElement('span');
    warp.className = 'vm-glass-warp';
    warp.setAttribute('aria-hidden', 'true');
    bar.appendChild(warp);

    /* Liquid highlight sheet that slides between buttons as the pointer moves across controls */
    const lens = document.createElement('span');
    lens.className = 'vm-lens';
    lens.setAttribute('aria-hidden', 'true');
    bar.appendChild(lens);
    s.barWarp = warp;
    s.barLens = lens;

    /* Main toggle: the Fairy H.D.D eye (Zenless Zone Zero)
       Asset: assets/fairy-eye.svg, adapted from dsh-fairy-zzz-for-jediliu (MIT).
       Off closes the eye (outer ring plus one lash line); on opens it with a breathing halo. */
    const sw = document.createElement('button');
    sw.className = 'vm-rec';
    sw.type = 'button';
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', 'false');
    sw.setAttribute('aria-label', '跟随笔记开关');
    sw.innerHTML = fairyEye(String(s.id || 'x').replace(/[^a-zA-Z0-9]/g, ''));
    sw.onclick = (e) => {
      e.stopPropagation();
      // While collapsed, expand first: the product requires one click on the orb to expand, then a click on the eye to start,
      // so a stray tap never starts recording.
      if (s.collapsed) {
        this.expandBar(s);
        return;
      }
      this.toggle(s);
    };

    /* Status label */
    const status = document.createElement('button');
    status.type = 'button';
    status.tabIndex = -1;
    status.className = 'vm-status';
    status.textContent = '未开启';

    /* Secondary label (countdown / last capture), shown with reduced emphasis */
    const sub = document.createElement('span');
    sub.className = 'vm-sub';

    /* Timeline progress orb */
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
     * Icons: Lucide line artwork (24x24 viewBox, stroke 2, currentColor) to match
     * Obsidian's own icon system and stay legible at small sizes.
     */
    const svgIcon = (paths) =>
      `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
    const ICONS = {
      capture: svgIcon('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>'),
      tidy: svgIcon('<path d="M4 7h16M4 12h10M4 17h13"/>'),
      settings: svgIcon('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
    };

    /* Icon button: 44 px hit area, 36 px visual size */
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

    /* Inline media-time stepper.
     * Keep only the middle value: clicking cycles presets; the -/+ buttons are gone
     * because the floating window is narrow and side buttons waste space and invite mis-taps. */
    const stepper = () => {
      const wrap = document.createElement('span');
      wrap.className = 'vm-step';
      const val = document.createElement('button');
      val.type = 'button';
      val.className = 'vm-step-val';
      val.textContent = `${this.settings.recordIntervalSec}s`;
      val.title = '记录间隔，点击切换预设';

      const apply = async (v) => {
        const next = recordInterval(v);
        this.settings.recordIntervalSec = next;
        val.textContent = `${next}s`;
        await this.saveSettings();
      };
      val.onclick = async (e) => {
        e.stopPropagation();
        const presets = [15, 30, 45, 60, 90, 120];
        const i = presets.indexOf(this.settings.recordIntervalSec);
        await apply(presets[(i + 1) % presets.length]);
      };
      wrap.append(val);
      return wrap;
    };

    bar.append(
      group(sw, orb, status, sub),
      sep(),
      group(stepper()),
      sep(),
      group(
        icon(ICONS.capture, '立即记一条', () => this.step(s, { force: true })),
        icon(ICONS.tidy, '整理本课', () => { void this.manualCourseFlow(s); }),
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

    // Auto-collapse idle clock: pointer entry, pointer down, and keyboard focus all reset it
    const touched = () => {
      s.lastInteractAt = Date.now();
      this.expandBar(s);
    };
    bar.addEventListener('pointerenter', (event) => {
      if (event.pointerType === 'touch') return;
      s.hoverBar = true;
      // Collapsed is a standalone orb: hover does not expand it; wait for a click.
      // It used to expand on hover, so the orb stretched at the slightest touch and never looked like an orb.
      if (s.collapsed) return;
      touched();
      this.refreshGuestGlass(s);
    });
    bar.addEventListener('pointerleave', () => {
      s.hoverBar = false;
      /*
       * Do not remove the refraction layer entirely.
       *
       * The toolbar is normally always visible: dropping the canvas on pointer leave means that most of the time
       * the user sees only CSS backdrop-blur - ordinary translucent blur posing as Liquid Glass.
       * Video frames change during playback, so redraw one fresh sample after pointer leave instead of keeping a stale frame
       * or clearing the canvas; keep the bar layer available while the panel is open too.
       */
      s.lastInteractAt = Date.now();
      if (!s.panel) this.refreshGuestGlass(s);
    });
    bar.addEventListener('pointerdown', (event) => {
      if (s.collapsed) return;
      if (event.pointerType !== 'touch' || !s.collapsed) touched();
    });
    bar.addEventListener('focusin', () => { if (!s.collapsed) touched(); });

    // Clicking the status label expands while collapsed; the eye only toggles follow
    status.setAttribute('aria-label', '展开跟随工具栏');
    status.addEventListener('click', (e) => {
      if (!s.collapsed) return;
      e.stopPropagation();
      this.expandBar(s);
    });

    this.bindLens(s);
    this.bindFairy(s);

    /*
     * Key point: the title bar is a solid color (white in light themes), so glass over it is invisible.
     * Float and center the toolbar over the video so refraction has real pixels to bend.
     */
    this.applyLayout(s);
    /*
     * Glass refraction is not triggered just once here.
     *
     * Device test: the DOM is rebuilt after mount(), so a captured <video> detaches immediately
     * and its loadeddata never fires; a one-shot setTimeout can also land exactly
     * while readyState is 0, with no second chance afterwards.
     * The toolbar then stays on CSS backdrop-blur (frosted glass),
     * while the user explicitly distinguishes real refraction from ordinary blur (#22).
     * So tick() drives it: whenever the bar is visible without a canvas, try again.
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

    /* Apply the refraction filter once its resource is ready */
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
        // fitBar changes data-fit and therefore its own size; mutating synchronously in the callback triggers
        // "ResizeObserver loop completed with undelivered notifications".
        // measure on the next frame instead, and schedule at most once per frame.
        if (s.fitRaf) return;
        s.fitRaf = requestAnimationFrame(() => {
          s.fitRaf = null;
          this.fitBar(s);
          this.alignBarToPicture(s);
          this.applyGlass(s);
        });
      });
      s.ro.observe(bar);
      // Narrow parent containers (split panes, expanded sidebar) must shrink the toolbar too
      const parentEl = bar.parentElement;
      if (parentEl) s.ro.observe(parentEl);
    } catch (_) {}
  }

  /**
   * Liquid highlight sheet that moves between buttons.
   * When the pointer enters a control, the highlight glides over from the previous one - the visible part of the inter-button motion.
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

  /** Keep the Fairy eye open; rotate the pupil only while follow is on. */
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
    this.fitBar(s);
    this.alignBarToPicture(s);
  }

  /**
   * Keep the toolbar pinned to the top of the video view.
   *
   * Product decision (blueprint v1.2): the overlay is a view-top strip, never
   * positioned over the video picture. The method name is kept so existing
   * layout callers continue to converge on the same top-pinned state; stale
   * inline picture anchors are cleared here.
   */
  alignBarToPicture(s) {
    const bar = s.bar;
    if (!bar) return;
    this.clearBarAnchor(bar);
    const video = s.view?.containerEl?.querySelector?.('video');
    if (s.bar?.dataset && !video) {
      const guest = s.view?.containerEl?.querySelector?.('webview');
      const surface = this.guestSurfaces?.state(guest);
      if (surface && surface.onScreen === false) bar.dataset.surface = 'hidden';
      else delete bar.dataset.surface;
    }
  }

  clearBarAnchor(bar) {
    if (!bar) return;
    bar.style.removeProperty('top');
    bar.style.removeProperty('left');
    bar.dataset.anchored = '0';
    if (bar.dataset) delete bar.dataset.surface;
  }

  /**
   * Rectangle of the actual video image inside the element, accounting for object-fit bars.
   *
   * Implemented in glass.js because it is part of refraction (glass only bends what it floats over),
   * and living there lets unit tests cover it. This method only forwards.
   *
   * Never spread the element with { ...video }: videoWidth/videoHeight are prototype getters,
   * so spreading copies only own properties and yields undefined, silently breaking alignment (seen on device).
   * Pass a minimal explicit shape object instead.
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
      s.fitWidths = null; // re-measure after theme font or CSS variable changes
      this.applyLayout(s);
      this.applyGlass(s);
      this.paint(s);
    }
  }

  /**
   * Adapt the toolbar width to the media pane.
   *
   * A split pane may leave only 290 px for video while the full toolbar needs 350 px, and overflow clipping
   * cuts the extra width, which looks like the left side was chopped off.
   *
   * Step down through layouts until the real width fits the container (not three independent thresholds):
   * threshold checks keep comparing against the full width after shrinking and never grow back.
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

    // Measure widths only on first mount or CSS changes; ResizeObserver callbacks then compare numbers only.
    // The old implementation wrote data-fit and read offsetWidth five times per resize, forcing sync layout.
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
    // Local vault videos have no webview: sample pixels from the <video> element for refraction.
    // Without this branch, local playback shows only a CSS blur - frosted glass, not refraction,
    // and the user explicitly requires the two to be distinguishable (#22).
    if (!guest) {
      const video = s.view.containerEl.querySelector('video');
      if (!video) return;
      if (video.ownerDocument.defaultView.matchMedia('(prefers-reduced-transparency: reduce)').matches) return;
      // The toolbar is always visible, so refraction cannot depend on hover alone:
      // users would otherwise see plain CSS blur most of the time. The default target is the bar;
      // switch to the panel layer only while the panel is open.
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
           * Choose text contrast from the actual sampled luminance.
           *
           * The old overLight flag looked only at the Obsidian theme, so light themes kept dark text
           * over dark video; in the device screenshot the 'off' label
           * was nearly invisible over the dark red gradient.
           *
           * Threshold 0.55: below it the background counts as dark and text turns light. This is not arbitrary:
           * WCAG 4.5:1 contrast is tightest for both black and white around mid grey (about 0.18 luminance),
           * so a slightly higher cutoff keeps text bright enough over dark video.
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
    if (guest.ownerDocument.defaultView.matchMedia('(prefers-reduced-transparency: reduce)').matches) return;
    // Same as the local-video branch: the toolbar is always visible and the bar is the default target,
    // so never fall back to plain CSS blur just because the pointer is not hovering.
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

  /** Refresh the status text only (1 Hz countdown) to avoid re-laying out the whole toolbar. */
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
      // Queue length and capture backpressure are internal bookkeeping the user does not need;
      // the floating window keeps only 'time + state', with details in the diagnostic panel.
      const subText = '';
      s.subEl.textContent = subText;
      // The secondary line is also ellipsized by CSS, so expose its full text.
      s.subEl.title = subText;
      if (subText) s.subEl.setAttribute('aria-label', subText);
      else s.subEl.removeAttribute('aria-label');
    }
  }

  /**
   * Collapse into the Fairy orb plus a compact follow-status strip.
   * This only sets data-collapsed on the bar; CSS hides the stepper, icons, and subtitle,
   * while the eye and status light stay visible so clicking the status label restores the full toolbar.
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
    // The user already interacted: stop collapsing back to the orb automatically.
    s.autoOrb = false;
    if (!s.collapsed) return;
    s.collapsed = false;
    s.bar.dataset.collapsed = '0';
    s.statusEl.tabIndex = -1;
    this.applyGlass(s);
  }

  /**
   * Collapse the toolbar to the Fairy orb while follow has not started.
   *
   * Why: in a new vault, the first Bilibili page would otherwise show a full toolbar
   * (or nothing) and require clicking the Fairy eye to start; users want an orb on page open,
   * one click to start. Only the not-following shape changes: hovering still expands the full
   * toolbar (pointerenter -> expandBar).
   */
  collapseToOrb(s) {
    if (!s.bar || s.collapsed) return;
    s.collapsed = true;
    s.bar.dataset.collapsed = '1';
    s.bar.dataset.collapseMode = 'orb';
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
    if (!on) {
      if (s.autoOrb) this.collapseToOrb(s);
      else this.expandBar(s);
    }
    if (s.recEl) {
      s.recEl.setAttribute('aria-checked', String(on));
      s.recEl.dataset.on = on ? '1' : '0';
      s.recEl.title = on ? '停止跟随' : '开始跟随';
      if (on) s.startFairy?.();
      else s.stopFairy?.();
    }

    if (s.stepperEl) s.stepperEl.textContent = `${recordInterval(this.settings.recordIntervalSec)}s`;
    this.paintStatus(s);
    if (s.statusEl) {
      if (s.courseFlowStatusHandler) s.statusEl.removeEventListener('click', s.courseFlowStatusHandler);
      s.courseFlowStatusHandler = (event) => {
        if (s.collapsed || !s.courseFlowStatus?.clickable) return;
        event.stopPropagation();
        void this.onCourseFlowStatus(s);
      };
      s.statusEl.addEventListener('click', s.courseFlowStatusHandler);
    }
    if (s.panel) s.panel.dataset.style = this.settings.style;
  }
  toggle(s) {
    if (s.courseFlow?.active) {
      const phase = s.courseFlow.engine?.state?.phase;
      if (phase === 'finalizing') return;
      if (phase === 'preparing') { void this.stopCourseFlow(s); return; }
    }
    if (s.enabled || s.phase === 'checking' || s.phase === 'preparing') this.stop(s);
    else this.start(s);
  }

  /** Status-bar label: show the entry point when idle and Stop Follow while following. */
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
        : degraded ? '需处理 · 点此停止'
          : runtime.phase === 'paused' ? '已暂停 · 点此停止'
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

  /** Status-bar click: stop while following, start when a media view exists, otherwise open the workbench. */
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
    // Guard: no concurrent start while checking, so two starts cannot create two FollowSession objects.
    //
    // But checking must self-heal: if the picker never opens or never settles,
    // the state stays on checking and this guard returns every later click immediately,
    // which looks like an unresponsive plugin (reproduced on device).
    // So after a bounded age the previous check is treated as dead and a new start is allowed.
    if (s.phase === 'checking') {
      const age = Date.now() - (s.phaseAt || 0);
      if (age < START_CHECKING_TIMEOUT_MS) return;
      s.phase = 'idle';
      s.label = '';
      this.paint(s);
    }
    if (s.courseFlow?.active) return;
    if (s.enabled || s.follow?.draining || s.choosingNote) return;
    const vaultAuth = this.courseFlow?.vaultAuthorization?.();
    if (vaultAuth && !vaultAuth.ok) {
      new Notice(vaultAuth.message, 9000);
      this.openPluginSettings('general-vault');
      return;
    }
    const token = s.runToken = (s.runToken || 0) + 1;
    s.phase = 'checking';
    s.phaseAt = Date.now();
    s.label = '检查中';
    this.paint(s);
    const view = s.view;
    const identify = () => {
      const meta = this.media.meta(view);
      return { key: this.media.identity(meta), meta };
    };
    try {
      // A season URL does not identify the currently playing Cheese episode.
      // Resolve it before creating a note; last_ep_id alone is only a resume hint.
      // Refresh the real playing part first: after a part switch the URL and player lag by about 1.5 s,
      // and without this the new note opens with the old part identity (device: switching to p10 still opened p9).
      try { await this.media.refreshPlayedPart?.(view); } catch (_) { /* if the refresh fails, keep going with the URL identity */ }
      if (token !== s.runToken) return;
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
      // The {{course}} folder template needs a course name: the season title for a paid course, the video title for a BV video.
      // Resolve it before the picker, or needsNoteChoice and note creation would use two different paths.
      const courseTitle = await this.media.courseTitleFor?.(view, source.meta).catch(() => '');
      if (token !== s.runToken) return;
      if (courseTitle) source.meta = { ...source.meta, courseTitle };
      // Binding a note may open a picker. The picker is a separate overlay, so the toolbar must not keep showing
      // 'checking' while it waits: that looks like a frozen plugin (confirmed on device).
      // Predict whether this run will really ask the user, and set the matching label.
      const willAsk = this.needsNoteChoice(view, source.meta);
      if (willAsk) {
        s.phase = 'choosing';
      s.label = '请在上方选择笔记';
        this.paint(s);
      }
      const binding = source.key && await this.bindSource(view, source, true);
      if (token !== s.runToken) return;
      // If the user closes the picker without choosing, return to retryable idle instead of staying on choosing
      if (!binding || identify().key !== source.key) {
        s.phase = 'idle';
        s.label = '已取消';
        this.paint(s);
        return this.rejectStart(s, { message: '请打开视频并选择目标笔记' });
      }
      return await this.startCourseFlow(s, { binding, token });
      // Each start click is a new viewing session.
      //
      // The binding is shared across segments and may still hold a sessionId from the previous run.
      // Without clearing it first, the new FollowSession sees 'binding.sessionId exists'
      // and reuses the old identity for every new segment (device: replaying 4 segments kept the first sessionId).
      // So clear it, create the session, then write the new identity explicitly.
      // Finish the whole-course subtitles -> knowledge outline first, then write the first segment:
      // otherwise the first segment has no outline, or writes against half of one and garbles later chapter names.
      s.label = '准备知识框架';
      this.paint(s);
      await this.waitForOutlineReady(binding);
      if (token !== s.runToken) return;
      if (binding) delete binding.sessionId;
      const followSessionId = `sess:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const follow = new FollowSession({
        identify,
        bind: (next) => this.bindSource(view, next, true),
        snapshot: (force) => this.playerCapture.snapshot(view, {
          // When capture is backpressured, stop sampling new frames: backpressure means fewer frames, not dropped captured segments.
          // The capture clock keeps reporting, so segment boundaries and the timeline stay accurate.
          frame: !follow.backpressured, force, audio: this.settings.asrFallback, scene: this.settings.adaptiveInterval,
          maxWidth: this.settings.frameMaxWidth, quality: this.settings.imageQuality,
        }, this.capture.contentsForCapture(view)),
        audio: (from, to) => this.playerCapture.audio(view, from, to),
        resetAudio: () => this.playerCapture.audio(view, 0, 0, true).catch(() => {}),
        // Refresh the real playing part before sampling: Bilibili automatic episode switching lags the URL by about 1.5 s,
        // and without it the new part's frames and subtitles are attributed to the old part identity.
        onBeforeSample: () => this.media.refreshPlayedPart(view),
        // Capture has one job: turn evidence into a persisted job.
        //
        // This used to be generate, chaining capture -> model request -> note write in one path.
        // That shape had an unacceptable property: a slow model blocked the capture queue, and a full queue dropped segments
        // (the legacy queue capped at 12 and rejected further segments as a generation backlog).
        // Capture and generation are now decoupled: persistence is a local write with no network request, so model latency only affects
        // when the note is finished, not whether the lesson was recorded.
        //
        // The pipeline stays single: persistence and generation both go through the same coordinator, with no second write path.
        persist: (job, signal) => this.persistSegment(job, signal),
        report: (state) => {
          if (s.follow === follow && !this.unloading) this.reportFollow(s, state);
          if (state.generating === false && follow.stopped) this.followers.delete(follow);
        },

        // ASR enablement is independent of which pipeline writes the note.
        //
        // This used to read settings.asrFallback && !this.pipeline2: enabling 2.0 disabled audio capture entirely.
        // The rationale was that 2.0 had no audio field and would drop it,
        // but that froze a capture defect into product behavior: the user enabled speech and saw no error,
        // while subtitle-free lessons silently degraded to screenshots and the lecture audio was unrecoverable.
        // Audio now enters EvidenceBundle (persistence plus transcription), and capture follows the setting unconditionally.
        speechEnabled: () => this.settings.asrFallback === true,
        intervalSeconds: () => this.settings.recordIntervalSec,
        adaptive: () => this.settings.adaptiveInterval,
        sessionId: followSessionId,
        // Retry Bilibili subtitle retrieval before settling the segment so one transient failure does not leave the lesson subtitle-free.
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
      s.label = '等待首段';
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
   * Whether this follow start will open the note picker.
   *
   * Affects only the toolbar label ('checking' vs 'choose a note');
   * noteFileFor() remains the single source of truth for note selection.
   *
   * This method belongs to the host plugin, so use this.app, not this.plugin.app:
   * the latter is the adapter-layer (MediaAdapter) access pattern.
   *
   * Device consequence (this bug was once hidden by the catch below): writing this.plugin.app throws
   * a TypeError, the catch below treats it as a failed prediction and returns false,
   * so the picker was required while the toolbar kept showing 'checking' - a frozen-looking plugin.
   */
  needsNoteChoice(view, meta) {
    try {
      if (!this.media.identity(meta)) return false;
      const key = this.media.noteKey(meta);
      const app = this.app;
      // settings.noteBindings may be missing in old configs; Object.hasOwn(undefined) throws,
      // and this is only a label prediction, so it must never interrupt startup.
      const bindings = this.settings?.noteBindings || {};
      const explicitCandidate = Object.hasOwn(bindings, key) && typeof bindings[key] === 'string'
        ? bindings[key].trim()
        : '';
      const explicitPath = this.media.isUsableNotePath?.(explicitCandidate) === false ? '' : explicitCandidate;
      const hasExplicit = Boolean(explicitPath);
      if (hasExplicit && app.vault.getFileByPath(bindings[key] || '')?.extension === 'md') return false;
      const cached = this.media.noteBindings?.get?.(key);
      if (cached && app.vault.getFileByPath(cached.path) === cached) return false;
      if (this.settings?.autoCreateNotes) {
        const files = app.vault.getMarkdownFiles();
        const exact = files.filter((file) => this.media.isUsableNotePath?.(file.path) !== false
          && this.media.noteIdentityFromFrontmatter(file) === key);
        // Keep in step with noteFileFor: with no candidates and no name collision, create automatically without asking.
        // Without the notePathCollision check the label would promise auto-create while the code opens the picker.
        if (!exact.length && !this.media.notePathCollision(meta)) return false;
      }
      return true;
    } catch (_) {
      // If the prediction fails, treat it as 'no label change': a cosmetic label must never fail startup.
      // But this catch once hid a real bug (this.plugin -> TypeError),
      // so record the exception for diagnosis instead of swallowing it silently.
      if (!this.needsNoteChoiceErrors) this.needsNoteChoiceErrors = [];
      this.needsNoteChoiceErrors.push(_);
      if (this.needsNoteChoiceErrors.length > 10) this.needsNoteChoiceErrors.shift();
      return false;
    }
  }

  async bindSource(view, { key, meta }, choose) {
    // Use the API title when creating a note: the DOM title briefly stays on the previous video after in-site navigation.
    let chosenMeta = meta;
    if (this.media.noteTitleFor) {
      const apiTitle = await this.media.noteTitleFor(view, meta).catch(() => '');
      if (apiTitle) chosenMeta = { ...meta, title: apiTitle };
    }
    // A re-bind during follow (part switch) bypasses start(), so fill in the course name here
    // or the {{course}} folder degrades to the page title.
    if (!chosenMeta.courseTitle && this.media.courseTitleFor) {
      const courseTitle = await this.media.courseTitleFor(view, meta).catch(() => '');
      if (courseTitle) chosenMeta = { ...chosenMeta, courseTitle };
    }
    const file = await this.media.noteFileFor(view, { choose, meta: chosenMeta });
    if (!file || this.media.identity(this.media.meta(view)) !== key) return null;
    // Keep the resolved API title and course name on the live binding so subtitles,
    // outline prompts and persisted jobs see the same names used for the note path.
    const binding = { key, meta: chosenMeta, file, cues: [], subtitleStatus: 'loading' };
    // Category/uploader/description decide between knowledge notes and record notes; missing values do not block follow.
    binding.videoMeta = this.media.videoMeta ? this.media.videoMeta(view, meta) : Promise.resolve(null);
    binding.subtitles = (this.settings.useSubtitles ? this.media.cues(view, meta) : Promise.resolve([]))
      .then((cues) => {
        binding.cues = L.dedupeCues(cues);
        binding.subtitleStatus = cues.status || (binding.cues.length ? 'available' : 'empty');
        binding.subtitleAttemptedAt = Date.now();
        // The whole course subtitles are already here: plan the course outline now so the first segment can use it.
        this.primeCourseOutline(binding);
      }).catch(() => {
        binding.subtitleStatus = 'error';
        binding.subtitleAttemptedAt = Date.now();
      });
    return binding;
  }

  /**
   * Retry subtitles only after a source has been bound.
   *
   * Why retry: subtitles are fetched once during bindSource, and the Bilibili endpoint intermittently returns
   * 'no track / mismatched track / timeout'; on device, 2 of 5 fetches for the same course failed.
   * One failure would pin binding.cues to empty forever, degrading every later segment of the lesson to screenshots,
   * so the user sees 'the plugin stopped fetching subtitles today' when the real cause was a one-second hiccup.
   *
   * Retry only while subtitles are still missing, with a per-binding cooldown,
   * so no sampling tick fires another subtitle request.
   */
  async ensureSubtitles(binding) {
    if (!this.settings.useSubtitles) return;
    if (!binding || binding.cues?.length) return;
    const now = Date.now();
    const last = binding.subtitleAttemptedAt || 0;
    // Retry at most every 20 s; the Bilibili subtitle endpoint caches responses for 15 s
    if (now - last < 20000) return;
    binding.subtitleAttemptedAt = now;
    try {
      // Clear the subtitle cache to force a real request instead of hitting the previous failed 15 s cache entry
      this.media.subtitleRequests?.delete?.(binding.key);
      const cues = await this.media.cues(this.viewOfBinding(binding) || undefined, binding.meta);
      const list = L.dedupeCues(cues);
      if (list.length) {
        binding.cues = list;
        binding.subtitleStatus = cues.status || 'available';
        void this.primeCourseOutline(binding);
      } else {
        binding.subtitleStatus = cues.status || 'empty';
      }
    } catch (_) {
      binding.subtitleStatus = 'error';
    }
  }

  /** Find the media view that currently carries a binding (subtitle retry needs the view to reach the webview). */
  viewOfBinding(binding) {
    // allMediaViews() returns view objects, not { view } wrappers.
    // Destructuring it wrongly yields undefined, the retry never finds a view, and subtitles stay empty forever -
    // such mistakes throw nothing and only surface as 'the feature does nothing', so stay close to the API.
    for (const view of this.media.allMediaViews?.() ?? []) {
      try {
        if (this.media.identity(this.media.meta(view)) === binding.key) return view;
      } catch (_) { /* the view may be mid-teardown */ }
    }
    return null;
  }

  stop(s) {
    if (s.courseFlow?.active) {
      void this.stopCourseFlow(s);
      return;
    }
    s.runToken = (s.runToken || 0) + 1;
    s.enabled = false;
    s.follow?.stop();
    if (!s.follow?.draining) this.followers.delete(s.follow);
    s.phase = s.follow?.draining ? 'sending' : 'idle';
      s.label = s.follow?.draining ? '结算中' : '已停止';
    this.expandBar(s);
    this.paint(s);
    // Return to the standalone orb after stop: otherwise one follow leaves the toolbar expanded forever and
    // the user never sees an orb again. Keep it expanded while the final segment is still settling.
    if (!s.follow?.draining) {
      s.autoOrb = true;
      this.collapseToOrb(s);
    }
  }

  askCourseFlow(title, lines, choices) {
    return new Promise((resolve) => {
      let answered = false;
      const modal = new Modal(this.app);
      modal.onOpen = () => {
        const root = modal.contentEl;
        root.empty?.();
        root.createEl('h3', { text: title });
        for (const line of Array.isArray(lines) ? lines : [lines]) root.createEl('p', { text: String(line) });
        const actions = root.createDiv();
        for (const choice of choices) {
          const button = actions.createEl('button', { text: choice.label, cls: choice.primary ? 'mod-cta' : '' });
          button.onclick = () => { answered = true; resolve(choice.value); modal.close(); };
        }
      };
      modal.onClose = () => { if (!answered) resolve(null); };
      modal.open();
    });
  }

  async onCourseFlowStatus(s) {
    const engine = s.courseFlow?.engine;
    if (!engine) return;
    const status = engine.getStatus();
    const lastError = engine.state.lastError;
    if (status.budgetDegraded) {
      new Notice('随堂草稿预算已用完，仍在保存证据；成稿预留未动。请到 设置 → AI 与预算 调整本课费用上限。');
      this.openPluginSettings('ai-budget');
      return;
    }
    if (status.phase === 'pending_confirm') {
      const target = engine.state.pendingConfirm?.[0];
      if (!target) return;
      const action = await this.askCourseFlow('这份草稿你修改过', ['已保留你的修改，模型终稿暂存未覆盖。'], [
        { label: '保留我的修改', value: 'keep', primary: true },
        { label: '替换为终稿', value: 'replace' },
        { label: '稍后处理', value: null },
      ]);
      if (!action) return;
      await engine.resolvePendingConfirm(target, action);
    } else if (status.phase === 'pending_update') {
      await this.manualCourseFlow(s);
      return;
    } else if (status.phase === 'error') {
      const view = courseFlowModel.failureView(lastError) || { title: '整理未完成', detail: '已保留草稿与证据。', primaryAction: '继续整理' };
      new Notice(`${view.title}：${view.detail}`);
      if (view.target === 'budget') return;
      if (view.target === 'ai-budget') { this.openPluginSettings('ai-budget'); return; }
      if (view.target === 'retry') {
        if (lastError?.stage === 'prepare') await this.start(s);
        else await this.manualCourseFlow(s);
        return;
      }
    } else if (status.canCancelFinalize) {
      await engine.cancelFinalize();
    }
    const next = engine.getStatus();
    s.courseFlowStatus = next;
    s.label = courseFlowModel.shortStatusLabel(next);
    s.phase = next.phase;
    this.paint(s);
  }

  async manualCourseFlow(s) {
    const active = s.courseFlow;
    const engine = active?.engine;
    if (!engine?.map) { new Notice('还没有可整理的课程内容'); return; }
    const before = engine.getStatus();
    if (before.canCancelFinalize) { await engine.cancelFinalize(); return; }
    if (before.phase === 'pending_confirm') { await this.onCourseFlowStatus(s); return; }
    let title = before.phase === 'following' || before.phase === 'stopped' ? '现在成稿？' : '重新整理本课？';
    let lines = before.phase === 'following' || before.phase === 'stopped'
      ? ['将结束跟随并整理已记录内容。'] : ['会调用模型并更新有变化的知识点；你的修改会被保留。'];
    const accepted = await this.askCourseFlow(title, lines, [
      { label: before.phase === 'following' || before.phase === 'stopped' ? '现在成稿' : '开始整理', value: true, primary: true },
      { label: '取消', value: null },
    ]);
    if (!accepted) return;
    if (['following', 'stopped'].includes(before.phase)) {
      await engine.stop();
      active.active = false;
      s.enabled = false;
    }
    s.phase = 'finalizing'; s.label = '整理中';
    s.courseFlowStatus = { phase: 'finalizing', label: '整理中', clickable: false };
    this.paint(s);
    const result = await engine.finalize({ trigger: 'manual' });
    const after = result.status || engine.getStatus();
    s.courseFlowStatus = after;
    s.phase = after.phase;
    s.label = courseFlowModel.shortStatusLabel(after);
    s.enabled = ['following', 'preparing'].includes(after.phase);
    this.paint(s);
    if (after.phase === 'pending_confirm') await this.onCourseFlowStatus(s);
    else if (after.phase === 'error') await this.onCourseFlowStatus(s);
  }

  async startCourseFlow(s, { binding, token }) {
    try {
      const timeout = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      await Promise.race([Promise.resolve(binding.subtitles).catch((error) => { console.warn('[video-margin] subtitle wait failed', error); return null; }), timeout(15000)]);
      if (token !== s.runToken) return;
      if (!Array.isArray(binding.cues) || !binding.cues.length) return this.rejectStart(s, { message: '当前视频没有可用字幕，暂不能按知识点成稿' });
      const preflight = await this.courseFlow.preflightBinding({ binding, file: binding.file, intervalSec: this.settings.recordIntervalSec });
      if (token !== s.runToken) return;
      this.lastPreflight = preflight;
      s.phase = 'preparing'; s.label = '准备中';
      this.paint(s);
      const engine = await this.courseFlow.engine(preflight.episodeId);
      s.courseFlow = { active: true, episodeId: preflight.episodeId, engine, binding };
      const started = await this.courseFlow.startBinding({
        binding, file: binding.file, intervalSec: this.settings.recordIntervalSec,
        softCap: Number(this.settings.courseFlowSoftCap) > 0 ? Number(this.settings.courseFlowSoftCap) : preflight.defaultSoftCap,
        reserveForFinalize: preflight.reserveForFinalize,
      });
      if (token !== s.runToken) {
        if (engine.state?.phase === 'following') await engine.stop().catch((error) => { console.warn('[video-margin] course-flow late start cleanup failed', error); });
        return;
      }
      if (!started.ok) {
        s.courseFlow = null; s.enabled = false; s.phase = 'idle'; s.label = '';
        this.paint(s);
        if (!started.cancelled) new Notice(`未能开始：${started.reason || '准备失败'}`);
        return;
      }
      s.enabled = true; s.phase = 'following'; s.label = '跟随中';
      this.paint(s);
    } catch (error) {
      s.courseFlow = null;
      this.rejectStart(s, { message: String(error?.message || error) });
    }
  }

  async stopCourseFlow(s) {
    const active = s.courseFlow;
    if (!active?.engine) return;
    s.runToken = (s.runToken || 0) + 1;
    const phase = active.engine.state?.phase;
    if (phase === 'preparing') await active.engine.cancelPreparation();
    else if (phase === 'finalizing') await active.engine.cancelFinalize();
    else await active.engine.stop();
    active.active = false;
    s.enabled = false; s.phase = 'idle'; s.label = '';
    this.paint(s);
  }

  async sampleCourseFlow(s) {
    const active = s.courseFlow;
    if (!active?.active || !active.engine) return;
    if (this.courseFlowSampling?.has(s)) return;
    this.courseFlowSampling ||= new Set();
    this.courseFlowSampling.add(s);
    s.lastCourseFlowSampleAt = Date.now();
    try {
      const snap = await this.playerCapture.snapshot(s.view, { frame: false, force: false, audio: false, scene: false }, null);
      const playing = Boolean(snap?.playing);
      s.lastCourseFlowPlaying = playing;
      const positionMs = Math.max(0, Math.round((Number(snap?.t) || 0) * 1000));
      const durationMs = Math.max(0, Math.round((Number(snap?.duration) || 0) * 1000));
      const result = await this.courseFlow.onPlaybackSample(active.episodeId, {
        positionMs, durationMs, playing, ended: Boolean(snap?.ended), seeking: Boolean(snap?.seeking), nowMs: Date.now(),
      });
      if (result.finish) this.watchCourseFlowFinish(s, result.finish);
      const status = result.status || active.engine.getStatus();
      s.courseFlowStatus = status;
      s.label = courseFlowModel.shortStatusLabel(status);
      if (status.phase === 'following') {
        s.phase = playing ? 'following' : 'paused';
      } else {
        s.phase = status.phase;
        if (!['preparing', 'finalizing'].includes(status.phase)) {
          active.active = false;
          s.enabled = false;
        }
      }
      const paintKey = `${status.phase}|${status.label}|${s.phase}|${s.enabled ? 1 : 0}`;
      if (s.courseFlowPaintKey !== paintKey) {
        s.courseFlowPaintKey = paintKey;
        this.paint(s);
      }
    } catch (error) {
      console.warn('[video-margin] course-flow sample failed', error);
    } finally {
      this.courseFlowSampling.delete(s);
    }
  }

  watchCourseFlowFinish(s, finish) {
    if (!finish || typeof finish.then !== 'function') return;
    if (s.courseFlowFinish === finish) return;
    s.courseFlowFinish = finish;
    finish.then((result) => {
      if (s.courseFlowFinish !== finish) return;
      s.courseFlowFinish = null;
      const engine = s.courseFlow?.engine;
      if (!engine) return;
      const status = result?.status || engine.getStatus();
      s.courseFlowStatus = status;
      s.phase = status.phase;
      s.label = courseFlowModel.shortStatusLabel(status);
      if (status.phase === 'stopped') {
        if (s.courseFlow) s.courseFlow.active = false;
        s.enabled = false;
        this.paint(s);
        new Notice(result?.reason === 'no-watched-content'
          ? '本轮没有已观看的知识点可供成稿，草稿与记录已保留。'
          : '本轮已停止，草稿已保留；需要时点“整理本课”手动成稿。', 7000);
        return;
      }
      if (!['preparing', 'finalizing'].includes(status.phase)) {
        if (s.courseFlow) s.courseFlow.active = false;
        s.enabled = status.phase === 'following';
      }
      this.paint(s);
      if (status.phase === 'pending_confirm' || status.phase === 'error') void this.onCourseFlowStatus(s);
      else if (status.phase === 'finalized') new Notice('已保存本轮成稿与总结。', 5000);
      else if (status.phase === 'pending_update') new Notice('本轮已记录到新证据；成稿保持原样，可手动更新。', 7000);
    }).catch((error) => {
      if (s.courseFlowFinish === finish) s.courseFlowFinish = null;
      console.warn('[video-margin] course-flow finalize task failed', error);
      if (!this.unloading) new Notice(`整理中断：${error?.message || error}`, 8000);
    });
  }

  tick() {
    const now = Date.now();
    if (this.unloading) return;
    const visible = !document.hidden;
    if (visible) {
      if (now - (this.lastSurfaceProbeAt || 0) >= 2000) {
        this.lastSurfaceProbeAt = now;
        void this.refreshWebviewSurfaces();
      }
      // On first open of a webviewer the <webview> may appear after the workspace event;
      // relying on active-leaf-change/layout-change would miss it and the page would show no orb.
      // A bounded rescan every 1.5 s closes the gap and costs nothing once the toolbar exists.
      if (now - (this.lastWebviewRescanAt || 0) > 1500) {
        this.lastWebviewRescanAt = now;
        const mediaViews = this.allMediaViews();
        if (mediaViews.some((view) => !this.sessionFor(view).bar?.isConnected)) this.sync();
      }
    }
    for (const s of this.sessions.values()) {
      if (!s.enabled) continue;
      if (s.courseFlow?.active) {
        const focused = document.hasFocus();
        const gap = !visible ? 15000 : !focused ? 10000 : s.lastCourseFlowPlaying ? 2000 : 4000;
        if (now - (s.lastCourseFlowSampleAt || 0) >= gap) void this.sampleCourseFlow(s);
        continue;
      }
      if (!visible) continue;
      const idle = Number(this.settings.collapseAfterSec) * 1000;
      if (idle && !s.hoverBar && !s.bar?.contains(document.activeElement) && Date.now() - s.lastInteractAt >= idle) this.collapseBar(s);
      if (!s.follow) {
        s.phase = 'error';
        s.label = '会话丢失';
        this.paint(s);
        continue;
      }
      void Promise.resolve(s.follow.sample())
        .catch((error) => this.reportFollow(s, { error }))
        .finally(() => { s.lastSampleAttemptAt = Date.now(); });
    }
    // The toolbar is a static zero-layout overlay; no per-tick layout or
    // refraction work is needed while the video is playing.
  }

  async step(s) {
    if (this.courseFlow) {
      if (s.courseFlow?.active) {
        const phase = s.courseFlow.engine?.state?.phase;
        if (phase !== 'following' && phase !== 'stopped') return;
        const result = await s.courseFlow.engine.checkpointNow();
        if (result?.reason === 'budget') new Notice('随堂预算已用完；证据仍在保存，成稿预留未动。');
        else if (result?.reason === 'empty') new Notice('暂时没有新内容');
        return;
      }
      if (s.phase === 'preparing' || s.phase === 'checking') return;
      if (!s.enabled) await this.start(s);
      return;
    }
    if (!s.enabled) await this.start(s);
    if (s.enabled) s.follow.captureNow();
  }

  /**
   * Follow state -> toolbar label.
   *
   * Capture and generation are independent paths (P1), so they must be shown separately:
   *   - capture backpressure (segments in memory not yet persisted) means frames are being dropped, and the user must see it;
   *   - generation backlog (persisted queue length) means notes are unfinished but nothing is lost.
   * Merging both into one sentence hides the first, and only the first can lose classroom footage.
   */
  reportFollow(s, state) {
    if (state.position !== undefined) {
      s.now = state.position;
      s.duration = state.duration;
      s.lastPosition = state.position;
      s.lastPlaying = state.playing;
      s.lastReportAt = Date.now();
      // Unify labels into 'time + state': the floating window is narrow and long sentences truncate to
      // 'started, waiting for the first...', leaving the user unsure what is pending. Time comes from the media;
      // with no valid position only the state word is shown.
      const at = (sec) => (Number.isFinite(sec) ? `${L.formatTime(sec)} ` : '');
      // Late sample callbacks can arrive after stop(); without an enabled check a stopped session
      // would be relabeled 'paused', making the user think the click did nothing.
      if (s.enabled && !s.follow.draining && s.phase !== 'error') {
        if (!state.playing) { s.phase = 'paused'; s.label = `${at(state.position)}已暂停`; }
        else if (s.phase === 'paused') {
          s.phase = s.lastPersistAt ? 'armed' : 'waiting-first-capture';
          s.label = s.lastPersistAt ? `${at(state.position)}等待记录` : '等待首段';
        }
      }
    }
    // Sampling skips whole ticks while the part identity is unstable (the partUnstable branch in follow.js).
    // Without an exit here the UI stuck on the previous label and looked frozen.
    if (state.unstablePart) {
      s.phase = 'unstable';
      s.label = '分P确认中';
    }
    if (state.backpressure !== undefined) s.pendingSegments = state.backpressure;
    if (state.generating) {
      s.phase = 'sending';
      s.label = state.pending ? `整理中 · ${state.pending} 段` : '整理中';
    }
    if (state.error) {
      s.phase = 'error';
      // Persistence and generation failures need different user actions: the first needs immediate attention (evidence may be lost), the second can wait.
      s.label = `未保存 · ${this.shortCode(L.errorCode(state.error))}`;
    }
    // Leaving 'tidying' must happen after the generation pump drains: otherwise the frame remains on
    // 'tidying' after the video ends and the user sees an endless cleanup.
    if (state.generating === false && s.phase === 'sending') {
      s.phase = s.enabled ? 'armed' : 'idle';
      s.label = s.enabled ? '等待记录' : '已停止';
    }
    if (state.storageStalled) {
      s.phase = 'error';
      const pending = Number.isFinite(state.pending) ? state.pending : state.backpressure;
      s.pendingSegments = pending;
      s.label = `存储停滞 · ${pending || 0} 段`;
    }
    if (state.persisted !== undefined) {
      s.phase = s.enabled ? 'armed' : 'idle';
      s.lastPersistAt = Date.now();
      s.lastPersistMediaAt = state.persisted;
      s.label = `${L.formatTime(state.persisted)} 已保存`;
    }
    if (state.written !== undefined) {
      s.phase = s.enabled ? 'armed' : 'idle';
      s.lastWriteAt = state.written;
      s.label = `${L.formatTime(state.written)} 已记录`;
    }
    this.paint(s);
  }

  /**
   * Persist and enqueue one captured segment without a model request.
   *
   * Why two steps (P1 one-click follow):
   * chaining capture and generation lets a slow model block the capture queue, and a full queue drops segments.
   * 'whether this lesson was recorded' and 'when it becomes a note' are separate concerns:
   * the first is evidence integrity, the second generation throughput. Letting the second decide the first means network conditions
   * decide whether classroom content survives.
   *
   * So this method only converts the shape, persists evidence (frames/audio), and enqueues.
   * pumpGeneration() takes jobs from the persistent ledger; slow generation only delays the note.
   *
   * @returns {Promise<string>} evidence-source label for the UI
   */
  async persistSegment(job, signal) {
    if (!this.pipeline2) throw new Error(describePipelineLink(this.pipelineLink, { vaultName: this.app?.vault?.getName?.() }).title);
    // toSegment is async: it must resolve the job.audio Promise.
    // Without await, segment becomes a Promise and every later step uses it as an object.
    const segment = await captureBridge.toSegment(job, {
      durationMs: this.durationMsOf(job),
      nowMs: Date.now(),
    });

    if (signal?.aborted) throw new Error('用户取消');
    const ingested = await this.pipeline2.coordinator.ingest(segment);
    const { bundle, job: queued } = ingested;

    // Course-coverage short circuit: this course interval was already written, so do not persist, enqueue, or call the model.
    // A replay is a normal outcome, not a failure, but the user must see 'already recorded';
    // a silent no-op would look like the plugin did nothing.
    // Note: job is null on this branch (no new task), so it cannot be judged by job status.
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

    // Do not guess a path when the target note is missing: leave the job persisted until the user binds one
    if (queued?.status === JOB_STATUS.PERSISTED) {
      new Notice('这一段已保存，但还没有绑定目标笔记；绑定后会自动补齐');
    }

    // Hand the job to the background pump right after persistence. Pump and capture are independent async chains:
    // a slow pump only grows the queue and never blocks capture; the queue lives on disk and survives restarts.
    // A new segment means real queue progress, so the backoff wake-up counter restarts here.
    this.pumpRetryCount = 0;
    if (this.pumpRetryTimer) { clearTimeout(this.pumpRetryTimer); this.pumpRetryTimer = null; }
    this.pumpGeneration(signal);
    return this.evidenceLabel(segment, bundle);
  }

  /**
   * Background generation pump: take due jobs from the persistent ledger, then generate and commit them one at a time.
   *
   * Fully decoupled from capture: it works from the ledger (disk), not an in-memory queue,
   * so plugin reloads, stopped follows, and closed pages do not make it forget unfinished segments.
   *
   * Single-concurrency and idempotent: one pump at a time, and repeated calls await the same Promise.
   * Failures do not propagate to capture: capture already succeeded, and generation failure is recorded on the job.
   */
  pumpGeneration(signal = null) {
    if (!this.pipeline2) return null;
    if (this.generationPump) return this.generationPump;
    const run = (async () => {
      try {
        // drain() picks the oldest eligible job by createdAtMs and respects REQUEUE backoff.
        const summary = await this.pipeline2.drain({ signal: signal || undefined });
        for (const result of summary.results || []) {
          if (result.ok) this.afterSegmentCommitted(result.jobId, signal);
          else if (result.status === JOB_STATUS.BLOCKED) {
            new Notice(`有片段已保留待处理：${this.short({ message: result.reason || '' })}`, 6000);
          }
        }
        return summary;
      } catch (error) {
        // Pump failures must leave a trace: the pump is no longer attached to capture, so a silent failure means notes are never written.
        console.warn('[video-margin] 生成泵异常', error);
        if (!this.unloading) new Notice(`生成队列处理失败：${this.short(error)}`, 8000);
        return null;
      } finally {
        this.generationPump = null;
        // Jobs in retry backoff do not wake up by themselves: the pump is only woken by persistence,
        // and after the video ends there is no further persistence, so the queue would sit at 'pending N' forever.
        // Add a bounded wake-up at a fixed interval (at most 6 times), then hand over to manual drain.
        if (!this.unloading && !this.pumpRetryTimer && (this.pumpRetryCount || 0) < 6) {
          try {
            const counts = await this.pipeline2?.jobStore?.counts?.();
            if (Number(counts?.pending) > 0) {
              this.pumpRetryCount = (this.pumpRetryCount || 0) + 1;
              this.pumpRetryTimer = setTimeout(() => {
                this.pumpRetryTimer = null;
                void this.pumpGeneration();
              }, 20000);
            }
          } catch (_) { /* if counting fails, skip the extra wake-up; the next persist still wakes the pump */ }
        }
      }
    })();
    this.generationPump = run;
    return run;
  }

  /** Compatibility entry for legacy callers: persist the segment, then await this pump cycle. */
  async ingestIntoSegment(job, signal) {
    const label = await this.persistSegment(job, signal);
    await this.pumpGeneration(signal);
    return label;
  }

  /**
   * Post-commit finish for one written segment: daily-note linking and speech.
   *
   * Both features used to hang only off the legacy generateSegment; move them before deleting that branch,
   * or 'removing old code' would also remove features users actually rely on.
   *
   * Two shared constraints:
   *   - non-blocking: both are side effects, and failure must not turn 'this segment was written' into a failure;
   *   - visible: failures must be reported, never silent, or the user thinks the setting did nothing.
   */

  /**
   * Prime the course outline once the full subtitle set is available (fire and forget; failure does not block follow).
   *
   * Generation reads the transcript only from processed segments, so without planning here
   * the first segment never has an outline.
   */
  primeCourseOutline(binding) {
    const coordinator = this.pipeline2?.coordinator;
    if (!coordinator || typeof coordinator.primeCourseOutline !== 'function' || !binding) return null;
    if (binding.outlinePrimingTask) return binding.outlinePrimingTask;
    const task = (async () => {
      let cues = Array.isArray(binding.cues) ? binding.cues : [];
      // Subtitle CDN/player can fail transiently; keep retrying while the video is open
      // instead of permanently caching an empty outline for a course that does have subtitles.
      for (let attempt = 0; this.settings.useSubtitles && cues.length < 20 && attempt < 3; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1200));
        try {
          this.media.subtitleRequests?.delete?.(binding.key);
          const view = this.viewOfBinding(binding);
          if (!view) break;
          const resolved = await this.media.cues(view, binding.meta);
          cues = L.dedupeCues(resolved);
          binding.cues = cues;
          binding.subtitleStatus = resolved.status || (cues.length ? 'available' : 'empty');
          binding.subtitleAttemptedAt = Date.now();
        } catch (error) {
          binding.subtitleStatus = 'error';
        }
      }
      if (cues.length < 20) return null;
      const videoMeta = await Promise.resolve(binding.videoMeta).catch(() => null);
      return coordinator.primeCourseOutline({
        courseId: String(binding?.key || '').split('#')[0],
        rows: cues,
        title: binding?.meta?.title || '',
        videoMeta,
      });
    })().catch((error) => {
      this.notifyError('生成课程大纲', error, '不影响继续跟随');
      return null;
    }).finally(() => {
      if (binding.outlinePrimingTask === task) binding.outlinePrimingTask = null;
    });
    binding.outlinePrimingTask = task;
    return task;
  }

  /**
   * Wait for the whole-course outline (knowledge framework) before generation starts.
   *
   * The subtitle endpoint may be slow or fail, so bound the wait: continue without an outline
   * rather than leaving 'start follow' stuck in preparation forever.
   */
  async waitForOutlineReady(binding, timeoutMs = 45000) {
    if (!binding) return;
    const timeout = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await Promise.race([
      Promise.resolve(binding.subtitles).catch(() => null),
      timeout(timeoutMs),
    ]);
    const task = this.primeCourseOutline(binding);
    if (task && typeof task.then === 'function') {
      await Promise.race([task.catch(() => ''), timeout(timeoutMs)]);
    }
  }

  afterSegmentCommitted(jobId, signal) {
    if (signal?.aborted || this.unloading) return;
    if (!jobId) return;
    // All three post-commit steps need the target note path, read from the job ledger; skip silently when unavailable
    // (a half-finished side effect must not look like 'this segment failed' - the job itself is committed).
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
      // A ledger read failure only affects side effects; keep the job state, but leave a trace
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
   * Why a hard constraint, not a preference: during follow the user is likely operating the video (seeking,
   * switching parts) or reading another pane. Any setActiveLeaf / focus() steals the caret
   * from the user - jumping away mid-typing is far worse than not auto-scrolling.
   *
   * So use only the source-mode editor's own scroll API and never touch activeLeaf:
   *   - when the editor's leaf is not the active leaf, leave it completely alone (scrolling would be invisible);
   *   - detect upward scrolling from the real scroll position, not just the cursor:
   *     appending does not move the cursor, so while reading older content at the top the cursor is still at the end -
   *     judging by cursor alone would drag the user from the top to the bottom; conversely, a note never opened keeps the cursor at
   *     line 0, so long notes would never scroll (silent failure).
   *   - reading mode has no reliable 'scroll to this range' API, so skip it instead of shipping half a feature.
   */
  revealLatestSegment(file, signal) {
    if (signal?.aborted || this.unloading) return;
    const leaf = this.app.workspace.getLeavesOfType('markdown')
      .find((item) => item.view?.file?.path === file.path);
    if (!leaf) return;
    // The user is not working in this leaf: do not activate it, so there is no point scrolling it.
    if (this.app.workspace.activeLeaf !== leaf) return;
    const editor = leaf.view?.editor;
    if (!editor) return;
    try {
      const lastLine = Math.max(0, editor.lineCount() - 1);
      const cursorLine = Number(editor.getCursor?.()?.line);
      const cursorNearEnd = !Number.isFinite(cursorLine) || lastLine - cursorLine <= 20;

      // The viewport is the criterion: if the user is scrolled up (viewport not at the bottom), do not interrupt.
      const info = editor.getScrollInfo?.();
      const totalHeight = editor.getDoc?.()?.height;
      const hasScrollInfo = info && Number.isFinite(info.top) && Number.isFinite(info.height) && Number.isFinite(totalHeight);
      if (hasScrollInfo) {
        const atBottom = info.top + info.height >= totalHeight - 24;
        if (!atBottom) return;
      } else if (!cursorNearEnd) {
        // Fall back to the cursor when scroll metrics are unavailable (weaker, but better than nothing)
        return;
      }
      // The second argument is center: false reveals the line, true centers the last line and leaves
      // half a screen of blank space. It does not move the cursor; focus is untouched because this method
      // never switches the active leaf and never focuses the editor.
      editor.scrollIntoView({ from: { line: lastLine, ch: 0 }, to: { line: lastLine, ch: 0 } }, false);
    } catch (_) {
      // Scroll failures do not affect the write and are not worth interrupting the user for
    }
  }

  /** Total video duration in ms. Use 0 when unavailable - the media fingerprint accepts 0, never invent one. */
  durationMsOf(job) {
    const d = Number(job?.page?.last?.duration ?? job?.page?.first?.duration);
    return Number.isFinite(d) && d > 0 ? Math.round(d * 1000) : 0;
  }

  /**
   * Source label independent of the pipeline.
   *
   * Transcription must show up here: it is evidence like a screenshot, but less reliable than subtitles.
   * Labeling it a screenshot would make the user think the segment has no audio basis and suspect a missed note;
   * folding it into subtitles would pass machine transcription off as the lecturer's words.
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


  /** Error code -> UI phrase (never contains key material). */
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

  applyEditor(editor, text) {
    const original = editor.getValue();
    if (original === text) return;
    let start = 0;
    while (start < original.length && original[start] === text[start]) start += 1;
    let end = 0;
    while (end < original.length - start && end < text.length - start && original.at(-1 - end) === text.at(-1 - end)) end += 1;
    editor.transaction({ changes: [{ from: editor.offsetToPos(start), to: editor.offsetToPos(original.length - end), text: text.slice(start, text.length - end) }] });
  }


  /** Persist the full subtitle set. */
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

  /** Tidy: let the model rewrite all managed entries (dedupe, unify structure). User-triggered only. */
  /**
   * Tidy: let the model merge and dedupe entries this plugin wrote.
   *
   * Safety boundary (this operation can silently destroy data, so the rules are fixed):
   *   - only entries with a legacy marker or a unique matching ledger digest
   *   - MX manual screenshot blocks, any handwritten paragraph, headings, and frontmatter are untouched
   *   - remove managed blocks first, then insert the tidied result by timestamp instead of replacing the whole note
   *   - back up to the plugin folder before writing so a failure can be rolled back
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
      new Notice(`只有 ${managed.length} 条可整理的托管条目，无需整理`, 5000);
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

  /** Back up the original note in the plugin folder so a failed tidy can be recovered. */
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
   * Write the tidied result back: remove the original managed blocks, then reinsert the new content by timestamp.
   * Handwritten content, MX screenshots, and headings in between stay exactly where they are.
   */
  applyTidy(raw, managed, cleaned) {
    // Remove the managed blocks (only their own lines)
    let text = L.removeBlocks(raw, managed.map((b) => ({ start: b.start, bodyEnd: b.bodyEnd })));

    // Split the model output into entries and insert each by timestamp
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
   * Review cards live next to the course note, with a filename suffix.
   *
   * Why a separate file instead of the note body (a hard constraint from note/cards.js, honored here):
   * the Spaced Repetition layout treats a standalone '?' line in the text as a question/answer separator.
   * Cards inside the body would turn every question in the note into a card separator.
   */
  reviewCardsPath(file) {
    const dir = file.parent?.path && file.parent.path !== '/' ? `${file.parent.path}/` : '';
    const base = String(file.basename || '课程').replace(/\.md$/i, '');
    return `${dir}${base} · 复习卡.md`;
  }

  /**
   * Whether this file is itself a review-card file rather than a course note.
   *
   * Why check: users naturally open a card file, read it, and click 'generate review cards' again;
   * the active file is then the card file. Without this guard the plugin would generate cards from cards,
   * producing '... · review cards · review cards.md', and its '?' separators
   * would make the next run treat a separator-dense dirty note as input and amplify it.
   *
   * Use the suffix rather than searching for #flashcards in the body: the latter misfires on a handwritten
   * note carrying that tag, while the filename rule is owned by this plugin.
   */
  isReviewCardsFile(file) {
    return / · 复习卡$/.test(String(file?.basename || ''));
  }

  /**
   * Resolve which note a review-card command acts on.
   *
   * Three sources, ordered by what the user is looking at right now:
   *   1. the active Markdown file - the intuitive case: the user opens the course note body to review;
   *   2. the note bound to the active media view - generation also works while watching a video;
   *   3. neither -> return null, so the command is absent from the palette instead of doing nothing.
   *
   * Why 1 must come first: on device, when() recognized only media views,
   * so the command vanished exactly when review is used - while reading the note.
   */
  reviewTargetFile() {
    const active = this.app.workspace.getActiveFile?.();
    if (active?.extension === 'md') {
      // A review-card file must not be its own source: that would create '<card> · review cards.md',
      // and the card's '?' separators would be treated as body text and amplified.
      if (this.isReviewCardsFile(active)) return this.reviewCardsSourceOf(active);
      return active;
    }
    const view = this.activeView();
    if (!view) return null;
    // Use the note bound to the media view; when unbound, give binding one chance (choose=false, no picker).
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

  /** Decide only, write nothing. Shared by commands, natural end, and tests. */
  async evaluateCourseCompletion(file, { manual = false, timeline = null } = {}) {
    if (!file || file.extension !== 'md') return null;
    const follow = this.followForFile(file);
    const snapshot = timeline || follow?.completionSnapshot?.() || null;
    const jobs = this.pipeline2?.jobStore?.all ? await this.pipeline2.jobStore.all() : [];
    return evaluateFileCompletion({ targetPath: file.path, timeline: snapshot, jobs, manual });
  }

  /**
   * Course completion: decide -> write frontmatter -> prompt the next review.
   *
   * Do not treat 'video ended' as completion: watch coverage, an empty queue, and no failed jobs are all required;
   * manual confirmation only waives 'natural playback end', never coverage or job state.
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
    const assetResult = await this.finalizeCourseAssetsSafely(file);
    await this.generateAndSaveCourseSummary(file, { binding: this.followForFile(file)?.binding || null, reason: 'complete', quiet });
    if (!quiet) new Notice(`课程已完成 · 下次复习 ${reviewDueFrom()}`, 8000);
    if (!quiet && assetResult.failed?.length) new Notice(`课程完成，${assetResult.failed.length} 个附件未能处理`, 8000);
    if (!quiet && assetResult.attachmentPath) new Notice('课程图片附件索引已更新', 5000);
    this.sync();
    return result;
  }

  /**
   * Generate and write one managed whole-course summary from the complete subtitle archive.
   * Runs at natural playback end and after manual completion; a summary failure never fabricates success
   * or overwrites the existing live notes. Repeated triggers replace only the managed summary block.
   */
  async generateAndSaveCourseSummary(file, { binding = null, reason = 'ended', quiet = false } = {}) {
    if (!file || file.extension !== 'md') return { ok: false, reason: '目标不是课程笔记' };
    const coordinator = this.pipeline2?.coordinator;
    if (!coordinator || typeof coordinator.synthesizeCourseSummary !== 'function'
      || typeof this.noteLedger?.commit !== 'function' || typeof this.updateNote !== 'function') {
      return { ok: false, reason: '全课总结能力未就绪' };
    }
    this.summaryTasks ||= new Map();
    if (this.summaryTasks.has(file.path)) return this.summaryTasks.get(file.path);
    const task = (async () => {
      const raw = await this.readNote(file);
      const frontmatterIdentity = /^video-margin-(?:note|source):\s*"?([^"\n]+)"?\s*$/m.exec(raw)?.[1] || '';
      const identity = String(binding?.key || frontmatterIdentity || '').trim();
      const courseId = identity.split('#')[0];
      if (!courseId) return { ok: false, reason: '缺少课程身份，无法对应完整字幕' };
      let outline = coordinator.outlineCache?.get?.(courseId) || '';
      if (!outline && coordinator.outlinePersistence?.load) {
        try {
          const saved = await coordinator.outlinePersistence.load(courseId);
          if (saved?.text) outline = saved.text;
        } catch (_) { /* outline is optional for synthesis */ }
      }
      const rows = Array.isArray(binding?.cues) ? binding.cues : [];
      const result = await coordinator.synthesizeCourseSummary({
        targetPath: file.path,
        title: binding?.meta?.title || file.basename || '',
        courseId,
        outline,
        rows,
        existingMarkdown: raw,
      });
      if (!result.ok) {
        this.lastCourseSummary = { targetPath: file.path, ok: false, reason: result.reason, atMs: Date.now(), trigger: reason };
        if (!quiet) new Notice(`自动总结未写入：${this.short(result.reason)}`, 9000);
        return result;
      }
      await this.noteLedger.commit(
        () => file.path,
        () => this.readNote(file),
        async (before, after) => {
          if (typeof this.backupNote === 'function') await this.backupNote(file, before, true);
          await this.updateNote(file, before, after);
        },
        (latest) => {
          const text = courseSummaryLib.upsertCourseSummary(latest, result.markdown);
          return text === latest ? null : { text, segments: [], blocks: [] };
        },
      );
      this.lastCourseSummary = {
        targetPath: file.path, ok: true, chars: result.markdown.length, attempts: result.attempts,
        promptVersion: result.promptVersion, trigger: reason, atMs: Date.now(),
      };
      if (!quiet) new Notice(`全课总结已写入笔记 · ${result.markdown.length} 字`, 8000);
      return result;
    })();
    this.summaryTasks.set(file.path, task);
    try {
      return await task;
    } catch (error) {
      this.lastCourseSummary = { targetPath: file.path, ok: false, reason: String(error?.message || error), atMs: Date.now(), trigger: reason };
      if (!quiet) new Notice(`自动总结失败：${this.short(error)}`, 9000);
      return { ok: false, reason: String(error?.message || error) };
    } finally {
      if (this.summaryTasks.get(file.path) === task) this.summaryTasks.delete(file.path);
    }
  }

  /** Write frontmatter atomically; overwrite only plugin-owned fields and keep user properties and tags. */
  async writeCourseFrontmatter(file, result) {
    const fileManager = this.app.fileManager;
    if (!fileManager?.processFrontMatter) throw new Error('当前 Obsidian 不支持写入笔记属性');
    const fields = toFrontmatterFields(result);
    const today = localDateString();
    const due = reviewDueFrom();
    await fileManager.processFrontMatter(file, (frontmatter) => {
      Object.assign(frontmatter, fields);
      // Completion date and review plan fill blanks only: rerunning must not overwrite the first completion date
      // or a next-review date already changed by the user or the review workflow.
      // started_at comes from the first real playback sample; fall back to today only when no sample exists,
      // never substituting the completion date for the course start date (cross-day learning would skew).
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
   * Recrop one historical embedded figure from its original frame as a complete content band.
   * Uses the existing visual coordinator/asset store so new image paths stay plugin-managed.
   */
  async recropCompleteFrame(job, frame) {
    const bridge = this.pipeline2?.coordinator?.visualBridge;
    if (!bridge?.visualCoordinator || typeof bridge.extractLayouts !== 'function' || typeof bridge.materializePlanned !== 'function') return null;
    try {
      const bundle = { frames: [frame] };
      const analyzed = await bridge.extractLayouts(bundle, {});
      const plan = await bridge.visualCoordinator.plan(job, bundle, {
        layouts: analyzed?.layouts || {}, evidence: analyzed?.evidence || {}, preferCompleteFrame: true,
      });
      const materialized = await bridge.materializePlanned(job, plan, {
        courseKey: job.courseAssetKey || 'unknown-course', bundle, allowLargeFallback: true,
      });
      return materialized?.assets?.[0] || null;
    } catch (error) {
      console.warn('[video-margin] rewrite recrop failed', error?.message || error);
      return null;
    }
  }

  /**
   * Collect figures already embedded in the note, map them back to source frames from the job ledger,
   * and recrop video crops as complete content bands. External/manual images remain as they are.
   */
  async collectRewriteFigures(file, raw, jobs) {
    const links = [...new Set([...String(raw).matchAll(/!\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)].map((match) => match[1].trim()))];
    const assetIndex = new Map();
    for (const job of jobs) {
      const visuals = [...(job?.draft?.visualAssets || []), ...(job?.visualDiagnostics?.assets || [])];
      for (const asset of visuals) {
        if (!asset?.path) continue;
        const key = String(asset.path).replace(/\\/g, '/');
        if (!assetIndex.has(key)) assetIndex.set(key, { asset, job });
      }
    }
    const recropCache = new Map();
    const figures = [];
    for (const link of links) {
      const resolved = this.app.vault.getAbstractFileByPath(link)
        || this.app.metadataCache?.getFirstLinkpathDest?.(link, file.path)
        || this.app.vault.getFirstLinkpathDest?.(link, file.path)
        || null;
      let finalPath = resolved?.path || link.replace(/\\/g, '/');
      if (!this.app.vault.getAbstractFileByPath(finalPath)) continue;
      const record = assetIndex.get(finalPath);
      let caption = '';
      if (record) {
        const { asset, job } = record;
        caption = asset.alt || asset.relatedTopic || '课程配图';
        if (asset.source === 'video_crop' && asset.evidenceId) {
          const frame = (job?.evidence?.bundle?.frames || []).find((item) => item.evidenceId === asset.evidenceId) || null;
          if (frame) {
            const cacheKey = frame.path || frame.evidenceId;
            if (!recropCache.has(cacheKey)) recropCache.set(cacheKey, await this.recropCompleteFrame(job, frame));
            const recropped = recropCache.get(cacheKey);
            if (recropped?.path) finalPath = recropped.path;
          }
        }
      } else {
        const escaped = link.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const match = new RegExp(`!\\[\\[${escaped}(?:\\|[^\\]]+)?\\]\\]\\s*\\n\\*([^\\n]+)\\*`).exec(raw);
        caption = match?.[1] || '课程配图';
      }
      if (!this.app.vault.getAbstractFileByPath(finalPath)) continue;
      if (figures.some((figure) => figure.path === finalPath)) continue;
      figures.push({
        index: figures.length + 1,
        path: finalPath,
        caption: String(caption || '课程配图').replace(/\s+/g, ' ').slice(0, 160),
      });
    }
    return figures;
  }

  /** After rewrite, remove generated course attachments not referenced by this or any other note. */
  async cleanupCourseAttachmentsAfterRewrite(file, markdown) {
    const jobs = await this.pipeline2?.jobStore?.all?.() || [];
    const keys = [...new Set(jobs.filter((job) => job.targetPath === file.path).map((job) => job.courseAssetKey).filter(Boolean))];
    const fullPaths = new Set();
    const baseNames = new Set();
    const collect = (text) => {
      for (const match of String(text || '').matchAll(/!\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) {
        const path = match[1].trim().replace(/\\/g, '/');
        fullPaths.add(path);
        baseNames.add(path.split('/').pop());
      }
      for (const match of String(text || '').matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
        const path = match[1].trim().replace(/\\/g, '/');
        fullPaths.add(path);
        baseNames.add(path.split('/').pop());
      }
    };
    collect(markdown);
    for (const other of this.app.vault.getMarkdownFiles?.() || []) {
      if (other.path === file.path) continue;
      try { collect(await this.app.vault.read(other)); } catch (_) { /* an unreadable other note must not authorize deletion */ baseNames.add('*'); }
    }
    const removed = [];
    const failed = [];
    for (const key of keys) {
      const dir = `Video Notes/_assets/${key}`;
      const folder = this.app.vault.getAbstractFileByPath(dir);
      for (const child of [...(folder?.children || [])]) {
        if (!child?.path || !/^(?:png|jpe?g|webp|wav|ogg|m4a|mp3)$/i.test(child.extension || '')) continue;
        const full = child.path.replace(/\\/g, '/');
        if (fullPaths.has(full) || baseNames.has(child.name)) continue;
        try {
          if (typeof this.app.vault.delete === 'function') await this.app.vault.delete(child, true);
          else await this.app.vault.adapter.remove(full);
          removed.push(full);
        } catch (error) {
          failed.push({ path: full, reason: error?.message || String(error) });
        }
      }
    }
    return { removed, failed };
  }

  /**
   * Manual button workflow: regenerate a concise whole-course note from full subtitles,
   * reuse/recrop embedded figures as complete slides, then clean unreferenced attachments.
   * Never runs automatically on old notes.
   */
  async rewriteCourseNote(file) {
    if (!file || file.extension !== 'md') return { ok: false, reason: '请先打开一篇课程笔记' };
    const activeFollow = this.followers ? this.followForFile?.(file) : null;
    if (activeFollow) { new Notice('这堂课正在跟随记录，请先停止跟随再精简重写。', 7000); return { ok: false, reason: '正在跟随' }; }
    const coordinator = this.pipeline2?.coordinator;
    if (!coordinator || typeof coordinator.synthesizeCourseRewrite !== 'function'
      || typeof this.noteLedger?.commit !== 'function' || typeof this.updateNote !== 'function') {
      new Notice('精简重写能力未就绪，请检查插件加载状态。', 8000);
      return { ok: false, reason: '重写能力未就绪' };
    }
    this.rewriteTasks ||= new Map();
    if (this.rewriteTasks.has(file.path)) { new Notice('这篇笔记正在精简重写中…', 5000); return this.rewriteTasks.get(file.path); }
    const task = (async () => {
      try {
        const raw = await this.readNote(file);
        const frontmatterBlock = /^---\n[\s\S]*?\n---\n?/.exec(raw)?.[0] || '';
        const identity = /^video-margin-(?:note|source):\s*"?([^"\n]+)"?\s*$/m.exec(raw)?.[1] || '';
        const courseId = String(identity).trim().split('#')[0];
        if (!courseId) throw new Error('笔记缺少视频身份，无法匹配完整字幕');
        const jobs = await this.pipeline2?.jobStore?.all?.() || [];
        const targetJobs = jobs.filter((job) => job.targetPath === file.path);
        let outline = coordinator.outlineCache?.get?.(courseId) || '';
        if (!outline && coordinator.outlinePersistence?.load) {
          try { outline = (await coordinator.outlinePersistence.load(courseId))?.text || ''; } catch (_) { /* outline optional */ }
        }
        new Notice('精简重写：正在整理全篇…', 6000);
        const figures = await this.collectRewriteFigures(file, raw, targetJobs);
        const result = await coordinator.synthesizeCourseRewrite({
          targetPath: file.path, title: file.basename || '', courseId, outline, rows: [], existingMarkdown: raw, figures,
        });
        if (!result.ok) throw new Error(result.reason || '重写未产出可用内容');
        const body = courseRewriteLib.renderRewriteWithFigures(result.markdown, figures);
        const next = `${frontmatterBlock.trimEnd()}${frontmatterBlock ? '\n\n' : ''}## 全课总结\n\n${body}\n`;
        await this.noteLedger.commit(
          () => file.path,
          () => this.readNote(file),
          async (before, after) => {
            if (typeof this.backupNote === 'function') await this.backupNote(file, before, true);
            await this.updateNote(file, before, after);
          },
          (latest) => {
            if (latest !== raw) throw new Error('笔记在重写期间已改变，请重试');
            return { text: next, segments: [], blocks: [] };
          },
        );
        new Notice('精简重写：全篇已写入，正在清理附件…', 5000);
        const cleanup = await this.cleanupCourseAttachmentsAfterRewrite(file, next);
        this.lastCourseRewrite = {
          targetPath: file.path, ok: true, chars: result.markdown.length, attempts: result.attempts,
          promptVersion: result.promptVersion, figures: figures.length, removed: cleanup.removed.length,
          cleanupFailed: cleanup.failed.length, atMs: Date.now(),
        };
        new Notice(`精简重写完成 · ${result.markdown.length} 字 · 保留 ${figures.length} 张配图 · 清理 ${cleanup.removed.length} 个旧附件`, 10000);
        return { ok: true, ...result, figures: figures.length, cleanup };
      } catch (error) {
        this.lastCourseRewrite = { targetPath: file.path, ok: false, reason: String(error?.message || error), atMs: Date.now() };
        new Notice(`精简重写未完成：${this.short(error)}`, 10000);
        return { ok: false, reason: String(error?.message || error) };
      }
    })();
    this.rewriteTasks.set(file.path, task);
    try { return await task; } finally { if (this.rewriteTasks.get(file.path) === task) this.rewriteTasks.delete(file.path); }
  }

  async finalizeCourseAssetsSafely(file) {
    try {
      const finalize = this.pipeline2?.finalizeCourseAssets;
      if (typeof finalize !== 'function') {
        return { policy: this.settings.courseAssetRetention || RETENTION_POLICY.CLEANUP, removed: [], failed: [], retained: [], attachmentPath: null };
      }
      const result = await finalize({
        targetPath: file.path,
        courseTitle: file.basename,
        policy: this.settings.courseAssetRetention || RETENTION_POLICY.CLEANUP,
      });
      this.lastCourseAssetRetention = { targetPath: file.path, atMs: Date.now(), ...result };
      return result;
    } catch (error) {
      console.error('[video-margin] course asset retention failed', error);
      const result = {
        policy: this.settings.courseAssetRetention || 'cleanup',
        removed: [],
        retained: [],
        failed: [{ reason: error?.message || String(error) }],
        attachmentPath: null,
      };
      this.lastCourseAssetRetention = { targetPath: file?.path || null, atMs: Date.now(), ...result };
      return result;
    }
  }

  /**
   * Finish after natural playback ends: wait for persistence to settle before deciding completion.
   *
   * FollowSession.whenIdle() guarantees the timing: when control reaches here, the last segment's persist()
   * has reached a terminal state (success or explicit failure), so JobStore sees it. This is not 'wait longer'
   * but waiting for a well-defined state; the old implementation used queueMicrotask plus polling and could miss
   * a last segment that was still persisting.
   *
   * outcome.stalled means persistence failed and segments remain queued: do not write completion,
   * do not claim everything is written, and surface the failure reason to the user.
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
      let result = null;
      for (let i = 0; i < 30; i += 1) {
        if (this.unloading) return;
        result = await this.evaluateCourseCompletion(file, { timeline: snapshot });
        if (!result) return;
        if (result.courseCompleted) {
          await this.writeCourseFrontmatter(file, result);
          const assetResult = await this.finalizeCourseAssetsSafely(file);
          const summary = await this.generateAndSaveCourseSummary(file, { binding: follow.binding, reason: 'ended', quiet: true });
          new Notice(`课程已完成 · 下次复习 ${reviewDueFrom()}`, 8000);
          if (summary.ok) new Notice(`全课总结已写入笔记 · ${summary.markdown.length} 字`, 8000);
          else new Notice(`完成状态已写入；自动总结未生成：${this.short(summary.reason)}`, 9000);
          if (assetResult.failed?.length) new Notice(`课程完成，${assetResult.failed.length} 个附件未能处理`, 8000);
          if (assetResult.attachmentPath) new Notice('课程图片附件索引已更新', 5000);
          // Completion must leave the session in a terminal state: otherwise the bar stays on 'waiting to record'
          // and the user believes follow is still running when no new segment will arrive.
          this.finishFollowSession(follow, '课程已完成');
          this.sync();
          return;
        }
        if (result.noteStatus === NOTE_STATUS.FAILED || result.jobs?.blocked > 0) {
          break;
        }
        // With no pending segments, waiting longer cannot complete: low coverage, reaching the end, or cancelled segments
        // are deterministic outcomes, so report the real reason immediately instead of spinning for 60 s and saying 'still processing'.
        // Capture persistence has settled (the barrier passed), so any pending here is generation-pump progress.
        if (!(result.jobs?.pending > 0)) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      const naturalEnded = snapshot?.naturallyEnded === true;
      let summary = null;
      // Blocked live segments (cost cap, duplicate-quality block) must not suppress the final
      // synthesis: the subtitle archive covers the whole lesson even when some live jobs stopped.
      if (naturalEnded && result) {
        summary = await this.generateAndSaveCourseSummary(file, { binding: follow.binding, reason: 'ended', quiet: true });
      }
      if (result.noteStatus === NOTE_STATUS.FAILED || result.jobs?.blocked > 0) {
        new Notice(`课程未标记完成：${completionBlockedReason(result)}`, 9000);
      } else if (!(result.jobs?.pending > 0)) {
        new Notice(`课程未标记完成：${completionBlockedReason(result)}`, 9000);
      } else {
        new Notice('课程已自然播完，但仍有片段在处理中；完成后可再次运行「标记本课程完成」。', 9000);
      }
      if (summary?.ok) {
        new Notice(`全课总结已写入笔记 · ${summary.markdown.length} 字`, 8000);
        this.finishFollowSession(follow, '已自动总结');
      } else if (summary && !summary.ok) {
        new Notice(`自动总结未写入：${this.short(summary.reason)}`, 9000);
        if (naturalEnded) this.finishFollowSession(follow, '已播完');
      } else if (naturalEnded && !(result.jobs?.pending > 0) && result.noteStatus !== NOTE_STATUS.FAILED) {
        this.finishFollowSession(follow, '已播完');
      }
      this.sync();
    } catch (error) {
      if (!this.unloading) new Notice(`完成判定失败：${this.short(error)}`, 8000);
    }
  }

  /**
   * Give a follow session a clear terminal state: stop sampling, update the label, remove it from the follower set.
   * Only for paths where this follow really ended (course completion), not for short backlogs.
   */
  finishFollowSession(follow, label) {
    const session = [...this.sessions.values()].find((item) => item.follow === follow);
    if (session) {
      session.enabled = false;
      session.phase = 'done';
      session.label = label;
      this.paint(session);
    }
    try { follow?.stop?.(); } catch (_) { /* idempotent stop */ }
    if (follow) this.followers.delete(follow);
    this.syncStatusBar();
  }

  /**
   * Resolve the course note behind a review-card file.
   *
   * Two sources, both using only deterministic information already in the card file:
   *   1. the '> source note: [[path]]' line in the card body (written by buildCardsFile);
   *   2. the filename suffix: 'X · review cards.md' -> 'X.md' in the same folder.
   *
   * Return null when neither resolves - let the command disappear instead of treating the card file as the course note.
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
   * Rebuild course context from the course note body, then generate review cards.
   *
   * Why rebuild from the body instead of a memory index:
   * the production path (coordinator.generateAndCommit) keeps no long-lived context instance;
   * it calls rebuildFromMarkdown(rawSnapshot) every time. Cards reading a memory index
   * would become a second source of truth: after a restart the index is empty and the user sees the cards vanish.
   * The body is authoritative data; align with it.
   *
   * @param {TFile} file target course note (resolved by reviewTargetFile; do not guess here)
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
       * Cards may reference only local images that really exist in the Vault; broken links stay out of review material.
       *
       * Key point: ![[some-image.png]] is an Obsidian wikilink, not a path.
       * Images often live in subfolders such as assets/, and then
       * getAbstractFileByPath('some-image.png') returns null, so this filter drops every image -
       * exactly what happened on device: the note contained ![[vm-test-board.png]]
       * but the generated card file had no embeds, while imagePaths was fine during context rebuild.
       *
       * The correct approach is the link-resolution API: getFirstLinkpathDest(linkpath, sourcePath)
       * follows Obsidian's own rules (same folder first, then a Vault-wide name match) to find the real file.
       * On success, replace the path with the real relative path so the embed in the card is clickable.
       */
      const resolveImage = (candidate) => {
        const raw = String(candidate || '').trim().replace(/\\/g, '/');
        if (!raw) return null;
        const isImage = (p) => /\.(?:png|jpe?g|webp)$/i.test(String(p || ''));
        // 1) Try it as a full path first (![](attachments/x.png) yields a path here)
        const direct = this.app.vault.getAbstractFileByPath(raw);
        if (direct && isImage(direct.path || raw)) return direct.path || raw;
        // 2) Otherwise resolve a wikilink (![[x.png]]) relative to the source note's folder
        const linkpath = raw.replace(/^\.\//, '');
        const resolved = this.app.metadataCache?.getFirstLinkpathDest?.(linkpath, file.path)
          || this.app.vault.getFirstLinkpathDest?.(linkpath, file.path)
          || null;
        if (resolved && isImage(resolved.path)) return resolved.path;
        // 3) Otherwise drop it: a broken link in the card is worse than no image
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
        // An empty context is not an error: it may be a handwritten note or a note with no concept/formula/example sections yet.
        // Say 'no reviewable content' instead of creating an empty file that looks like a broken plugin.
        //
        // But an existing card file must be handled: the note may have been tidied or edited until no reviewable units remain,
        // while the old cards still exist. On device, deleting and regenerating revealed
        // those 10 cards were stale and the current logic should produce none.
        // Keeping stale cards makes the user study wrong content, worse than having no cards.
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
          // A validation failure means the card format would break the review plugin (an extra '?' line becomes an empty card).
          // Prefer writing nothing over producing a file that looks valid but is misaligned.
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
   * Open this course's review cards.
   *
   * Do not guess the user's review plugin or command ID: Spaced Repetition / FSRS integrations differ,
   * and a wrong guess means a click that does nothing. Only do what is certain: open the card file
   * and say in the notice which plugin should take the next step.
   *
   * @param {TFile} file course note (resolved by reviewTargetFile)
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

  /* ---------------- Credentials ---------------- */
  /** Save the key: verify by reading it back; report the real reason for any failure. */
  async saveKey(value) {
    const r = await this.secrets.set(value);
    if (!r.ok) return r;

    if (r.storage === 'settings') {
      // Older Obsidian versions have no SecretStorage: fall back to data.json with an explicit warning in settings.
      this.settings.apiKey = String(value || '').trim();
      await this.saveData(this.settings);
    } else if (this.settings.apiKey) {
      // Remove the legacy plaintext copy only after SecretStorage write and read-back both succeed.
      this.settings.apiKey = '';
      await this.saveData(this.settings);
    }
    return r;
  }

  async clearKey() {
    const result = await this.secrets.clear();
    if (!result.ok) return result;

    // Delete the plaintext copy and persist only after SecretStorage deletion,
    // or the legacy data.json fallback, has succeeded.
    if (this.settings.apiKey || result.storage === 'settings') {
      this.settings.apiKey = '';
      await this.saveData(this.settings);
    }
    return result;
  }

  /* ---------------- Single-pipeline diagnostics & backups ---------------- */

  async diagnosticSnapshot() {
    const engines = [];
    for (const engine of this.courseFlow?.engines?.values?.() || []) {
      if (!engine?.state) continue;
      const status = engine.getStatus();
      engines.push({
        episodeId: engine.episodeId, phase: status.phase, label: status.label,
        spent: status.spent, softCap: status.softCap,
        points: engine.map?.activePoints?.().length || 0,
        reviewScope: engine.state.reviewScope || null,
        lastError: engine.state.lastError ? { stage: engine.state.lastError.stage, reason: String(engine.state.lastError.reason || '').slice(0, 120) } : null,
      });
    }
    const auth = this.courseFlow?.vaultAuthorization?.() || { ok: true, scope: 'unmarked' };
    return {
      at: new Date().toISOString(), version: this.manifest?.version || 'unknown',
      model: this.settings.model, keySaved: Boolean(this.secrets.current()),
      vaultAuthorization: auth, engines, media: this.media.diagnostics(),
    };
  }

  async showDiagnostics() {
    let data;
    try { data = await this.diagnosticSnapshot(); }
    catch (error) { new Notice(`读取诊断失败：${error?.message || error}`, 8000); return; }
    const modal = new Modal(this.app);
    modal.onOpen = () => {
      const root = modal.contentEl;
      root.empty?.();
      root.addClass?.('vm-soft-modal');
      root.createEl('h2', { text: '运行诊断', cls: 'vm-soft-title' });
      root.createEl('p', { text: `Video Margin ${data.version} · 新课程知识地图引擎`, cls: 'vm-soft-muted' });
      root.createEl('p', { text: data.engines.length ? `当前已加载 ${data.engines.length} 个课程会话。` : '当前还没有已加载的课程会话。', cls: 'vm-soft-muted' });
      const code = root.createEl('pre', { cls: 'vm-diagnostics-json' });
      code.textContent = JSON.stringify(data, null, 2);
      const actions = root.createDiv({ cls: 'vm-soft-actions' });
      const copy = actions.createEl('button', { text: '复制诊断', cls: 'mod-cta vm-soft-primary' });
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(JSON.stringify(data, null, 2)); new Notice('诊断信息已复制'); }
        catch (error) { new Notice(`复制失败：${error?.message || error}`); }
      };
      const close = actions.createEl('button', { text: '关闭', cls: 'vm-soft-secondary' });
      close.onclick = () => modal.close();
    };
    modal.open();
  }

  async listBackups() {
    const adapter = this.app.vault.adapter;
    const base = `${this.app.vault.configDir}/plugins/video-margin/course-flow/backups`;
    if (!(await adapter.exists(base))) return [];
    const noteByKey = new Map();
    try {
      const indexPath = `${base}/notes-index.json`;
      if (await adapter.exists(indexPath)) {
        const indexed = JSON.parse(await adapter.read(indexPath))?.notes || {};
        for (const [key, notePath] of Object.entries(indexed)) {
          if (typeof notePath === 'string' && notePath.trim()) noteByKey.set(key, notePath.trim());
        }
      }
    } catch (error) {
      console.warn('[video-margin] backup note index unreadable; falling back to current sessions', error?.message || error);
    }
    for (const engine of await (this.courseFlow?._allEngines?.() || [])) {
      const notePath = String(engine?.state?.notePath || '').trim();
      if (notePath && !noteByKey.has(safeKey(notePath))) noteByKey.set(safeKey(notePath), notePath);
    }
    const out = [];
    const listing = await adapter.list(base);
    for (const folder of listing?.folders || []) {
      const notePath = noteByKey.get(folder.split('/').pop()) || '';
      const inner = await adapter.list(folder);
      for (const path of (inner?.files || []).filter((item) => item.endsWith('.md'))) {
        const name = path.split('/').pop().replace(/\.md$/, '');
        const parsed = /^(\d+)-(\d+)-(.+)$/.exec(name);
        const stamp = Number(parsed?.[1]);
        out.push({
          path, name, notePath,
          title: notePath ? notePath.split('/').pop().replace(/\.md$/, '') : '未知笔记',
          reason: parsed?.[3] || 'edit',
          updatedAtMs: Number.isFinite(stamp) ? stamp : 0,
        });
      }
    }
    return out.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.path.localeCompare(b.path));
  }

  async showBackups() {
    let backups;
    try { backups = await this.listBackups(); }
    catch (error) { new Notice(`读取备份失败：${error?.message || error}`, 8000); return; }
    const modal = new Modal(this.app);
    modal.onOpen = () => {
      const root = modal.contentEl;
      root.empty?.();
      root.addClass?.('vm-soft-modal');
      root.createEl('h2', { text: '恢复备份副本', cls: 'vm-soft-title' });
      root.createEl('p', { text: '每次成稿覆盖或确认替换前自动备份上一版，每篇笔记保留最近 3 版。恢复不会覆盖当前笔记，而是新建一份 Markdown 副本。', cls: 'vm-soft-muted' });
      if (!backups.length) root.createEl('p', { text: '还没有可用备份。首次成稿或确认替换时才会产生备份。', cls: 'vm-soft-note-label' });
      for (const backup of backups) {
        const row = root.createDiv({ cls: 'vm-backup-row' });
        const when = backup.updatedAtMs ? new Date(backup.updatedAtMs).toLocaleString('zh-CN', { hour12: false }) : '时间未知';
        const reason = backup.reason === 'final' ? '成稿前' : backup.reason === 'confirm-replace' ? '替换前' : '编辑前';
        row.createSpan({ text: `${backup.title} · ${when} · ${reason}` });
        const button = row.createEl('button', { text: '恢复为副本', cls: 'vm-soft-secondary' });
        button.onclick = async () => {
          button.disabled = true;
          try {
            const adapter = this.app.vault.adapter;
            const raw = await adapter.read(backup.path);
            const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
            const noteFolder = backup.notePath ? backup.notePath.split('/').slice(0, -1).join('/') : L.resolveNoteFolderPath(this.settings.noteFolder || '', '恢复课程');
            const baseName = backup.notePath ? backup.notePath.split('/').pop().replace(/\.md$/, '') : '恢复副本';
            const target = `${noteFolder ? `${noteFolder}/` : ''}${baseName}（恢复 ${stamp}）.md`;
            let finalPath = target;
            let seq = 1;
            while (await adapter.exists(finalPath)) finalPath = target.replace(/\.md$/, ` (${++seq}).md`);
            const folder = finalPath.split('/').slice(0, -1).join('/');
            if (folder) await ensureFolder(adapter, folder);
            const file = await this.app.vault.create(finalPath, raw);
            await this.app.workspace.getLeaf('tab').openFile(file, { active: true });
            new Notice(`已恢复为副本：${file.path}`, 7000);
            modal.close();
          } catch (error) { new Notice(`恢复失败：${error?.message || error}`, 8000); button.disabled = false; }
        };
        row.appendChild(button);
      }
      const actions = root.createDiv({ cls: 'vm-soft-actions' });
      const close = actions.createEl('button', { text: '关闭', cls: 'vm-soft-secondary' });
      close.onclick = () => modal.close();
    };
    modal.open();
  }

  /* ---------------- Tests ---------------- */
  async debugDump() {
    const view = this.activeView();
    const out = { active: Boolean(view), at: new Date().toISOString() };
    // The diagnostic export is a user-facing file, not an internal log: raw URLs carry bvid/cid/auth_key,
    // and subtitle URLs plus cookie names are private, so neither may be exported verbatim.
    // Troubleshooting needs to know whether login failed, which host failed, and whether subtitles arrived;
    // hostnames, counts, and lengths answer that without exposing private data.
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
      await this.saveSettings();
    };
    add('记录间隔').setDesc('只在视频实际播放时计时；与悬浮窗共用同一组预设').addDropdown((dropdown) => {
      for (const seconds of courseFlowModel.RECORD_INTERVAL_PRESETS) dropdown.addOption(String(seconds), `${seconds} 秒`);
      dropdown.setValue(String(courseFlowModel.normalizeRecordInterval(this.settings.recordIntervalSec)))
        .onChange(async (value) => {
          this.settings.recordIntervalSec = courseFlowModel.normalizeRecordInterval(Number(value));
          await refresh();
        });
    });
    const cfIntervalMs = courseFlowModel.normalizeRecordInterval(this.settings.recordIntervalSec) * 1000;
    const cfEarlySec = Math.max(15, Math.floor(cfIntervalMs / 2000));
    add('智能知识点整理').setDesc(`换知识点时提前整理上一点：两次自动请求至少间隔 ${cfEarlySec} 秒，最长等待 ${cfIntervalMs / 1000} 秒。开启可能会增加调用次数，费用略增；仍受预算上限保护。`).addToggle((toggle) => toggle
      .setValue(this.settings.courseFlowSmartPacing !== false).onChange(async (value) => { this.settings.courseFlowSmartPacing = value; await refresh(); }));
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
