'use strict';

/**
 * F-04: Allow external sources in visual requests (Issue #7, item A).
 *
 * The prompt previously rejected external requests even though the program-side
 * contract, resolver, and image-need planner already supported them. The missing
 * piece was allowing the model to request an external reference when it adds value.
 *
 * These tests keep the prompt's request kinds aligned with the contract and ensure
 * that visual-source selection is driven by content value rather than layered exceptions.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const prompt = require('../ai/prompts/follow-note');
const { VISUAL_SOURCE } = require('../contracts');

/** Return the complete prompt text (system prompt and user template). */
function promptText() {
  const user = prompt.buildUserMessage({
    sequence: [{ kind: 'subtitle', id: 'sub-1', text: '示例' }],
    contextView: '',
    preference: '',
  });
  const system = typeof prompt.buildSystemPrompt === 'function'
    ? prompt.buildSystemPrompt({ preference: '' })
    : '';
  return `${system}\n${typeof user === 'string' ? user : JSON.stringify(user)}`;
}

test('两个 kind 取值与 VISUAL_SOURCE 契约一致', () => {
  const text = promptText();
  assert.ok(text.includes(VISUAL_SOURCE.VIDEO_CROP), '必须提到 video_crop');
  assert.ok(text.includes('external'), '必须提到 external');
});

test('prompt 不再写着"暂不接受"外部图', () => {
  const text = promptText();
  assert.equal(text.includes('暂不接受'), false,
    'external 链路已接通，prompt 不能再说这个字段不接受外部需求');
});

test('两种来源都用正向说明，不再要求先证明“没有图”才允许 external', () => {
  const text = promptText();
  assert.match(text, /从本段真实画面截取/);
  assert.match(text, /许可明确的外部参考图/);
  assert.doesNotMatch(text, /不要滥用|本段确实没有|未开启联网搜图时不会执行/);
});

test('来源时间信息是可选项，填不出时间仍可凭证据请求图片', () => {
  const text = promptText();
  assert.match(text, /有明确时间窗时写 sourceInterval，否则写 sourceEvidenceRefs/);
});

test('JSON 示例里的 kind 是枚举而不是单个值', () => {
  const text = promptText();
  // shaped like "kind": "video_crop" | "external"
  assert.ok(/"kind":\s*"video_crop"\s*\|\s*"external"/.test(text),
    'JSON 示例必须展示两种取值，否则模型会照抄单个值');
});
