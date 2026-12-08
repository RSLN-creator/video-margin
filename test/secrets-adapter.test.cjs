'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Secrets } = require('../adapters/obsidian-secrets');
const { loadSettingTab, render } = require('./helpers/settings-sandbox.cjs');

const SECRET_ID = 'video-margin-api-key';

function makeStore(initial = '') {
  const values = new Map(initial ? [[SECRET_ID, initial]] : []);
  const writes = [];
  return {
    values,
    writes,
    getSecret(id) { return values.has(id) ? values.get(id) : null; },
    setSecret(id, value) {
      writes.push([id, value]);
      values.set(id, value);
    },
    listSecrets() { return [...values.keys()]; },
  };
}

test('SecretStorage writes and reads through the public get/set contract', async () => {
  const store = makeStore();
  const plugin = { app: { secretStorage: store }, settings: { apiKey: '' } };
  const secrets = new Secrets(plugin);

  const result = await secrets.set('sk-live-value');

  assert.deepEqual(result, { ok: true, storage: 'secret-storage' });
  assert.equal(store.getSecret(SECRET_ID), 'sk-live-value');
  assert.equal(secrets.current(), 'sk-live-value');
  assert.deepEqual(store.writes, [[SECRET_ID, 'sk-live-value']]);
});

test('SecretStorage clear blanks and verifies the plugin-owned value without deleteSecret', async () => {
  const store = makeStore('sk-old-value');
  const plugin = { app: { secretStorage: store }, settings: { apiKey: '' } };
  const secrets = new Secrets(plugin);

  const result = await secrets.clear();

  assert.deepEqual(result, { ok: true, storage: 'secret-storage' });
  assert.equal(store.getSecret(SECRET_ID), '');
  assert.equal(secrets.current(), '');
  assert.deepEqual(store.writes, [[SECRET_ID, '']]);
});

test('SecretStorage clear reports write failures and does not hide the retained credential', async () => {
  const store = makeStore('sk-still-there');
  const originalSet = store.setSecret;
  store.setSecret = (id, value) => {
    if (value === '') throw new Error('read-only keychain');
    originalSet(id, value);
  };
  const secrets = new Secrets({ app: { secretStorage: store }, settings: { apiKey: '' } });

  const result = await secrets.clear();

  assert.equal(result.ok, false);
  assert.match(result.error, /read-only keychain/);
  assert.equal(secrets.current(), 'sk-still-there');
});

test('hosts without SecretStorage keep the legacy data.json credential path', async () => {
  const plugin = { app: {}, settings: { apiKey: '' } };
  const secrets = new Secrets(plugin);

  const saved = await secrets.set('sk-legacy-value');
  assert.deepEqual(saved, { ok: true, storage: 'settings' });
  assert.equal(plugin.settings.apiKey, 'sk-legacy-value');
  assert.equal(secrets.current(), 'sk-legacy-value');

  const cleared = await secrets.clear();
  assert.deepEqual(cleared, { ok: true, storage: 'settings' });
  assert.equal(plugin.settings.apiKey, '');
  assert.equal(secrets.current(), '');
});

test('host saveKey/clearKey persist the legacy fallback instead of erasing it', async () => {
  const loaded = loadSettingTab();
  try {
    const snapshots = [];
    const plugin = Object.create(loaded.PluginClass.prototype);
    Object.assign(plugin, {
      app: {},
      settings: { apiKey: '' },
      saveData: async (settings) => { snapshots.push({ ...settings }); },
    });
    plugin.secrets = new Secrets(plugin);

    const stored = await plugin.saveKey('sk-compat-value');
    assert.deepEqual(stored, { ok: true, storage: 'settings' });
    assert.equal(plugin.settings.apiKey, 'sk-compat-value');
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].apiKey, 'sk-compat-value');

    const cleared = await plugin.clearKey();
    assert.deepEqual(cleared, { ok: true, storage: 'settings' });
    assert.equal(plugin.settings.apiKey, '');
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[1].apiKey, '');
  } finally {
    loaded.uninstall();
  }
});

test('migrateKey does not erase plaintext credentials on hosts without SecretStorage', async () => {
  const loaded = loadSettingTab();
  try {
    const snapshots = [];
    const plugin = Object.create(loaded.PluginClass.prototype);
    Object.assign(plugin, {
      app: {},
      settings: { apiKey: 'sk-still-usable' },
      saveData: async (settings) => { snapshots.push({ ...settings }); },
    });
    plugin.secrets = new Secrets(plugin);

    await plugin.migrateKey();

    assert.equal(plugin.settings.apiKey, 'sk-still-usable');
    assert.equal(snapshots.length, 0, 'no migration was performed, so do not erase or rewrite the legacy key');
    assert.equal(plugin.secrets.current(), 'sk-still-usable');
  } finally {
    loaded.uninstall();
  }
});

test('settings clear button shows failure without claiming the key was cleared', async () => {
  const rendered = render({
    plugin: {
      model: { key: () => 'sk-existing-value' },
      secrets: { available: () => true, storageKind: () => 'secret-storage' },
      clearKey: async () => ({ ok: false, error: 'keychain unavailable' }),
    },
  });
  try {
    const clear = rendered.container.findAll((el) => el.tagName === 'BUTTON' && el.text === '清除')[0];
    assert.ok(clear, 'clear action should be rendered');
    await clear.onclick({ preventDefault() {} });

    assert.ok(rendered.notices.some((notice) => notice.includes('清除失败：keychain unavailable')));
    assert.equal(rendered.notices.some((notice) => notice === '密钥已清除'), false);
  } finally {
    rendered.uninstall();
  }
});

test('settings clear button describes a blank SecretStorage entry accurately', async () => {
  const rendered = render({
    plugin: {
      model: { key: () => 'sk-existing-value' },
      secrets: { available: () => true, storageKind: () => 'secret-storage' },
      clearKey: async () => ({ ok: true, storage: 'secret-storage' }),
    },
  });
  try {
    const clear = rendered.container.findAll((el) => el.tagName === 'BUTTON' && el.text === '清除')[0];
    await clear.onclick({ preventDefault() {} });

    assert.ok(rendered.notices.some((notice) => notice.includes('SecretStorage 中保留空白条目')));
    assert.equal(rendered.notices.some((notice) => notice === '密钥已清除'), false);
  } finally {
    rendered.uninstall();
  }
});
