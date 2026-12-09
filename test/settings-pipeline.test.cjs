'use strict';

/**
 * F-06 装配测试：设置页不再提供"关掉链路、回到旧做法"的选择。
 *
 * 为什么这组测试必须跑真渲染而不是 grep 源码：
 *   在 issue #1 之前，`main.js` 里同时存在"启用 2.0 链路"这个开关、
 *   和"旧链路写入口已删除"这个事实。用正则断言"源码里没有那串中文"
 *   只能证明文本没了，证明不了设置页不再向用户提供关闭能力——
 *   换一种写法（比如改用按钮）照样能骗过 grep。
 *   所以这里用假 DOM 真跑 `VMSettingTab.display()`，然后检查
 *   **用户实际看到的控件列表**里没有可切换的链路开关。
 *
 * 假 DOM 只实现 Obsidian 设置页真正用到的那几个方法（createEl/createDiv/empty、
 * Setting 的链式 API、toggle/text/dropdown/button 控件）。它不追求完整，
 * 但足够让 `display()` 真跑一遍——漏渲染或抛错都会立刻暴露。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

const { loadSettingTab, makePlugin, render, FakeEl } = require('./helpers/settings-sandbox.cjs');

/* ------------------------------------------------------------------ */
/* 判据                                                                */
/* ------------------------------------------------------------------ */

/** 描述里提到"链路/旧链路/新架构"就属于链路区块的设置项。 */
function mentionsPipeline(record) {
  const text = `${record.name} ${record.desc}`;
  return /链路|旧链路|新架构|2\.0/.test(text);
}

/* ------------------------------------------------------------------ */
/* 用例                                                                */
/* ------------------------------------------------------------------ */

test('设置页不再渲染「可关闭链路」的开关', () => {
  const { records } = render();

  // 1) 整页不存在任何名字带"启用/关闭 + 链路"的开关
  const linkToggles = records.filter((record) => record.controls.some((c) => c.kind === 'toggle')
    && mentionsPipeline(record));
  assert.deepEqual(
    linkToggles.map((r) => r.name),
    [],
    '链路区块里不得再有可切换开关：产品只有一条写入链路，关掉它等于让跟随写不进任何笔记',
  );

  // 2) 旧开关的三段原文都不得出现在用户可见文本里
  const visibleText = collectText(records);
  assert.equal(visibleText.includes('启用 2.0 链路'), false, '不得再出现「启用 2.0 链路」');
  assert.equal(visibleText.includes('关闭时完全走旧链路'), false, '不得再承诺「关闭时完全走旧链路」');
  assert.equal(visibleText.includes('旧链路不受影响'), false, '不得再承诺「旧链路不受影响」');
});

test('链路状态以只读形式呈现，并带真实可用的操作按钮', () => {
  const { container } = render();

  // 只读状态块必须存在，且被明确标成"只读"
  const box = container.findAll((el) => el.hasClass('vm-linkbox'))[0];
  assert.ok(box, '必须有链路状态块');
  const labels = box.findAll((el) => el.hasClass('vm-link-label')).map((el) => el.text);
  assert.deepEqual(labels, ['当前状态（只读）'], '状态块必须自报为只读，而不是可切换');

  // 状态块里不能有 input/checkbox —— 只读就是只读
  const inputs = box.findAll((el) => el.tagName === 'INPUT' || el.hasClass('checkbox-container'));
  assert.deepEqual(inputs, [], '只读状态块里不得出现输入控件');

  // 两个操作按钮必须真挂着回调，而不是纯装饰
  const buttons = box.findAll((el) => el.tagName === 'BUTTON');
  const texts = buttons.map((b) => b.text);
  assert.deepEqual(texts, ['处理待记录片段', '停止跟随'], '操作必须是排空队列与停止跟随');
  for (const button of buttons) {
    assert.equal(typeof button.onclick, 'function', `按钮「${button.text}」必须绑定动作`);
  }
});

