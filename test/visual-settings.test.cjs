'use strict';

/**
 * 视觉笔记的**用户入口**（Issue #17）。
 *
 * 真实缺陷不是"视觉功能没实现"：`application/visual-asset-coordinator.js`、
 * `adapters/frame-layout.js`、`adapters/frame-cropper.js`、`note/visual-embedder.js`
 * 都在，`adapters/obsidian-pipeline.js` 也真的会按 `settings.visualAssets` 装配。
 *
 * 缺陷是**没有任何设置项能打开它**。`visualAssets` / `imageSearchText` /
 * `imageSearchByImage` / `imageSearchPersonalStudy` 四个字段长期只存在于 DEFAULTS，
 * 用户必须手改 `data.json` 才能用上自己买的功能。
 *
 * 测试方式：在 vm 里真跑 `VMSettingTab.display()`，断言渲染出来的设置项与控制项，
 * 而不是 grep 源码字符串——字符串在、控件没挂上，是这个项目已经踩过的坑。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { render, ROOT } = require('./helpers/settings-sandbox.cjs');

/** 按**绑定的 settings 字段**找开关，不按中文标题猜——标题可以改，绑定关系不能。 */
function toggleFor(records, field) {
  return records.find((record) => record.controls.some((c) => c.kind === 'toggle' && c.field === field));
}

function toggleControl(record) {
  return record.controls.find((c) => c.kind === 'toggle' && c.field);
}

test('四个视觉设置字段都在设置页有真实开关', () => {
  const { records } = render();
  for (const field of ['visualAssets', 'visualSemanticSelection', 'imageSearchText', 'imageSearchByImage', 'imageSearchPersonalStudy']) {
    const record = toggleFor(records, field);
    assert.ok(record, `缺少 ${field} 的设置项：用户无法在界面开启它`);
    const control = toggleControl(record);
    assert.equal(typeof control.onChange, 'function', `${field} 的开关必须绑定 onChange，否则点了不保存`);
    assert.ok(record.name.length > 0, `${field} 必须可读名称`);
    assert.ok(record.desc.length > 20, `${field} 必须有能说清后果的说明，不能只有一行标题`);
  }
});

test('视觉区块有独立标题，用户能找到它', () => {
  const { container } = render();
  // #21 把碎片分区收敛成 6 个主题，"视觉笔记"改名为"视觉素材"（内容不变）。
  // 断言的是"用户能找到视觉相关设置"，所以按主题名或组内小标题都接受，
  // 不把某个具体措辞固化成契约。
  const headings = container.findAll((el) => el.tagName === 'H3' || el.tagName === 'H4').map((el) => el.text);
  assert.ok(headings.some((h) => /视觉/.test(h)),
    `缺少视觉区块标题，实得：${JSON.stringify(headings)}`);
});

test('reasoning dropdown follows selected model official levels and normalizes stale settings', async () => {
  const fetchedAt = new Date().toISOString();
  const view = render({
    settings: {
      model: 'deepseek-flash',
      effort: 'max',
      modelCatalogCache: {
        fetchedAt,
        source: 'test',
        models: [
          { id: 'deepseek-flash', inputModalities: ['text', 'image'], supportedEffortLevels: ['low', 'high', 'max'], defaultEffortLevel: 'high' },
          { id: 'deepseek-v4-pro', inputModalities: ['text'], supportedEffortLevels: ['low'], defaultEffortLevel: 'low' },
        ],
      },
    },
  });
  const dropdownFor = (field) => view.records
    .flatMap((record) => record.controls)
    .find((control) => control.kind === 'dropdown' && control.field === field);
  const modelDropdown = dropdownFor('model');
  const effortDropdown = dropdownFor('effort');
  assert.ok(modelDropdown);
  assert.ok(effortDropdown);
  assert.deepEqual(effortDropdown.options.map(([value]) => value), ['none', 'low', 'high', 'max']);
  assert.equal(effortDropdown.value, 'max');

  await modelDropdown.onChange('deepseek-v4-pro');
  assert.equal(view.plugin.settings.model, 'deepseek-v4-pro');
  assert.equal(view.plugin.settings.effort, 'low',
    'a saved max choice unsupported by the newly selected model must normalize to its official default');
  assert.deepEqual(effortDropdown.options.map(([value]) => value), ['none', 'low']);
  assert.equal(effortDropdown.value, 'low');
  view.uninstall();
});

test('unknown selected model effort metadata preserves the saved value but labels it unverified', () => {
  const view = render({
    settings: {
      model: 'deepseek-v4-pro',
      effort: 'max',
      modelCatalogCache: {
        fetchedAt: new Date().toISOString(),
        source: 'test',
        models: [{ id: 'deepseek-v4-pro', supportedEffortLevels: null, defaultEffortLevel: null }],
      },
    },
  });
  const effortDropdown = view.records.flatMap((record) => record.controls)
    .find((control) => control.kind === 'dropdown' && control.field === 'effort');
  assert.deepEqual(effortDropdown.options.map(([value]) => value), ['none', 'max']);
  assert.match(effortDropdown.options[1][1], /未验证/);
  assert.equal(effortDropdown.value, 'max');
  view.uninstall();
});

