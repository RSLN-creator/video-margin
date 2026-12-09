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
  for (const field of ['visualAssets', 'imageSearchText', 'imageSearchByImage', 'imageSearchPersonalStudy']) {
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

test('每个视觉开关的运行状态紧跟对应说明，不再出现独立悬空状态行', () => {
  const off = render();
  const find = (view, field) => view.records.find((record) =>
    record.controls.some((control) => control.kind === 'toggle' && control.field === field));
  assert.match(find(off, 'visualAssets').desc, /当前状态：未开启/);
  assert.match(find(off, 'imageSearchText').desc, /当前状态：未开启/);
  assert.equal(off.container.findAll((el) => el.hasClass('setting-item-description'))
    .some((el) => /本地裁图：|外部搜图配置：/.test(el.text)), false,
  '状态应并入对应开关说明，而不是额外占一整行');

  const on = render({ settings: { visualAssets: true, imageSearchText: true } });
  assert.match(find(on, 'visualAssets').desc, /当前状态：已开启/);
  assert.match(find(on, 'imageSearchText').desc, /当前状态：已开启/);
});

test('只开启本地截图时，不会把联网检索状态误报为已开启', () => {
  const { records } = render({ settings: { visualAssets: true } });
  const getDesc = (field) => records.find((record) => record.controls.some((control) =>
    control.kind === 'toggle' && control.field === field))?.desc;
  assert.match(getDesc('imageSearchText'), /当前状态：未开启/);
  assert.match(getDesc('imageSearchByImage'), /当前状态：未开启/);
});

test('联网检索开关只报告配置状态，不冒称 Provider 已通过网络验证', () => {
  const getDesc = (view, field) => view.records.find((record) => record.controls.some((control) =>
    control.kind === 'toggle' && control.field === field))?.desc;
  const textSearch = render({ settings: { imageSearchText: true } });
  const imageSearch = render({ settings: { imageSearchByImage: true } });
  assert.match(getDesc(textSearch, 'imageSearchText'), /当前状态：已开启/);
  assert.match(getDesc(imageSearch, 'imageSearchByImage'), /当前状态：已开启/);
  assert.match(getDesc(textSearch, 'imageSearchText'), /许可|来源/);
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

test('本地裁图默认开启，外部搜图仍默认关闭（本地不产生外部费用）', () => {
  // 直接读真实 DEFAULTS 模块，而不是在测试里复述一份可能漂移的值，
  // 也不是按源码切片去找它——切片在文件拆分后会静默失效（Issue #19）。
  const { DEFAULTS } = require('../ui/settings-schema');
  assert.equal(DEFAULTS.visualAssets, true, '本地裁图默认开启，用户才会看到板书/例题图');
  for (const field of ['imageSearchText', 'imageSearchByImage', 'imageSearchPersonalStudy']) {
    assert.equal(DEFAULTS[field], false, `${field} 默认必须是 false（外部费用/许可风险）`);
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


test('高级主题的分组默认折叠，用户展开后才看得到控件', () => {
  const { container } = render();
  const panel = container.findAll((el) => el.id === 'vm-settings-panel-advanced')[0];
  assert.ok(panel, '找不到「高级」面板');

  // 四个分组各自是 <details>，且都不带 open——这是 Issue #88 点名的原始要求：
  // 高级设置默认折叠。PR #69 之后只剩"高级只能有一个入口"的断言，折叠本身没人守。
  const groups = panel.findAll((el) => el.hasClass('vm-settings-group-collapsible'));
  const labels = groups.map((el) => el.children.find((child) => child.tagName === 'SUMMARY')?.text);
  assert.deepEqual(labels, ['模型', '上下文', '其他', '写作偏好'],
    `高级分组应各自可折叠，实得：${JSON.stringify(labels)}`);
  for (const details of groups) {
    assert.equal(details.open, false, `${details.children[0]?.text} 分组默认必须是折叠的`);
  }

  // 折叠不能靠 CSS 藏起来而 DOM 仍然可聚焦：常显主题里不该出现 vm-settings-group-collapsible。
  const everyday = container.findAll((el) => el.hasClass('vm-settings-panel'))
    .filter((el) => el.id !== 'vm-settings-panel-advanced');
  for (const other of everyday) {
    assert.equal(other.findAll((el) => el.hasClass('vm-settings-group-collapsible')).length, 0,
      `${other.id} 不是高级主题，分组不该折叠`);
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


test('设置页头部采用居中短简介，不向用户暴露截图实现细节', () => {
  const { container } = render();
  const heading = container.findAll((el) => el.hasClass('vm-settings-lead'))[0];
  assert.ok(heading);
  assert.match(heading.text, /课程笔记|复习卡/);
  assert.doesNotMatch(heading.text, /capturePage|webview|API/);
  const text = container.findAll((el) => el.hasClass('setting-item-description')).map((el) => el.text).join('\\n');
  assert.doesNotMatch(text, /capturePage/);
});

test('提示词编辑器全宽，并把生效信息放在同一编辑单元', () => {
  const view = render({ settings: { prompt: '用分层标题组织课程笔记。' } });
  const row = view.container.findAll((el) => el.hasClass('vm-setting-prompt'))[0];
  assert.ok(row, '提示词 setting 必须是全宽结构');
  const record = view.records.find((item) => item.name === '提示词');
  const textarea = record?.controls.find((control) => control.kind === 'textarea')?.inputEl;
  assert.ok(textarea, '真实设置项必须装配 textarea 控件');
  assert.equal(textarea.rows, 8);
  assert.equal(textarea.style.minHeight, '220px');
  assert.equal(textarea.style.resize, 'vertical');
  const preview = row.findAll((el) => el.hasClass('vm-preference-preview'))[0];
  assert.ok(preview, '生效预览属于同一个提示词编辑单元');
  const labels = preview.findAll((el) => el.hasClass('vm-preference-meta-label')).map((el) => el.text);
  assert.deepEqual(labels, ['当前状态', '输出语言', '提示词版本', '偏好哈希']);
  const disclosure = preview.findAll((el) => el.hasClass('vm-preference-details'))[0];
  assert.ok(disclosure, '完整提示词默认折叠，需要时再查看');
});

test('视觉开关名称遵循一致动词句式，不把计费括号放进标题', () => {
  const { records } = render();
  const fields = ['visualAssets', 'imageSearchText', 'imageSearchByImage', 'imageSearchPersonalStudy'];
  const names = fields.map((field) => records.find((record) =>
    record.controls.some((control) => control.kind === 'toggle' && control.field === field))?.name);
  assert.deepEqual(names, ['保存课堂截图', '联网补充参考图', '使用画面检索', '允许使用待核实图片']);
  assert.equal(names.some((name) => /：|\(|（/.test(name)), false);
  assert.ok(records.find((record) => record.name === '联网补充参考图')?.desc.includes('付费'));
});

test('设置页布局契约：导航不吸顶、控件列固定、细分线使用有效主题变量', () => {
  const styles = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8').replace(/\r\n/g, '\n');
  const responsiveAt = styles.lastIndexOf('@container vm-settings (max-width: 520px)');
  const mainRule = (selector) => {
    const index = styles.lastIndexOf(selector, responsiveAt);
    assert.ok(index >= 0, `missing CSS rule: ${selector}`);
    return styles.slice(index, styles.indexOf('}', index) + 1);
  };
  const nav = mainRule('.vm-settings-nav {');
  assert.match(nav, /position: static/);
  assert.match(nav, /grid-template-columns: repeat\(6/);
  assert.match(mainRule('.vm-settings-panel .setting-item {'), /minmax\(180px, 220px\)/);
  assert.match(mainRule('.vm-settings-panel .setting-item.vm-setting-fullwidth {'), /grid-template-columns: minmax\(0, 1fr\)/);
  assert.equal(styles.includes('--background-modifier-border-faint'), false);
  assert.match(mainRule('button.vm-settings-nav-link {'), /border: 0/);
  assert.match(mainRule('button.vm-settings-nav-link {'), /box-shadow: inset/);
});
