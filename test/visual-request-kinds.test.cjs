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
 * 这一组守的是：prompt 的 kind 枚举与契约一致，且不让模型滥用 external。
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

test('external 有明确的使用条件，不是随便就能要', () => {
  const text = promptText();
  // 必须说清"本段画面里确实没有"才用 external，否则模型会对每段都提外部图
  assert.ok(/本段画面里\*\*确实没有\*\*|确实没有这张图/.test(text),
    '必须写明 external 的前提是证据里确实没有');
  // 必须说清检索不到时的降级行为，避免模型以为外部图一定会有
  assert.ok(/待补充图示|不会拿无关图凑数/.test(text),
    '必须说明拿不到时的降级方式');
});

test('external 明确受用户开关约束', () => {
  const text = promptText();
  assert.ok(/联网搜图|用户没开启/.test(text),
    '必须让模型知道 external 依赖用户开启的联网能力，否则会滥用');
});

test('video_crop 仍是默认档（大多数情况画面里本来就有图）', () => {
  const text = promptText();
  assert.ok(/video_crop.*默认|默认.*video_crop|绝大多数情况都是这个/.test(text),
    'video_crop 应当仍是默认选择，external 是例外');
});

test('JSON 示例里的 kind 是枚举而不是单个值', () => {
  const text = promptText();
  // 形如 "kind": "video_crop" | "external"
  assert.ok(/"kind":\s*"video_crop"\s*\|\s*"external"/.test(text),
    'JSON 示例必须展示两种取值，否则模型会照抄单个值');
});
