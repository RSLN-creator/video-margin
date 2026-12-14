'use strict';

/**
 * DeepSeek request adapter for chat completions, ASR, TTS, and connectivity probes.
 *
 * Data flow: callers provide path and body -> post() applies timeout and cancellation
 * -> parses JSON -> records usage through pricing/addUsage -> returns the response body.
 *
 * Invariants:
 * - Content-generation budgets come from ai/model-request-config. This module reads
 *   provider capabilities and executes the configured HTTP request.
 * - Model-catalog requests combine timeout and caller cancellation with one
 *   AbortController.
 * - Error messages may include status codes and bounded response snippets, never keys.
 */

const L = require('../logic');
const { resolveModelRequestConfig } = require('../ai/model-request-config');
const { modelCost, speechCost } = require('../pricing');
const { normalizeModelCatalogResponse } = require('../ai/model-capabilities');

/**
 * Compose cancellation sources without relying on AbortSignal.any(), which is
 * not present in every Electron/Chromium runtime supported by desktop hosts.
 * The caller owns cleanup and must call it in finally after fetch settles.
 */
function combineAbortSignals(signals = []) {
  const active = signals.filter((signal) => signal
    && typeof signal.addEventListener === 'function'
    && typeof signal.removeEventListener === 'function');
  if (active.length === 0) return { signal: undefined, cleanup() {} };
  if (active.length === 1) return { signal: active[0], cleanup() {} };

  const controller = new AbortController();
  const listeners = [];
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const [signal, listener] of listeners) {
      signal.removeEventListener('abort', listener);
    }
    controller.signal.removeEventListener('abort', cleanup);
  };

  for (const source of active) {
    if (source.aborted) {
      controller.abort(source.reason);
      break;
    }
    const listener = () => {
      if (!controller.signal.aborted) controller.abort(source.reason);
    };
    listeners.push([source, listener]);
    source.addEventListener('abort', listener, { once: true });
  }
  controller.signal.addEventListener('abort', cleanup, { once: true });
  if (controller.signal.aborted) cleanup();
  return { signal: controller.signal, cleanup };
}

const API_BASE = 'https://api.deepseek.com';

class ModelAdapter {
  constructor(plugin) {
    this.plugin = plugin;
  }

  key() {
    // Prefer SecretStorage; use the plaintext data.json field only as a legacy fallback.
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
    const combined = combineAbortSignals([ctrl.signal, signal]);
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.key()}` },
        body: JSON.stringify(body),
        signal: combined.signal || ctrl.signal,
      });
      const raw = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${raw.slice(0, 160)}`);
      const data = JSON.parse(raw);
      if (path === '/chat/completions') this.plugin.addUsage(modelCost(data.model || body.model, data.usage), ['hit', 'miss', 'output']);
      return data;
    } finally {
      clearTimeout(timer);
      combined.cleanup();
    }
  }

  async asr(wavBlob, signal) {
    this.requireKey();
    const fd = new FormData();
    fd.append('file', wavBlob, 'seg.wav');
    const ctrl = new AbortController();
    // ASR M1 sends ~20s WAV windows; allow upload + transcription before timing out.
    const timer = setTimeout(() => ctrl.abort(), 30000);
    const combined = combineAbortSignals([ctrl.signal, signal]);
    try {
      const res = await fetch(`${API_BASE}/v1/tools/asr`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.key()}` },
        body: fd,
        signal: combined.signal || ctrl.signal,
      });
      const raw = await res.text();
      if (!res.ok) throw new Error(`ASR ${res.status} ${raw.slice(0, 120)}`);
      const data = JSON.parse(raw);
      this.plugin.addUsage({ asr: speechCost('asr', data.duration_ms) }, ['asr']);
      return data.text || '';
    } finally {
      clearTimeout(timer);
      combined.cleanup();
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
    // Resolve the budget and thinking mode from the shared ping profile so both probes use the same request configuration.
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
   * Fast connectivity probe with a shorter timeout than ping, used for immediate preflight before follow starts.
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
          // The quick probe shares the ping profile; only its timeout differs, not its budget.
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

module.exports = { ModelAdapter, combineAbortSignals };