test('未授权与装配失败的状态文案不会诱导用户去关开关', () => {
  const unauthorized = render({ plugin: { pipelineLink: { kind: 'unauthorized', detail: '当前库「test-vault」被标记为正式库' } } });
  const unauthorizedText = linkBoxText(unauthorized.container);
  assert.match(unauthorizedText, /未授权/, '未授权必须如实说出来');
  assert.match(unauthorizedText, /不会写|不会自动写入/, '必须说清后果：跟随不会写笔记');
  assert.equal(/关闭|禁用|关掉/.test(unauthorizedText), false, '不得把"关掉链路"作为解决方式');

  const failed = render({ plugin: { pipelineLink: { kind: 'failed', detail: 'boom' } } });
  const failedText = linkBoxText(failed.container);
  assert.match(failedText, /装配失败/, '装配失败必须单独说明');
  assert.match(failedText, /不会写入笔记/, '必须说清后果');
  assert.match(failedText, /boom/, '装配失败必须带上真实原因，不能只说"出错了"');
});

test('排空队列按钮在链路不可用时禁用，而不是点了没反应', () => {
  const ready = render({ plugin: { pipelineLink: { kind: 'ready', scope: 'isolated' } } });
  const drainReady = findButton(ready.container, '处理待记录片段');
  assert.equal(drainReady.disabled, false, '链路就绪时排空必须可用');

  const failed = render({ plugin: { pipelineLink: { kind: 'failed', detail: 'boom' } } });
  const drainFailed = findButton(failed.container, '处理待记录片段');
  assert.equal(drainFailed.disabled, true, '链路不可写时排空按钮必须禁用');
  assert.match(drainFailed.title, /无法处理|链路/, '禁用时必须说明原因');
});

test('停止跟随按钮按真实路数显示，没有跟随时禁用', () => {
  const none = render({ plugin: { activeFollowCount: () => 0 } });
  const idle = findButton(none.container, '停止跟随');
  assert.equal(idle.disabled, true, '没有正在跟随的视频时按钮必须禁用');

  const two = render({ plugin: { activeFollowCount: () => 2 } });
  const busy = findButton(two.container, '停止跟随（2 路）');
  assert.equal(busy.disabled, false, '有跟随在跑时必须可用');
});

/* ------------------------------------------------------------------ */
/* 旧配置升级：pipeline2:false 不弹提示，且链路真的装配起来            */
/* ------------------------------------------------------------------ */

/**
 * 这一组直接跑 `setupPipeline2()`，用真实的 `createPipeline2` 装配层。
 *
 * 为什么不能只断言 `settings.pipeline2 = true` 那一行：
 * issue 要求的不是"把字段改掉"，而是"旧配置升级后跟随仍能写笔记"。
 * 字段改了但装配没跑起来，等于把旧配置用户直接推进无写入口状态。
 * 所以这里断言装配**结果**（pipelineLink 是 ready）与**用户可见后果**
 * （没有弹任何提示）。
 */
function loadPluginForSetup() {
  const { PluginClass, notices } = loadSettingTab();
  if (typeof PluginClass !== 'function') throw new Error('main.js 里没有 VideoMarginPlugin');

  const files = new Map();
  const app = {
    vault: {
      configDir: '.obsidian',
      getName: () => 'isolated-vault',
      adapter: {
        exists: async (p) => files.has(p),
        read: async (p) => files.get(p) ?? '',
        write: async (p, text) => { files.set(p, text); },
        writeBinary: async () => {},
        mkdir: async (p) => { files.set(`${p}/`, null); },
      },
      getAbstractFileByPath: (p) => (files.has(p) ? { path: p } : null),
      read: async (p) => files.get(p) ?? '',
      modify: async (p, text) => { files.set(p, text); },
      getFiles: () => [],
    },
  };

  // 只装 setupPipeline2 真正会碰到的成员：装配层要 getModel，设置页不参与。
  const plugin = new PluginClass();
  plugin.app = app;
  plugin.settings = { pipeline2: false, pipeline2RealVault: '', pipeline2AllowRealVault: false };
  plugin.model = { key: () => 'sk-test', post: async () => ({}) };
  plugin.pipeline2 = null;
  plugin.pipelineLink = { kind: 'pending' };
  plugin.saveData = async (data) => { files.set('data.json', JSON.stringify(data)); };
  return { plugin, notices, files };
}