test('语义选框是明确标价、默认关闭且可单独启停的实验设置', async () => {
  const view = render();
  const record = toggleFor(view.records, 'visualSemanticSelection');
  assert.ok(record, '语义选框必须有真实设置控件');
  assert.match(record.desc, /模型|调用/);
  assert.match(record.desc, /费用|计费/);
  assert.match(record.desc, /回退/);
  assert.match(record.desc, /Golden Set/);
  assert.notEqual(view.plugin.settings.visualSemanticSelection, true, '默认不应自动增加视觉模型请求');
  await toggleControl(record).onChange(true);
  assert.equal(view.plugin.settings.visualSemanticSelection, true);
  assert.ok(view.saved.length > 0, '语义选框开关必须写回设置');
  assert.ok(view.notices.some((notice) => /重载插件后生效/.test(String(notice))));
  view.uninstall();
});

test('本地裁图的说明承诺「配图失败不影响正文」', () => {
  const { records } = render();
  const record = toggleFor(records, 'visualAssets');
  // 这是用户敢不敢开的关键：裁图是启发式的，必然有失败率。
  // 说明里不提"失败时正文照写"，用户会以为开了可能丢笔记。
  assert.match(record.desc, /待补充图示|不会因为配图失败|正文照常/, '说明必须交代配图失败的后果');
});

test('联网搜图标明计费，本地裁图不标成计费', () => {
  const { records } = render();
  const local = toggleFor(records, 'visualAssets');
  const search = toggleFor(records, 'imageSearchText');
  assert.match(search.desc, /计费|付费|费用/, '付费能力必须在说明里写明，不能藏起来');
  assert.equal(/按次计费/.test(local.desc), false, '本地裁图不发额外请求，不能这样标注');
});

test('打开本地裁图会写进设置、落盘，并提示需要重载才生效', async () => {
  const { records, plugin, saved, notices } = render();
  const control = toggleControl(toggleFor(records, 'visualAssets'));
  await control.onChange(true);

  assert.equal(plugin.settings.visualAssets, true, '开关必须真的改到 settings');
  assert.ok(saved.length > 0, '必须落盘，否则重载后又变回关闭');
  assert.ok(
    notices.some((n) => /重载/.test(String(n))),
    '开启后必须说明"重载插件才生效"；否则用户会以为开了就开始出图',
  );
});

test('视觉状态行如实反映当前开关，不谎称已启用', () => {
  const off = render();
  const offText = off.container.findAll((el) => el.hasClass('setting-item-description')).map((el) => el.text).join('\n');
  assert.match(offText, /本地裁图：未开启/, '默认必须显示未开启');

  const on = render({ settings: { visualAssets: true } });
  const onText = on.container.findAll((el) => el.hasClass('setting-item-description')).map((el) => el.text).join('\n');
  assert.match(onText, /本地裁图：已开启/, '开启后必须显示已开启');
  assert.equal(/本地裁图：未开启/.test(onText), false, '不能同时显示两种状态');
});

test('联网搜图未开时状态行不得说成已开启', () => {
  const { container } = render({ settings: { visualAssets: true } });
  const text = container.findAll((el) => el.hasClass('setting-item-description')).map((el) => el.text).join('\n');
  assert.match(text, /外部搜图配置：未打开/, '只开了本地裁图时，外部搜图配置必须是关闭');
});

test('外部搜图状态只报告配置开关，不声称 Provider 已验证可用', () => {
  const off = render();
  const offText = off.container.findAll((el) => el.hasClass('setting-item-description')).map((el) => el.text).join('\n');
  assert.match(offText, /外部搜图配置：未打开/);

  const textSearch = render({ settings: { imageSearchText: true } });
  const imageSearch = render({ settings: { imageSearchByImage: true } });
  for (const view of [textSearch, imageSearch]) {
    const status = view.container.findAll((el) => el.hasClass('setting-item-description')).map((el) => el.text).join('\\n');
    assert.match(status, /外部搜图配置：已打开（真实 Provider 网络可用性未验证）/);
    assert.doesNotMatch(status, /联网搜图：已开启/);
  }
});

test('外部搜图与许可设置的开启/关闭都提示重载后才会重建运行时依赖', async () => {
  for (const field of ['imageSearchText', 'imageSearchByImage', 'imageSearchPersonalStudy']) {
    const view = render();
    const record = toggleFor(view.records, field);
    assert.ok(record, `缺少设置项 ${field}`);
    await toggleControl(record).onChange(true);
    assert.equal(view.plugin.settings[field], true);
    assert.ok(view.saved.length > 0, `${field} 必须保存`);
    assert.ok(view.notices.some((notice) => /重载插件后生效/.test(String(notice))), `${field} 必须提示重载`);
    await toggleControl(record).onChange(false);
    assert.equal(view.plugin.settings[field], false);
    assert.ok(view.notices.some((notice) => /重载插件后生效/.test(String(notice))), `${field} 关闭时也须提示旧运行时仍在`);
    view.uninstall();
  }
});

