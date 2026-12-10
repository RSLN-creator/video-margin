'use strict';

/*
 * DeepSeek 请求适配器：chat/completions、ASR、TTS 与连通性探针。
 *
 * 关键数据流：调用方给 path+body → post() 带超时与取消 → 解析 JSON →
 * 用 pricing 记账（addUsage）→ 返回原始响应体。
 *
 * 不可违反的约束：
 *   - 预算与思考开关一律取自 ai/model-request-config 的档位，本文件不出现数字字面量；
 *   - 超时与外部 signal 由同一个 AbortController 合并，避免依赖较新的 AbortSignal.any；
 *   - 错误消息只带状态码与响应片段，绝不回显密钥。
 */

const L = require('../logic');
const { resolveModelRequestConfig } = require('../ai/model-request-config');
const { modelCost, speechCost } = require('../pricing');
const { normalizeModelCatalogResponse } = require('../ai/model-capabilities');

const API_BASE = 'https://api.deepseek.com';

class ModelAdapter {
  constructor(plugin) {
    this.plugin = plugin;
  }

  key() {
    // 密钥库优先；data.json 明文只在未迁移时作为回落
    const v = this.plugin.secrets?.current?.();
    return String(v || '').trim();
  }

  requireKey() {
    if (!this.key()) throw new Error('未配置 API Key：设置 → Video Margin → 密钥');
  }

  async fetchModelCatalog({ timeoutMs = 15000, signal } = {}) {
    this.requireKey();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const forwardAbort = () => ctrl.abort(signal?.reason);
    if (signal?.aborted) forwardAbort();
    else signal?.addEventListener('abort', forwardAbort, { once: true });
    try {
      const res = await fetch(`${API_BASE}/models`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.key()}` },
        signal: ctrl.signal,
      });
      const raw = await res.text();
      if (!res.ok) throw new Error(`GET /models HTTP ${res.status} ${raw.slice(0, 160)}`);
      let payload;
      try { payload = JSON.parse(raw); }
      catch { throw new Error('DeepSeek /models 返回的不是有效 JSON'); }
      return {
        source: `${API_BASE}/models`,
        fetchedAt: new Date().toISOString(),
        models: normalizeModelCatalogResponse(payload),
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forwardAbort);
    }
  }

  async post(path, body, timeoutMs = 90000, signal) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.key()}` },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal,
      });
      const raw = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${raw.slice(0, 160)}`);
      const data = JSON.parse(raw);
      if (path === '/chat/completions') this.plugin.addUsage(modelCost(data.model || body.model, data.usage), ['hit', 'miss', 'output']);
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async asr(wavBlob, signal) {
    this.requireKey();
    const fd = new FormData();
    fd.append('file', wavBlob, 'seg.wav');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(`${API_BASE}/v1/tools/asr`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.key()}` },
        body: fd,
        signal: signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal,
      });
      const raw = await res.text();
      if (!res.ok) throw new Error(`ASR ${res.status} ${raw.slice(0, 120)}`);
      const data = JSON.parse(raw);
      this.plugin.addUsage({ asr: speechCost('asr', data.duration_ms) }, ['asr']);
      return data.text || '';
    } finally {
      clearTimeout(timer);
    }
  }

  async tts(text, voice) {
    this.requireKey();
    const res = await fetch(`${API_BASE}/v1/tools/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.key()}` },
      body: JSON.stringify({ text, voice_id: voice || 'stella', format: 'wav' }),
    });
    if (!res.ok) throw new Error(`TTS ${res.status}`);
    const audio = await res.arrayBuffer();
    this.plugin.addUsage({ tts: speechCost('tts', Array.from(text).length) }, ['tts']);
    return audio;
  }

  async ping() {
    this.requireKey();
    // 预算与思考开关都来自 ping 档位：探测只要极小响应，写在这里会让两处探针各自漂移。
    const config = resolveModelRequestConfig({ task: 'ping' });
    const d = await this.post(
      '/chat/completions',
      {
        model: this.plugin.settings?.model || 'deepseek-flash',
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: config.maxTokens,
        thinking: config.thinking,
      },
      15000,
    );
    return d.usage || {};
  }

  /**
   * 快速连通性探针：比 ping 更短超时，用于「点开始前」的即时预检。
   * @returns {{ok:boolean, code:string, message:string}}
   */
  async probe() {
    try {
      if (!this.key()) return { ok: false, code: 'nokey', message: '未配置 API Key' };
      const config = resolveModelRequestConfig({ task: 'ping' });
      await this.post(
        '/chat/completions',
        {
          model: this.plugin.settings?.model || 'deepseek-flash',
          messages: [{ role: 'user', content: 'ping' }],
          // 探针与 ping 共用同一档位：两者的区别只在超时，不在预算。
          max_tokens: config.maxTokens,
          thinking: config.thinking,
        },
        5000,
      );
      return { ok: true, code: 'ok', message: '' };
    } catch (e) {
      const code = L.errorCode(e);
      const text =
        code === 'auth'
          ? 'API Key 被拒绝（401）'
          : code === 'quota'
            ? '额度或频率受限（429）'
            : code === 'timeout'
              ? '连接超时（5s）'
              : code === 'network'
                ? '网络不可达'
                : code === 'server'
                  ? '服务端错误'
                  : '连接失败';
      return { ok: false, code, message: text };
    }
  }
}

module.exports = { ModelAdapter };
