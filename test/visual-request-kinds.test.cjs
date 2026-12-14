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
  assert.match(text, /优先截取完整的题目、电路图、题干数据和标注/);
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

test('所有视觉需求外部优先并要求提供英文 searchQuery', () => {
  const text = promptText();
  assert.match(text, /讲解类的普通知识图（概念示意、器件符号、典型电路、通用波形）外部来源优先/);
  assert.match(text, /"searchQuery"/);
  assert.match(text, /每条视觉需求都必须填写英文 searchQuery/);
  assert.match(text, /PPT 上的例题\/题目是原始题目依据，优先截取完整的题目、电路图、题干数据和标注/);
  assert.match(text, /PPT 上的例题\/题目\/电路题：必须 kind=video_crop/);
  assert.match(text, /严禁看图说话和素材旁白/);
  assert.match(text, /不准用"左图／右图/);
});
