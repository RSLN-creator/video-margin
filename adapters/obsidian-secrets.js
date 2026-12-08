'use strict';

/*
 * Obsidian 官方密钥库（app.secretStorage，落盘加密）访问层。
 *
 * 为什么不用 data.json：它是明文，任何插件、同步工具、备份都能读到。
 * secretStorage.isEncryptionAvailable() 为 true 时由系统级加密保护。
 *
 * 降级策略（必须让人看见，不能假装加密）：本机不提供加密 → 回落 data.json 明文，
 * 并由 encrypted() 标记，设置页据此显示明确警告。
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
    return ss && typeof ss.getSecret === 'function' ? ss : null;
  }

  available() {
    return Boolean(this.store);
  }

  encrypted() {
    try {
      return Boolean(this.store && this.store.isEncryptionAvailable && this.store.isEncryptionAvailable());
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

  /**
   * 写入并回读校验。
   * 不校验的话，写失败会静默变成「填了却用不了」，等于把问题推迟到运行期。
   * @returns {{ok:boolean, error?:string}}
   */
  async set(value) {
    const v = String(value || '').trim();
    if (!v) return { ok: false, error: '空密钥' };
    const ss = this.store;
    if (!ss) return { ok: false, error: '本版本 Obsidian 未提供密钥库' };
    try {
      ss.setSecret(SECRET_ID, v);
    } catch (e) {
      return { ok: false, error: `写入密钥库失败：${e.message || e}` };
    }
    const back = this.load();
    if (back !== v) return { ok: false, error: '写入后回读不一致' };
    return { ok: true };
  }

  /**
   * 清除密钥。内存缓存无论如何都要清空，但删除失败必须留痕：
   * 密钥库里残留的旧密钥会在用户以为"已清除"后继续被读到。
   * @returns {{ok: boolean, error?: string}}
   */
  async clear() {
    this.cached = '';
    try {
      this.store?.deleteSecret(SECRET_ID);
    } catch (error) {
      return { ok: false, error: `删除密钥库条目失败：${error?.message || error}` };
    }
    return { ok: true };
  }
}

module.exports = { Secrets };
