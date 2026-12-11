# 视觉请求契约对齐（2026-12-11）

## 问题

提示词（`ai/prompts/follow-note.js`，3.4.0 起）允许一段最多 3 条 `visualRequests`，
按“每个独立对象一条、题目图用 `problemId` 关联”生成；但 `contracts.js` 仍只允许 1 条：

```js
if (draft.visualRequests.length > 1) fail('visualRequests', '每段最多只能请求一张图…');
```

模型按提示词输出 2 条时，契约直接判 `CONTRACT_VIOLATION` → `BAD_REQUEST` → 整段
`FAILED`；恢复入口只能重排，不能消除这个接缝。

另外：

- `problemId` 完全没有校验，空串/超长值会进入后续链路；
- `sourceInterval` 在提示词里被写成“没有精确证据 ID 时的时间窗匹配线索”，
  但 `contracts.js` 不校验、`note/visual-embedder.js` 也不使用；`visual-diagnostics.js`
  只统计字段数。实现只存在于非祖先提交 `ae015b9`。

## 改动

- `contracts.js`：
  - `visualRequests` 上限 1 → **3**，错误文案改为“同一对象的重复需求请合并”；
  - `problemId` 可选，但给了就必须是非空字符串且 ≤64 字符；
  - `sourceInterval` 可选，必须是 `{startMs,endMs}` 非负整数毫秒，且 `endMs >= startMs`。
- `note/visual-embedder.js`：匹配顺序改为
  1. `sourceEvidenceRefs` 精确命中；
  2. `sourceInterval` 包含资产 `atMs`，取离区间中点最近的一张；
  3. `relatedTopic` 与资产 `topicKey` 精确匹配；
  4. `relatedTopic` 与资产 `alt` 的共同词（遗留弱匹配）。
  时间窗内没有资产时给出“题目时间窗内没有已落盘图片”，不静默错配。
- 提示词不需要改：3.8.1 已包含 `problemId` / `sourceInterval` 字段与用法说明。

## 证据

- `test/contracts.test.cjs`：3 条请求通过；4 条拒绝；`endMs < startMs`、空 `problemId` 拒绝。
- `test/visual-embedder.test.cjs`：时间窗匹配最近资产；时间窗内无资产时给出时间窗原因。
- 定向测试 54 项全过；`test:core` / `test:future` / gates / build 见 PR 记录。

## 未验证 / 边界

- 只证明“契约与提示词一致、时间窗能匹配”，**不证明裁图质量、语义选区正确或一题一图配对正确**；
- `problemId` 只做合法性校验，尚未把资产与请求按 `problemId` 绑定；
- 视觉桥仍按段选择一个来源类型与一个 topicKey，多请求的实际取图数量受预算与候选帧限制；
- 未在真实 Obsidian + 真实视频上跑 3 条请求的截图链路。

## 回退

恢复 `contracts.js` 上限 1、删除 `note/visual-embedder.js` 的时间窗档即可；
数据格式未变，无迁移。
