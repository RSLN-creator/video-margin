'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Secrets } = require('../adapters/obsidian-secrets');
const { loadSettingTab, render } = require('./helpers/settings-sandbox.cjs');

const SECRET_ID = 'video-margin-api-key';

function treeText(node) {
  return [node.text || '', ...(node.children || []).map(treeText)].join(' ');
}

function makeStore(initial = '', { encrypted = true } = {}) {
  const values = new Map(initial ? [[SECRET_ID, initial]] : []);
  const writes = [];
  const deletions = [];
  return {
    values,
    writes,
    deletions,
    getSecret(id) { return values.has(id) ? values.get(id) : null; },
    setSecret(id, value) {
      writes.push([id, value]);
      values.set(id, value);
    },
    deleteSecret(id) {
      deletions.push(id);
      values.delete(id);
    },
    isEncryptionAvailable() { return encrypted; },
    listSecrets() { return [...values.keys()]; },
  };
}

test('SecretStorage writes and reads using getSecret/setSecret', async () => {
  const store = makeStore();
  const plugin = { app: { secretStorage: store }, settings: { apiKey: '' } };
  const secrets = new Secrets(plugin);

  const result = await secrets.set('sk-live-value');

  assert.deepEqual(result, { ok: true, storage: 'secret-storage' });
  assert.equal(store.getSecret(SECRET_ID), 'sk-live-value');
  assert.equal(secrets.current(), 'sk-live-value');
  assert.equal(secrets.storageKind(), 'secret-storage');
  assert.deepEqual(store.writes, [[SECRET_ID, 'sk-live-value']]);
});

test('SecretStorage clear calls deleteSecret and verifies the entry is gone', async () => {
  const store = makeStore('sk-old-value');
  const plugin = { app: { secretStorage: store }, settings: { apiKey: '' } };
  const secrets = new Secrets(plugin);

  const result = await secrets.clear();

  assert.deepEqual(result, { ok: true, storage: 'secret-storage' });
  assert.deepEqual(store.deletions, [SECRET_ID]);
  assert.equal(store.getSecret(SECRET_ID), null);
  assert.equal(secrets.current(), '');
});

test('SecretStorage clear reports delete exceptions and leaves the credential readable', async () => {
  const store = makeStore('sk-still-there');
  store.deleteSecret = () => { throw new Error('keychain locked'); };
  const secrets = new Secrets({ app: { secretStorage: store }, settings: { apiKey: '' } });

  const result = await secrets.clear();

  assert.deepEqual(result, { ok: false, error: '删除密钥库条目失败：keychain locked' });
  assert.equal(secrets.current(), 'sk-still-there');
});

test('SecretStorage clear fails if deleteSecret returns without deleting the entry', async () => {
  const store = makeStore('sk-still-there');
  store.deleteSecret = () => {};
  const secrets = new Secrets({ app: { secretStorage: store }, settings: { apiKey: '' } });

  const result = await secrets.clear();

  assert.equal(result.ok, false);
  assert.match(result.error, /仍能读取到密钥条目/);
  assert.equal(secrets.current(), 'sk-still-there');
});

test('SecretStorage encryption status reflects the host capability', () => {
  const encryptedStore = makeStore('', { encrypted: true });
  const unencryptedStore = makeStore('', { encrypted: false });
  const encrypted = new Secrets({ app: { secretStorage: encryptedStore }, settings: {} });
  const unencrypted = new Secrets({ app: { secretStorage: unencryptedStore }, settings: {} });

  assert.equal(encrypted.encrypted(), true);
  assert.equal(unencrypted.encrypted(), false);

  unencryptedStore.isEncryptionAvailable = () => { throw new Error('native safeStorage unavailable'); };
  assert.equal(unencrypted.encrypted(), false);
});

test('SecretStorage status does not mislabel an empty key as plaintext data.json', () => {
  const store = makeStore('');
  const secrets = new Secrets({ app: { secretStorage: store }, settings: { apiKey: '' } });
  assert.equal(secrets.storageKind(), 'secret-storage');
});

test('hosts without SecretStorage preserve the legacy data.json credential path', async () => {
  const plugin = { app: {}, settings: { apiKey: '' } };
  const secrets = new Secrets(plugin);

  const saved = await secrets.set('sk-legacy-value');
  assert.deepEqual(saved, { ok: true, storage: 'settings' });
  assert.equal(plugin.settings.apiKey, 'sk-legacy-value');
  assert.equal(secrets.current(), 'sk-legacy-value');
  assert.equal(secrets.storageKind(), 'settings');

  const cleared = await secrets.clear();
  assert.deepEqual(cleared, { ok: true, storage: 'settings' });
  assert.equal(plugin.settings.apiKey, '');
  assert.equal(secrets.current(), '');
});

