'use strict';

/**
 * F-06 assembly test: the settings view must not offer a switch back to the removed legacy pipeline.
 *
 * Why this test must render the real settings view instead of grepping source text:
 * Before issue #1, main.js contained an "enable 2.0 pipeline" switch
 * even though the legacy write entry point had already been removed. A regular expression asserting that a Chinese phrase
 * no longer appears proves only that the text is gone; it does not prove the settings view no longer offers a way to disable the pipeline.
 * Replacing the switch with a button could still pass such a grep.
 * Use a fake DOM to execute VMSettingTab.display() and inspect
 * the controls that users would actually see; no pipeline toggle may be present.
 *
 * The fake DOM implements only the methods used by the Obsidian settings view (createEl/createDiv/empty,
 * the Setting fluent API, and toggle/text/dropdown/button controls). It is intentionally incomplete,
 * but sufficient to execute display() so missing rendering or thrown errors are exposed immediately.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const STYLES_SOURCE = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');

const { loadSettingTab, makePlugin, render, FakeEl } = require('./helpers/settings-sandbox.cjs');

/* ------------------------------------------------------------------ */
/* 判据                                                                */
/* ------------------------------------------------------------------ */

/** Treat settings whose description mentions the pipeline or architecture as pipeline-related controls. */
function mentionsPipeline(record) {
  const text = `${record.name} ${record.desc}`;
  return /链路|旧链路|新架构|2\.0/.test(text);
}

/* ------------------------------------------------------------------ */
/* 用例                                                                */
/* ------------------------------------------------------------------ */

test('设置页不再渲染「可关闭链路」的开关', () => {
  const { records } = render();

  // 1) No control anywhere on the page may combine an enable/disable action with the pipeline.
  const linkToggles = records.filter((record) => record.controls.some((c) => c.kind === 'toggle')
    && mentionsPipeline(record));
  assert.deepEqual(
    linkToggles.map((r) => r.name),
    [],
    '链路区块里不得再有可切换开关：产品只有一条写入链路，关掉它等于让跟随写不进任何笔记',
  );

  // 2) None of the three legacy-switch descriptions may appear in user-visible text.
  const visibleText = collectText(records);
  assert.equal(visibleText.includes('启用 2.0 链路'), false, '不得再出现「启用 2.0 链路」');
  assert.equal(visibleText.includes('关闭时完全走旧链路'), false, '不得再承诺「关闭时完全走旧链路」');
  assert.equal(visibleText.includes('旧链路不受影响'), false, '不得再承诺「旧链路不受影响」');
});

test('链路状态以只读形式呈现，并带真实可用的操作按钮', () => {
  const { container } = render();

  // The read-only status block must exist and be explicitly labeled as read-only.
  const box = container.findAll((el) => el.hasClass('vm-linkbox'))[0];
  assert.ok(box, '必须有链路状态块');
  const labels = box.findAll((el) => el.hasClass('vm-link-label')).map((el) => el.text);
  assert.deepEqual(labels, ['当前状态（只读）'], '状态块必须自报为只读，而不是可切换');

  // The status block must contain no input or checkbox; read-only must be enforced, not merely labeled.
  const inputs = box.findAll((el) => el.tagName === 'INPUT' || el.hasClass('checkbox-container'));
  assert.deepEqual(inputs, [], '只读状态块里不得出现输入控件');

  // Both action buttons must have real callbacks rather than being decorative.
  const buttons = box.findAll((el) => el.tagName === 'BUTTON');
  const texts = buttons.map((b) => b.text);
  assert.deepEqual(texts, ['处理待记录片段', '停止跟随'], '操作必须是排空队列与停止跟随');
  for (const button of buttons) {
    assert.equal(typeof button.onclick, 'function', `按钮「${button.text}」必须绑定动作`);
  }
});

test('正式库名空白时显示“当前库未标记”，不冒充隔离库', () => {
  const view = render({
    plugin: {
      pipelineLink: { kind: 'ready', scope: 'unmarked' },
      app: { vault: { getName: () => '0-Obsidian', configDir: '.obsidian', adapter: {} } },
    },
  });
  const text = linkBoxText(view.container);
  assert.match(text, /当前库未标记：0-Obsidian/);
  assert.doesNotMatch(text, /隔离库/);
  assert.match(text, /不等同于已确认它是测试库/);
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
  const ready = render({ plugin: { pipelineLink: { kind: 'ready', scope: 'unmarked' } } });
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
 * This group calls setupPipeline2() directly and uses the real createPipeline2 assembly layer.
 *
 * Why checking only the `settings.pipeline2 = true` assignment is insufficient:
 * The issue requires an upgraded legacy configuration to keep writing notes in follow mode, not merely to change a field.
 * Updating the field without running assembly would leave users with old settings and no active write path.
 * Assert both the assembly result (pipelineLink is ready) and the user-visible outcome
 * (no prompt is shown).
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

  // Provide only members used by setupPipeline2; assembly needs getModel and the settings view is not involved.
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

  // 1) The assembly must actually become ready; otherwise the upgrade changed only a field.
  assert.ok(plugin.pipeline2, '旧配置升级后链路必须装配成功，跟随才有写入口');
  assert.equal(plugin.pipelineLink.kind, 'ready', '链路状态必须是已就绪');
  assert.equal(plugin.settings.pipeline2, true, '内部装配标志同步为 true，配置与行为一致');

  // 2) Do not show a prompt; this migration is not an event that requires user action.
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
  // Test this separately because migration used to be an inline conditional inside setupPipeline2,
  // making it impossible to represent or reuse the state where assembly succeeded but the setting flag was not migrated.
  // Extracting migratePipelineFlag() gives the migration its own return value and an independent test boundary.
  const { plugin, files } = loadPluginForSetup();

  assert.equal(await plugin.migratePipelineFlag(), true, '读到旧值时必须报告"确实迁移了"');
  assert.equal(plugin.settings.pipeline2, true);
  assert.ok(files.has('data.json'), '迁移必须落盘，否则下次启动又要重来');

  // A second invocation must not write again; migration is idempotent.
  files.delete('data.json');
  assert.equal(await plugin.migratePipelineFlag(), false, '已经是 true 时报告"无事可做"');
  assert.equal(files.has('data.json'), false, '不得重复写盘');
});

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

