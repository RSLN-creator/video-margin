'use strict';

/**
 * Access Obsidian's encrypted SecretStorage (app.secretStorage).
 *
 * Obsidian manages SecretStorage so API keys do not need to be written to this
 * plugin's data.json. Older hosts without this API retain the legacy settings-field
 * fallback, with an explicit warning in the settings UI.
 *
 * Compatibility: Obsidian 1.11.4 and later use the public SecretStorage get/set API.
 * Earlier versions fall back to the plugin's data.json field and disclose the
 * plaintext-storage risk in settings.
 *
 * deleteSecret and isEncryptionAvailable are available in the target desktop runtime
 * and are used by Obsidian's built-in SecretStorage UI, although they are not yet
 * declared in the published obsidian.d.ts. Check these capabilities before use and
 * report failures without claiming success.
 *
 * @param {{ app?: object, settings?: { apiKey?: string } }} plugin Host used to access SecretStorage and the legacy fallback.
 */

const L = require('../logic');

/** SecretStorage entry name for this plugin. Keep it stable so existing users' keys remain discoverable. */
const SECRET_ID = 'video-margin-api-key';

class Secrets {
  constructor(plugin) {
    this.plugin = plugin;
    this.cached = '';
  }

  get store() {
    const ss = this.plugin.app?.secretStorage;
    return ss && typeof ss.getSecret === 'function' && typeof ss.setSecret === 'function' ? ss : null;
  }

  available() {
    return Boolean(this.store);
  }

  encrypted() {
    const ss = this.store;
    if (!ss || typeof ss.isEncryptionAvailable !== 'function') return false;
    try {
      return ss.isEncryptionAvailable() === true;
    } catch (_) {
      return false;
    }
  }

  /** Read and cache the stored key for synchronous callers such as request-header construction. */
  load() {
    let v = '';
    try {
      v = String(this.store?.getSecret(SECRET_ID) || '').trim();
    } catch (_) {
      v = '';
    }
    this.cached = v;
    return v;
  }

  /** Return the active key, preferring SecretStorage and falling back to the legacy plaintext field. */
  current() {
    const secret = this.cached || this.load();
    return L.resolveKey({ secret, legacy: this.plugin.settings?.apiKey }) || '';
  }

  /** Report the actual storage source; do not infer it from an empty in-memory cache. */
  storageKind() {
    const secret = this.load();
    if (secret) return 'secret-storage';
    if (String(this.plugin.settings?.apiKey || '').trim()) return 'settings';
    return this.store ? 'secret-storage' : 'settings';
  }

  /**
   * Store the key and read it back for verification.
   * Without verification, a failed write could appear successful until the next request.
   * @returns {{ok:boolean, storage?:'secret-storage'|'settings', error?:string}}
   */
  async set(value) {
    const v = String(value || '').trim();
    if (!v) return { ok: false, error: '空密钥' };
    const ss = this.store;

    // SecretStorage became public in Obsidian 1.11.4. Preserve compatibility with
    // older manifest-supported hosts by using the existing apiKey settings field.
    if (!ss) {
      this.plugin.settings.apiKey = v;
      this.cached = '';
      return { ok: true, storage: 'settings' };
    }

    try {
      ss.setSecret(SECRET_ID, v);
      const back = String(ss.getSecret(SECRET_ID) || '').trim();
      if (back !== v) return { ok: false, error: '写入后回读不一致' };
      this.cached = back;
      return { ok: true, storage: 'secret-storage' };
    } catch (error) {
      return { ok: false, error: `写入密钥库失败：${error?.message || error}` };
    }
  }

  /**
   * Clear the stored key. Always clear the in-memory cache, but report deletion
   * failures because a stale SecretStorage entry could otherwise remain active.
   * @returns {{ok: boolean, storage?:'secret-storage'|'settings', error?: string}}
   */
  async clear() {
    const ss = this.store;
    if (!ss) {
      this.cached = '';
      this.plugin.settings.apiKey = '';
      return { ok: true, storage: 'settings' };
    }

    if (typeof ss.deleteSecret !== 'function') {
      return { ok: false, error: '当前 Obsidian 密钥库没有提供 deleteSecret，未执行清除' };
    }

    try {
      ss.deleteSecret(SECRET_ID);
      const back = ss.getSecret(SECRET_ID);
      if (back !== null) {
        this.cached = String(back || '').trim();
        return { ok: false, error: 'deleteSecret 执行后仍能读取到密钥条目' };
      }
      this.cached = '';
      return { ok: true, storage: 'secret-storage' };
    } catch (error) {
      // Do not report success after a failed deletion. A later current() call will
      // re-read the still-existing value from SecretStorage.
      this.cached = '';
      return { ok: false, error: `删除密钥库条目失败：${error?.message || error}` };
    }
  }
}

module.exports = { Secrets };