test('host saveKey/clearKey persist the legacy fallback', async () => {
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

test('clearKey preserves legacy credentials if SecretStorage deletion fails', async () => {
  const loaded = loadSettingTab();
  try {
    const snapshots = [];
    const store = makeStore('sk-in-secret');
    store.deleteSecret = () => { throw new Error('keychain locked'); };
    const plugin = Object.create(loaded.PluginClass.prototype);
    Object.assign(plugin, {
      app: { secretStorage: store },
      settings: { apiKey: 'sk-legacy-copy' },
      saveData: async (settings) => { snapshots.push({ ...settings }); },
    });
    plugin.secrets = new Secrets(plugin);

    const result = await plugin.clearKey();

    assert.equal(result.ok, false);
    assert.equal(plugin.settings.apiKey, 'sk-legacy-copy');
    assert.equal(snapshots.length, 0);
    assert.equal(plugin.secrets.current(), 'sk-in-secret');
  } finally {
    loaded.uninstall();
  }
});

test('migrateKey does not erase plaintext credentials when SecretStorage is unavailable', async () => {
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
    assert.equal(snapshots.length, 0);
    assert.equal(plugin.secrets.current(), 'sk-still-usable');
  } finally {
    loaded.uninstall();
  }
});

test('settings clear button shows failure without claiming the key was cleared', async () => {
  const rendered = render({
    plugin: {
      model: { key: () => 'sk-existing-value' },
      secrets: { available: () => true, encrypted: () => true, storageKind: () => 'secret-storage' },
      clearKey: async () => ({ ok: false, error: 'keychain unavailable' }),
    },
  });
  try {
    const clear = rendered.container.findAll((el) => el.tagName === 'BUTTON' && el.text === '清除')[0];
    assert.ok(clear);
    await clear.onclick({ preventDefault() {} });

    assert.ok(rendered.notices.some((notice) => notice.includes('清除失败：keychain unavailable')));
    assert.equal(rendered.notices.some((notice) => notice === '密钥已清除'), false);
  } finally {
    rendered.uninstall();
  }
});

test('settings distinguishes encrypted SecretStorage from unavailable system encryption', async () => {
  const encrypted = render({
    plugin: {
      model: { key: () => 'sk-existing-value' },
      secrets: { available: () => true, encrypted: () => true, storageKind: () => 'secret-storage' },
    },
  });
  const unencrypted = render({
    plugin: {
      model: { key: () => 'sk-existing-value' },
      secrets: { available: () => true, encrypted: () => false, storageKind: () => 'secret-storage' },
    },
  });
  try {
    const encryptedText = treeText(encrypted.container);
    const unencryptedText = treeText(unencrypted.container);
    assert.match(encryptedText, /SecretStorage（系统加密可用）/);
    assert.doesNotMatch(encryptedText, /明文保存于 data\.json/);
    assert.match(unencryptedText, /SecretStorage（系统加密不可用\/未确认）/);
    assert.match(unencryptedText, /未确认提供静态加密/);
    assert.doesNotMatch(unencryptedText, /密钥以明文保存在 data\.json/);
  } finally {
    encrypted.uninstall();
    unencrypted.uninstall();
  }
});

test('settings clear button shows success only after confirmed deletion', async () => {
  const rendered = render({
    plugin: {
      model: { key: () => 'sk-existing-value' },
      secrets: { available: () => true, encrypted: () => true, storageKind: () => 'secret-storage' },
      clearKey: async () => ({ ok: true, storage: 'secret-storage' }),
    },
  });
  try {
    const clear = rendered.container.findAll((el) => el.tagName === 'BUTTON' && el.text === '清除')[0];
    await clear.onclick({ preventDefault() {} });
    assert.ok(rendered.notices.some((notice) => notice === '密钥已清除'));
  } finally {
    rendered.uninstall();
  }
});

test('SecretStorage without runtime deleteSecret reports an explicit unsupported operation', async () => {
  const store = {
    getSecret: () => 'sk-existing-value',
    setSecret: () => {},
    isEncryptionAvailable: () => true,
  };
  const secrets = new Secrets({ app: { secretStorage: store }, settings: {} });
  const result = await secrets.clear();
  assert.equal(result.ok, false);
  assert.match(result.error, /没有提供 deleteSecret/);
});
