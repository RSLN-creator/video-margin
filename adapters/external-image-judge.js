'use strict';

/**
 * Semantic quality gate for downloaded external images.
 *
 * The search/fetch layer can only establish provenance. This judge checks
 * whether the pixels actually explain the requested topic and rejects
 * decorative, watermarked, advertising or screenshot-UI images.
 */

const { resolveModelRequestConfig } = require('../ai/model-request-config');

const SYSTEM = '你是学习笔记的配图审核器。只输出 JSON，不解释。';

function parseJudge(raw) {
  const text = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(text);
  } catch {
    const begin = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (begin >= 0 && end > begin) {
      try { return JSON.parse(text.slice(begin, end + 1)); } catch { return null; }
    }
    return null;
  }
}

function normalizeVerdict(value) {
  if (!value || typeof value !== 'object') return null;
  const relevance = Math.max(0, Math.min(5, Number(value.relevance) || 0));
  const quality = Math.max(0, Math.min(5, Number(value.quality) || 0));
  const flags = value.flags && typeof value.flags === 'object' ? value.flags : {};
  const decorative = flags.decorative === true;
  const watermark = flags.watermark === true;
  const screenshotUi = flags.screenshotUi === true;
  const advertisement = flags.advertisement === true;
  const reason = String(value.reason || '').trim().slice(0, 240);
  return {
    ok: value.ok === true && relevance >= 3 && quality >= 3
      && !decorative && !watermark && !screenshotUi && !advertisement,
    relevance,
    quality,
    flags: { decorative, watermark, screenshotUi, advertisement },
    reason,
  };
}

function createExternalImageJudge({ model, modelName = 'deepseek-flash', timeoutMs = 30000 } = {}) {
  if (!model || typeof model.post !== 'function') {
    return async () => ({ ok: false, skipped: true, reason: '未接入视觉审核模型' });
  }
  return async function judge({ buffer, mime, topic = '', alt = '', pageUrl = '', signal = null }) {
    if (!Buffer.isBuffer(buffer) || !buffer.length || !mime) {
      return { ok: false, reason: '图片字节或格式不可用' };
    }
    const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
    const prompt = [
      `笔记主题：${String(topic || alt || '').slice(0, 300)}`,
      `图片替代文字：${String(alt || '').slice(0, 200)}`,
      `来源页：${String(pageUrl || '').slice(0, 300)}`,
      '判断这张图是否适合放进学习笔记。只评价图片本身，不补学科知识。',
      '返回 JSON：{"ok":true,"relevance":0-5,"quality":0-5,"reason":"","flags":{"decorative":false,"watermark":false,"screenshotUi":false,"advertisement":false}}',
      '相关性必须指向主题；装饰图、水印、网站广告、截图 UI、模糊或无法辨认均不得通过。',
    ].join('\n');
    const requestConfig = resolveModelRequestConfig({ task: 'judge' });
    let data;
    try {
      data = await model.post('/chat/completions', {
        model: modelName,
        messages: [{
          role: 'system',
          content: SYSTEM,
        }, {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } },
          ],
        }],
        max_tokens: requestConfig.maxTokens,
        thinking: requestConfig.thinking,
        temperature: requestConfig.temperature,
      }, timeoutMs, signal);
    } catch (error) {
      return { ok: false, reason: `视觉审核失败：${error?.message || error}` };
    }
    const raw = data?.choices?.[0]?.message?.content;
    const verdict = normalizeVerdict(parseJudge(raw));
    return verdict || { ok: false, reason: '视觉审核未返回有效 JSON' };
  };
}

module.exports = { SYSTEM, parseJudge, normalizeVerdict, createExternalImageJudge };
