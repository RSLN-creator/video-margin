'use strict';

/**
 * F-04：视觉需求允许 external 来源（Issue #7 的 A 项）。
 *
 * 背景：prompt 原先写死"需要外部补充图的场景留待后续阶段，**本字段暂不接受**"。
 * 但程序侧的 external 链路**早已接通**：
 *   - `contracts.js` 有 `VISUAL_SOURCE.EXTERNAL` 与对应的 createVisualAsset 校验；
 *   - `application/visual-pipeline-bridge.js` 有 `resolveExternal()`，
 *     真的会调外部图协调器；
 *   - `ai/image-need-planner.js` 有"已有视频原图覆盖就不再搜"的判据。
 * 也就是说，缺的只是"让模型知道可以提这个需求"。
 *
 * 这一组守的是：prompt 的 kind 枚举与契约一致，且图片来源由内容价值决定，
 * 不靠多层例外条件压掉请求。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const prompt = require('../ai/prompts/follow-note');
const { VISUAL_SOURCE } = require('../contracts');

/** 取完整的提示词文本（system + user 模板）。 */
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
  // 形如 "kind": "video_crop" | "external"
  assert.ok(/"kind":\s*"video_crop"\s*\|\s*"external"/.test(text),
    'JSON 示例必须展示两种取值，否则模型会照抄单个值');
});
