'use strict';

/*
 * Obsidian 官方密钥库（app.secretStorage，落盘加密）访问层。
 *
 * SecretStorage 由 Obsidian 管理，避免把密钥直接写入本插件的 data.json。
 * 旧版宿主没有该 API 时保留 data.json 兼容路径，并在设置页明确警告。
 *
 * 兼容策略：Obsidian 1.11.4+ 使用公开的 SecretStorage get/set API；
 * 更早版本没有该 API，回退到插件设置 data.json，并在设置页明确提示明文风险。
 *
 * deleteSecret / isEncryptionAvailable 在目标桌面运行时存在，并被内置密钥库 UI 使用；
 * 官方 obsidian.d.ts 暂未声明它们，因此使用时做能力检查，并对失败如实返回。
 *
 * @param {{ app?: object, settings?: { apiKey?: string } }} plugin 宿主，只为读密钥库与明文回落
 */

const L = require('../logic');

/** 密钥库里本插件的条目名。改名等于让所有用户的密钥"消失"，因此只有这一处定义。 */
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

  /** 读密钥库；结果缓存，供同步调用（fetch 头需要同步值） */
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

  /** 当前生效的密钥：密钥库 → 明文回落 */
  current() {
    const secret = this.cached || this.load();
    return L.resolveKey({ secret, legacy: this.plugin.settings?.apiKey }) || '';
  }

  /** 当前值的实际来源；不以空缓存推断存储类型。 */
  storageKind() {
    const secret = this.load();
    if (secret) return 'secret-storage';
    if (String(this.plugin.settings?.apiKey || '').trim()) return 'settings';
    return this.store ? 'secret-storage' : 'settings';
  }

  /**
   * 写入并回读校验。
   * 不校验的话，写失败会静默变成「填了却用不了」，等于把问题推迟到运行期。
   * @returns {{ok:boolean, storage?:'secret-storage'|'settings', error?:string}}
   */
  async set(value) {
    const v = String(value || '').trim();
    if (!v) return { ok: false, error: '空密钥' };
    const ss = this.store;

    // Obsidian 1.11.4 才公开 SecretStorage。保留 manifest 支持的旧版本：
    // 它们继续使用原有 apiKey 设置字段，由宿主负责 saveData。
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
   * 清除密钥。内存缓存无论如何都要清空，但删除失败必须留痕：
   * 密钥库里残留的旧密钥会在用户以为"已清除"后继续被读到。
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
      // 删除失败时不伪造成功；后续 current() 会从密钥库重新读取仍存在的值。
      this.cached = '';
      return { ok: false, error: `删除密钥库条目失败：${error?.message || error}` };
    }
  }
}

module.exports = { Secrets };