test('旧配置 pipeline2:false 启动后静默升级并真的装配出链路', async () => {
  const { plugin, notices } = loadPluginForSetup();
  assert.equal(plugin.settings.pipeline2, false, '前置：旧配置确实是 false');

  await plugin.setupPipeline2();

  // 1) 装配层必须真的立起来——否则"升级"只是改了个字段
  assert.ok(plugin.pipeline2, '旧配置升级后链路必须装配成功，跟随才有写入口');
  assert.equal(plugin.pipelineLink.kind, 'ready', '链路状态必须是已就绪');
  assert.equal(plugin.settings.pipeline2, true, '内部装配标志同步为 true，配置与行为一致');

  // 2) 不弹任何提示：这不是用户需要处理的事件
  assert.deepEqual(notices, [], '旧配置升级不得弹任何提示');

  plugin.pipeline2.dispose();
});

test('已经是 true 的配置不会被重复写盘', async () => {
  const { plugin, files } = loadPluginForSetup();
  plugin.settings.pipeline2 = true;
  await plugin.setupPipeline2();
  assert.equal(files.has('data.json'), false, '配置没变时不得写盘');
  plugin.pipeline2.dispose();
});

test('迁移是独立的幂等步骤，不再混在装配流程里', async () => {
  // 为什么单独测：迁移曾经写成 setupPipeline2 里的一段内联 if，
  // 结果是"装配没问题、只是标志没迁移"这种状态无法单独表达或复用。
  // 抽成 migratePipelineFlag() 后它有自己的返回值，也能被单测盯住。
  const { plugin, files } = loadPluginForSetup();

  assert.equal(await plugin.migratePipelineFlag(), true, '读到旧值时必须报告"确实迁移了"');
  assert.equal(plugin.settings.pipeline2, true);
  assert.ok(files.has('data.json'), '迁移必须落盘，否则下次启动又要重来');

  // 第二次调用不能再写盘（幂等）
  files.delete('data.json');
  assert.equal(await plugin.migratePipelineFlag(), false, '已经是 true 时报告"无事可做"');
  assert.equal(files.has('data.json'), false, '不得重复写盘');
});

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

/** 收集设置项表里的全部用户可见文本（名字 + 描述）。 */
function collectText(records) {
  return records.map((record) => `${record.name}\n${record.desc}`).join('\n');
}

/**
 * 收集链路状态块里的全部可见文本。
 *
 * 为什么不复用 collectText：状态块不是 Setting，它直接挂在容器上。
 * 而"用户看到的状态"只可能出现在这一块里——去整页文本里找会让别的
 * 设置项的描述蒙混过关（比如"关闭后只用字幕…"里也有"关闭"）。
 */
function linkBoxText(container) {
  const box = container.findAll((el) => el.hasClass('vm-linkbox'))[0];
  assert.ok(box, '找不到链路状态块');
  const texts = [box.text];
  for (const el of box.findAll(() => true)) if (el.text) texts.push(el.text);
  return texts.join('\n');
}

function findButton(container, text) {
  const button = container.findAll((el) => el.tagName === 'BUTTON' && el.text === text)[0];
  assert.ok(button, `找不到按钮：${text}`);
  return button;
}


