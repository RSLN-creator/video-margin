'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MediaAdapter } = require('../adapters/obsidian-media');
const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');

test('MediaAdapter diagnostics retain the latest 50 entries per category', () => {
  const media = new MediaAdapter({});
  for (let i = 0; i < 55; i += 1) {
    media.recordDiagnostic('fetchErrors', { message: `request-${i}` });
  }
  for (let i = 0; i < 52; i += 1) {
    media.recordDiagnostic('cueErrors', { message: `cue-${i}` });
  }

  const diagnostics = media.diagnostics();
  assert.equal(diagnostics.fetchErrors.length, 50);
  assert.equal(diagnostics.fetchErrors[0].message, 'request-5');
  assert.equal(diagnostics.fetchErrors.at(-1).message, 'request-54');
  assert.equal(diagnostics.cueErrors.length, 50);
  assert.equal(diagnostics.cueErrors[0].message, 'cue-2');
  assert.equal(diagnostics.cueErrors.at(-1).message, 'cue-51');
  assert.ok(diagnostics.fetchErrors.every((entry) => typeof entry.at === 'string'));

  diagnostics.fetchErrors.length = 0;
  assert.equal(media.diagnostics().fetchErrors.length, 50, 'snapshots must not expose the internal array');
});

test('debugDump exports MediaAdapter diagnostics to _vm-debug.json', async () => {
  const loaded = loadSettingTab();
  try {
    const files = new Map();
    const plugin = Object.create(loaded.PluginClass.prototype);
    Object.assign(plugin, {
      activeView: () => null,
      capture: { webContentsFor: () => null },
      media: {
        meta: () => ({ title: '', video: '', duration: 0 }),
        diagnostics: () => ({
          fetchErrors: [{ at: '2026-12-08T00:00:00.000Z', message: 'network unavailable' }],
          cueErrors: [],
          metaWarnings: [],
          viewScanWarnings: [],
          durationFallbacks: [],
        }),
      },
      app: {
        vault: {
          adapter: {
            write: async (path, text) => { files.set(path, text); },
          },
        },
      },
      settings: { noteHeading: '## 随堂笔记', prompt: '' },
    });

    await plugin.debugDump();

    assert.ok(files.has('_vm-debug.json'));
    const report = JSON.parse(files.get('_vm-debug.json'));
    assert.deepEqual(report.mediaDiagnostics.fetchErrors, [
      { at: '2026-12-08T00:00:00.000Z', message: 'network unavailable' },
    ]);
    assert.deepEqual(Object.keys(report.mediaDiagnostics), [
      'fetchErrors', 'cueErrors', 'metaWarnings', 'viewScanWarnings', 'durationFallbacks',
    ]);
  } finally {
    loaded.uninstall();
  }
});
