'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { FakeEl, loadSettingTab } = require('./helpers/settings-sandbox.cjs');

test('v2 settings renders five live tabs and its controls drive active course-flow settings', async () => {
  const loaded = loadSettingTab();
  try {
    const settings = {
      pipeline2RealVault: '0-Obsidian', pipeline2AllowRealVault: false,
      recordIntervalSec: 45, courseFlowSmartPacing: true, asrFallback: true,
      model: 'deepseek-flash', courseFlowSoftCap: 0, noteFolder: 'Video Notes',
      courseFlowShowDraft: true, courseFlowAutoFinalize: true,
    };
    const saved = [];
    let modelName = null;
    const plugin = {
      app: { vault: { getName: () => 'test-vault' } },
      settings,
      manifest: { version: 'test' },
      secrets: { current: () => '', storageKind: () => 'settings' },
      saveSettings: async () => { saved.push(JSON.parse(JSON.stringify(settings))); },
      courseFlow: { setModelName: (name) => { modelName = name; } },
      showBackups() {}, showDiagnostics() {},
    };
    const tab = new loaded.SettingTab(plugin);
    tab.containerEl = new FakeEl('div');
    tab.display();
    const visibleRecords = () => loaded.records.slice(-tab.containerEl.findAll((el) => el.tagName === 'DIV' && el.classes.has('setting-item')).length);
    const names = () => visibleRecords().map((item) => item.name);
    const byName = (name) => visibleRecords().find((item) => item.name === name);
    assert.deepEqual(names(), ['正式库名称', '允许在正式库自动写入', '记录间隔', '智能知识点整理', '无字幕时用语音转写（ASR）']);
    assert.equal(byName('无字幕时用语音转写（ASR）').controls[0].value, true);
    await byName('无字幕时用语音转写（ASR）').controls[0].onChange(false);
    assert.equal(settings.asrFallback, false);
    await byName('智能知识点整理').controls[0].onChange(false);
    assert.equal(settings.courseFlowSmartPacing, false);
    assert.ok(saved.length >= 2);

    const tabs = tab.containerEl.findAll((el) => el.attrs.role === 'tab');
    assert.equal(tabs.length, 5, tabs.map((item) => `${item.tagName}:${item.attrs.role}:${item.textContent}`).join('|'));
    const panelTexts = [];
    for (const [index, word] of ['模型连接', '保存与命名', '本版成稿为纯文字', '备份与恢复'].entries()) {
      tabs[index + 1].click();
      panelTexts.push(tab.containerEl.findAll((el) => el.attrs.role === 'tabpanel')[0].textContent);
      assert.match(panelTexts.at(-1), new RegExp(word));
    }
    assert.match(panelTexts[0], /本课费用上限/);
    assert.match(panelTexts[0], /ASR 无字幕转写与文本建图\/成稿共用本课上限/);
    assert.match(panelTexts[2], /不自动截图、不搜索外部图片/);
    assert.equal(modelName, null);
    await visibleRecords().find((item) => item.name === '当前模型')?.controls[0]?.onChange?.('deepseek-v4-pro');
  } finally {
    loaded.uninstall();
  }
});
