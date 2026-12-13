'use strict';

/**
 * The **user-facing entry point** for visual notes (Issue #17).
 *
 * The actual defect was not missing visual functionality: `application/visual-asset-coordinator.js`
 * `adapters/frame-layout.js`、`adapters/frame-cropper.js`、`note/visual-embedder.js`
 * already existed, and `adapters/obsidian-pipeline.js` assembled the path according to `settings.visualAssets`.
 *
 * The defect was that **no setting could enable it**. The `visualAssets`, `imageSearchText`,
 * `imageSearchByImage`, and `imageSearchPersonalStudy` fields existed only in `DEFAULTS`,
 * forcing users to edit `data.json` manually to use a feature they had paid for.
 *
 * Test method: run `VMSettingTab.display()` in a VM and assert the rendered settings and controls,
 * instead of grepping source strings. The project has already encountered the case where a string exists but the control was never attached.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { render, ROOT } = require('./helpers/settings-sandbox.cjs');

/** Find toggles by their **bound settings fields**, not by display labels; labels can change, bindings must not. */
function toggleFor(records, field) {
  return records.find((record) => record.controls.some((c) => c.kind === 'toggle' && c.field === field));
}

function toggleControl(record) {
  return record.controls.find((c) => c.kind === 'toggle' && c.field);
}

test('MVP 视觉字段都有真实开关，实验能力不占据默认设置页', () => {
  const { records } = render();
  for (const field of ['visualAssets', 'imageSearchText', 'imageSearchPersonalStudy']) {
    const record = toggleFor(records, field);
    assert.ok(record, `缺少 ${field} 的设置项：用户无法在界面开启它`);
    const control = toggleControl(record);
    assert.equal(typeof control.onChange, 'function', `${field} 的开关必须绑定 onChange，否则点了不保存`);
    assert.ok(record.name.length > 0, `${field} 必须可读名称`);
    assert.ok(record.desc.length > 20, `${field} 必须有能说清后果的说明，不能只有一行标题`);
  }
  for (const field of ['visualSemanticSelection', 'imageSearchByImage']) {
    assert.equal(toggleFor(records, field), undefined, `${field} 属于非 MVP 实验能力，不应出现在默认设置页`);
  }
});

test('视觉区块有独立标题，用户能找到它', () => {
  const { container } = render();
  // Issue #21 consolidated scattered sections into six topics and renamed the visual-notes section to visual assets without changing its content.
  // The assertion is that users can find visual settings, so either the topic name or a subsection heading is acceptable.
  // Do not freeze a particular display phrase into the contract.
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

test('语义选框和以图搜图保留旧配置兼容，但不进入 MVP 设置页', () => {
  const view = render({
    settings: { visualSemanticSelection: true, imageSearchByImage: true },
  });
  assert.equal(toggleFor(view.records, 'visualSemanticSelection'), undefined);
  assert.equal(toggleFor(view.records, 'imageSearchByImage'), undefined);
  assert.equal(view.plugin.settings.visualSemanticSelection, true, '隐藏控件不得篡改旧配置');
  assert.equal(view.plugin.settings.imageSearchByImage, true, '隐藏控件不得篡改旧配置');
  view.uninstall();
});

test('本地裁图的说明承诺「配图失败不影响正文」', () => {
  const { records } = render();
  const record = toggleFor(records, 'visualAssets');
  // This is critical to user trust: cropping is heuristic and will inevitably fail sometimes.
  // Without explaining that the note body is preserved on failure, users may fear that enabling the feature could lose their notes.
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
  const status = textSearch.container.findAll((el) => el.hasClass('setting-item-description')).map((el) => el.text).join('\n');
  assert.match(status, /外部搜图配置：已打开（真实 Provider 网络可用性未验证）/);
  assert.doesNotMatch(status, /联网搜图：已开启/);
});

test('外部搜图与许可设置的开启/关闭都提示重载后才会重建运行时依赖', async () => {
  for (const field of ['imageSearchText', 'imageSearchPersonalStudy']) {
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
  // Read the real `DEFAULTS` module instead of duplicating values in the test where they could drift,
  // and do not locate it through fixed source slices, which silently break after file extraction (Issue #19).
  const { DEFAULTS } = require('../ui/settings-schema');
  for (const field of ['visualAssets', 'visualSemanticSelection', 'imageSearchText', 'imageSearchByImage', 'imageSearchPersonalStudy']) {
    assert.equal(DEFAULTS[field], false, `${field} 默认必须是 false`);
  }
});


test('五个 MVP 主题各自承载明确分组，模型与预算不再藏进高级页', () => {
  const { container } = render();
  const textOf = (el) => {
    if (!el) return '';
    const own = String(el.text || '');
    const kids = Array.isArray(el.children) ? el.children.map(textOf).join('') : '';
    return own + kids;
  };
  const nav = container.findAll((el) => el.hasClass('vm-settings-nav-link')).map((el) => textOf(el).trim());
  assert.deepEqual(nav, ['通用', 'AI 与预算', '笔记', '视觉', '高级']);
  const panels = container.findAll((el) => el.hasClass('vm-settings-panel'));
  const groups = (index) => panels[index].findAll((el) => el.hasClass('vm-settings-subtitle')).map((el) => el.text);
  assert.deepEqual(groups(0), ['链路状态', '库授权', '采集行为', '字幕来源']);
  assert.deepEqual(groups(1), ['访问密钥', '诊断与费用', '模型与预算', '输入输出预算']);
  assert.deepEqual(groups(2), ['笔记与命名', '上下文与篇幅', '语言与写作偏好']);
  assert.deepEqual(groups(3), ['截图与配图', '课后附件']);
  assert.deepEqual(groups(4), ['整理与恢复']);
});

test('课后附件设置默认为清理并保存保留模式选择', async () => {
  const view = render();
  const dropdown = view.records
    .flatMap((record) => record.controls)
    .find((control) => control.kind === 'dropdown' && control.field === 'courseAssetRetention');
  assert.ok(dropdown, '课后附件处理必须有真实设置控件');
  assert.equal(dropdown.value, 'cleanup');
  assert.deepEqual(dropdown.options.map(([value]) => value), ['cleanup', 'retain-index']);
  await dropdown.onChange('retain-index');
  assert.equal(view.plugin.settings.courseAssetRetention, 'retain-index');
});


test('设置主题导航具有完整 tab/tabpanel ARIA 关联和 roving tabindex', () => {
  const { container } = render();
  const tabs = container.findAll((el) => el.hasClass('vm-settings-nav-link'));
  const panels = container.findAll((el) => el.hasClass('vm-settings-panel'));
  assert.equal(tabs.length, 5, '应覆盖通用、AI 与预算、笔记、视觉、高级');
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