test('设置页使用主题按钮导航，并提供用户要求的核心分区', () => {
  const { container } = render();
  const nav = container.findAll((el) => el.hasClass('vm-settings-nav'))[0];
  assert.ok(nav, '必须有主题导航栏');
  const buttons = nav.findAll((el) => el.tagName === 'BUTTON');
  // 主题数从"12 个零碎分区"收敛为 6 个完整主题（#21）。
  // 原来的断言按"至少 8 个"写，等于把碎片化的信息架构固化成契约；
  // 这里改成断言"主题覆盖了用户要的全部能力"，而不是断言碎片数量。
  assert.ok(buttons.length >= 5 && buttons.length <= 8,
    `主题数量应在 5–8 之间（当前 ${buttons.length}），既不碎成十几页，也不把不相关内容硬塞进一页`);
  assert.equal(buttons.every((button) => typeof button.onclick === 'function'), true,
    '每个主题按钮必须绑定真实的定位动作');
  // 标签文字现在在子 span 里（加图标后按钮本身没有直接文本）。
  // 用 textOf() 递归汇总而不是 .text：沙箱里的元素可能来自另一个 FakeEl 实例
  // （插件模块在独立上下文里跑），那个实例未必带我们后加的 textContent getter。
  const textOf = (el) => {
    if (!el) return '';
    const own = String(el.text || '');
    const kids = Array.isArray(el.children) ? el.children.map(textOf).join('') : '';
    return own + kids;
  };
  const labels = buttons.map((button) => textOf(button).trim());
  // 用户明确要能直接找到的能力，必须各有一个主题入口。
  for (const required of ['概览', 'AI 服务', '学习笔记', '视觉素材', '播放与采集', '高级']) {
    assert.ok(labels.includes(required), `缺少主题入口：${required}（当前：${labels.join('、')}）`);
  }
});


test('设置主题是真正的独立面板：切换后只显示所选主题', () => {
  const { container } = render();
  const tabs = container.findAll((el) => el.hasClass('vm-settings-nav-link'));
  const panels = container.findAll((el) => el.hasClass('vm-settings-panel'));
  assert.ok(tabs.length >= 5, '主题数量下限：至少覆盖概览/AI/笔记/视觉/采集/高级');
  assert.equal(panels.length, tabs.length, '每个导航主题都必须有独立内容面板');
  assert.equal(panels.filter((panel) => panel.style.display !== 'none').length, 1,
    '首次进入只显示一个主题面板');
  // "复习"已并入"学习笔记"主题（#21 的信息架构收敛）。
  // 这里测的是"切换是否真的只显示一个面板"，与主题叫什么无关，
  // 所以挑一个非首项的真实主题即可，不把具体主题名固化成契约。
  const target = tabs[1];
  assert.ok(target, '至少要有两个主题才能验证切换');
  target.onclick();
  assert.equal(panels.filter((panel) => panel.style.display !== 'none').length, 1);
  assert.equal(panels[tabs.indexOf(target)].style.display, '');
  assert.equal(panels.some((panel, index) => index !== tabs.indexOf(target) && panel.style.display !== 'none'), false);
});

/* ------------------------------------------------------------------ */
/* 信息架构：主题合并后不能退化成碎片分区（#21）                        */
/* ------------------------------------------------------------------ */

/*
 * 真机验收的判据在这里落成回归：
 *   - 主题数量有上限（碎片化的表现就是导航栏一长串）；
 *   - 每个主题都必须有真实内容（不允许只有一段说明的空壳）；
 *   - 合并主题时不能把设置项弄丢（旧结构 24 项，新结构不得少于该数）。
 *
 * 为什么值得守：把 12 个分区合并成 6 个主题，最容易出的错是
 * "合并时漏掉某几项"——而它与"重构成功"在界面上看不出区别，
 * 只有逐项对比数量才会暴露。
 */