/** Collect all user-visible text from setting rows, including names and descriptions. */
function collectText(records) {
  return records.map((record) => `${record.name}\n${record.desc}`).join('\n');
}

/**
 * Collect all user-visible text from the pipeline status block.
 *
 * Do not reuse collectText: the status block is not a Setting and is attached directly to its container.
 * The status shown to users exists only in this block. Searching the entire page would allow descriptions from other
 * settings to satisfy the assertion accidentally (for example, an unrelated description may also contain the word "disable").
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
  // The settings architecture was consolidated from twelve fragmented sections into six complete topics (#21).
  // The previous assertion required at least eight topics, turning the fragmented architecture into a permanent contract.
  // Assert that all required capabilities have a topic entry instead of asserting a particular number of fragments.
  assert.equal(buttons.length, 5,
    `MVP 设置必须收敛为 5 个主题（当前 ${buttons.length}）`);
  assert.equal(buttons.every((button) => typeof button.onclick === 'function'), true,
    '每个主题按钮必须绑定真实的定位动作');
  // Tab labels now live in child spans because the buttons also contain icons.
  // Use textOf() recursively instead of .text because sandbox elements may come from a different FakeEl instance
  // created in an isolated plugin context; that instance may not have the textContent getter added by this test.
  const textOf = (el) => {
    if (!el) return '';
    const own = String(el.text || '');
    const kids = Array.isArray(el.children) ? el.children.map(textOf).join('') : '';
    return own + kids;
  };
  const labels = buttons.map((button) => textOf(button).trim());
  // Every capability the user explicitly needs to find must have its own topic entry.
  for (const required of ['通用', 'AI 与预算', '笔记', '视觉', '高级']) {
    assert.ok(labels.includes(required), `缺少主题入口：${required}（当前：${labels.join('、')}）`);
  }
});


test('设置主题是真正的独立面板：切换后只显示所选主题', () => {
  const { container } = render();
  const tabs = container.findAll((el) => el.hasClass('vm-settings-nav-link'));
  const panels = container.findAll((el) => el.hasClass('vm-settings-panel'));
  assert.equal(tabs.length, 5, '主题必须固定为通用/AI 与预算/笔记/视觉/高级');
  assert.equal(panels.length, tabs.length, '每个导航主题都必须有独立内容面板');
  assert.equal(panels.filter((panel) => panel.style.display !== 'none').length, 1,
    '首次进入只显示一个主题面板');
  // Review settings are part of the Learning Notes topic after the #21 information-architecture consolidation.
  // This checks that switching topics actually displays only one panel; it does not depend on the topic's name,
  // so use any real non-first topic without making a specific label part of the contract.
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
 * Convert the real-device acceptance criteria into regression checks:
 * - Limit the number of topics; a long navigation list is a symptom of fragmentation.
 * - Every topic must contain real controls, not just an explanatory paragraph.
 * - Consolidation must not lose settings; the new structure must retain at least as many controls as the old one.
 *
 * Why preserve this check: when twelve sections are consolidated into six topics, the easiest mistake is
 * omitting individual settings during consolidation. The result can look like a successful redesign,
 * and only a control-count comparison exposes the loss.
 */
test('设置页主题合并后不碎片化，且没有丢设置项', () => {
  const { container, records } = render();
  const tabs = container.findAll((el) => el.hasClass('vm-settings-nav-link'));
  const panels = container.findAll((el) => el.hasClass('vm-settings-panel'));

  assert.equal(tabs.length, 5,
    `MVP 主题必须保持 5 个（当前 ${tabs.length}）`);

  // Each topic must have a group heading and real controls, not an empty shell.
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

  // Consolidation must preserve the original set of settings controls.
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

test('设置容器查询真实声明，分组边框不复用空 CSS 变量', () => {
  assert.match(STYLES_SOURCE, /\.vm-settings\s*\{[^}]*container-name:\s*vm-settings/s,
    '没有 container-name 时 @container vm-settings 永远不会生效');
  assert.equal(/--background-modifier-border-faint/.test(STYLES_SOURCE), false,
    'Obsidian 1.15.1 中该变量可能是空字符串，不能再用它生成边框');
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
    const previewText = [preview, ...preview.findAll(() => true)]
      .map((element) => element.text || '')
      .join(' ');
    assert.match(previewText, /English/,
      '语言变更后预览必须显示 English 输出契约');
  } finally {
    view.uninstall();
  }
});
