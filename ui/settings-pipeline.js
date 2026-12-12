'use strict';

/**
 * 设置页「跟随链路」区块的视图模型。
 *
 * 这个模块是什么：把插件的链路运行状态翻译成设置页要显示的一行状态、解释文字和
 * 一组真实可执行的操作。它不碰 Obsidian API，也不渲染 DOM。
 *
 * 为什么必须单独成模块（F-06）：设置页曾经有一个「启用 2.0 链路」开关，
 * 说明写"关闭时完全走旧链路"。旧链路写入口删除后，那句话已经不成立——
 * 关掉开关的结果不是"回到旧做法"，而是跟随一段都写不进来。
 * 这类谎言无法靠单个函数修掉，因为判断分散在渲染代码里；把它收成一个
 * 纯函数后，测试才能对"用户会看到什么"断言，而不是对 main.js 某行文本断言。
 *
 * 不可违反的约束：
 *   - 这里**不产生**任何"是否启用链路"的可切换项。产品只有一条写入链路。
 *   - 状态文案只能来自真实运行状态；认不出的状态如实说"未知"，
 *     不能默认说"已启用"——那会让用户以为跟随在写笔记。
 *   - 正式库未授权是安全边界，不是故障：文案要区分"没授权"与"装配失败"。
 */

const LINK_KIND = Object.freeze({
  /** 插件刚加载，还没走到装配完成。 */
  PENDING: 'pending',
  /** 已装配，跟随能写笔记。 */
  READY: 'ready',
  /** 正式库被标记但未显式授权：安全边界，跟随不会写笔记。 */
  UNAUTHORIZED: 'unauthorized',
  /** 装配抛错。 */
  FAILED: 'failed',
  /** 状态字段缺失或取值不认识。 */
  UNKNOWN: 'unknown',
});

const TONE = Object.freeze({ OK: 'ok', WARN: 'warn', BAD: 'bad', MUTED: 'muted' });

const SCOPE_LABEL = Object.freeze({
  unmarked: '当前库未标记',
  isolated: '隔离库',
  real: '正式库 · 已授权',
});

/**
 * 所有合法的 kind 取值。
 *
 * 为什么不写成 `Object.hasOwn(LINK_KIND, kind.toUpperCase())`：
 * 那个写法依赖"键大写、值小写"这个巧合，任何一个键改了名就会静默失效
 * 并把所有状态判成 unknown——而 unknown 的文案是"跟随可能不会写入笔记"，
 * 恰好是最吓人的那一条。改成按值集合判断，键名怎么改都不会失准。
 */
const VALID_KINDS = new Set(Object.values(LINK_KIND));

/**
 * 把链路状态翻译成设置页可显示的一段文字。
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
 * 组装整块「跟随链路」的视图模型。
 *
 * `actions` 里只允许真实存在的操作：它们由 main.js 按 effect 分派到
 * `drainPipeline2()` 与 `stop(session)`。这里不提供"启用/关闭链路"这类动作，
 * 因为代码里没有第二个写入口可以切过去。
 *
 * @param {{link?:object, vaultName?:string, activeFollows?:number}} input
 */
function pipelineSettingsView({ link = null, vaultName = '', activeFollows = 0 } = {}) {
  const status = describePipelineLink(link, { vaultName });
  const ready = status.kind === LINK_KIND.READY;
  const follows = Number.isFinite(activeFollows) && activeFollows > 0 ? Math.trunc(activeFollows) : 0;

  return {
    heading: '跟随链路',
    /** 区块内只有只读状态与操作按钮，没有"是否启用链路"的开关。 */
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
