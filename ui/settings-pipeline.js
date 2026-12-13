'use strict';

/**
 * View model for the settings page's follow-pipeline section.
 *
 * This module converts the plugin's pipeline state into a status line, explanatory text, and
 * a set of real actions for the settings view. It does not call Obsidian APIs or render DOM.
 *
 * Why this is a separate module (F-06): the settings view used to expose an "enable 2.0 pipeline" switch
 * whose description claimed that disabling it would restore the legacy pipeline. After the legacy write path was removed, that claim became false:
 * disabling the switch no longer restored an old behavior; it prevented every follow segment from being written.
 * This could not be fixed reliably in one function because the logic was scattered through rendering code. Consolidating it into a
 * pure function lets tests assert what users actually see instead of checking one line of text in main.js.
 *
 * Invariants:
 * - Do not create a toggle for enabling or disabling the pipeline; the product has one write path.
 * - Status text must reflect actual runtime state. Report unrecognized states as unknown,
 *   rather than defaulting to enabled and implying that follow mode is writing notes.
 * - An unauthorized production vault is a safety boundary, not an error; distinguish it from assembly failure.
 */

const LINK_KIND = Object.freeze({
  /** The plugin has loaded, but assembly has not completed yet. */
  PENDING: 'pending',
  /** Assembly is complete and follow mode can write notes. */
  READY: 'ready',
  /** The production vault is marked as such but not explicitly authorized; follow mode will not write notes. */
  UNAUTHORIZED: 'unauthorized',
  /** Assembly threw an error. */
  FAILED: 'failed',
  /** The status field is missing or contains an unrecognized value. */
  UNKNOWN: 'unknown',
});

const TONE = Object.freeze({ OK: 'ok', WARN: 'warn', BAD: 'bad', MUTED: 'muted' });

const SCOPE_LABEL = Object.freeze({
  unmarked: '当前库未标记',
  isolated: '隔离库',
  real: '正式库 · 已授权',
});

/**
 * All valid kind values.
 *
 * Do not use `Object.hasOwn(LINK_KIND, kind.toUpperCase())` here:
 * it relies on the coincidence that keys are uppercase and values lowercase. Renaming a key would silently break the check
 * and classify every state as unknown, whose user-facing message warns that follow mode may not write notes.
 * That is the most alarming message. Comparing against the set of values remains correct even when keys are renamed.
 */
const VALID_KINDS = new Set(Object.values(LINK_KIND));

/**
 * Convert pipeline state into text that the settings view can display.
 *
 * @param {{kind?:string, detail?:string, scope?:string}|null|undefined} link
 * @param {{vaultName?:string}} [context]
 * @returns {{kind:string, tone:string, title:string, detail:string}}
 */
function describePipelineLink(link, { vaultName = '' } = {}) {
  const kind = VALID_KINDS.has(link?.kind) ? link.kind : LINK_KIND.UNKNOWN;

  if (kind === LINK_KIND.READY) {
    const scope = link?.scope === 'unmarked' && vaultName
      ? `当前库未标记：${vaultName}`
      : (SCOPE_LABEL[link?.scope] || '当前库');
    return {
      kind,
      tone: TONE.OK,
      title: `已启用（${scope}）`,
      detail: link?.scope === 'real'
        ? '跟随会直接写入你的课程笔记。证据与草稿先落盘，崩溃或断网后可从队列继续，不会重复写入。'
        : link?.scope === 'unmarked'
          ? '正式库名称没有填写，因此当前按放行路径运行；这不等同于已确认它是测试库。跟随会写入当前库的笔记。'
          : '证据与草稿先落盘；崩溃或断网后可从队列继续，不会重复写入。',
    };
  }

  if (kind === LINK_KIND.UNAUTHORIZED) {
    return {
      kind,
      tone: TONE.WARN,
      title: '未授权：正式库不会自动写入',
      detail: `${link?.detail || (vaultName ? `当前库「${vaultName}」被标记为正式库` : '当前库被标记为正式库')}。`
        + '跟随仍会采集证据，但不会写进笔记。要写入请在下方授权，然后重载插件（授权在装配时读取）。',
    };
  }

  if (kind === LINK_KIND.FAILED) {
    return {
      kind,
      tone: TONE.BAD,
      title: '装配失败：跟随不会写入笔记',
      detail: `${link?.detail || '装配过程抛错但未带上原因'}。已有笔记不受影响；请把这段信息反馈给开发者。`,
    };
  }

  if (kind === LINK_KIND.PENDING) {
    return {
      kind,
      tone: TONE.MUTED,
      title: '正在装配…',
      detail: '插件刚加载，装配完成后重开设置页可看到结果。',
    };
  }

  return {
    kind: LINK_KIND.UNKNOWN,
    tone: TONE.BAD,
    title: '状态未知：跟随可能不会写入笔记',
    detail: '插件没有给出链路状态。请先重载插件；若仍是这样，说明状态字段被清掉了，需要排查。',
  };
}

/**
 * Build the complete view model for the follow-pipeline section.
 *
 * `actions` may contain only operations that actually exist. main.js dispatches them by effect to
 * `drainPipeline2()` and `stop(session)`. Do not expose enable/disable actions here
 * because there is no second write path to switch to.
 *
 * @param {{link?:object, vaultName?:string, activeFollows?:number}} input
 */
function pipelineSettingsView({ link = null, vaultName = '', activeFollows = 0 } = {}) {
  const status = describePipelineLink(link, { vaultName });
  const ready = status.kind === LINK_KIND.READY;
  const follows = Number.isFinite(activeFollows) && activeFollows > 0 ? Math.trunc(activeFollows) : 0;

  return {
    heading: '跟随链路',
    /** The section contains read-only status and action buttons, not a pipeline enable/disable switch. */
    readOnly: true,
    statusLabel: '当前状态（只读）',
    status,
    actions: [
      {
        id: 'drain',
        effect: 'drain',
        label: '处理待记录片段',
        hint: ready
          ? '手动排空队列，只在点按钮时消耗额度'
          : '链路不可写，队列无法处理',
        enabled: ready,
      },
      {
        id: 'stop-follows',
        effect: 'stop-follows',
        label: follows ? `停止跟随（${follows} 路）` : '停止跟随',
        hint: follows ? '停止正在跟随的视频；已排队片段仍保留' : '当前没有正在跟随的视频',
        enabled: follows > 0,
      },
    ],
  };
}

module.exports = { LINK_KIND, describePipelineLink, pipelineSettingsView };
