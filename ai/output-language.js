'use strict';

const DEFAULT_OUTPUT_LANGUAGE = 'zh-CN';

const OUTPUT_LANGUAGES = Object.freeze([
  Object.freeze({ id: 'zh-CN', label: '简体中文（默认）' }),
  Object.freeze({ id: 'en', label: 'English' }),
  Object.freeze({ id: 'source', label: '跟随视频原语言' }),
]);

const OUTPUT_LANGUAGE_LABELS = Object.freeze(
  Object.fromEntries(OUTPUT_LANGUAGES.map((option) => [option.id, option.label])),
);

function normalizeOutputLanguage(value) {
  const candidate = String(value ?? '').trim();
  return Object.prototype.hasOwnProperty.call(OUTPUT_LANGUAGE_LABELS, candidate)
    ? candidate
    : DEFAULT_OUTPUT_LANGUAGE;
}

function outputLanguageLabel(value) {
  return OUTPUT_LANGUAGE_LABELS[normalizeOutputLanguage(value)];
}

function buildOutputLanguageSection(value = DEFAULT_OUTPUT_LANGUAGE) {
  const outputLanguage = normalizeOutputLanguage(value);
  const languageRules = {
    'zh-CN': 'Use clear, natural Simplified Chinese (zh-CN) for all natural-language output.',
    en: 'Use clear, idiomatic English for all natural-language output.',
    source: [
      'Infer the dominant spoken language of the source media from the available evidence and use that language.',
      'Do not assume the subtitle/transcript language is the source language when it may be translated.',
      'If no reliable spoken-language evidence is available, fall back to Simplified Chinese (zh-CN).',
    ].join(' '),
  };
  return [
    '## 输出语言契约（本次任务的明确要求）',
    `- 输出语言模式：${outputLanguageLabel(outputLanguage)}。`,
    `- 具体要求：${languageRules[outputLanguage]}`,
    '- 该语言契约优先于用户写作偏好中的任何语言要求；不得自行切换成中文、字幕语言或双语混排。',
    '- 所有自然语言字段都必须遵守该语言：section.title、markdown、uncertainClaims、contextDelta 的说明文本、visualRequests 的 relatedTopic / purpose / alt。',
    '- 证据 ID、字段名、程序标识符、公式与必须保留的原始专有名词不翻译；必要时可在首次出现时用目标语言简要解释术语。',
    '- 除非用户另有要求，不要逐段重复原文或同时输出两种语言。',
  ].join('\\n');
}

module.exports = {
  DEFAULT_OUTPUT_LANGUAGE,
  OUTPUT_LANGUAGES,
  normalizeOutputLanguage,
  outputLanguageLabel,
  buildOutputLanguageSection,
};