test('默认配置里视觉能力全部关闭（不偷偷开启后收费）', () => {
  // 直接读真实 DEFAULTS 模块，而不是在测试里复述一份可能漂移的值，
  // 也不是按源码切片去找它——切片在文件拆分后会静默失效（Issue #19）。
  const { DEFAULTS } = require('../ui/settings-schema');
  for (const field of ['visualAssets', 'visualSemanticSelection', 'imageSearchText', 'imageSearchByImage', 'imageSearchPersonalStudy']) {
    assert.equal(DEFAULTS[field], false, `${field} 默认必须是 false`);
  }
});


test('高级设置归入统一的「高级」主题，日常主题里不堆高级项', () => {
  const { container } = render();
  // 标签文字现在在子 span 里（加图标后按钮本身没有直接文本），
  // 递归汇总子节点文本——沙箱元素可能来自插件独立上下文里的另一份 FakeEl。
  const textOf = (el) => {
    if (!el) return '';
    const own = String(el.text || '');
    const kids = Array.isArray(el.children) ? el.children.map(textOf).join('') : '';
    return own + kids;
  };
  const nav = container.findAll((el) => el.hasClass('vm-settings-nav-link')).map((el) => textOf(el).trim());
  // #21：四个「（高级）」分区合并成一个「高级」主题，内部再用二级标题分组。
  // 这样导航栏不再出现四个都叫"高级"的入口，也不需要折叠才能看到内容。
  assert.ok(nav.includes('高级'), `导航缺少「高级」主题，实得：${JSON.stringify(nav)}`);
  assert.equal(nav.filter((label) => /高级/.test(label)).length, 1,
    '高级只能是一个主题入口，不能又拆成四个');
  // 高级主题内部的四个分组必须都在，否则合并就把内容弄丢了。
  const subtitles = container.findAll((el) => el.hasClass('vm-settings-subtitle')).map((el) => el.text);
  for (const group of ['模型', '上下文', '其他', '写作偏好']) {
    assert.ok(subtitles.includes(group), `高级主题里缺少分组：${group}（实得：${JSON.stringify(subtitles)}）`);
  }
});


test('设置主题导航具有完整 tab/tabpanel ARIA 关联和 roving tabindex', () => {
  const { container } = render();
  const tabs = container.findAll((el) => el.hasClass('vm-settings-nav-link'));
  const panels = container.findAll((el) => el.hasClass('vm-settings-panel'));
  assert.ok(tabs.length >= 5, '应覆盖概览、AI、学习笔记、视觉素材、播放与采集、高级');
  assert.equal(tabs.length, panels.length);
  for (const [index, tab] of tabs.entries()) {
    const panel = panels[index];
    assert.equal(tab.attrs.role, 'tab');
    assert.equal(tab.attrs['aria-controls'], panel.id);
    assert.equal(panel.attrs.role, 'tabpanel');
    assert.equal(panel.attrs['aria-labelledby'], tab.id);
    assert.equal(tab.attrs['aria-selected'], index === 0 ? 'true' : 'false');
    assert.equal(tab.tabIndex, index === 0 ? 0 : -1);
    assert.equal(panel.hidden, index !== 0);
  }
});

test('设置主题导航支持左右方向键、Home 和 End，且每次只显示一个面板', () => {
  const { container } = render();
  const tabs = container.findAll((el) => el.hasClass('vm-settings-nav-link'));
  const panels = container.findAll((el) => el.hasClass('vm-settings-panel'));
  let prevented = 0;

  tabs[0].onkeydown({ key: 'ArrowRight', preventDefault() { prevented += 1; } });
  assert.equal(prevented, 1);
  assert.equal(tabs[1].focused, true);
  assert.equal(tabs[1].attrs['aria-selected'], 'true');
  assert.equal(tabs[1].tabIndex, 0);
  assert.equal(panels[1].hidden, false);
  assert.equal(panels.filter((panel) => !panel.hidden).length, 1);

  tabs[1].onkeydown({ key: 'ArrowLeft', preventDefault() { prevented += 1; } });
  assert.equal(tabs[0].attrs['aria-selected'], 'true');
  assert.equal(panels[0].hidden, false);
  assert.equal(panels.filter((panel) => !panel.hidden).length, 1);

  tabs[0].onkeydown({ key: 'End', preventDefault() { prevented += 1; } });
  assert.equal(tabs[tabs.length - 1].focused, true);
  assert.equal(tabs[tabs.length - 1].attrs['aria-selected'], 'true');

  tabs[tabs.length - 1].onkeydown({ key: 'Home', preventDefault() { prevented += 1; } });
  assert.equal(tabs[0].attrs['aria-selected'], 'true');
  assert.equal(panels.filter((panel) => !panel.hidden).length, 1);
  assert.equal(prevented, 4);
});