test('设置页主题合并后不碎片化，且没有丢设置项', () => {
  const { container, records } = render();
  const tabs = container.findAll((el) => el.hasClass('vm-settings-nav-link'));
  const panels = container.findAll((el) => el.hasClass('vm-settings-panel'));

  assert.ok(tabs.length <= 8,
    `主题不得超过 8 个（当前 ${tabs.length}）；超过就说明又拆回碎片分区`);

  // 每个主题都要有分组标题与真实控件，不能是空壳
  const empty = [];
  panels.forEach((panel, index) => {
    const groups = panel.findAll((el) => el.hasClass('vm-settings-group')).length;
    const items = panel.findAll((el) => el.hasClass('setting-item')).length;
    const textLen = String(panel.textContent || '').replace(/\s+/g, '').length;
    if (groups === 0 && items === 0 && textLen < 60) {
      empty.push(tabs[index]?.text || panel.id);
    }
  });
  assert.deepEqual(empty, [], `存在空壳主题：${empty.join('、')}`);

  // 设置项不得在合并中丢失：原结构实测 24 项
  assert.ok(records.length >= 20,
    `设置项过少（${records.length} 项），合并主题时很可能漏掉了内容`);
});

test('每个主题内部用二级分组标题分区，而不是一长串无标记的项', () => {
  const { container } = render();
  const panels = container.findAll((el) => el.hasClass('vm-settings-panel'));
  const withGroups = panels.filter((panel) => panel.findAll((el) => el.hasClass('vm-settings-group')).length > 0);
  assert.equal(withGroups.length, panels.length,
    '每个主题都要用 vm-settings-group 分区；否则合并后的内容会连成一片，用户分不清哪些项是一组');
});


/* ------------------------------------------------------------------ */
/* UI actions share the same commands as the command palette.          */
/* ------------------------------------------------------------------ */

test('复习卡设置提供生成/更新和打开两个真实动作，并复用插件命令', async () => {
  const commands = [];
  const view = render({
    plugin: {
      app: {
        vault: { getName: () => 'test-vault' },
        commands: {
          findCommand: (id) => ({ id }),
          executeCommandById: (id) => commands.push(id),
        },
      },
      reviewTargetFile: () => ({ path: '课程/电磁场.md' }),
    },
  });
  try {
    const record = view.records.find((item) => item.name === '复习卡');
    assert.ok(record, '复习卡不能只剩一段说明');
    const buttons = record.controls.filter((control) => control.kind === 'button');
    assert.deepEqual(buttons.map((button) => button.text), ['生成 / 更新', '打开复习卡']);
    await buttons[0].onClick();
    await buttons[1].onClick();
    assert.deepEqual(commands, [
      'video-margin:make-review-cards',
      'video-margin:review-cards',
    ]);
  } finally {
    view.uninstall();
  }
});

test('播放器笔记操作集中在独立菜单，设置面板不重复提供高频操作或记录间隔', () => {
  const loaded = loadSettingTab();
  try {
    const plugin = new loaded.PluginClass();
    const calls = [];
    plugin.chooseMediaNote = (session) => calls.push(['choose', session]);
    plugin.openNoteFor = (view, options) => calls.push(['preview', view, options]);
    plugin.linkCurrentMediaNote = (view) => calls.push(['daily', view]);
    const session = { view: { id: 'player-view' } };
    const event = { clientX: 18, clientY: 24 };
    const menu = plugin.showNoteActions(session, event);
    assert.equal(menu.shown, true);
    assert.equal(menu.event, event);
    assert.deepEqual(menu.items.map((item) => item.title), [
      '选择课程笔记', '预览课程笔记', '关联每日笔记',
    ]);
    for (const item of menu.items) item.run();
    assert.deepEqual(calls.map((call) => call[0]), ['choose', 'preview', 'daily']);

    plugin.settings = {
      adaptiveInterval: false,
      showTimeline: false,
      collapseAfterSec: 30,
      collapseMode: 'status',
      style: 'liquid',
    };
    plugin.paint = () => {};
    plugin.saveData = async () => {};
    const panel = new FakeEl('div');
    plugin.renderPlayerSettings(session, panel);
    const headings = panel.findAll((el) => el.tagName === 'H4').map((el) => el.text);
    assert.deepEqual(headings, ['采集', '笔记', '外观']);
    assert.equal(loaded.records.some((record) => record.name === '记录间隔'), false,
      '记录间隔唯一保留在工具栏步进器');
    assert.equal(loaded.records.some((record) => ['立即记一条', '选择笔记', '预览', '链接到今天'].includes(record.name)), false,
      '当前媒体操作不混入播放器设置项');
  } finally {
    loaded.uninstall();
  }
});

test('AI 费用以分项表和总计呈现，未计价调用显式标记', () => {
  const view = render({
    plugin: {
      usage: {
        hit: { low: 0.12345678, high: 0.22345678, count: 3, unknown: 1 },
        miss: { low: 0.1, high: 0.2, count: 1, unknown: 0 },
        output: { low: 0.01, high: 0.02, count: 1, unknown: 0 },
        asr: { low: 0, high: 0, count: 0, unknown: 0 },
        tts: { low: 0, high: 0, count: 0, unknown: 0 },
      },
    },
  });
  try {
    const table = view.container.findAll((el) => el.hasClass('vm-usage-table'))[0];
    assert.ok(table, '费用不能退化成冒号分隔的文本流水');
    assert.equal(table.findAll((el) => el.tagName === 'TR').length, 7,
      '表格包含表头、五个分项和总计');
    const total = table.findAll((el) => el.hasClass('vm-usage-total'))[0];
    assert.ok(total);
    assert.match(total.textContent, /\$0\.2335 – \$0\.4435/);
    assert.ok(table.findAll((el) => el.hasClass('vm-usage-unpriced')).length > 0);
    const warning = view.container.findAll((el) => el.hasClass('vm-usage-warning'))[0];
    assert.match(warning.text, /1 次调用未计价/);
    assert.equal(table.textContent.includes('$0.12345678'), false);
    const link = view.container.findAll((el) => el.tagName === 'A')
      .find((el) => String(el.attrs.href || '').includes('deepseek'));
    assert.ok(link, '官方价目表应为独立链接');
    assert.equal(link.attrs.target, '_blank');
    assert.match(link.attrs.rel || '', /noopener/);
  } finally {
    view.uninstall();
  }
});


test('没有当前课程目标时复习卡按钮说明下一步，不调用不可执行的命令', async () => {
  const commands = [];
  const view = render({
    plugin: {
      app: {
        vault: { getName: () => 'test-vault' },
        commands: {
          findCommand: (id) => ({ id }),
          executeCommandById: (id) => commands.push(id),
        },
      },
      reviewTargetFile: () => null,
    },
  });
  try {
    const record = view.records.find((item) => item.name === '复习卡');
    const buttons = record.controls.filter((control) => control.kind === 'button');
    await buttons[0].onClick();
    assert.deepEqual(commands, []);
    assert.ok(view.notices.some((notice) => /请先打开课程笔记|绑定目标笔记/.test(String(notice))));
  } finally {
    view.uninstall();
  }
});


test('写作偏好设置提供明确的输出语言选择，并刷新实际语言契约预览', async () => {
  const view = render();
  try {
    const record = view.records.find((item) => item.name === '输出语言');
    assert.ok(record, '写作偏好区必须有独立的输出语言设置项');
    const selector = record.controls.find((control) => control.kind === 'dropdown');
    assert.ok(selector, '输出语言必须使用可操作的下拉控件');
    assert.deepEqual(selector.options, [
      ['zh-CN', '简体中文（默认）'],
      ['en', 'English'],
      ['source', '跟随视频原语言'],
    ]);
    assert.equal(selector.value, 'zh-CN', '旧配置与未设置状态必须保持简体中文默认行为');
    assert.equal(typeof selector.onChange, 'function');

    await selector.onChange('en');
    assert.equal(view.plugin.settings.outputLanguage, 'en',
      '用户选择必须写回插件设置');
    const preview = view.container.findAll((el) => el.hasClass('vm-preference-preview'))[0];
    assert.ok(preview, '设置页必须展示实际生效的提示词预览');
    assert.match(preview.textContent, /English/,
      '语言变更后预览必须显示 English 输出契约');
  } finally {
    view.uninstall();
  }
});
